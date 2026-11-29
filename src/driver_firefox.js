'use strict';

const bidi = require('./bidi');
const { launchFirefox, defaultProfileDir, releaseStrandedSession } = require('./firefox');
const { readEndpointRecord, writeEndpointRecord, portOfEndpoint } = require('./endpoint');
const { ensureBroker, clearBrokerRecord, RETAIN_SESSION } = require('./broker');
const { processAlive, killProcessGroup, compactDiagnostic } = require('./proc');
const { otherReadersOn } = require('./session');
const { forgetBrowser, markKept } = require('./registry');
const { extractAxItems } = require('./ax_own');
const { readDocument, isGoneFrameError } = require('./frames');
const { orderEntries, MAX_ENTRIES } = require('./library');
const { armNativeDialogs } = require('./native_prompt');
const { askFirefoxLibrary } = require('./firefox_library');

// Firefox, driven over WebDriver BiDi.
//
// The objects below deliberately imitate the shape of the Playwright ones the
// rest of this program already talks to — url, goto, evaluate, frames,
// mainFrame — because that shape is the contract, and reimplementing it is far
// less work than teaching every view about two kinds of browser. Only the
// subset actually used is here; anything missing should throw rather than
// quietly return nothing, so a gap shows up as an error naming itself.
//
// What is not here yet, and is honest about it:
//
// Two things work differently here than on the Chromium path, and both are
// visible in this file:
//
//   the AX view    comes from our own implementation in ax_own.js, because
//                  Playwright is not here to compute it. Chromium keeps
//                  using Playwright's.
//   child frames   BiDi has no element-to-context link, so each child window
//                  is matched to its iframe element by comparing contentWindow
//                  with window.frames. That puts the browser's contexts in
//                  document order even when the page has moved a frame, which
//                  is what lets the AX path splice frames into the right place.

const NAVIGATION_EVENTS = [
  'browsingContext.load',
  'browsingContext.domContentLoaded',
  'browsingContext.fragmentNavigated',
  'browsingContext.navigationStarted',
];

// How long an action is given to start a navigation before we conclude it was
// not going to. A click that navigates says so within a round trip, so this is
// generous already, and it is paid in full by every button that only changes
// the page in place — at 400ms that was five times the cost of the same press
// on Chromium. Missing the window is no longer serious: the pulse notices a
// new document within a second and rebuilds regardless of what the reader is
// pressing, so the cost of guessing low is a slower update rather than a stale
// page.
const NAVIGATION_GRACE_MS = 150;

// BiDi delivers no event you have not asked for, channel callbacks included:
// without this subscription the page calls its binding, the call succeeds, and
// nothing ever arrives. Which is exactly as quiet as a binding that was never
// installed, and took a probe to tell apart.
const SUBSCRIBED_EVENTS = [
  ...NAVIGATION_EVENTS,
  'script.message',
  'browsingContext.contextCreated',
  'browsingContext.contextDestroyed',
];

function toRemoteArgument(value) {
  if (value === undefined) return { type: 'undefined' };
  if (value === null) return { type: 'null' };
  switch (typeof value) {
    case 'string': return { type: 'string', value };
    case 'boolean': return { type: 'boolean', value };
    case 'number': return { type: 'number', value };
    default: break;
  }
  if (value && typeof value === 'object' && typeof value.handle === 'string') {
    return { handle: value.handle };
  }
  if (Array.isArray(value)) return { type: 'array', value: value.map(toRemoteArgument) };
  if (value && typeof value === 'object') {
    return { type: 'object', value: Object.entries(value).map(([k, v]) => [k, toRemoteArgument(v)]) };
  }
  throw new Error(`cannot pass ${typeof value} to the page`);
}

// Playwright takes a function or a string; BiDi takes a function declaration.
function asFunctionDeclaration(fn) {
  if (typeof fn === 'function') return fn.toString();
  // A bare expression, which is what `evaluate('1 + 1')` means.
  return `() => { return (${fn}); }`;
}

// Firefox's privileged parent script leaves a root-pair provider in each
// document. Keep the probe and retry in one shared seam so production callers
// and protocol-contract tests exercise the same target and argument policy.
async function pierceAndRun(frame, pageFunction, extra = {}, logger = () => {}) {
  const available = await frame.evaluate(
    () => {
      const pierce = window[Symbol.for('tweb.pierce')];
      return typeof pierce === 'function' ? (pierce() || []).length : 0;
    },
  ).catch(() => 0);
  if (!available) return null;
  logger('shadow.pierced', { roots: available, url: String(frame.url()).slice(0, 100) });
  return frame.evaluate(pageFunction, { pierce: true, ...extra });
}

class FirefoxFrame {
  constructor(session, contextId, page) {
    this.session = session;
    this.contextId = contextId;
    this.page = page;
    this._url = 'about:blank';
  }

  url() {
    return this._url;
  }

  async evaluate(fn, arg, { timeout } = {}) {
    try {
      const result = await this.session.send('script.callFunction', {
        functionDeclaration: asFunctionDeclaration(fn),
        arguments: arg === undefined ? [] : [toRemoteArgument(arg)],
        target: { context: this.contextId },
        awaitPromise: true,
        resultOwnership: 'none',
      }, timeout == null ? undefined : { timeout });
      if (result.type === 'exception') {
        throw new Error(result.exceptionDetails?.text || 'the page threw while evaluating');
      }
      return bidi.fromRemoteValue(result.result);
    } catch (err) {
      markTopContextGone(this, err);
      throw err;
    }
  }

  async evaluateHandle(fn, arg) {
    try {
      const result = await this.session.send('script.callFunction', {
        functionDeclaration: asFunctionDeclaration(fn),
        arguments: arg === undefined ? [] : [toRemoteArgument(arg)],
        target: { context: this.contextId },
        awaitPromise: true,
        resultOwnership: 'root',
      });
      if (result.type === 'exception') {
        throw new Error(result.exceptionDetails?.text || 'the page threw while evaluating');
      }
      // The shared id, not just the handle: a pointer action names its target
      // by shared reference, and nothing else in BiDi will accept a handle for
      // it. They are two names for one node and both come back here.
      return new FirefoxHandle(
        this.session, this.contextId, this.page, result.result.handle, result.result.sharedId);
    } catch (err) {
      markTopContextGone(this, err);
      throw err;
    }
  }

  // Only ever called for frame elements, and what the caller needs from each
  // is its child document. BiDi will not map an element to a context, so what
  // comes back is a position in document order. childFrames() puts the browser's
  // contexts back into that order.
  async $$(selector) {
    const count = await this.evaluate(
      (sel) => document.querySelectorAll(sel).length, selector);
    const refs = [];
    for (let i = 0; i < count; i += 1) refs.push(new FirefoxFrameRef(this, i));
    return refs;
  }

  // The child documents of this one, placed at the index of the frame element
  // that owns them.
  //
  // Firefox reports browsing contexts in their own order, which is not the
  // document order of the <iframe> elements. A page that moves a frame in the
  // DOM, as Proton Mail does with its message pane, can have its first
  // <iframe> owned by the second browsing context. Pairing by position alone
  // then reads the wrong document, and the message the reader opened vanishes.
  //
  // The page can still compare each element's contentWindow with the windows in
  // window.frames, even when the child is cross-origin. That turns the browser's
  // order into document positions without naming a context in the page.
  async childFrames() {
    const ordered = await this.orderedChildFrames();
    return ordered.filter(Boolean);
  }

  // The same list before the empty slots are removed. An empty slot is a DOM
  // frame element whose document the browser did not name; it still has to
  // occupy its index, or every frame after it would answer for the wrong
  // element. See childFrames().
  async orderedChildFrames() {
    const tree = await this.session.send('browsingContext.getTree', {
      root: this.contextId, maxDepth: 1,
    }).catch(() => null);
    const children = tree?.contexts?.[0]?.children || [];
    const frames = children.map((child) => {
      const frame = new FirefoxFrame(this.session, child.context, this.page);
      frame._url = child.url || 'about:blank';
      return frame;
    });

    // Keep this on one line and byte-for-byte the same as the Crystal driver's
    // placement source: the wire differential compares the script text too.
    const placement = await this.evaluate(() => { const elements = Array.from(document.querySelectorAll('iframe,frame')); const positions = []; for (let index = 0; index < window.frames.length; index += 1) {   let element = null;   try {     element = elements.find((candidate) => candidate.contentWindow === window.frames[index]) || null;   } catch (e) { element = null; }   positions[index] = element ? elements.indexOf(element) : null; } return { hostCount: elements.length, positions };}).catch(() => null);
    if (!placement || !Array.isArray(placement.positions)) return frames;

    const ordered = new Array(placement.hostCount);
    const unplaced = [];
    frames.forEach((frame, browserIndex) => {
      const documentIndex = placement.positions[browserIndex];
      if (Number.isInteger(documentIndex)
        && documentIndex >= 0 && documentIndex < placement.hostCount) {
        ordered[documentIndex] = frame;
      } else {
        // A document in a closed shadow root has no element that ordinary page
        // code can find. It belongs after every mentionable frame, which is
        // where the frame walker looks for unmentioned documents.
        unplaced.push(frame);
      }
    });
    unplaced.forEach((frame, index) => { ordered[placement.hostCount + index] = frame; });
    return ordered;
  }

  // BiDi input actions name the document that owns the focused element, so a
  // frame's keyboard is not the tab's.
  get keyboard() {
    return new FirefoxKeyboard(this.session, this.contextId, this.page);
  }
}

// A frame's context is the tab itself only for the main frame. A lost child
// frame is disposable; a lost top context means the page is gone.
function markTopContextGone(frame, err) {
  if (!isGoneFrameError(err)) return;
  const page = frame && frame.page;
  if (page && page.contextId === frame.contextId) page._closed = true;
}

// A frame element identified by where it sits rather than by a handle, since
// that is all BiDi offers. It answers contentFrame() and nothing else, which
// is all the frame walker asks of it.
class FirefoxFrameRef {
  constructor(parent, index) {
    this.parent = parent;
    this.index = index;
  }

  async contentFrame() {
    const children = await this.parent.orderedChildFrames();
    return children[this.index] || null;
  }

  async dispose() {
    // Nothing was held: the reference is a number.
  }
}

class FirefoxHandle {
  constructor(session, contextId, page, handle, sharedId = null) {
    this.session = session;
    this.contextId = contextId;
    this.page = page;
    this.handle = handle;
    this.sharedId = sharedId || null;
  }

  async evaluate(fn, arg) {
    // Firefox may mint the same realm-local handle when a node is acquired
    // again after script.disown, while still treating that handle as disowned.
    // The node's browser-wide shared id is independent of that object-reference
    // cache, so use it as the call receiver whenever the result was a node.
    const receiver = this.sharedId ? { sharedId: this.sharedId } : { handle: this.handle };
    const args = [receiver];
    if (arg !== undefined) args.push(toRemoteArgument(arg));
    const result = await this.session.send('script.callFunction', {
      functionDeclaration: asFunctionDeclaration(fn),
      arguments: args,
      target: { context: this.contextId },
      awaitPromise: true,
      resultOwnership: 'none',
    });
    if (result.type === 'exception') {
      throw new Error(result.exceptionDetails?.text || 'the page threw while evaluating');
    }
    return bidi.fromRemoteValue(result.result);
  }

  // The keyboard of the document this element belongs to: a key reaches the
  // element that has focus in that document, not in the tab's top one.
  get keyboard() {
    return new FirefoxKeyboard(this.session, this.contextId, this.page);
  }

  async contentFrame() {
    return null; // see the note about child frames above
  }

  async dispose() {
    await this.session.send('script.disown', {
      handles: [this.handle],
      target: { context: this.contextId },
    }).catch(() => {});
  }
}

// A slider's track, measured after the first pointer move has revealed
// whatever hover-only chrome the page keeps hidden. The requested
// orientation wins; without one, a box taller than it is wide is a vertical
// slider. Exported so the native runtime can embed the same walk
// (crystal/assets/slider_geometry.js).
function sliderGeometry(el, requested) {
  const root = el.getBoundingClientRect();
  const vertical = requested === 'vertical'
    || (!requested && root.height > root.width * 1.5);
  let start = 2;
  let end = (vertical ? root.height : root.width) - 2;
  // A composite slider may keep its mute button inside the slider's own box.
  // That button is not track: clicking a low volume on it toggles mute
  // instead of setting the requested value.
  for (const child of el.querySelectorAll('button,[role="button"]')) {
    const part = child.getBoundingClientRect();
    if (!part.width || !part.height) continue;
    const nearStart = vertical ? part.top <= root.top + 2 : part.left <= root.left + 2;
    const nearEnd = vertical ? part.bottom >= root.bottom - 2 : part.right >= root.right - 2;
    if (nearStart) start = Math.max(start, vertical ? part.bottom - root.top : part.right - root.left);
    if (nearEnd) end = Math.min(end, vertical ? part.top - root.top : part.left - root.left);
  }
  let track = null;
  for (const child of el.querySelectorAll('*:not(button):not([role="button"])')) {
    const part = child.getBoundingClientRect();
    const along = vertical ? part.height : part.width;
    const across = vertical ? part.width : part.height;
    const rootAlong = vertical ? root.height : root.width;
    const rootAcross = vertical ? root.width : root.height;
    if (along < rootAlong * 0.3 || across >= rootAcross * 0.8) continue;
    if (!track || along > track.along) {
      track = {
        along,
        start: vertical ? part.top - root.top : part.left - root.left,
        end: vertical ? part.bottom - root.top : part.right - root.left,
      };
    }
  }
  if (track) { start = track.start; end = track.end; }
  return { width: root.width, height: root.height, vertical, start, end: Math.max(start, end) };
}

// Keys as WebDriver names them: printable characters are themselves, and
// everything else is a code point in a private-use block. This is the mapping
// Playwright's key names go through to reach the same place.
const WEBDRIVER_KEYS = {
  Enter: '\uE007',
  Backspace: '\uE003',
  Tab: '\uE004',
  Escape: '\uE00C',
  Delete: '\uE017',
  Shift: '\uE008',
  Control: '\uE009',
  Alt: '\uE00A',
  Meta: '\uE03D',
  Home: '\uE011',
  End: '\uE010',
  PageUp: '\uE00E',
  PageDown: '\uE00F',
  ArrowLeft: '\uE012',
  ArrowUp: '\uE013',
  ArrowRight: '\uE014',
  ArrowDown: '\uE015',
};

// Typing, through the browser's own input pipeline.
//
// This is the piece that cannot be faked from inside the page: a
// script-dispatched KeyboardEvent is untrusted and does not insert text, which
// is why a WebExtension could never do this and why the protocol is
// load-bearing rather than a convenience. input.performActions produces real
// key events, so autocomplete, IME and a field's own handlers all behave as
// they would under a human's fingers.
class FirefoxKeyboard {
  constructor(session, context, page = null) {
    this.session = session;
    this.contextId = typeof context === 'string' ? context : context.contextId;
    this.page = page;
  }

  async #perform(actions) {
    try {
      await this.session.send('input.performActions', {
        context: this.contextId,
        actions: [{ type: 'key', id: 'tweb-keyboard', actions }],
      });
    } catch (err) {
      markTopContextGone(this, err);
      throw err;
    }
  }

  async #send(values) {
    const actions = [];
    for (const value of values) {
      actions.push({ type: 'keyDown', value });
      actions.push({ type: 'keyUp', value });
    }
    await this.#perform(actions);
  }

  // Spread rather than split: a character outside the basic plane is two code
  // units and one keystroke.
  async type(text) {
    await this.#send([...String(text)]);
  }

  async press(key) {
    const parts = String(key).split('+');
    const values = parts.map((part) => WEBDRIVER_KEYS[part] || part);
    if (values.some((value, index) => !WEBDRIVER_KEYS[parts[index]] && [...value].length !== 1)) {
      throw new Error(`the Firefox driver has no key named "${key}"`);
    }
    if (values.length === 1) {
      await this.#send(values);
      return;
    }

    const actions = values.map((value) => ({ type: 'keyDown', value }));
    actions.push({ type: 'keyUp', value: values.at(-1) });
    for (let i = values.length - 2; i >= 0; i -= 1) {
      actions.push({ type: 'keyUp', value: values[i] });
    }
    await this.#perform(actions);
  }
}

class FirefoxPage {
  constructor(session, contextId, browserContext) {
    this.session = session;
    this.contextId = contextId;
    this.browserContext = browserContext;
    this._mainFrame = new FirefoxFrame(session, contextId, this);
    this._navigationHandlers = [];
    this._seenFrames = [];
    this._loading = false;
    this._closed = false;
    this.keyboard = new FirefoxKeyboard(session, contextId, this);
  }

  context() {
    return this.browserContext;
  }

  mainFrame() {
    return this._mainFrame;
  }

  frames() {
    // Whatever the last snapshot walked into, plus the main document. Frame
    // objects are created per snapshot here rather than tracked, so this is a
    // report of what was reached and not a live tree.
    return [this._mainFrame, ...this._seenFrames];
  }

  beginFrameSnapshot() {
    this._seenFrames = [];
  }

  noteFrame(frame) {
    if (frame === this._mainFrame) return;
    if (!this._seenFrames.includes(frame)) this._seenFrames.push(frame);
  }

  url() {
    return this._mainFrame.url();
  }

  isClosed() {
    return !!this._closed;
  }

  async title() {
    return this.evaluate(() => document.title).catch(() => '');
  }

  // Make this the tab the browser is showing. A tab the reader is not looking
  // at reports itself hidden, and a page that loads on scroll will not answer
  // one; see Core#adoptTab.
  async bringToFront() {
    await this.session.send('browsingContext.activate', { context: this.contextId });
  }

  setUrl(url) {
    this._mainFrame._url = url;
  }

  // Timeouts are applied per command by the BiDi client, so these exist to
  // satisfy the shape rather than to do anything.
  setDefaultTimeout() {}

  setDefaultNavigationTimeout() {}

  on(event, handler) {
    if (event !== 'framenavigated') {
      throw new Error(`the Firefox driver does not report "${event}" yet`);
    }
    this._navigationHandlers.push(handler);
  }

  emitNavigated() {
    for (const handler of this._navigationHandlers) {
      try { handler(this._mainFrame); } catch { /* a handler must not break navigation */ }
    }
  }

  evaluate(fn, arg, options) {
    return this._mainFrame.evaluate(fn, arg, options);
  }

  evaluateHandle(fn, arg) {
    return this._mainFrame.evaluateHandle(fn, arg);
  }

  async goto(url, { waitUntil = 'complete' } = {}) {
    const wait = waitUntil === 'domcontentloaded' ? 'interactive' : 'complete';
    try {
      const result = await this.session.send('browsingContext.navigate', {
        context: this.contextId, url, wait,
      });
      this.setUrl(result.url || url);
    } finally {
      // navigate() waited for the document itself, so nothing is outstanding
      // whether it succeeded or threw.
      this._loading = false;
    }
    return null;
  }

  async stopLoading() {
    try {
      await this.session.send('browsingContext.stopLoading', {
        context: this.contextId,
      }, { timeout: 2000 });
    } finally {
      this._loading = false;
    }
  }

  async reload({ waitUntil = 'complete', ignoreCache = false } = {}) {
    const wait = waitUntil === 'domcontentloaded' ? 'interactive' : 'complete';
    try {
      let result;
      try {
        result = await this.session.send('browsingContext.reload', {
          context: this.contextId, wait, ignoreCache,
        });
      } catch (err) {
        // Firefox BiDi has not implemented ignoreCache and refuses the whole
        // command over it. A reload without the hint is the reload a person
        // asked for; the hint only ever asked it to skip the cache.
        if (!/ignoreCache/i.test(String(err.message || ''))) throw err;
        result = await this.session.send('browsingContext.reload', {
          context: this.contextId, wait,
        });
      }
      if (result && result.url) this.setUrl(result.url);
    } finally {
      this._loading = false;
    }
    return null;
  }

  // Waits for a navigation that an action may have started.
  //
  // Doing nothing here was a real bug rather than a missing nicety: activation
  // calls this alongside the click, and returning at once meant the snapshot
  // that followed described the page being left rather than the one being
  // opened. Worse, that snapshot recorded the new URL as the one on screen, so
  // the navigation watcher saw nothing to do and the stale buffer stayed until
  // the reader refreshed by hand.
  //
  // Resolving immediately when nothing is loading is equally wrong, because
  // the click has not necessarily started the navigation yet. So we give a
  // navigation a short window to begin, and only then wait for it to finish.
  // A click that navigates nowhere costs that window and no more.
  async waitForLoadState(state = 'load', { timeout = 15000 } = {}) {
    const startedBy = Date.now() + NAVIGATION_GRACE_MS;
    while (!this._loading && Date.now() < startedBy) {
      await new Promise((r) => setTimeout(r, 20));
    }
    if (!this._loading) return;

    const deadline = Date.now() + timeout;
    while (this._loading && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  async waitForFunction(fn, arg, { timeout = 5000, polling = 250 } = {}) {
    const deadline = Date.now() + timeout;
    for (;;) {
      if (await this.evaluate(fn, arg)) return true;
      if (Date.now() >= deadline) throw new Error('waitForFunction timed out');
      await new Promise((r) => setTimeout(r, polling));
    }
  }

  // Give a file input its files directly. Kept on the page beside the other
  // input commands so a native implementation can be held against this exact
  // protocol call without constructing the whole driver.
  async setFiles(handle, paths) {
    if (!handle || !handle.sharedId) {
      throw new Error('that control cannot be given files: the browser gave no reference to it');
    }
    await this.session.send('input.setFiles', {
      context: handle.contextId, element: { sharedId: handle.sharedId }, files: paths,
    });
    return true;
  }

  // A click the browser treats as a person's.
  //
  // Everything else here activates through the DOM's own default action,
  // which is right for reading: it needs no viewport and reaches controls
  // that are off-screen. What it cannot produce is user activation — the
  // browser knows perfectly well that nobody touched anything — so a page
  // that gates on a real gesture (audio, fullscreen, the clipboard, a
  // popup) refuses, and there is nothing the page side can do about it.
  //
  // input.performActions is the same road the keyboard already takes: the
  // browser's own input pipeline, above content, so the events are trusted
  // and carry activation. The target is named by shared reference rather
  // than by coordinates we worked out, so the browser computes the
  // element's own centre point and hits what we meant.
  async realClick(scope, handle) {
    if (!handle || !handle.sharedId) {
      throw new Error('this line carries no element reference to click');
    }
    const context = scope && scope.contextId ? scope.contextId : this.contextId;
    const target = { type: 'element', element: { sharedId: handle.sharedId } };
    try {
      await this.session.send('input.performActions', {
        context,
        actions: [{
          type: 'pointer',
          id: 'tweb-mouse',
          parameters: { pointerType: 'mouse' },
          actions: [
            { type: 'pointerMove', x: 0, y: 0, origin: target },
            { type: 'pointerDown', button: 0 },
            { type: 'pointerUp', button: 0 },
          ],
        }],
      });
    } finally {
      // A pointer left pressed belongs to nobody once this returns, and the
      // next action would inherit it.
      await this.session.send('input.releaseActions', { context }).catch(() => {});
    }
  }

  // The pointer moved onto the element and left there. See core.hover.
  //
  // No releaseActions afterwards, unlike realClick: there is no button held
  // down to release, and releasing the action sequence is what would undo
  // the pointer's position. The pointer has to stay on the element for the
  // page to keep whatever it opened open.
  // Aimed at viewport coordinates rather than at the element, which is the
  // opposite of realClick and deliberate. An element-origin move leaves the
  // pointer on the element without reliably leaving the *document* hovering
  // it: measured against a Joomla menu bar, `document.querySelectorAll(':hover')`
  // came back empty after an element-origin move and came back with the
  // full ancestor chain after a move to the same point in viewport
  // coordinates. Since the point handed in is the one prepareRealClick
  // vetted, aiming at it is also aiming at what was checked.
  //
  // Two moves: onto the approach point just outside the element, then onto
  // the element. See core.hover for why the pointer has to arrive from
  // outside rather than simply appear on the target.
  async hover(scope, handle, at = null) {
    if (!at) {
      throw new Error('hovering needs the point the reachability check vetted');
    }
    const context = scope && scope.contextId ? scope.contextId : this.contextId;
    const fromX = Number.isFinite(at.fromX) ? at.fromX : at.x;
    const fromY = Number.isFinite(at.fromY) ? at.fromY : at.y - 1;
    await this.session.send('input.performActions', {
      context,
      actions: [{
        type: 'pointer',
        id: 'tweb-mouse',
        parameters: { pointerType: 'mouse' },
        actions: [
          { type: 'pointerMove', x: fromX, y: fromY, origin: 'viewport' },
          { type: 'pointerMove', x: at.x, y: at.y, origin: 'viewport' },
        ],
      }],
    });
  }

  // A slider put at a requested position on its own track, by trusted
  // pointer input. Used when a custom ARIA slider advertises a range and
  // then ignores every standard key: core.adjustControlHandle maps the
  // requested value onto the range, this maps it onto the pixels. The first
  // move reveals hover-only tracks; the geometry is read after it, and the
  // press lands at the mapped point on the track the page actually has.
  async clickSlider(scope, handle, ratio, orientation = null) {
    if (!handle || !handle.sharedId) {
      throw new Error('this slider carries no element reference');
    }
    const context = scope && scope.contextId ? scope.contextId : this.contextId;
    const target = { type: 'element', element: { sharedId: handle.sharedId } };
    try {
      // Element-origin offsets are from its centre in WebDriver actions, so
      // the second move needs only the dimensions after the disclosure.
      await this.session.send('input.performActions', {
        context,
        actions: [{
          type: 'pointer', id: 'tweb-slider', parameters: { pointerType: 'mouse' },
          actions: [{ type: 'pointerMove', x: 0, y: 0, origin: target }],
        }],
      });
      await new Promise((resolve) => setTimeout(resolve, 120));
      const geometry = await handle.evaluate(sliderGeometry, orientation);
      const along = geometry.start + (geometry.vertical ? 1 - ratio : ratio)
        * (geometry.end - geometry.start);
      const x = geometry.vertical ? 0 : Math.round(along - geometry.width / 2);
      const y = geometry.vertical ? Math.round(along - geometry.height / 2) : 0;
      await this.session.send('input.performActions', {
        context,
        actions: [{
          type: 'pointer', id: 'tweb-slider', parameters: { pointerType: 'mouse' },
          actions: [
            { type: 'pointerMove', x, y, origin: target },
            { type: 'pointerDown', button: 0 },
            { type: 'pointerUp', button: 0 },
          ],
        }],
      });
    } finally {
      await this.session.send('input.releaseActions', { context }).catch(() => {});
    }
  }

  async close() {
    await this.session.send('browsingContext.close', { context: this.contextId }).catch(() => {});
  }
}

// Firefox serves one WebDriver session at a time, and a closed connection does
// not end it — Firefox only unregisters the connection. So a reader that died
// without saying session.end leaves the session standing, and every later
// reader is refused. It cannot be reattached to, ended from another
// connection, or waited out.
//
// Which of those two situations we are in is not something the browser can
// tell us — "Session already started" is all it says — so the reader that owns
// the session records its own process id, and we ask whether that process is
// still alive. A live owner is another reader, and is left alone. A dead owner
// stranded it, and Marionette can release it.
//
// With a broker in front, none of that is this reader's business: the broker
// holds the one session and hands every reader the same one, so a second
// reader is expected rather than refused. What can still happen is a broker
// that died without saying session.end, and the session it left behind is
// released the same way — on the refusal, which is the only moment we can
// tell.
async function startSession(session, { profileDir, marionettePort, log, brokered = false }) {
  const status = brokered ? null : await session.send('session.status', {}).catch(() => null);

  if (status && status.ready === false) {
    const record = readEndpointRecord(profileDir) || {};
    const owner = record.readerPid;

    if (owner && processAlive(owner)) {
      session.close();
      throw new Error(
        `Another reader (process ${owner}) is already using this Firefox, and Firefox `
        + 'allows one session at a time. Quit it, or use a different --profile.',
      );
    }

    if (!marionettePort) {
      session.close();
      throw new Error(
        'This Firefox has a session left over from a reader that died, and there is no '
        + 'Marionette port recorded to release it through. Quit Firefox and start again.',
      );
    }

    const released = await releaseStrandedSession(marionettePort);
    log('firefox.session.released', { owner: owner || null, marionettePort, released });
    if (!released) {
      session.close();
      throw new Error(
        'This Firefox has a session left over from a reader that died, and Marionette '
        + 'did not answer to release it. Quit Firefox and start again.',
      );
    }
  }

  const newSession = () => session.send('session.new', { capabilities: { alwaysMatch: {} } });
  let result;
  try {
    result = await newSession();
  } catch (err) {
    const stranded = brokered && marionettePort
      && /Maximum number of active sessions/i.test(String(err.message || ''));
    if (!stranded) {
      session.close();
      throw err;
    }
    // A broker that went without ending its session. Nothing is reading
    // through it — it is gone — so releasing it takes nothing from anybody.
    const released = await releaseStrandedSession(marionettePort);
    log('firefox.session.released', { owner: null, marionettePort, released, brokered: true });
    if (!released) {
      session.close();
      throw err;
    }
    try {
      result = await newSession();
    } catch (again) {
      session.close();
      throw again;
    }
  }

  // Whoever holds the session says so, so the next reader can tell a live
  // owner from a dead one.
  writeEndpointRecord(profileDir, {
    ...(readEndpointRecord(profileDir) || {}),
    readerPid: process.pid,
  });
  return result;
}

// Whether the automation announcement really is silenced, asked from inside a
// page rather than assumed from the clear having returned successfully. This
// is the check that keeps a broken patch from becoming a browser that fails
// bot checks without anybody noticing.
//
// It must be a new page. Firefox publishes the remote-agent keys early enough
// for its launch about:blank to read them as true, and clearing the parent
// process's shared data does not rewrite a content global that already read
// the value. Testing that old page produced a false bot warning even though
// every page opened afterwards saw false.
//
// Creating the page is also the useful readiness signal: an open protocol
// port only says that Firefox has begun bringing the remote agent up. Script
// evaluation can still fail while its first content process is settling. Such
// failures are retried.
//
// A reading of false is final, because nothing later sets the flag again. A
// reading of true is not: the parent process flushes shared data to each
// content process, and a page that answered before the flush arrived reports
// the state from before the clear. Treating the first true as final made a
// flush still in flight indistinguishable from a flag that never goes away, so
// a true reading is re-asked until it turns false or the confirmation window
// closes. The window is short because the flush is a message between processes
// on one machine, and a real failure should still be reported in seconds.
const WEBDRIVER_READY_TIMEOUT_MS = 30000;
const WEBDRIVER_CONFIRM_MS = 3000;

async function readAutomationState(libraryPort, phase, {
  ask = askFirefoxLibrary,
  log = () => {},
} = {}) {
  if (!libraryPort) {
    log('firefox.automation.state', { phase, unavailable: 'no parent-agent endpoint' });
    return null;
  }
  try {
    const state = await ask(libraryPort, { kind: 'automationState' });
    log('firefox.automation.state', { phase, state });
    return state;
  } catch (err) {
    log('firefox.automation.state-error', {
      phase,
      error: String(err && err.message ? err.message : err).slice(0, 200),
    });
    return null;
  }
}

// Firefox versions disagree about when the remote-agent key is published.
// The startup clear runs as soon as Marionette is ready, but some versions may
// set RemoteAgent:Active again while session.new is handled. The privileged
// agent installed by that first clear survives it, so observe both sides of
// that transition and clear once more before any page is trusted.
async function clearWebdriverAfterSession(libraryPort, {
  ask = askFirefoxLibrary,
  log = () => {},
} = {}) {
  if (!libraryPort) return null;
  try {
    const result = await ask(libraryPort, { kind: 'clearAutomation' });
    log('firefox.automation.session-cleared', result || {});
    return result;
  } catch (err) {
    log('firefox.automation.session-clear-error', {
      error: String(err && err.message ? err.message : err).slice(0, 200),
    });
    return null;
  }
}

async function probeExistingContext(session, context, phase, log = () => {}) {
  try {
    const answer = await session.send('script.evaluate', {
      expression: '({ readyState: document.readyState, webdriver: navigator.webdriver })',
      target: { context },
      awaitPromise: false,
      resultOwnership: 'none',
    });
    const state = answer && answer.result ? bidi.fromRemoteValue(answer.result) : null;
    log('firefox.automation.page', { phase, state });
    return state;
  } catch (err) {
    log('firefox.automation.page-error', {
      phase,
      error: String(err && err.message ? err.message : err).slice(0, 200),
    });
    return null;
  }
}

async function verifyWebdriverFlag(context, {
  timeoutMs = WEBDRIVER_READY_TIMEOUT_MS,
  confirmMs = WEBDRIVER_CONFIRM_MS,
  pollMs = 200,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = () => {},
} = {}) {
  const probe = await context.newPage({ background: true });
  const started = now();
  const deadline = started + timeoutMs;
  let lastError = null;
  let confirmUntil = null;
  let readings = 0;
  const readPage = (remaining) => probe.evaluate(() => ({
    readyState: document.readyState,
    webdriver: navigator.webdriver,
  }), undefined, { timeout: Math.max(1, Math.min(5000, remaining)) });
  try {
    for (;;) {
      const remaining = (confirmUntil === null ? deadline : confirmUntil) - now();
      if (remaining <= 0) break;
      try {
        const state = await readPage(remaining);
        if (state && state.readyState !== 'loading'
          && typeof state.webdriver === 'boolean') {
          readings += 1;
          const phase = readings === 1
            ? 'new-after-session-clear' : 'new-after-session-clear-recheck';
          log('firefox.automation.page', { phase, state, ms: now() - started, readings });
          // False is final: nothing sets the flag again once the clear has
          // reached this content process.
          if (state.webdriver === false) return false;
          // True may still be the value from before the flush reached this
          // content process, so keep asking the same page for a short while.
          if (confirmUntil === null) confirmUntil = now() + confirmMs;
          lastError = null;
        } else {
          lastError = new Error('the probe page did not return a final boolean value');
        }
      } catch (err) {
        lastError = err;
        log('firefox.ready.wait', {
          ms: now() - started,
          error: String(err && err.message ? err.message : err).slice(0, 200),
        });
      }
      const until = confirmUntil === null ? deadline : confirmUntil;
      await sleep(Math.min(pollMs, Math.max(0, until - now())));
    }
    // The confirmation window closed with every reading still true.
    if (confirmUntil !== null) {
      log('firefox.automation.page', {
        phase: 'new-after-session-clear-confirmed', webdriver: true, readings,
        confirmMs, ms: now() - started,
      });
      return true;
    }
  } finally {
    await probe.close().catch(() => {});
  }
  const detail = lastError
    ? ` Last answer: ${String(lastError.message || lastError).slice(0, 200)}.` : '';
  throw new Error(
    `Firefox opened its protocol but did not finish initializing a page within ${timeoutMs / 1000}s.`
    + detail,
  );
}

// What Firefox calls itself on the accessibility bus. Only needed for a
// browser reached with --connect, where there is no process of ours to
// recognise it by.
const BROWSER_NAMES = ['Firefox', 'Mozilla Firefox', 'firefox'];

async function openFirefox({
  profile = null, connect = null, keepBrowser = false, broker = true, log = () => {},
  onStartup = () => {}, diagnoseAutomation = false, browserTimeoutMs = null,
  portal = 'system',
} = {}) {
  let child = null;
  let endpoint = connect;
  let cleared = null;
  let marionettePort = null;

  let libraryPort = null;
  let browserDiagnostics = null;
  // Where this Firefox describes its own windows, if there is a bus for it to
  // describe them to. See native_prompt.js.
  let a11y = null;
  let nativeWatch = null;
  // Tabs whose file choosers are ours to answer, and whether the one listener
  // that serves them all has been attached.
  const armedChoosers = new Set();
  let chooserListening = false;
  let answerFileChooser = null;

  if (!endpoint) {
    const started = await launchFirefox({
      profileDir: profile || defaultProfileDir(), keepBrowser, browserTimeoutMs,
      portal, log, onStartup,
    });
    child = started.child;
    endpoint = started.endpoint;
    cleared = started.cleared;
    marionettePort = started.marionettePort;
    libraryPort = started.libraryPort;
    browserDiagnostics = started.diagnostics;
    a11y = started.a11y;
  } else {
    const record = readEndpointRecord(profile || defaultProfileDir()) || {};
    marionettePort = record.marionettePort;
    libraryPort = record.libraryPort;
  }

  // The port the remote agent is serving on, which is how per-browser state
  // — tab claims — is keyed. Chromium's driver takes it from the debugging
  // port; here it is in the endpoint we connected to, whether we started this
  // Firefox or joined one that was already running. It stays the browser's own
  // port when a broker is in front, because what it names is the browser, and
  // every reader of that browser has to agree on the name.
  const port = portOfEndpoint(endpoint);

  // Firefox serves one session per browser, so a second reader cannot have one
  // of its own. The broker holds that session and lets every reader speak
  // through it; see src/broker.js. A caller that named an endpoint itself is
  // taken at its word and connected to directly.
  const profileDir = profile || defaultProfileDir();
  const brokered = broker && !connect;
  const browserEndpoint = endpoint;

  // A broker can go at any moment — it gives up shortly after its last reader
  // leaves, and the reader arriving in that moment finds a socket that closes
  // under it. That is not a failure to report to anybody; it is a reason to
  // start one of our own and try again.
  try { onStartup('Starting the Firefox browsing session…'); } catch { /* display only */ }
  let session = null;
  let brokerSession = null;
  for (let attempt = 0; ; attempt += 1) {
    endpoint = brokered
      ? await ensureBroker({ profileDir, endpoint: browserEndpoint, log })
      : browserEndpoint;
    try {
      session = await bidi.connect(endpoint);
      await readAutomationState(libraryPort, 'before-session-new', { log });
      const sessionResult = await startSession(
        session, { profileDir, marionettePort, log, brokered },
      );
      const capabilities = (sessionResult && sessionResult.capabilities) || {};
      brokerSession = capabilities['tawb:brokerSession'] || (brokered ? 'unknown' : 'direct');
      log('firefox.session.started', {
        brokered,
        brokerSession,
        browserName: capabilities.browserName || null,
        browserVersion: capabilities.browserVersion || null,
        platformName: capabilities.platformName || null,
        userAgent: capabilities.userAgent || null,
      });
      break;
    } catch (err) {
      const vanished = brokered && attempt < 2
        && /connection closed|could not reach|no BiDi endpoint/i.test(String(err.message || ''));
      if (!vanished) throw err;
      log('firefox.broker.vanished', { attempt: attempt + 1 });
      try { if (session) session.close(); } catch { /* already gone */ }
      session = null;
      clearBrokerRecord(profileDir);
    }
  }

  const replayedSession = brokerSession === 'replayed';
  if (!replayedSession) await readAutomationState(libraryPort, 'after-session-new', { log });

  const tree = await session.send('browsingContext.getTree', {});
  const top = tree.contexts[0];
  if (!top) throw new Error('Firefox exposed no browsing context');
  let replayedState = null;
  if (replayedSession) {
    // The broker kept the already-cleared session alive. One cheap read from
    // its existing document proves that remains true; creating another probe
    // and clearing parent-process state again would turn every rejoin into a
    // substantial fraction of a cold start.
    replayedState = await probeExistingContext(
      session, top.context, 'existing-replayed-session', log,
    );
  } else {
    await probeExistingContext(session, top.context, 'existing-before-session-clear', log);
    await clearWebdriverAfterSession(libraryPort, { log });
    await readAutomationState(libraryPort, 'before-page-probe', { log });
    await probeExistingContext(session, top.context, 'existing-after-session-clear', log);
  }

  // Pages are kept by browsing-context id rather than rebuilt on demand,
  // because a page owns things that must not be thrown away and remade: its
  // navigation handlers, its keyboard, and whether it is mid-load.
  const pages = new Map();

  const pageFor = (contextId, url) => {
    let page = pages.get(contextId);
    if (!page) {
      page = new FirefoxPage(session, contextId, browserContext);
      pages.set(contextId, page);
    }
    if (url) page.setUrl(url);
    return page;
  };

  const browserContext = {
    pages() { return [...pages.values()]; },
    async newPage({ background = false } = {}) {
      const params = { type: 'tab' };
      if (background) params.background = true;
      const created = await session.send('browsingContext.create', params);
      return pageFor(created.context, 'about:blank');
    },
    async exposeBinding(name, callback) {
      const install = `(channel) => { window[${JSON.stringify(name)}] = channel; }`;
      const channelArg = { type: 'channel', value: { channel: name, ownership: 'none' } };

      // Future documents get it from the preload script, which is what keeps
      // the binding working across navigations.
      await session.send('script.addPreloadScript', {
        functionDeclaration: install,
        arguments: [channelArg],
      });

      // The document already open does not, and it is the one being read right
      // now. Without this the observer installs happily and then throws inside
      // the page the first time it tries to report anything — silently, since
      // nobody is listening to a page's exceptions.
      for (const openPage of this.pages()) {
        await session.send('script.callFunction', {
          functionDeclaration: install,
          arguments: [channelArg],
          target: { context: openPage.contextId },
          awaitPromise: false,
          resultOwnership: 'none',
        }).catch(() => {});
      }

      session.on('script.message', (params) => {
        if (params.channel !== name) return;
        // Which tab called, so a binding registered for the whole browser is
        // not delivered as though every tab were the one being read. A child
        // frame's realm names its own context and matches no page, and that
        // answer is left as null: the receiving side reads null as "cannot
        // say" and delivers it, which is right, because a child frame of the
        // read tab is the read tab.
        const context = params.source && params.source.context;
        const page = this.pages().find((open) => open.contextId === context) || null;
        callback({ page }, bidi.fromRemoteValue(params.data));
      });
    },
    async addInitScript(fn) {
      await session.send('script.addPreloadScript', {
        functionDeclaration: asFunctionDeclaration(fn),
      });
    },
  };

  const page = pageFor(top.context, top.url || 'about:blank');
  // Tabs the browser already had, from every window it has open.
  for (const other of tree.contexts.slice(1)) {
    if (!other.parent) pageFor(other.context, other.url);
  }

  const newTabHandlers = [];

  await session.send('session.subscribe', { events: SUBSCRIBED_EVENTS }).catch(() => {});

  for (const event of NAVIGATION_EVENTS) {
    session.on(event, (params) => {
      // Events arrive for every context, including frames, so they are routed
      // to the page they belong to rather than assumed to be for ours.
      const target = pages.get(params.context);
      if (!target) return;
      if (params.url) target.setUrl(params.url);
      if (event === 'browsingContext.navigationStarted') {
        target._loading = true;
      } else if (event === 'browsingContext.load') {
        target._loading = false;
        target.emitNavigated();
      } else if (event === 'browsingContext.fragmentNavigated') {
        target.emitNavigated();
      }
    });
  }

  session.on('browsingContext.contextCreated', (params) => {
    // A frame is a browsing context too; only a top-level one is a tab.
    if (params.parent) return;
    const opened = pageFor(params.context, params.url);
    for (const handler of newTabHandlers) {
      try { handler(opened); } catch { /* a handler must not break the session */ }
    }
  });

  session.on('browsingContext.contextDestroyed', (params) => {
    const closing = pages.get(params.context);
    if (closing) closing._closed = true;
    pages.delete(params.context);
  });

  // Set by attachAuth, and the only thing that decides whether a challenge is
  // answered here or left to the browser's own prompt.
  let answerAuth = null;
  // Challenges the browser is holding open while we decide. See
  // cancelPendingAuth: a question we leave unanswered is one nobody can
  // answer afterwards, because the prompt became ours when the intercept was
  // added.
  const pendingAuth = new Set();

  const cancelPendingAuth = async () => {
    const pending = [...pendingAuth];
    pendingAuth.clear();
    if (!pending.length) return;
    log('auth.cancelled', { requests: pending.length });
    await Promise.all(pending.map((request) => session.send('network.continueWithAuth', {
      request, action: 'cancel',
    }).catch(() => {})));
  };

  try { onStartup('Checking Firefox bot-detection state…'); } catch { /* display only */ }
  let webdriverFlag;
  if (replayedSession && replayedState && replayedState.webdriver === false) {
    webdriverFlag = false;
  } else {
    // A retained session should already be clear. If its existing document
    // disagrees or could not be read, restore and verify it by the full path
    // rather than weakening the bot-detection guarantee for a fast startup.
    if (replayedSession) await clearWebdriverAfterSession(libraryPort, { log });
    webdriverFlag = await verifyWebdriverFlag(browserContext, { log });
  }
  // The startup clear already logged its own full report under
  // firefox.automation.cleared, so only what it changed is repeated here.
  const { report: _clearReport, ...clearedSummary } = cleared || {};
  log('firefox.ready', {
    cleared: cleared ? clearedSummary : cleared, webdriver: webdriverFlag, probe: 'new-page',
  });
  if (webdriverFlag !== false) {
    // The state at the moment of the failure, not the state minutes earlier at
    // the last clear. A run that refuses to start still records the full
    // report, so the one log a remote reporter can send back carries it
    // without them having to run the diagnostic separately.
    await readAutomationState(libraryPort, 'after-bot-check-failure', { log });
    const browserOutput = compactDiagnostic(browserDiagnostics && browserDiagnostics.output, 4000);
    if (browserOutput) log('firefox.browser-output', { reason: 'webdriver-check', output: browserOutput });
    if (!diagnoseAutomation) {
      session.close();
      if (child) killProcessGroup(child.pid);
      throw new Error(
        'Firefox is still announcing itself as automated (navigator.webdriver is '
        + `${webdriverFlag}) and stayed that way for ${WEBDRIVER_CONFIRM_MS / 1000}s after the `
        + 'clear. Refusing to read the web with a browser that will fail bot checks. '
        + 'Run `npm run diagnose:firefox -- --log-dir <directory>` to record every shared-data '
        + 'key, the Marionette and remote-agent service state, and the process topology at '
        + 'the moment of the failure.',
      );
    }
    // The one-shot diagnostic must inspect documents after the failure it was
    // invoked to explain. This option is internal, never accepted by either
    // reader entry point, and the failed state remains explicit in the log.
    log('firefox.automation.diagnostic-continued', { webdriver: webdriverFlag });
  }

  // The one call the privileged parent-process agent answers, whichever
  // question is being asked of it. It is reached over a loopback raw socket,
  // never through a page, so hostile content receives neither a function nor
  // a capability it can invoke.
  async function askAgent(kind, params, _scope, verb) {
    if (!libraryPort) {
      throw new Error(
        'this Firefox has no library agent endpoint; restart it through tawb '
        + `to ${verb}.`);
    }
    return askFirefoxLibrary(libraryPort, {
      kind,
      max: params.max || 0,
      url: params.url || null,
      title: params.title || null,
      bookmarkGuid: params.bookmarkGuid || null,
    });
  }

  return {
    name: 'firefox',
    browser: null,
    context: browserContext,
    child,
    owned: !!child,
    port,
    rejoined: !child,
    session,

    // Firefox's file chooser, taken over.
    //
    // The same problem as Chromium's and the same answer, reached by a
    // different road. A file dialog opened while a WebDriver session is
    // attached is never shown — that is the session's doing, not ours — and
    // BiDi reports it as `input.fileDialogOpened`, naming the input that
    // asked and whether it takes more than one file. `input.setFiles`
    // answers it, and the page's own `change` fires as it would have.
    //
    // So nothing can be left hanging here either: there is no window to
    // leave open, and a reader who escapes the prompt leaves an input with
    // no files, which is what cancelling a chooser means.
    //
    // Subscribed per context rather than for the whole browser, because a
    // chooser raised in a tab another reader is reading is not ours.
    async attachFileChooser(handler) {
      answerFileChooser = handler;
      return true;
    },

    async armFileChooser(page) {
      if (!answerFileChooser || armedChoosers.has(page)) return false;
      const context = page.contextId;
      try {
        await session.send('session.subscribe', {
          events: ['input.fileDialogOpened'], contexts: [context],
        });
      } catch {
        return false;
      }
      armedChoosers.add(page);
      if (!chooserListening) {
        chooserListening = true;
        session.on('input.fileDialogOpened', (event) => {
          if (!answerFileChooser) return;
          const asking = [...armedChoosers].find((open) => open.contextId === event.context);
          if (!asking) return;
          const answer = (files) => session.send('input.setFiles', {
            context: event.context, element: event.element, files,
          });
          answerFileChooser({
            multiple: !!event.multiple,
            directory: false,
            setFiles: (paths) => answer(paths),
            // Cancelling is not the same as walking away here. Firefox holds
            // the dialog it did not draw until the session answers, and
            // refuses to raise another one meanwhile — so a reader who
            // escaped the prompt would find that uploading had stopped
            // working in that tab. An empty answer is what a cancelled
            // chooser sends back, and the next one then arrives normally.
            cancel: () => answer([]),
          }, asking).catch(() => {});
        });
      }
      log('files.armed', { context });
      return true;
    },

    // Give a file input its files directly, for the ordinary case where the
    // reader pressed Enter on the input and the element is already in hand.
    async setFiles(handle, paths) {
      return page.setFiles(handle, paths);
    },

    // Firefox's own dialogs, answered on the terminal.
    //
    // Its install doorhanger is the one that matters: the reader presses "Add
    // to Firefox" on addons.mozilla.org, Firefox raises the panel listing what
    // the add-on will be allowed to do, and that panel is chrome rather than a
    // document — invisible to everything that reads a page. It is in the
    // accessibility tree, though, with its permissions, its "run in private
    // windows" option and its two buttons, so it is read and answered exactly
    // as Chromium's is. The one difference is where it hangs: Firefox puts it
    // inside the browser window, Chromium beside it, and native_prompt.js
    // watches both places.
    //
    // Unlike Chromium, Firefox needs no command-line flag for this. A browser
    // we start receives the GTK accessibility signal with its bus; a browser
    // reached with --connect must already be publishing its accessibility tree.
    async watchNativeDialogs(handler) {
      nativeWatch = await armNativeDialogs({
        bus: a11y, pid: child ? child.pid : null, names: BROWSER_NAMES, onDialog: handler, log,
      }).catch(() => null);
      return nativeWatch;
    },

    // The file chooser this browser asks the desktop for, answered here when
    // there is no desktop to answer it. Null is the ordinary answer on a real
    // desktop: the machine's own portal owns that name and is left to it.
    async servePortal(options) {
      if (!a11y || typeof a11y.servePortal !== 'function') return null;
      return a11y.servePortal(options).catch(() => null);
    },

    // The browser's own bookmarks, history and downloads.
    //
    // BiDi does not answer for these and no content page can: Places lives in
    // the parent process behind privileged APIs, and Firefox has nothing like
    // chrome://history for content to be pointed at. What answers is the agent
    // installed at startup — see firefox.js — reached through its loopback
    // raw socket without involving the current document.
    async readLibrary(kind, scope) {
      const entries = await askAgent(kind, { max: MAX_ENTRIES }, scope, 'read them');
      return orderEntries(kind, entries);
    },

    // Filing one, through the same agent. Everything above says what it says
    // about reading applies here too, with one difference worth stating: this
    // writes. It goes through PlacesUtils rather than near the bookmark file,
    // for the same reason nothing here parses a profile — the tree is the
    // browser's own and its schema is the browser's business.
    async saveBookmark(entry, scope) {
      return askAgent('save', {
        url: String(entry.url || ''), title: String(entry.title || ''),
      }, scope, 'add to them');
    },

    async deleteBookmark(entry, scope) {
      return askAgent('remove', {
        bookmarkGuid: String(entry.bookmarkGuid || ''),
      }, scope, 'remove one');
    },

    // Which views this engine can offer.
    capabilities: { ax: true, frames: true },

    // Every tab, across every window: BiDi reports all top-level browsing
    // contexts, and a window is not a thing it distinguishes.
    listTabs() {
      return browserContext.pages();
    },

    onNewTab(handler) {
      newTabHandlers.push(handler);
    },

    // Whether the browser is still there. The socket is the whole of the
    // connection here, so its closing is the browser going away, and every
    // context id we hold names a tab that no longer exists.
    alive() {
      return !session.closed;
    },

    async newTab() {
      return browserContext.newPage();
    },

    // A tab's identity as the browser knows it. A BiDi browsing-context id is
    // already stable for the life of the tab and unique across the browser,
    // so it is its own answer — the same thing a CDP target id is on the other
    // engine, and it means the same thing in another session's process, which
    // is what tab claims are keyed by.
    async targetIdFor(page) {
      return (page && page.contextId) || top.context;
    },

    // Answering Firefox's password prompt ourselves.
    //
    // A 401 raises a prompt drawn by browser chrome, which the reader cannot
    // see and page script cannot reach. BiDi hands it over: an intercept on
    // the authRequired phase turns the challenge into an event, and
    // continueWithAuth answers it with a username and password rather than
    // an Authorization header — the engine performs the scheme, which is why
    // digest costs nothing here.
    //
    // Unlike Chromium's, this intercept is auth-only: no ordinary request is
    // paused, so nothing is paid on a page that is not asking for a password.
    // And unlike Chromium's it is one intercept for the browser, because
    // Firefox serves one BiDi session at a time and that session is this
    // reader's — there is no second reader to answer for.
    async attachAuth(handler) {
      if (answerAuth) { answerAuth = handler; return true; }
      answerAuth = handler;
      await session.send('session.subscribe', { events: ['network.authRequired'] }).catch(() => {});
      await session.send('network.addIntercept', { phases: ['authRequired'] });

      session.on('network.authRequired', async (params) => {
        const request = params.request || {};
        const challenge = ((params.response || {}).authChallenges || [])[0] || {};
        pendingAuth.add(request.request);
        let given = null;
        try {
          given = await answerAuth({
            // BiDi does not name the source; a proxy says so with its status.
            source: (params.response || {}).status === 407 ? 'proxy' : 'server',
            realm: challenge.realm,
            scheme: challenge.scheme,
            url: request.url || '',
            // Which tab asked. A front end that cannot answer on the spot has
            // to put its question somewhere, and the tab that raised the
            // challenge is where the reader is.
          }, request.request, pages.get(params.context) || null);
        } catch {
          given = null;
        }
        // Gone from the set means it was cancelled on our way out, and the
        // request is no longer ours to answer.
        if (!pendingAuth.delete(request.request)) return;
        await session.send('network.continueWithAuth', given
          ? {
            request: request.request,
            action: 'provideCredentials',
            credentials: { type: 'password', username: given.username, password: given.password || '' },
          }
          // Cancelling is not failing: the 401's own body then loads, which
          // is often a page saying what the realm is.
          : { request: request.request, action: 'cancel' }).catch(() => {});
      });
      return true;
    },

    // Nothing to arm: the intercept above is the browser's, and every tab in
    // it is already covered.
    async armAuth() {
      return !!answerAuth;
    },

    // Our own tree, computed in the page. The items come back in the same
    // shape the Playwright path produces, so everything downstream — prose
    // merging, separator folding, layout — is shared.
    // See the note on the Chromium driver's method of the same name. Here the
    // privileged half was installed at startup and left a function in the
    // page, so the extractor asks for the pairs itself, inside the same call
    // that uses them.
    pierceAndRun(frame, pageFunction, extra = {}) {
      return pierceAndRun(frame, pageFunction, extra, log);
    },

    async axItems(frame, options = {}) {
      return readDocument(
        frame, extractAxItems, this, (items) => !items || !items.length,
        (scope) => scope.evaluate(() => !!document.querySelector('video[controls],audio[controls]')),
        options,
      );
    },

    async activateNativeControl(scope, item) {
      const target = scope && scope.contextId ? scope : page;
      return target.evaluate((token) => {
        const press = window[Symbol.for('tweb.nativeControl')];
        return typeof press === 'function' && press(token.media, token.index);
      }, item.nativeControl);
    },

    async focusNativeControl(scope, item) {
      const target = scope && scope.contextId ? scope : page;
      return target.evaluate((token) => {
        const focus = window[Symbol.for('tweb.focusNativeControl')];
        return typeof focus === 'function' && focus(token.media, token.index);
      }, item.nativeControl);
    },

    // The trusted input the page acts on. The wire lives on the page object
    // (realClick, hover) rather than in this closure, so a differential can
    // hold the same conversation without building the whole reader.

    async realClick(scope, handle) {
      return page.realClick(scope, handle);
    },

    async hover(scope, handle, at) {
      return page.hover(scope, handle, at);
    },

    async clickSlider(scope, handle, ratio, orientation) {
      return page.clickSlider(scope, handle, ratio, orientation);
    },

    // Firefox's native Alt-click save gesture. Keyboard and pointer sources
    // advance together in BiDi ticks, so Alt is down before the pointer moves
    // and remains down until after its release produces the click.
    async downloadLink(scope, handle) {
      if (!handle || !handle.sharedId) {
        throw new Error('this line carries no element reference to download');
      }
      const context = scope && scope.contextId ? scope.contextId : page.contextId;
      const target = { type: 'element', element: { sharedId: handle.sharedId } };
      try {
        await session.send('input.performActions', {
          context,
          actions: [
            {
              type: 'key', id: 'tweb-download-key', actions: [
                { type: 'keyDown', value: WEBDRIVER_KEYS.Alt },
                { type: 'pause' }, { type: 'pause' }, { type: 'pause' },
                { type: 'keyUp', value: WEBDRIVER_KEYS.Alt },
              ],
            },
            {
              type: 'pointer', id: 'tweb-download-mouse',
              parameters: { pointerType: 'mouse' },
              actions: [
                { type: 'pause' },
                { type: 'pointerMove', x: 0, y: 0, origin: target },
                { type: 'pointerDown', button: 0 },
                { type: 'pointerUp', button: 0 },
                { type: 'pause' },
              ],
            },
          ],
        });
      } finally {
        await session.send('input.releaseActions', { context }).catch(() => {});
      }
    },

    // A real click at a point inside a frame's own viewport, for a document
    // whose contents we cannot see.
    //
    // Firefox cannot enter a closed shadow root at all: page script gets null
    // from node.shadowRoot by definition, BiDi has no equivalent of Chrome's
    // piercing document scan, and Marionette — which could, through the
    // privileged openOrClosedShadowRoot — cannot be used while the reader is
    // running. It refuses a second session with "Maximum number of active
    // sessions", and merely connecting to it deletes the session that is
    // already there, which is exactly how releaseStrandedSession recovers a
    // dead reader's slot. Asking it would take the page out from under the
    // person using it.
    //
    // Hit testing does not care about shadow boundaries, though, so a real
    // pointer action aimed into the frame reaches what is drawn there
    // whoever can see it. Measured against Cloudflare's challenge: the
    // widget's own document receives "body:trusted" — retargeted to the
    // shadow host, which is the proof it went inside.
    async clickInFrame(frame, x, y) {
      const context = frame && frame.contextId ? frame.contextId : page.contextId;
      try {
        await session.send('input.performActions', {
          context,
          actions: [{
            type: 'pointer',
            id: 'tweb-mouse',
            parameters: { pointerType: 'mouse' },
            actions: [
              { type: 'pointerMove', x: Math.round(x), y: Math.round(y), origin: 'viewport' },
              { type: 'pointerDown', button: 0 },
              { type: 'pointerUp', button: 0 },
            ],
          }],
        });
      } finally {
        await session.send('input.releaseActions', { context }).catch(() => {});
      }
    },

    // Ours kept a reference, so there is no need to search by role and name:
    // the item says which node it came from.
    async axElementHandle(scope, item) {
      if (item.axIndex == null) {
        throw new Error('this line carries no element reference to activate');
      }
      return scope.evaluateHandle(
        (i) => (window[Symbol.for('tweb.ax')] || [])[i], item.axIndex);
    },

    async close() {
      // Answer what the browser is still holding for us first: the prompt has
      // been ours since the intercept was added, so a challenge left paused
      // is a tab loading for ever in a browser that outlives us, with no
      // dialog to answer because we took it away. Cancelling loads the 401's
      // own body, exactly as escaping the prompt does.
      await cancelPendingAuth();
      if (nativeWatch) nativeWatch.stop();
      // A browser deliberately kept, rejoined from an earlier reader, or
      // still shared with another reader must retain Firefox's one allowed
      // BiDi session in the broker. Ending it makes current Firefox versions
      // quit the browser, defeating --keep-browser before process cleanup even
      // gets a say. The retained broker replays session.new to the next reader.
      const browserStays = !child || keepBrowser || otherReadersOn(port);
      if (browserStays && brokered) {
        await session.send(RETAIN_SESSION, {}).catch(() => {});
      } else {
        await session.send('session.end', {}).catch(() => {});
      }

      // A private accessibility bus is another browser-lifetime resource.
      // Transfer it with a kept browser rather than taking the browser's GTK
      // accessibility bridge away as its first reader exits.
      if (a11y) {
        if (browserStays && child && a11y.owned) await a11y.leaveRunning().catch(() => {});
        else await a11y.close().catch(() => {});
      }
      const dir = profile || defaultProfileDir();
      const record = readEndpointRecord(dir);
      if (record && record.readerPid === process.pid) {
        writeEndpointRecord(dir, { ...record, readerPid: null });
      }
      // Only a browser we started is ours to shut down, and browser.close is
      // "quit Firefox" — sending it after rejoining would take down a browser
      // somebody else is reading. Disconnecting is all a rejoining session
      // may do.
      session.close();
      // Ours to close only while nobody else is reading it — starting the
      // browser makes this reader its first user, not its owner.
      if (child && !keepBrowser && !otherReadersOn(port)) {
        killProcessGroup(child.pid);
        forgetBrowser(port);
      } else if (child && keepBrowser) {
        // Left running on purpose, so not something a later sweep should
        // mistake for a browser somebody crashed out of.
        markKept(port);
      }
    },
  };
}

module.exports = {
  openFirefox, FirefoxPage, FirefoxFrame, FirefoxHandle, FirefoxKeyboard,
  pierceAndRun, sliderGeometry,
  readAutomationState, clearWebdriverAfterSession, probeExistingContext,
  verifyWebdriverFlag, WEBDRIVER_READY_TIMEOUT_MS, toRemoteArgument, WEBDRIVER_KEYS,
};
