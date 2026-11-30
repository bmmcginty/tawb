#!/usr/bin/env node
'use strict';

const {
  FIELD_ROLES, LINK_ROLES, BUTTON_ROLES, FOCUSABLE_ROLES, renderLine,
} = require('./aria');
const { itemAtOffset } = require('./blocks');
const {
  Core, ALL_SOURCES, SOURCE_LABELS, DOM_SOURCES,
  findBlockWithText, sameDocumentFragment,
  ActionTimeout, withTimeout, ACTION_TIMEOUT_MS,
} = require('./core');
const { displaySettings, rowDetail } = require('./display');
const { armFrame, refreshDue, pulse, TICK_MS } = require('./live');
const { isGoneFrameError } = require('./frames');
const {
  log, timed, count, flushCounters, enableLog, disableLog, getLogPath, flushLog,
} = require('./log');
const { layoutLines } = require('./layout');
const { LAYOUT_LABELS } = require('./layout_order');
const {
  clipField, renderLynxRow, lynxBlocks, lynxFocusable,
} = require('./lynx_display');
const { openDriver } = require('./driver');
const { claimedTargets, releaseTab } = require('./session');
const { capturePlace, restorePlace } = require('./place');
const { Keymap } = require('./keys');
const {
  contextNavigationAction, lynxHidesCursor, needsLayoutMetadata,
} = require('./interfaces');
const { writeLynxSettings } = require('./lynx_settings');
const { lynxKeymapFor, lynxPreferences } = require('./lynx_state');
const optionsScreen = require('./lynx_options_screen');
const printScreen = require('./lynx_print_screen');
const { noteVisitedLink, notePageVisit } = require('./lynx_session');
const { parseLynxNumberExpression, relativeLinkNumber } = require('./lynx_number');
const {
  helpRows, documentInfoRows, visitedRows, sessionRows,
  linkListRows, describeItem, traceRows,
} = require('./lynx_pages');
const { createLynxActions } = require('./lynx_actions');
const { KeyReader, EOF } = require('./input');
const { runKeyWizard } = require('./key_wizard');
const { ScreenStack } = require('./screen_stack');
const { editAction, applyBufferEdit, sendFieldEdit } = require('./edit');
const { Credentials, describeChallenge, splitCredentials } = require('./auth');
const { entryLine, shortAddress, KIND_LABELS } = require('./library');
const {
  EXPLICIT, CLEAR_FILTER,
  createListState, entriesOf, selectedIndex, select, setFilter, move: moveList, cursorLocation, listMovement, listAction,
  beginFilter, filterKey, filterHint, printable: filterCharacter,
} = require('./list_screen');
const { resolveAddress, DEFAULT_SEARCH } = require('./address');
const {
  filteredBlocks, runHtmlPipe, serializeLiveHtml,
} = require('./html_pipe');
const { readSettings } = require('./settings');
const {
  BROWSER_OPTIONS, EDB_OPTIONS, HELP_OPTION, frontEndName, parseCommandLine,
  resolveBrowserOptions, resolveEdbOptions,
} = require('./options');
const { startupStatus } = require('./startup');
const { dumpAx, resolveDumpTarget } = require('./dump');
const { presentText, presentOffset } = require('./unicode_text');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// --connect <port|host:port|url> attaches to a browser that is already
// running with --remote-debugging-port, rather than launching one.
// --browser <name> chooses which engine to drive.
// --search <template> is where words typed in the address bar go looking. A
// browser asks its own settings for that; neither protocol will tell us what
// the reader chose there, so it is said here instead — or in TAWB_SEARCH,
// since it is a preference rather than something to retype every launch.
// --no-link-address starts with the status row quiet about where the link
// under the cursor goes. `u` turns it back on for the rest of the session.
// --short-links says a link that stays on this site as its path alone. Off by
// default, because a graphical browser's status bar shows the whole address
// and this is meant to read like one.
// --escape-unicode represents non-ASCII page text with ASCII-only Unicode
// escapes, for Speakup review on a physical Linux console.
// --browser-timeout <seconds> is how long to wait for a browser to open its
// port. It defaults to TAWB_BROWSER_TIMEOUT, which is the value a container or
// a slow machine sets once; the flag is for overriding it for one run.
// --portal <tawb|system> chooses where a file chooser comes from. Both browsers
// ask a desktop portal rather than drawing one, and on a desktop that is the
// machine's own. `tawb` answers it here instead, on the terminal — which needs
// a session bus this program owns, because the machine's portal owns that bus
// name, so asking for it puts the browser on a private bus and gives up the
// desktop portal's other services with it.
// The alternate screen is the default because it hands the terminal back,
// scrollback and all, exactly as it was when the session ends — which is what
// a parent full-screen program or a mailcap viewer wants. --no-alt-screen
// keeps the session on the ordinary screen instead.
// --close-initial-tab-on-exit closes the tab this session opened when it
// quits, so a page read from a file the parent is about to delete does not
// outlive it. Off by default; an adopted tab is never touched, and with
// --keep-browser a last remaining tab is navigated to about:blank rather than
// closed, since closing it would take the browser down.
// Options in the settings file are read first, so an explicit command-line
// option can replace them. --no-keep-browser provides that escape hatch for
// the otherwise one-way --keep-browser switch.
// The option table the standard parser is given. A boolean whose negative
// spelling is meaningful (--no-keep-browser) is declared once: allowNegative
// turns the --no- form into the same key with the value false. Keeping every
// option here, rather than in a hand-written loop, is also what makes an
// unknown option an error rather than something silently ignored -- which is
// what keeps a Lynx option from being set on the command line. See interfaces.js:
// the Lynx preferences live in their own file and are changed on the options
// screen, not here.
const OPTION_SPEC = {
  ...BROWSER_OPTIONS,
  ...EDB_OPTIONS,
  ...HELP_OPTION,
  keyboard: { type: 'boolean' },
  dump: { type: 'boolean' },
  'front-end': { type: 'string' },
  'lynx-executable': { type: 'string' },
  'lynx-config': { type: 'string' },
  'lynx-reimport': { type: 'boolean' },
  search: { type: 'string' },
  'link-address': { type: 'boolean' },
  'short-links': { type: 'boolean' },
  context: { type: 'string' },
  annotations: { type: 'string' },
  notes: { type: 'string' },
  'escape-unicode': { type: 'boolean' },
  unicode: { type: 'string' },
  'alt-screen': { type: 'boolean' },
  'close-initial-tab-on-exit': { type: 'boolean' },
  'reader-command': { type: 'string' },
};

const UNICODE_MODES = new Set(['ascii', 'full']);

function unicodeMode(value) {
  const name = String(value || 'ascii').toLowerCase();
  if (!UNICODE_MODES.has(name)) {
    throw new Error(`Unknown unicode mode ${value}; use ascii or full`);
  }
  return name;
}

function parseArgs(argv, env = process.env) {
  const { values, url } = parseCommandLine(argv, { options: OPTION_SPEC, env });

  // A boolean is read with ?? rather than ||: --no-alt-screen is false, and
  // falling through to the default on that would turn the opt-out off.
  return {
    ...resolveBrowserOptions(values, env),
    ...resolveEdbOptions(values),
    url,
    keyboard: values.keyboard ?? false,
    dump: values.dump ?? false,
    frontEnd: frontEndName(values['front-end'] || env.TAWB_FRONT_END || 'default'),
    lynxExecutable: values['lynx-executable'] || env.TAWB_LYNX || 'lynx',
    lynxConfig: values['lynx-config'] || null,
    lynxReimport: values['lynx-reimport'] ?? false,
    search: values.search || env.TAWB_SEARCH || DEFAULT_SEARCH,
    linkAddress: values['link-address'] ?? true,
    shortLinks: values['short-links'] ?? false,
    display: displaySettings({
      context: values.context,
      annotations: values.annotations,
      notes: values.notes,
    }),
    escapeUnicode: values['escape-unicode'] ?? false,
    unicodeMode: unicodeMode(values.unicode || 'ascii'),
    altScreen: values['alt-screen'] ?? true,
    closeInitialTabOnExit: values['close-initial-tab-on-exit'] ?? false,
    readerCommand: values['reader-command'] || env.TAWB_READER_COMMAND || null,
    help: values.help ?? false,
  };
}

// npm runs package scripts from the package directory, but preserves the
// directory where the person invoked it as INIT_CWD. Restore that directory
// before opening the browser so relative upload paths and the browser process
// belong to where TAWB was launched, not where its source happens to live.
function restoreInvocationDirectory(env = process.env, chdir = process.chdir) {
  const invokedFrom = env.INIT_CWD;
  if (!invokedFrom || !path.isAbsolute(invokedFrom)) return false;
  try {
    chdir(invokedFrom);
    return true;
  } catch {
    return false;
  }
}

const ARGS = parseArgs([...readSettings(), ...process.argv.slice(2)]);

// The keymap for a run. The ordinary front end needs no file work; the Lynx
// front end delegates to lynx_state.js, which owns the import-once policy.
function keymapForOptions(options, deps = {}) {
  if (options.frontEnd !== 'lynx') return new Keymap({ profile: options.frontEnd });
  return lynxKeymapFor(options, deps);
}
// What is typed on the command line is read the same way as what is typed in
// the address bar: `tawb wikipedia.org` is an address, `tawb -- braille dots`
// is not one, and neither should have to carry a scheme to work.
const START_URL = ARGS.url
  ? (resolveAddress(ARGS.url, { search: ARGS.search }).url || ARGS.url)
  : 'https://www.google.com';

// Set by the entry point so the shutdown path can reach the browser from a
// signal handler, which has no other way to get at it.
let setCurrentDriver = () => {};

// The tab this session opened, with the context it lives in, so a signal
// handler can close it the same way the ordinary quit path does. Null for an
// adopted tab, which is not ours to close, and before one has been opened.
let currentSessionTab = null;

function setCurrentSessionTab(page, context) {
  currentSessionTab = page ? { page, context } : null;
}

const ESC = '\x1b';
const FALLBACK_KEYMAP = new Keymap({ terminfo: {}, load: false });

// Every Lynx decision the terminal loop makes goes through here, so the loop
// itself no longer names the interface. The host is the handful of operations
// those decisions need from the loop.
const LYNX_ACTIONS = createLynxActions({
  fallbackKeymap: FALLBACK_KEYMAP,
  keyIs,
  setStatus,
  currentItem: (state) => {
    const block = currentBlock(state);
    return block && block.item;
  },
  isField: (role) => FIELD_ROLES.has(role),
  beginTyping,
  openLinkNumberPrompt,
  openHelp,
  describeCurrent,
  openMainMenu,
  openOptions,
  openTraceLog,
  toggleTrace,
});

// What Lynx means by a link when it says a movement stops only on links: the
// things that are activated rather than typed into. A button is one of them.
function matchesActivatable(item) {
  return LINK_ROLES.has(item.role) || BUTTON_ROLES.has(item.role);
}

// Quick navigation follows the JAWS vocabulary: h headings, f form fields,
// b buttons, n non-link text, p paragraphs. Uppercase goes backwards except
// for links, whose L is the live-update switch. JAWS puts links on k, which is
// taken by line movement here, so forward links are on l and backward starts
// unbound in the configurable registry.
const QUICK_ACTIONS = {
  'next-heading': { label: 'heading', direction: 1, match: (item) => item.role === 'heading' },
  'previous-heading': { label: 'heading', direction: -1, match: (item) => item.role === 'heading' },
  'next-link': { label: 'link', direction: 1, match: (item) => LINK_ROLES.has(item.role) },
  'previous-link': { label: 'link', direction: -1, match: (item) => LINK_ROLES.has(item.role) },
  'next-field': { label: 'form field', direction: 1, match: (item) => FIELD_ROLES.has(item.role) },
  'previous-field': { label: 'form field', direction: -1, match: (item) => FIELD_ROLES.has(item.role) },
  'next-button': { label: 'button', direction: 1, match: (item) => BUTTON_ROLES.has(item.role) },
  'previous-button': { label: 'button', direction: -1, match: (item) => BUTTON_ROLES.has(item.role) },
  'next-text': { label: 'non-link text', direction: 1, match: (item) => item.role === 'text' },
  'previous-text': { label: 'non-link text', direction: -1, match: (item) => item.role === 'text' },
  // Tab and Shift+Tab: the three sets above at once, in document order, which
  // is what Tab does in a graphical browser. Lynx splits the same ground more
  // finely, and the four actions below are its own: NEXT_LINK/PREV_LINK walk
  // the links and fields on the row the reader is standing on before moving to
  // another row, DOWN_LINK/UP_LINK move a row at a time, and
  // FASTFORW_LINK/FASTBACKW_LINK stop only on things that are activated rather
  // than typed into. `sameLine` is which of the two readings to use; the
  // current row holds several items only where a paragraph or a table row was
  // reflowed, which is Lynx's own presentation.
  'next-focusable': {
    label: 'control', direction: 1, sameLine: true, match: (item) => FOCUSABLE_ROLES.has(item.role),
  },
  'previous-focusable': {
    label: 'control', direction: -1, sameLine: true, match: (item) => FOCUSABLE_ROLES.has(item.role),
  },
  'fast-forward-link': {
    label: 'link', direction: 1, sameLine: true, match: matchesActivatable,
  },
  'fast-backward-link': {
    label: 'link', direction: -1, sameLine: true, match: matchesActivatable,
  },
  'down-link': {
    label: 'link below', direction: 1, sameLine: false, match: (item) => FOCUSABLE_ROLES.has(item.role),
  },
  'up-link': {
    label: 'link above', direction: -1, sameLine: false, match: (item) => FOCUSABLE_ROLES.has(item.role),
  },
};

const HEADER_ROWS = 4;   // title line, address line, hint line, blank line
const FOOTER_ROWS = 2;   // blank + status line
const TITLE_ROW = 1;
const ADDRESS_ROW = 2;
const HINT_ROW = 3;

// No selection marker: the terminal cursor already marks the focused line,
// and a screen reader / braille display tracks it there. A printed marker
// would only add a column of noise to every line and shift the text.
const GUTTER = 0;

function termSize() {
  return {
    rows: process.stdout.rows || 24,
    cols: process.stdout.columns || 80,
  };
}

function viewportHeight() {
  return Math.max(1, termSize().rows - HEADER_ROWS - FOOTER_ROWS);
}

function contentWidth() {
  return Math.max(20, termSize().cols - GUTTER - 1);
}

let terminalOwned = false;
// Whether this session is drawing on the terminal's alternate screen. It is
// entered once and left once; see enterAlternateScreen() and --no-alt-screen.
let alternateScreen = false;

function setupRawInput() {
  const stdin = process.stdin;
  if (stdin.isTTY) stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding('utf8');
  terminalOwned = true;
}

function keyIs(chunk, name, state) {
  return (state.keys || FALLBACK_KEYMAP).isKey(chunk, name);
}

function actionKeyLabel(state, id, fallback = '') {
  const keys = state.keys || FALLBACK_KEYMAP;
  const action = keys.byId && keys.byId.get(id);
  const binding = action && action.bindings && action.bindings[0];
  return binding ? keys.display(binding) : fallback;
}

// Turn one complete terminal keystroke back into the name understood by both
// browser drivers. Printable characters already are their own names; terminfo
// sequences become ArrowUp, PageDown, and so on. The only spelling difference
// is Ctrl (terminal convention) versus Control (browser protocol convention).
function browserKeyForTerminalSequence(chunk, keys = FALLBACK_KEYMAP) {
  const name = keys.nameForSequence(chunk);
  if (!name || name.startsWith('raw:')) return null;
  if (name === 'Space') return ' ';
  return name.replace(/^Ctrl\+/, 'Control+');
}

// ANSI cursor positioning is 1-indexed. This is the whole point of the
// exercise: a terminal screen reader / braille display follows the actual
// terminal cursor, so it must land on the focused line, and mid-edit on the
// real caret column.
let terminalGeneration = 0;

function writeTerminal(text) {
  terminalGeneration += 1;
  return process.stdout.write(text);
}

function moveCursor(row, col) {
  writeTerminal(`\x1b[${row};${col}H`);
}

// Rewrites a single row in place (move, erase-to-end-of-line, write).
function writeLine(row, text) {
  moveCursor(row, 1);
  writeTerminal('\x1b[2K' + text);
}

function relativeCursor(cells) {
  if (cells < 0) return '\b'.repeat(-cells);
  if (cells > 0) return `\x1b[${cells}C`;
  return '';
}

// Changes an actively edited row like nano: one terminal write moves from the
// old caret, overwrites through the unchanged suffix, clears any stale tail,
// and returns to the new caret. Keeping the whole transaction together avoids
// exposing its intermediate screen states to a terminal or screen reader.
function patchEditedLine(row, before, after, { currentCol = null, finalCol = null } = {}) {
  const oldText = String(before || '');
  const newText = String(after || '');
  const currentKnown = Number.isInteger(currentCol);
  const finalKnown = Number.isInteger(finalCol);

  if (oldText === newText) {
    if (!finalKnown || (currentKnown && currentCol === finalCol)) return false;
    writeTerminal(currentKnown
      ? relativeCursor(finalCol - currentCol)
      : `\x1b[${row};${finalCol}H`);
    return true;
  }

  let prefix = 0;
  while (prefix < oldText.length && prefix < newText.length
    && oldText[prefix] === newText[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < oldText.length - prefix && suffix < newText.length - prefix
    && oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]) suffix += 1;

  const startCol = prefix + 1;
  let output = currentKnown
    ? relativeCursor(startCol - currentCol)
    : `\x1b[${row};${startCol}H`;
  output += newText.slice(prefix);
  if (newText.length < oldText.length) output += '\x1b[K';
  output += '\b'.repeat(suffix);

  const naturalCol = newText.length - suffix + 1;
  if (finalKnown) output += relativeCursor(finalCol - naturalCol);
  writeTerminal(output);
  return true;
}

// DECSTBM: confine scrolling to the list area so the header stays put and a
// single-line step past an edge costs one new line instead of a repaint.
function setScrollRegion() {
  writeTerminal(`\x1b[${HEADER_ROWS + 1};${HEADER_ROWS + viewportHeight()}r`);
}

function resetScrollRegion() {
  writeTerminal('\x1b[r');
}

function scrollRegion(direction) {
  const top = HEADER_ROWS + 1;
  const bottom = HEADER_ROWS + viewportHeight();
  if (direction > 0) {
    moveCursor(bottom, 1);
    writeTerminal('\x1bD'); // IND — scroll up, blank line at bottom
    return bottom;
  }
  moveCursor(top, 1);
  writeTerminal('\x1bM'); // RI — scroll down, blank line at top
  return top;
}

function lineRow(state, lineIndex) {
  return HEADER_ROWS + 1 + (lineIndex - state.scroll);
}

function isVisible(state, lineIndex) {
  return lineIndex >= state.scroll && lineIndex < state.scroll + viewportHeight();
}

function currentLine(state) {
  return state.lines[state.cursor] || null;
}

// The blocks the screen is showing. Ordinarily the page's, but while one of
// the browser's own lists is open it is that list: the buffer on screen is no
// longer the tab, and everything that reads lines has to agree about which.
function activeBlocks(state) {
  if (state.options || state.printMenu) return [];
  // A browser question is an input layer above whatever raised it. It must
  // win over a library or chooser underneath, or its lines would be hidden
  // behind the screen it interrupted while its title and keys took over.
  if (state.dialog) return state.dialog.blocks;
  if (state.library) return state.library.blocks;
  return state.core.blocks;
}

// The span of a composite display line the caret is standing in. A line that
// came from only one core block has no spans and no answer here.
function spanForColumn(line, col) {
  const spans = line && line.spans;
  if (!spans || !spans.length) return null;
  let chosen = spans[0];
  for (const span of spans) {
    if (span.start <= (col || 0)) chosen = span;
  }
  return chosen;
}

// The block under a caret on one line, whether that line is one block or a
// reflowed paragraph/table row holding several.
function blockUnder(state, line, col) {
  if (!line) return null;
  const blocks = activeBlocks(state);
  const span = spanForColumn(line, col);
  if (span) return blocks[span.blockIndex] || null;
  return blocks[line.blockIndex] || null;
}

// Where a block starts on screen. -1 when the current view has no line for it.
function positionForBlock(state, blockIndex) {
  for (let i = 0; i < state.lines.length; i += 1) {
    const line = state.lines[i];
    if (line.spans) {
      const span = line.spans.find((one) => one.blockIndex === blockIndex);
      if (span) return { line: i, col: span.start };
      continue;
    }
    if (line.continuation) continue;
    if (line.blockIndex === blockIndex) return { line: i, col: 0 };
  }
  return null;
}

function currentBlock(state) {
  const line = currentLine(state);
  return blockUnder(state, line, state.col);
}

function itemUnderCursor(state) {
  const block = currentBlock(state);
  return itemAtOffset(block);
}

function cursorCol(state) {
  return GUTTER + (state.col || 0) + 1;
}

function clampCol(state) {
  const line = currentLine(state);
  const max = line ? Math.max(line.text.length - 1, 0) : 0;
  state.col = Math.min(Math.max(state.col || 0, 0), max);
}

function clampScroll(state) {
  const height = viewportHeight();
  const maxScroll = Math.max(0, state.lines.length - height);
  if (state.cursor < state.scroll) state.scroll = state.cursor;
  else if (state.cursor >= state.scroll + height) state.scroll = state.cursor - height + 1;
  state.scroll = Math.min(Math.max(state.scroll, 0), maxScroll);
  syncCursor(state);
}

// A view switch can turn one item near the top of a short semantic view into
// an element hundreds of markup lines down in SOURCE. Merely clamping the old
// scroll position puts that item on the terminal's last row. Keep its screen
// row instead, just as screen-wise movement does, so changing representation
// does not also make the reader's cursor jump around the window.
function preserveViewportRow(state, row, height = viewportHeight()) {
  const wanted = Math.min(Math.max(row, 0), Math.max(height - 1, 0));
  const maxScroll = Math.max(0, state.lines.length - height);
  state.scroll = Math.min(Math.max(0, state.cursor - wanted), maxScroll);
  syncCursor(state);
}

// Tell the core where the reader is, in the only currency it understands: a
// block index. Every cursor movement in this file settles through
// clampScroll, which makes this the one place that has to say so.
//
// It is deliberately one-way and unacknowledged. Across a process boundary
// this is a single line of JSON with nothing awaiting it — around 25
// microseconds — which is what lets arrow keys stay a local operation while
// the policy that needs to know where the reader is stays in the core. The
// worst a stale answer can cost is one refused text patch.
function syncCursor(state) {
  if (!state.core) return;
  // A block index only means something to the core while the buffer is the
  // page. With a list of bookmarks on screen, line 12 is the twelfth
  // bookmark, and telling the core the reader is standing on the page's
  // twelfth block would let a text patch land where they are not.
  if (state.options || state.library || state.dialog) return;
  const line = state.lines[state.cursor];
  const block = blockUnder(state, line, state.col);
  state.core.at(block ? activeBlocks(state).indexOf(block) : -1);
}

function pageText(state, text) {
  return presentText(text, {
    unicode: state.unicode || 'ascii', escape: state.escapeUnicode,
  });
}

function displayBlocks(state) {
  const blocks = activeBlocks(state);
  const pageBlocks = blocks === state.core.blocks;
  const transform = (text) => presentText(text, {
    unicode: state.unicode || 'ascii', escape: state.escapeUnicode,
  });
  if (LYNX_ACTIONS.active(state) && pageBlocks) {
    return lynxBlocks(blocks, state.keys && state.keys.preferences, transform);
  }
  if ((state.unicode || 'ascii') === 'full' && !state.escapeUnicode) return blocks;
  // Keep Core's original text intact. It uses that text to resolve live
  // patches, preserve the reader's place, and identify page controls.
  return blocks.map((block) => ({ ...block, text: transform(block.text) }));
}

function relayout(state) {
  state.lines = layoutLines(displayBlocks(state), contentWidth());
  if (state.cursor >= state.lines.length) state.cursor = Math.max(state.lines.length - 1, 0);
  clampCol(state);
  clampScroll(state);
}

// A resize during reading: relayout to the new width, clear, and paint
// everything again — the caches cannot say what a different width showed.
// The keyboard and options screens redraw themselves instead; the resize
// handler dispatches on the mode before coming here.
function redrawAfterResize(state, page) {
  // A raised list owns a stable row key, not the old wrapped line number.
  // Relayout can turn one row into several terminal lines, so put the cursor
  // back on that key and preserve its screen-relative row after rewrapping.
  const screenRow = state.cursor - state.scroll;
  relayout(state);
  if (state.mode === 'library' && state.library) {
    const entries = entriesOf(state.library);
    const selected = select(state.library, entries);
    const position = selected >= 0 ? positionForBlock(state, selected) : null;
    if (position) {
      state.cursor = position.line;
      state.col = position.col;
    }
  } else if (state.mode === 'choose' && state.chooser) {
    const entries = entriesOf(state.chooser);
    const selected = select(state.chooser, entries);
    const row = selected >= 0 && entries[selected] ? entries[selected].row : null;
    const block = row ? chooserBlockForOption(state, row.index) : -1;
    const position = block >= 0 ? positionForBlock(state, block) : null;
    if (position) {
      state.cursor = position.line;
      state.col = position.col;
    }
  }
  state.scroll = Math.max(0, state.cursor - Math.max(0, screenRow));
  writeTerminal('\x1b[2J');
  render(state, page, { force: true });
  if (state.mode === 'library' && state.library) paintRow(state, libraryStatus(state));
}

function lineText(state, lineIndex) {
  const line = state.lines[lineIndex];
  return line ? line.text : '';
}

// ---------------------------------------------------------------------------
// Drawing
//
// The header and the list are drawn independently. Navigating, switching
// view, even loading a different page repaints only the list area — the
// address and hint rows are rewritten just when their own text changes.
// Repainting a row a screen reader is not looking at is not free: it makes
// the display re-read content that did not change.
// ---------------------------------------------------------------------------

// The page's title, on the first row of the window.
//
// It is what a page calls itself, and until now the only way to hear it was
// to open the tab list. It costs a row of the viewport, which is why it is
// the title alone: the address is on the row below it, and repeating the URL
// here when a page has no title would spend that row saying nothing new.
//
// Read when the buffer is rebuilt rather than on every keystroke. It is a
// round trip, and the banner is meant to stay untouched while reading — a
// repainted row is re-read by a screen reader and re-flashed by a braille
// display whether or not it now says anything different.
async function readTitle(page) {
  try {
    const title = await page.title();
    return String(title || '').replace(/\s+/g, ' ').trim();
  } catch {
    return ''; // closed, navigating, or an engine that will not say
  }
}

function drawTitle(state, { force = false } = {}) {
  const rendered = pageText(state, state.title).slice(0, termSize().cols);
  if (!force && rendered === state.drawn.title) return;
  state.drawn.title = rendered;
  writeLine(TITLE_ROW, rendered);
}

// ---------------------------------------------------------------------------
// Navigating somewhere the browser will not simply load
//
// A failed navigation is not an empty result. Both engines answer a bad
// certificate — and a refused connection, and a name that does not resolve —
// by rendering a page of their own: Chromium's "Your connection is not
// private", Firefox's "Be careful. Something doesn't look right." That page
// is the whole of what a sighted person gets, and it carries the only way
// past it, which is Advanced and then Proceed.
//
// Both engines report it by throwing out of page.goto, so taking the throw at
// face value threw away the one thing the reader needed. It killed the
// session outright at startup, and from the address bar it left them on the
// page they came from with a stack-trace fragment on the status line, no
// warning to read and no way to go on.
//
// So the throw is noted and the tab is read regardless. The reader lands on
// the browser's own warning, in the same four views as any other page, and
// the controls on it work because they are ordinary page controls.
// ---------------------------------------------------------------------------

// The engine's own name for what went wrong, out of a message written for a
// developer's console. Chromium says
//   page.goto: net::ERR_CERT_AUTHORITY_INVALID at https://example.com/
// and Firefox
//   unknown error: Error: NS_ERROR_GENERATE_FAILURE(NS_ERROR_MODULE_SECURITY,
//   MOZILLA_PKIX_ERROR_SELF_SIGNED_CERT)
// and the code in the middle is the part worth repeating to a reader.
function navigationFault(message) {
  const text = String(message || '').split('\n')[0];
  const codes = [...text.matchAll(/\b(?:net::)?((?:ERR|NS_ERROR|MOZILLA_PKIX_ERROR|SEC_ERROR)_[A-Z0-9_]+)\b/g)]
    .map((m) => m[1]);
  // Firefox wraps the diagnosis in a generic failure and a module name —
  // NS_ERROR_GENERATE_FAILURE(NS_ERROR_MODULE_SECURITY, MOZILLA_PKIX_ERROR_
  // SELF_SIGNED_CERT) — so the code that actually says what is wrong with the
  // certificate is preferred over whatever came first.
  const specific = codes.find((code) => /^(ERR_CERT|MOZILLA_PKIX_ERROR|SEC_ERROR)/.test(code));
  if (specific || codes.length) return specific || codes[0];
  return text.replace(/^page\.goto:\s*/, '').replace(/^unknown error:\s*(Error:\s*)?/, '').slice(0, 120);
}

// Go somewhere, and say what happened rather than throwing. The caller reads
// the tab either way, because either way there is something in it.
//
// The error page arrives a moment after the navigation that failed: the throw
// comes from the network layer, and the page that replaces the document is
// rendered after it. Measured from the throw, the accessibility tree is still
// empty at 74ms on Chromium and carries the warning at 379ms; Firefox is much
// the same at 348ms. Reading once, at whatever moment the throw happened to
// land, gave an empty buffer — a reader told their page was refused, with
// nothing on screen and nothing to press. So the buffer is read again until
// it holds something, bounded, and the bound is not an error in itself: a
// page that genuinely renders nothing is a page with nothing to say.
async function settleAfterFault(state, page, { timeout = 4000 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    await refresh(state, page, { resetCursor: true });
    if (state.lines.length) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function navigate(page, url) {
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    return { ok: true, fault: null };
  } catch (err) {
    const fault = navigationFault(err && err.message);
    log('navigate.failed', { url: String(url).slice(0, 120), fault });
    return { ok: false, fault };
  }
}

// Address-bar navigation must not own the keyboard for an entire protocol
// timeout. Keep consuming input while it is pending, and let Escape ask the
// engine to stop without waiting for that request or the original command to
// answer. navigate() observes the eventual outcome, while the external-
// navigation watcher refreshes any document that did manage to replace ours.
async function navigateInterruptibly(state, page, url) {
  const pending = navigate(page, url);
  if (!state.keyReader || typeof state.keyReader.nextOr !== 'function') return pending;

  for (;;) {
    const outcome = await state.keyReader.nextOr(pending);
    if (Object.hasOwn(outcome, 'value')) return outcome.value;

    const chunk = outcome.key;
    markInput(state);
    const action = (state.keys || FALLBACK_KEYMAP).actionFor(chunk);
    if (chunk !== EOF && !keyIs(chunk, 'Escape', state) && action !== 'interrupt') continue;

    if (typeof page.stopLoading === 'function') {
      try { Promise.resolve(page.stopLoading()).catch(() => {}); } catch { /* already gone */ }
    }
    log('navigate.cancelled', { url: String(url).slice(0, 120), eof: chunk === EOF });
    return { ok: false, fault: null, cancelled: true };
  }
}

async function reloadPage(state, page, { ignoreCache = false } = {}) {
  const anchor = anchorFor(state);
  const screen = screenBefore(state);
  setStatus(state, `${ignoreCache ? 'Reloading without cache' : 'Reloading'} ${page.url()}…`);
  try {
    await page.reload({ waitUntil: 'domcontentloaded', ignoreCache });
    await refresh(state, page, { anchor });
    repaintList(state, page, screen);
    setStatus(state, `${ignoreCache ? 'Reloaded without cache' : 'Reloaded'} ${page.url()}.`);
  } catch (err) {
    setStatus(state, `Could not reload the page: ${String(err.message || err).split('\n')[0]}`);
  }
}

// Reader mode is an inert, tab-local view over HTML returned by an external
// filter. The browser document is never replaced: authenticated and dynamic
// state stays alive underneath, and scripts retained by a cleaner never run.
async function toggleReaderMode(state, page, { refreshReader = false } = {}) {
  const active = state.core.readerView ? state.core.readerView(page) : null;
  if (active && !refreshReader) {
    state.core.clearReaderView(page);
    const saved = state.readerPlaces && state.readerPlaces.get(page);
    await refresh(state, page, { resetCursor: true });
    if (saved) {
      state.cursor = Math.min(saved.cursor, Math.max(state.lines.length - 1, 0));
      state.col = saved.col;
      state.scroll = saved.scroll;
      clampCol(state);
      clampScroll(state);
    }
    render(state, page, { force: true });
    setStatus(state, 'Reader view closed.');
    return;
  }

  if (!state.readerCommand) {
    setStatus(state, 'No Reader command is configured; set --reader-command.');
    return;
  }

  const screen = screenBefore(state);
  paintRow(state, refreshReader ? 'Refreshing Reader view…' : 'Opening Reader view…');
  try {
    const url = page.url();
    const title = await readTitle(page);
    const html = await page.evaluate(serializeLiveHtml);
    const returned = await runHtmlPipe(state.readerCommand, html, { url, title });
    const blocks = await filteredBlocks(page, returned, url);
    if (!blocks.length) throw new Error('Reader command returned HTML with no readable content');
    if (!active) {
      if (!state.readerPlaces) state.readerPlaces = new WeakMap();
      state.readerPlaces.set(page, { cursor: state.cursor, col: state.col, scroll: state.scroll });
    }
    state.core.installReaderView(page, blocks);
    state.title = title;
    state.cursor = 0;
    state.col = 0;
    state.scroll = 0;
    relayout(state);
    placeFreshDocumentCursor(state);
    if (refreshReader) repaintList(state, page, screen);
    else render(state, page, { force: true });
    setStatus(state, 'Reader view.');
  } catch (err) {
    setStatus(state, `Could not open Reader view: ${String(err.message || err).split('\n')[0]}.`);
  }
}

async function interruptLoading(state, page) {
  if (typeof page.stopLoading !== 'function') {
    setStatus(state, 'This browser cannot be asked to stop loading.');
    return;
  }
  try {
    await page.stopLoading();
    setStatus(state, 'Stopped loading.');
  } catch (err) {
    setStatus(state, `Could not stop loading: ${String(err.message || err).split('\n')[0]}`);
  }
}

// The link the reader is standing on, and where it goes. See drawStatus,
// which is what says it.
//
// Nothing at all when the reader has switched it off: a row that speaks costs
// a sentence on every link, which is most of the lines on some pages, and the
// address is still a keystroke away on the page itself.
//
// Only ever the page's own buffer: with one of the browser's own lists open
// the lines on screen are bookmarks or history entries rather than links on
// the page, and the status row is still the page's to talk about.
function linkTarget(state, page) {
  if (!state.linkAddress) return null;
  if (state.library || state.dialog) return null;
  const item = itemUnderCursor(state);
  if (!item || !LINK_ROLES.has(item.role)) return null;
  if (!item.href) return null;
  return state.shortLinks ? shortTarget(item.href, pageUrl(page)) : item.href;
}

// What the line under the cursor can say about itself: the landmark it is in,
// the description or keystroke its control carries, the text of an aside the
// reader asked to hear there. Empty unless the settings ask for it.
function lineDetail(state) {
  const block = currentBlock(state);
  if (!block) return '';
  return rowDetail(block, ARGS.display);
}

// The same address, said the way a person would say it to someone already
// standing on the page: a link from /a/b/c to /b is "/b", because the host is
// the one they are on and repeating it says nothing. A link that leaves the
// site is said in full — that it leaves is the most important thing about it,
// and it is the host that carries that news.
//
// Same page, different fragment, is shorter still: "#notes" rather than the
// path the reader is already standing in. Anything that will not parse is
// handed back untouched rather than guessed at.
function shortTarget(href, here) {
  let link;
  let page;
  try {
    link = new URL(href);
    page = new URL(here);
  } catch { return href; }
  if (link.origin === 'null' || link.origin !== page.origin) return href;
  if (link.pathname === page.pathname && link.search === page.search) {
    return link.hash || `${link.pathname}${link.search}` || '/';
  }
  return `${link.pathname}${link.search}${link.hash}` || '/';
}

function pageUrl(page) {
  try {
    return page && typeof page.url === 'function' ? page.url() : '';
  } catch { return ''; }
}

// The address row is the tab's own address and nothing else. Where the link
// under the cursor goes is a different question and belongs on the status
// line, which is where a graphical browser answers it — see drawStatus.
function addressText(state, page) {
  if (state.mode === 'address') return state.address.text;
  return page.url();
}

// The address is one line and URLs are routinely longer than the terminal is
// wide, so it scrolls horizontally around the caret instead of wrapping.
function drawAddress(state, page, { force = false, edit = false } = {}) {
  const label = `[${SOURCE_LABELS[state.core.source]}] `;
  const width = Math.max(10, termSize().cols - label.length);
  const full = addressText(state, page);

  let view = full;
  let caretOffset = 0;

  if (state.mode === 'address') {
    const caret = state.address.caret;
    if (caret < state.address.scroll) state.address.scroll = caret;
    else if (caret >= state.address.scroll + width) state.address.scroll = caret - width + 1;
    state.address.scroll = Math.max(0, Math.min(state.address.scroll, Math.max(0, full.length - width + 1)));
    view = full.slice(state.address.scroll, state.address.scroll + width);
    caretOffset = caret - state.address.scroll;
  } else if (full.length > width) {
    view = full.slice(0, width - 1) + '>';
  }

  const rendered = label + view;
  const previous = state.drawn.address;
  const caretCol = label.length + caretOffset + 1;
  const previousCaretCol = state.drawn.addressCaretCol;
  let cursorPlaced = false;
  // force means the row is written however it reads: a full repaint cannot
  // assume the row still says what was last drawn on it, since another screen
  // (the keyboard wizard now shares this one) may have written over it.
  const rewrite = rendered !== previous || (force && !(state.mode === 'address' && edit));
  if (rewrite) {
    state.drawn.address = rendered;
    if (!force && state.mode === 'address' && previous != null) {
      cursorPlaced = patchEditedLine(ADDRESS_ROW, previous, rendered, {
        currentCol: edit ? previousCaretCol : null,
        finalCol: caretCol,
      });
    } else {
      writeLine(ADDRESS_ROW, rendered);
    }
  } else if (state.mode === 'address' && edit) {
    cursorPlaced = patchEditedLine(ADDRESS_ROW, rendered, rendered, {
      currentCol: previousCaretCol,
      finalCol: caretCol,
    });
  }

  if (state.mode === 'address') {
    state.drawn.addressCaretCol = caretCol;
    if (!cursorPlaced) moveCursor(ADDRESS_ROW, caretCol);
  } else {
    state.drawn.addressCaretCol = null;
  }
}

function hintText(state) {
  if (state.mode === 'address') return 'Address — Enter: go  Esc: cancel';
  if (state.mode === 'type') {
    if (LYNX_ACTIONS.active(state)) return 'Enter text. Use arrows or Tab to move off of field.';
    const enter = state.typing && state.typing.multiline ? 'Enter: new line' : 'Enter: submit';
    return `Typing — Tab: next control  Esc: stop  ${enter}`;
  }
  if (state.mode === 'field-command') return 'Command: press one Lynx browse key  Esc: cancel';
  if (state.mode === 'forms') return 'Forms — Tab: next control  Enter: activate  Esc: browse';
  if (state.mode === 'control') return 'Control — arrows adjust  Home/End  Esc: stop';
  if (state.mode === 'page') {
    return `Webpage keyboard — every other key goes to the page  ${actionKeyLabel(state, 'page-keyboard', 'Alt+K')}: stop`;
  }
  if (state.mode === 'find') return 'Find — Enter: search  Esc: cancel';
  if (state.mode === 'command') {
    return state.commandNote
      || 'Command — Tab: complete  Enter: run  Esc: cancel';
  }
  if (state.mode === 'number') return 'Follow link number — Enter: follow  g: move  Esc: cancel';
  if (state.mode === 'choose') {
    return state.chooser && state.chooser.filtering
      ? `Choosing — Filter: ${state.chooser.filter}  Enter/Esc: browse results  Ctrl+U: clear`
      : 'Choosing — j/k: move  /: filter  Enter: choose  Esc: cancel';
  }
  if (state.mode === 'library') {
    const lib = state.library;
    if (lib.kind === 'messages') {
      return lib.filtering
        ? `${lib.label} — Filter: ${lib.filter}  Enter/Esc: browse results  Ctrl+U: clear`
        : `${lib.label} — j/k: move  /: filter  Enter or Esc: back to the page`;
    }
    if (lib.policy === EXPLICIT) {
      return lib.filtering
        ? `${lib.label} — Filter: ${lib.filter}  Enter/Esc: browse results  Ctrl+U: clear`
        : `${lib.label} — j/k: move  /: filter  Enter: open  Esc: close`;
    }
    return `${lib.label} — type: filter  Enter: open  Esc: close`;
  }
  if (state.mode === 'line') return `${state.line.label} — Enter: save  Esc: cancel`;
  if (state.mode === 'files') {
    if (state.files.saving) return 'Save page — Tab: complete  Enter: save  Esc: cancel';
    const { chosen, multiple } = state.files;
    const done = multiple && chosen.length ? '  Enter on an empty line: done' : '';
    return `Attach a file — Tab: complete  Enter: attach${done}  Esc: cancel`;
  }
  if (state.mode === 'dialog') {
    return 'The browser is asking — Enter: press  Esc: leave it unanswered';
  }
  if (state.mode === 'auth') {
    const { challenge, refused } = state.auth;
    return `${refused ? 'Password refused. ' : ''}Sign in to ${describeChallenge(challenge)}`
      + ' — Enter: next  Esc: cancel';
  }
  if (LYNX_ACTIONS.active(state)) {
    return popupIsOpen(state)
      ? "Popup open — q or Left closes it; Enter chooses."
      : "Commands: Use arrow keys to move, '?' for help, 'q' to quit, '<-' to go back.";
  }
  if (popupIsOpen(state)) return 'Popup open — q or Esc closes it; Enter chooses.';
  return 'j/k line  h/l/f/b/n/p nav  / find  m click  \\ view  ^L address  c changes  q quit';
}

// Deliberately carries no line counter. A position indicator here would
// change on every keystroke and force the banner to be repainted along with
// it, which is the churn the split exists to avoid — the banner should stay
// untouched while reading. Press '=' when the position is actually wanted.
function drawHint(state, { force = false } = {}) {
  // The options and print screens own the whole terminal and have no hint row
  // of their own; writing one would land on a row of Lynx's screen. A prompt
  // raised from the print screen keeps the menu underneath, so its hint is
  // suppressed too.
  if (state.mode === 'options' || state.mode === 'print') return;
  if (state.printMenu && state.mode !== 'browse') return;
  const rendered = hintText(state).slice(0, termSize().cols);
  if (!force && rendered === state.drawn.hint) return;
  state.drawn.hint = rendered;
  writeLine(HINT_ROW, rendered);
}

// Repaints only the list region. No clear-screen: the header rows and the
// status row are left exactly as they are.
function drawList(state) {
  const height = viewportHeight();
  resetScrollRegion();
  for (let i = 0; i < height; i += 1) {
    const lineIndex = state.scroll + i;
    writeLine(HEADER_ROWS + 1 + i, lineIndex < state.lines.length
      ? renderRow(state, lineIndex)
      : '');
  }
  setScrollRegion();
}

function renderRow(state, lineIndex) {
  if (state.mode === 'type' && lineIndex === state.cursor) return typingText(state).text;
  const text = lineText(state, lineIndex);
  if (!LYNX_ACTIONS.active(state)) return text;

  const line = state.lines[lineIndex];
  const selected = state.lines[state.cursor];
  const current = line && line.spans && line.spans.length && selected
    ? currentBlock(state) : null;
  return renderLynxRow({
    text, line, selected, current, blocks: activeBlocks(state),
  });
}

function typingText(state) {
  const item = state.typing.item;
  // The edited field is drawn on one terminal row. A newline written raw
  // moves the cursor to another row and leaves the rest of the line behind,
  // so multi-line fields and contenteditable editors were breaking the row
  // apart as they were typed into. A space preserves the caret's column.
  const value = String(pageText(state, state.typing.text)).replace(/[\r\n\t]/g, ' ');
  if (LYNX_ACTIONS.active(state)) {
    const line = state.lines ? currentLine(state) : null;
    // On a merged table row the marker lives in the span, not on the line, so
    // the field being edited keeps the number it had in the row.
    const span = line && line.spans
      ? line.spans.find((one) => activeBlocks(state)[one.blockIndex]
        && activeBlocks(state)[one.blockIndex].item === item)
      : null;
    const marker = span && span.displayNumber ? `[${span.displayNumber}]` : '';
    const number = line
      ? ' '.repeat(line.displayIndent || 0) + marker + (line.displayPrefix || '')
      : '';
    const suffix = line ? line.displaySuffix || '' : '';
    const label = number + (item.name ? `${pageText(state, item.name)} ` : '');
    return {
      text: label + clipField(value, Math.max(20, value.length)) + suffix,
      caretCol: GUTTER + label.length
        + presentOffset(state.typing.text, state.typing.caret, {
          unicode: state.unicode || 'ascii', escape: state.escapeUnicode,
        }) + 1,
    };
  }
  const label = `[${pageText(state, item.name)}: `;
  return {
    text: label + value + ']',
    caretCol: GUTTER + label.length
      + presentOffset(state.typing.text, state.typing.caret, {
        unicode: state.unicode || 'ascii', escape: state.escapeUnicode,
      }) + 1,
  };
}

function statusRow() {
  return termSize().rows;
}

// The one place the status row is written, so that what is on it is always
// known — drawStatus below will not repaint a row that already says what it
// is about to say.
function writeStatusRow(state, text) {
  // Status messages can repeat page-provided control names and carry ARIA
  // live announcements, so they belong to the escaped page presentation too.
  const rendered = pageText(state, text).slice(0, termSize().cols);
  state.drawn.status = rendered;
  writeLine(statusRow(), rendered);
}

// How many messages are kept. Enough to hold a session's worth of answers and
// surprisingly few to read; the oldest fall off the end.
const MAX_MESSAGES = 100;

// The row is about now. A message is written there so the reader hears it the
// moment it happens, and it is taken off by the next keystroke — see
// markInput. What a message must not do is come back later; the row falls back
// to `statusMsg` whenever the cursor is not on a link, so a message kept there
// would resurface as though it were current.
//
// Everything written here is also kept, newest first, in `state.messages`, so a
// message that arrived while the reader was busy can still be read. Links are
// not messages: they are what the cursor is standing on, and moving back
// regenerates them.
// Writes the row without saying anything: no message buffer, no status held
// for the next redraw. For the words a screen puts on the row about itself.
function paintRow(state, msg) {
  writeStatusRow(state, msg);
  parkCursor(state);
}

function setStatus(state, msg) {
  state.statusMsg = msg;
  if (msg) rememberMessage(state, msg);
  writeStatusRow(state, msg);
  parkCursor(state);
}

function rememberMessage(state, msg) {
  if (!Array.isArray(state.messages)) state.messages = [];
  // A page that repeats itself — a live region saying the same thing every
  // second — would otherwise fill the buffer with one sentence.
  if (state.messages[0] === msg) return;
  state.messages.unshift(msg);
  if (state.messages.length > MAX_MESSAGES) state.messages.length = MAX_MESSAGES;
}

// Where the link under the cursor goes, said as the reader arrives on it.
//
// This is what a graphical browser does, and it does it in the status bar
// rather than the address bar: the address bar goes on saying where you are,
// and the corner of the window says where the thing under the pointer would
// take you. The reader gets the same two answers in the same two places.
//
// A message wins while it is news — setStatus writes it whatever the cursor
// is standing on — and the next move brings the link target back, or the
// message back, whichever the new line calls for. Nothing is written when the
// row already says it, which is most keystrokes and is what keeps a screen
// reader from re-reading and a braille display from re-flashing a row that
// did not change.
//
// Browse mode only: the find prompt, the sign-in prompt, the path prompt and
// the one-line prompt are all drawn on this row and own it while they are up.
function drawStatus(state, page) {
  if (state.mode !== 'browse') return;
  const detail = state.statusMsg ? '' : lineDetail(state);
  const target = linkTarget(state, page);
  const wanted = target && detail ? `${target} — ${detail}` : (target || state.statusMsg || detail);
  const rendered = pageText(state, wanted).slice(0, termSize().cols);
  if (rendered === state.drawn.status) return;
  writeStatusRow(state, rendered);
}

// Puts the terminal cursor back where the reader is.
function parkCursor(state) {
  if (state.mode === 'auth') {
    drawAuthPrompt(state);
    return;
  }
  if (state.mode === 'address') {
    drawAddress(state, state.core.page);
    return;
  }
  if (state.mode === 'find') {
    drawFind(state);
    return;
  }
  if (state.mode === 'command') {
    drawLinePrompt(state);
    return;
  }
  if (state.mode === 'field-command') {
    moveCursor(statusRow(), Math.min((state.statusMsg || '').length + 1, termSize().cols));
    return;
  }
  if (state.mode === 'type') {
    const { caretCol } = typingText(state);
    moveCursor(lineRow(state, state.cursor), caretCol);
    return;
  }
  // Browsing, with SHOW_CURSOR off: hide the cursor at the bottom-right the
  // way Lynx does. The current item is still marked by reverse video, and the
  // status row still names the link under it. Prompts, choosers, lists and
  // dialogs are drawn by their own code and keep the cursor where it is.
  if (state.mode === 'browse' && lynxHidesCursor(state)) {
    const { rows, cols } = termSize();
    moveCursor(rows, cols);
    return;
  }
  moveCursor(lineRow(state, state.cursor), cursorCol(state));
}

function render(state, page, { force = false } = {}) {
  clampScroll(state);
  drawTitle(state, { force });
  drawAddress(state, page, { force });
  drawHint(state, { force });
  drawList(state);
  if (state.statusMsg) writeStatusRow(state, state.statusMsg);
  parkCursor(state);
}

// What is on screen now, so it can be compared with what is on screen after.
// Sparse and indexed by line number, which is how patchVisibleRows reads it,
// and only as wide as the viewport — the buffer behind it can be 17,000 lines.
function screenBefore(state) {
  return { rows: visibleRowsNow(state), scroll: state.scroll, height: viewportHeight() };
}

// Repainting after something the reader did.
//
// The list area is redrawn the way a live update redraws it: only the rows
// whose text actually changed. A repainted row is re-read by a screen reader
// and re-flashed by a braille display whether or not it says anything new,
// which is why live updates have always been careful about it — and pressing
// Enter was not. Activating a play button repainted all 19 rows of a 24-row
// terminal, 904 bytes, where two rows had changed and cost 52.
//
// It falls back to a full repaint whenever a row-by-row comparison cannot
// mean anything: the view scrolled, so every row moved; the terminal was
// resized under us; or there is no record of what was on screen before.
function repaintList(state, page, before) {
  drawTitle(state);
  drawAddress(state, page);
  drawHint(state);

  if (before && before.scroll === state.scroll && before.height === viewportHeight()) {
    const repainted = patchVisibleRows(state, before.rows);
    log('repaint', { rows: repainted, of: before.height, source: state.core.source });
    return repainted;
  }

  drawList(state);
  parkCursor(state);
  log('repaint', { rows: viewportHeight(), of: viewportHeight(), full: true, source: state.core.source });
  return null;
}

// ---------------------------------------------------------------------------
// Movement
// ---------------------------------------------------------------------------

function repaintLynxSelection(state, oldCursor, oldCol = 0) {
  if (!LYNX_ACTIONS.active(state)) return;
  const oldLine = state.lines[oldCursor];
  const newLine = state.lines[state.cursor];
  if (!oldLine || !newLine) return;

  const oldBlock = blockUnder(state, oldLine, oldCol);
  const newBlock = blockUnder(state, newLine, state.col);
  if (oldLine === newLine && oldBlock === newBlock) return;

  // A composite paragraph or table row carries several blocks, so a line
  // index is not a block identity. Repaint every visible fragment of the old
  // and new blocks: an inline link can wrap over several composite rows.
  if (oldLine.spans || newLine.spans) {
    const blocks = activeBlocks(state);
    const changed = new Set([blocks.indexOf(oldBlock), blocks.indexOf(newBlock)]);
    const end = Math.min(state.lines.length, state.scroll + viewportHeight());
    for (let lineIndex = state.scroll; lineIndex < end; lineIndex += 1) {
      const line = state.lines[lineIndex];
      if (!(line.spans || []).some((span) => changed.has(span.blockIndex))) continue;
      writeLine(lineRow(state, lineIndex), renderRow(state, lineIndex));
    }
    return;
  }

  if (oldLine.blockIndex === newLine.blockIndex) return;
  const changed = new Set();
  if (lynxFocusable(oldBlock)) changed.add(oldBlock);
  if (lynxFocusable(newBlock)) changed.add(newBlock);
  if (!changed.size) return;

  const end = Math.min(state.lines.length, state.scroll + viewportHeight());
  for (let lineIndex = state.scroll; lineIndex < end; lineIndex += 1) {
    if (!changed.has(activeBlocks(state)[state.lines[lineIndex].blockIndex])) continue;
    writeLine(lineRow(state, lineIndex), renderRow(state, lineIndex));
  }
}

function moveSelection(state, newCursor, page, newCol = 0) {
  const target = Math.min(Math.max(newCursor, 0), Math.max(state.lines.length - 1, 0));
  if (target === state.cursor && newCol === state.col) return;

  const oldCursor = state.cursor;
  const oldCol = state.col;
  const oldScroll = state.scroll;
  state.cursor = target;
  state.col = newCol;
  clampCol(state);
  clampScroll(state);

  const scrolledBy = state.scroll - oldScroll;

  // Where the new line goes, if it goes anywhere. This is the one thing
  // outside the list area a move touches — the banner is left alone — and it
  // costs nothing on the keystrokes that do not change it. Drawn before the
  // cursor is placed, since reaching the status row means moving the cursor
  // there and back.
  drawStatus(state, page);

  if (scrolledBy === 0) {
    repaintLynxSelection(state, oldCursor, oldCol);
    moveCursor(lineRow(state, target), cursorCol(state));
  } else if (LYNX_ACTIONS.active(state)) {
    // Scrolling moves the old highlight to another terminal row. Redrawing is
    // cheaper and less error-prone than trying to repair a multi-line link on
    // both sides of the scroll boundary.
    drawList(state);
    parkCursor(state);
  } else if (Math.abs(scrolledBy) === 1) {
    const newRow = scrollRegion(scrolledBy);
    writeLine(newRow, renderRow(state, target));
    moveCursor(newRow, cursorCol(state));
  } else {
    drawList(state);
    parkCursor(state);
  }
}

// Move the document and cursor together, preserving the cursor's row on the
// screen. One line remains visible from the previous screen so the reader has
// context at the join rather than landing in entirely unfamiliar text.
function moveScreen(state, direction, page, height = viewportHeight(), lines = height - 1) {
  const step = Math.max(1, lines);
  const lastLine = Math.max(state.lines.length - 1, 0);
  const maxScroll = Math.max(0, state.lines.length - height);
  const targetCursor = Math.min(Math.max(state.cursor + direction * step, 0), lastLine);
  const targetScroll = Math.min(Math.max(state.scroll + direction * step, 0), maxScroll);
  if (targetCursor === state.cursor && targetScroll === state.scroll) return;

  state.cursor = targetCursor;
  state.scroll = targetScroll;
  state.col = 0;
  clampCol(state);
  syncCursor(state);
  drawStatus(state, page);
  drawList(state);
  parkCursor(state);
}

// Character movement that carries across line ends, so holding an arrow key
// reads straight through the page rather than stopping at every line.
function moveCaretLeft(state, page) {
  if (state.col > 0) return moveSelection(state, state.cursor, page, state.col - 1);
  if (state.cursor === 0) return;
  const previous = state.cursor - 1;
  return moveSelection(state, previous, page, Math.max(lineText(state, previous).length - 1, 0));
}

function moveCaretRight(state, page) {
  const line = currentLine(state);
  const lastCol = line ? Math.max(line.text.length - 1, 0) : 0;
  if (state.col < lastCol) return moveSelection(state, state.cursor, page, state.col + 1);
  if (state.cursor >= state.lines.length - 1) return;
  return moveSelection(state, state.cursor + 1, page, 0);
}

function focusableEdge(state, direction) {
  const lineIndexes = direction > 0
    ? state.lines.map((_, index) => index)
    : state.lines.map((_, index) => index).reverse();
  for (const lineIndex of lineIndexes) {
    const line = state.lines[lineIndex];
    if (line.spans) {
      const spans = direction > 0 ? line.spans : [...line.spans].reverse();
      for (const span of spans) {
        const block = state.core.blocks[span.blockIndex];
        if (block && block.item && FOCUSABLE_ROLES.has(block.item.role)) {
          return { line: lineIndex, col: span.start };
        }
      }
      continue;
    }
    if (line.continuation) continue;
    const block = state.core.blocks[line.blockIndex];
    if (block && block.item && FOCUSABLE_ROLES.has(block.item.role)) {
      return { line: lineIndex, col: 0 };
    }
  }
  return null;
}

// A fresh Lynx document begins on its first link or form control. TAWB's
// header means the physical row cannot match Lynx's, but the semantic current
// item must: the next Down should leave from the same control in both.
function placeFreshDocumentCursor(state) {
  if (state.interface !== 'lynx') return;
  const first = focusableEdge(state, 1);
  if (!first) return;
  state.cursor = first.line;
  state.col = first.col;
  clampScroll(state);
}

function findQuickNav(state, match, direction, { sameLine = false } = {}) {
  const step = direction > 0 ? 1 : -1;

  // The row the reader is standing on first, when the movement asks for it. A
  // reflowed paragraph or table row holds several blocks on one display row,
  // and Lynx's NEXT_LINK walks those before it looks at another row — which is
  // the whole of what distinguishes it from DOWN_LINK.
  if (sameLine) {
    const line = state.lines[state.cursor];
    if (line && line.spans && line.spans.length) {
      const spans = direction > 0 ? line.spans : [...line.spans].reverse();
      for (const span of spans) {
        if (direction > 0 && span.start <= state.col) continue;
        if (direction < 0 && span.start >= state.col) continue;
        const block = state.core.blocks[span.blockIndex];
        if (block && block.item && match(block.item)) return { line: state.cursor, col: span.start };
      }
    }
  }

  for (let i = state.cursor + step; i >= 0 && i < state.lines.length; i += step) {
    const line = state.lines[i];
    // A composite line holds several blocks; look at each item's own span,
    // even when the item begins on a wrapped continuation row. Lynx keeps the
    // reader's column as it crosses rows, so the item at or after that column
    // is taken going forwards and at or before it going backwards, and the
    // nearest one either way when the row has nothing on that side.
    if (line.spans) {
      const matching = [];
      for (const span of line.spans) {
        const block = state.core.blocks[span.blockIndex];
        if (block && block.item && match(block.item)) matching.push(span);
      }
      if (!matching.length) continue;
      const preferred = direction > 0
        ? matching.find((span) => span.start >= state.col)
        : [...matching].reverse().find((span) => span.start <= state.col);
      const chosen = preferred || (direction > 0 ? matching[0] : matching[matching.length - 1]);
      return { line: i, col: chosen.start };
    }
    if (line.continuation) continue;
    const block = state.core.blocks[line.blockIndex];
    if (block.item && match(block.item)) return { line: i, col: 0 };
  }
  return null;
}

// A paragraph is the start of a block-level run that holds text — the unit
// p/P steps through, as distinct from n/N which finds any non-link text.
function findParagraph(state, direction) {
  const step = direction > 0 ? 1 : -1;
  for (let i = state.cursor + step; i >= 0 && i < state.lines.length; i += step) {
    const line = state.lines[i];
    if (line.continuation) continue;
    const block = state.core.blocks[line.blockIndex];
    if (!block.item || block.item.role !== 'text') continue;
    if (block.startsBlock || block.isParagraph) return { line: i, col: 0 };
  }
  return null;
}

function jumpTo(state, page, found, label, direction) {
  if (!found) {
    setStatus(state, `No ${direction > 0 ? 'next' : 'previous'} ${label}.`);
    return;
  }
  moveSelection(state, found.line, page, found.col);
}

// ---------------------------------------------------------------------------
// Finding text
//
// `/` searches forward, `?` backward, over the lines as they are written —
// so a match lands the cursor on the matching text itself, not merely on the
// line holding it, which is what a braille display and a screen reader
// follow. Wrapped rows are searched like any other, since each is navigable
// in its own right.
//
// Case follows what was typed: an all-lowercase search ignores case, and one
// with a capital in it does not. It is the rule vi and less use, and it means
// searching for "braille" finds the heading while searching for "Braille"
// finds only the name.
//
// There is no `n` for the next match: `n` is non-link text in the JAWS
// vocabulary this reader uses, and taking a jump key away to save two
// keystrokes is a poor trade. `Ctrl+G` repeats the search — Firefox's key for
// exactly this — and `/` or `?` with nothing typed repeats it in that
// direction, which is how a search is reversed.
// ---------------------------------------------------------------------------

function findText(state, needle, direction) {
  const total = state.lines.length;
  if (!total || !needle) return null;

  // Ordinary TAWB uses smart case. Lynx has an explicit Searching Type option,
  // so its choice is absolute and remains isolated to that interface.
  const displayedNeedle = pageText(state, needle);
  const searchCase = LYNX_ACTIONS.searchCase(state);
  const sensitive = searchCase === 'CASE_SENSITIVE'
    || (searchCase !== 'CASE_INSENSITIVE' && /[A-Z]/.test(displayedNeedle));
  const want = sensitive ? displayedNeedle : displayedNeedle.toLowerCase();
  const textAt = (index) => {
    const text = lineText(state, index);
    return sensitive ? text : text.toLowerCase();
  };

  // One extra step so the line the search started on is examined again from
  // its own start after the wrap, rather than being the one place a match
  // could hide.
  for (let step = 0; step <= total; step += 1) {
    const index = (((state.cursor + direction * step) % total) + total) % total;
    const text = textAt(index);

    let at;
    if (step === 0) {
      // Start from just past the cursor, so repeating a search advances
      // within a long line instead of finding the same match again.
      at = direction > 0
        ? text.indexOf(want, state.col + 1)
        : (state.col > 0 ? text.lastIndexOf(want, state.col - 1) : -1);
    } else {
      at = direction > 0 ? text.indexOf(want) : text.lastIndexOf(want);
    }

    if (at >= 0) {
      const wrapped = step > 0 && (direction > 0
        ? index <= state.cursor
        : index >= state.cursor);
      return { line: index, col: at, wrapped };
    }
  }

  return null;
}

function runSearch(state, page, needle, direction) {
  const found = findText(state, needle, direction);
  if (!found) {
    setStatus(state, `"${needle}" not found.`);
    return;
  }
  moveSelection(state, found.line, page, found.col);
  setStatus(state, `"${needle}" — line ${found.line + 1} of ${state.lines.length}`
    + `${found.wrapped ? ', wrapped' : ''}.`);
}

// The prompt lives on the status line, where the cursor goes with it: the
// address bar is at the top because that is where an address belongs, but a
// search is about the list below and putting the prompt there would mean
// jumping the cursor over the whole page to type.
// ---------------------------------------------------------------------------
// Signing in
// ---------------------------------------------------------------------------

// The password prompt, on the status line, with the origin that is asking on
// the hint line above it. The origin and not the page: a challenge can come
// from an image or a frame belonging to somewhere else entirely, and telling
// somebody they are signing in to the site they can see when the password is
// going elsewhere is the shape of every credential trick there is.
function authPromptText(state) {
  const { stage, user, password } = state.auth;
  const label = stage === 'user' ? 'user: ' : 'password: ';
  const buffer = stage === 'user' ? user : password;
  // A password is not echoed. The reader may be on a shared terminal, and a
  // terminal keeps scrollback.
  const shown = stage === 'user' ? buffer.text : '*'.repeat(buffer.text.length);
  return { text: label + shown, caretCol: label.length + buffer.caret + 1 };
}

function drawAuthPrompt(state) {
  const cols = termSize().cols;
  const { text, caretCol } = authPromptText(state);
  writeStatusRow(state, text);
  moveCursor(statusRow(), Math.min(caretCol, cols));
}

// Returns credentials, null to go on to the next key, or undefined for
// "nothing decided yet".
function handleAuthKey(chunk, state) {
  const a = state.auth;
  if (keyIs(chunk, 'Escape', state)) return null;

  if (chunk === '\r' || chunk === '\n') {
    if (a.stage === 'password') return { username: a.user.text, password: a.password.text };
    // An empty username is the other way out, for a reader who has pressed
    // Enter at a prompt they did not want.
    if (!a.user.text) return null;
    a.stage = 'password';
    return undefined;
  }

  const buffer = a.stage === 'user' ? a.user : a.password;
  const editing = editAction(chunk, state.keys || FALLBACK_KEYMAP);
  if (editing) applyBufferEdit(buffer, editing);
  else if (keyIs(chunk, 'Ctrl+L', state)) {
    buffer.text = '';
    buffer.caret = 0;
  } else if (!chunk.startsWith(ESC) && chunk >= ' ') {
    buffer.text = buffer.text.slice(0, buffer.caret) + chunk + buffer.text.slice(buffer.caret);
    buffer.caret += chunk.length;
  }
  return undefined;
}

// Asks, and does not return until it has an answer.
//
// This runs while the reading loop is stopped: the challenge was raised
// inside a navigation the loop is awaiting, and that navigation cannot finish
// until the browser is told what to do about the password. So the prompt
// takes the keyboard for itself and hands it back afterwards.
async function askForPassword(state, challenge, { refused = false } = {}) {
  if (!state.keyReader) return null;
  const previousMode = state.mode;
  const previousStatus = state.statusMsg;
  state.mode = 'auth';
  state.auth = {
    challenge,
    refused,
    stage: 'user',
    user: { text: '', caret: 0 },
    password: { text: '', caret: 0 },
  };
  log('auth.prompt', { origin: challenge.origin, realm: challenge.realm, scheme: challenge.scheme, refused });

  const token = state.keyReader.claim();
  drawHint(state, { force: true });
  drawAuthPrompt(state);
  try {
    for (;;) {
      const chunk = await state.keyReader.next(token);
      // The keyboard has gone while the prompt was up. Declining is the only
      // honest answer, and it is the safe one: the challenge is cancelled
      // rather than left holding a request the browser has paused, so the
      // 401's own body loads and the navigation the reading loop is awaiting
      // finishes. The loop is given the same news a moment later.
      if (chunk === EOF) return null;
      markInput(state);
      const answer = handleAuthKey(chunk, state);
      if (answer !== undefined) return answer;
      drawAuthPrompt(state);
    }
  } finally {
    const asked = state.auth.challenge;
    state.keyReader.release(token);
    state.mode = previousMode;
    state.auth = null;
    state.statusMsg = previousStatus;
    drawHint(state, { force: true });
    writeStatusRow(state, `Signing in to ${describeChallenge(asked)}…`);
  }
}

function findPrompt(state) {
  return (state.find.direction > 0 ? '/' : '?') + state.find.text;
}

function drawFind(state) {
  const cols = termSize().cols;
  writeStatusRow(state, findPrompt(state));
  moveCursor(statusRow(), Math.min(state.find.caret + 2, cols));
}

// ---------------------------------------------------------------------------
// Snapshot refresh, view switching, change tracking
// ---------------------------------------------------------------------------

// Remembers where the reader is by content, not by index. Line counts differ
// wildly between the three views, so an index would land somewhere arbitrary;
// matching the text puts you on the same thing you were reading.
function anchorFor(state) {
  return state.core.anchor();
}

// What place.js needs to describe or find a place: the line list together with
// the blocks and source those lines were numbered against. The core's source
// changes during a view switch, so each end of the switch takes its own
// snapshot rather than reading through the core afterwards.
function viewOf(state) {
  return {
    source: state.core.source,
    blocks: state.core.blocks,
    lines: state.lines,
    cursor: state.cursor,
    col: state.col,
  };
}

// The line a block starts on. Every block has one; a block index that is not
// in this buffer at all answers -1.
function lineForBlock(state, blockIndex) {
  if (blockIndex < 0) return -1;
  const position = positionForBlock(state, blockIndex);
  return position ? position.line : -1;
}

function restoreAnchor(state, anchor, previousTexts = null) {
  if (!anchor) return;
  // After an action the reader asked for, the control they pressed is often
  // the thing that changed: Play becomes Pause, an unchecked box becomes
  // checked. restore() searches the whole buffer for the anchor's name, so
  // that a changed label can send the reader to an unrelated block that
  // merely contains the same word. reanchor() starts with the arithmetic
  // remap and the neighbourhood, which keeps them on the control they used;
  // restore() remains the fallback for a rebuild it cannot place at all.
  const settled = previousTexts ? state.core.reanchor(anchor, previousTexts) : null;
  const block = settled && settled.block >= 0 ? settled.block : state.core.restore(anchor);
  const line = lineForBlock(state, block);
  if (line >= 0) state.cursor = line;
  state.col = 0;
  clampScroll(state);
}

async function refresh(state, page, {
  resetCursor = false, anchor = null, previousTexts = null,
} = {}) {
  await state.core.rescan({ page });
  state.title = await readTitle(page);
  notePageVisit(state, typeof page.url === 'function' ? page.url() : '', state.title);
  if (state.core.live) state.core.live.snapshotCostMs = state.core.snapshotCostMs;
  if (resetCursor) { state.cursor = 0; state.scroll = 0; state.col = 0; }
  relayout(state);
  if (resetCursor) placeFreshDocumentCursor(state);
  if (anchor) restoreAnchor(state, anchor, previousTexts);
}

// Re-anchoring for an update the reader did not ask for. Unlike
// restoreAnchor, it never falls back to a proportional guess: if the line the
// reader was on has gone, staying put is far less disorienting than being
// silently teleported somewhere proportional.
// Searching for the anchor's text from the top of the document is wrong here:
// block text is often not unique — SOURCE is full of repeated <svg>, <h4>
// and <option value=30> — so the first match can be thousands of lines from
// where the reader actually is. Identity first, then the *nearest* text match
// searched outward from the previous position, then stay put. A live update
// must never relocate the reader across the page.
// A live update the reader did not ask for. The core decides where they
// belong now, in block space; all that is left here is finding the line that
// block starts on, and -1 meaning "stay exactly where you are".
function reanchorQuietly(state, anchor) {
  if (!anchor) return;
  const line = lineForBlock(state, state.core.reanchor(anchor).block);
  if (line >= 0) state.cursor = line;
  state.cursor = Math.min(Math.max(state.cursor, 0), Math.max(state.lines.length - 1, 0));
  clampCol(state);
  clampScroll(state);
}

// Repaints only the visible rows whose text actually changed, then puts the
// cursor back. A live update must not scroll, must not move the reader, and
// must not touch a row that still says the same thing — otherwise a braille
// display re-reads content that did not change, every tick.
function patchVisibleRows(state, previousLines) {
  const height = viewportHeight();
  let repainted = 0;

  for (let i = 0; i < height; i += 1) {
    const lineIndex = state.scroll + i;
    const now = lineIndex < state.lines.length ? renderRow(state, lineIndex) : '';
    // Past the end of the list both sides are empty; comparing against
    // undefined here would repaint every blank row on every tick.
    const before = previousLines[lineIndex] != null ? previousLines[lineIndex] : '';
    if (now === before) continue;
    writeLine(HEADER_ROWS + 1 + i, now);
    repainted += 1;
  }

  parkCursor(state);
  return repainted;
}

// Announcements go to the status line. Assertive ones interrupt; polite ones
// only surface when nothing more important is showing — the same distinction
// aria-live draws, and the reason a chat page does not shout over an error.
function announce(state, { politeness, text }) {
  if (!text) return;
  if (politeness === 'assertive' || !state.statusMsg || (state.statusHeldUntil || 0) < Date.now()) {
    state.statusHeldUntil = Date.now() + (politeness === 'assertive' ? 8000 : 4000);
    setStatus(state, text.slice(0, termSize().cols));
  } else {
    state.core.live.queue.push({ politeness, text });
    if (state.core.live.queue.length > 5) state.core.live.queue.shift();
  }
}

// Whether a polite announcement held back from the status row can be said now.
//
// A status row that something else owns — an error, or a message still inside
// its hold time — is not shouted over, so the announcement waits instead. It
// must then actually be said: a queued announcement that nothing drains is an
// announcement the page made and the reader never heard, which is what a
// reader who is pressing keys would see most of the time.
function nextPendingAnnouncement(state, now = Date.now()) {
  const live = state.core && state.core.live;
  const queue = live && live.queue;
  if (!queue || !queue.length) return null;
  if (state.statusMsg && (state.statusHeldUntil || 0) >= now) return null;
  return queue.shift();
}

// Says whatever has been waiting, as far as the row is free to say it.
function drainPendingAnnouncements(state, now = Date.now()) {
  let said = false;
  for (let item = nextPendingAnnouncement(state, now); item; item = nextPendingAnnouncement(state, now)) {
    announce(state, item);
    said = true;
  }
  return said;
}

// Records that the reader just did something. Live refreshes hold off while
// this is recent, so the buffer is never swapped mid-keystroke. It lives in
// the key handlers rather than the input loop so no call path can bypass it.
// The page can navigate without us asking: a script redirects, a video ends
// and moves on, a login completes. Until we notice, the buffer describes a
// document that no longer exists — every line refers to an element that is
// gone, so activating one fails with an evaluation error against a stale
// handle. Rebuild when the main frame lands somewhere new.
async function onExternalNavigation(state, page) {
  // Any real navigation ends the synthetic view for that tab, including one
  // that happened while the tab was in the background.
  const leftReader = page.url() !== state.core.renderedUrl
    && state.core.clearReaderView(page);
  if (leftReader && state.readerPlaces) state.readerPlaces.delete(page);
  // Every tab reports its own navigations, and only the one being read
  // should rebuild anything.
  if (page !== state.core.page) return;
  const url = page.url();
  if (url === state.core.renderedUrl) return;
  if (state.core.live && state.core.live.refreshing) return;

  // Following a fragment fires this too. Nothing was replaced — the document
  // is the one already in the buffer — so rebuilding it and resetting the
  // cursor would throw the reader to the top of a page they never left.
  // Activation moves them to the target itself; a hash changed by script
  // leaves them where they are, and the observer catches any real change.
  if (!leftReader && sameDocumentFragment(state.core.renderedUrl, url)) {
    state.core.renderedUrl = url;
    return;
  }

  // The buffer and cursor still describe the document being left. Remember
  // them under that address before renderedUrl advances to the destination.
  rememberHistoryPlace(state, page, null, state.core.renderedUrl);
  state.core.renderedUrl = url;
  log('navigation.external', { url: url.slice(0, 120) });
  try {
    await refresh(state, page, { resetCursor: true });
  } catch {
    return; // navigating again already; the next event will catch up
  }
  render(state, page);
  setStatus(state, `Page changed: ${url}`);
}

// Records that the reader touched the page, which is what keeps a live
// rebuild from swapping the buffer under them. Called from the handlers as
// well as the loop, so it says nothing about the row.
function markInput(state) {
  state.inputSeen = true;
  if (state.core) state.core.markInput();
}

// One keystroke begins. The row goes back to being about where the reader is:
// what the cursor is standing on, or nothing. The message is kept in the
// buffer, and read again with the Messages key. Answers whether the row was
// cleared, so the caller can put back what belongs there now.
//
// This is a keystroke boundary and not a general "input happened" hook: a
// handler may note input more than once while carrying out one key, and a
// status written in the middle of that is the answer to this keystroke.
//
// A message that asked for its hold has not finished being said. A live region
// announcement is the case: it arrived unasked while the reader was pressing
// keys, which is exactly when it will be followed by another key, so clearing
// it here is how it gets announced to nobody. The hold is what gives it time.
function beginKeystroke(state) {
  if (!state.statusMsg) return false;
  if ((state.statusHeldUntil || 0) >= Date.now()) return false;
  state.statusMsg = '';
  return true;
}

// Finish the status-row part of a keystroke after its action and any waiting
// announcements have had their chance to answer. In particular, do not paint
// a link fallback between clearing an old message and an action writing a new
// one: that intermediate row is visible as a screen-reader/braille flicker.
function finishKeystrokeStatus(state, page, clearedStatus) {
  drainPendingAnnouncements(state);
  if (clearedStatus && !state.statusMsg) drawStatus(state, page);
}

function keepLivePlace(state, wasNavigation) {
  return !wasNavigation && !!state.inputSeen;
}

// Puts the reader back where they were after the buffer has been rebuilt.
// The new position is worked out arithmetically from what actually changed;
// only when the rewritten region resized under the cursor is there no exact
// answer, and only then do we fall back to searching for the line. Reports
// whether the arithmetic answer was available.
// Put the cursor on the line a block starts on, or leave it exactly where it
// is when the core answered -1 for "that content is gone".
function settleCursorOn(state, blockIndex) {
  const line = lineForBlock(state, blockIndex);
  if (line >= 0) state.cursor = line;
  state.cursor = Math.min(Math.max(state.cursor, 0), Math.max(state.lines.length - 1, 0));
  clampCol(state);
  clampScroll(state);
}

function restoreCursorAfterRebuild(state, previousTexts, anchor) {
  const settled = state.core.reanchor(anchor, previousTexts);
  settleCursorOn(state, settled.block);
  return settled.exact;
}

async function runLiveRefresh(state, page) {
  const live = state.core.live;
  if (!refreshDue(live)) return;
  // A password prompt is answered while the reading loop is stopped inside
  // the navigation that raised it. The ticker is not stopped, and a repaint
  // over a half-typed password would take the prompt off the screen with the
  // reader still typing into it. The same is true of every prompt that takes
  // the keyboard for itself: a path being completed, a bookmark being named.
  if (prompting(state)) return;

  const cycle = Date.now();
  const wasNavigation = live.navigated;
  live.refreshing = true;
  live.refreshes += 1;
  live.navigated = false;

  const tPrep = Date.now();
  const previousLines = state.lines.map((_, i) => renderRow(state, i));
  const anchor = anchorFor(state);
  const prepMs = Date.now() - tPrep;

  let rebuilt;
  const tPost = Date.now();
  // Before the first keystroke there is no reader-chosen place to protect.
  // Keeping the only control from an early, partial snapshot can drag the
  // cursor to the end as the rest of an application renders above it.
  const keepPlace = keepLivePlace(state, wasNavigation);
  try {
    // Nothing to keep across a navigation: the lines the reader was among
    // belong to a document that is gone.
    rebuilt = await state.core.rebuild(anchor, { page, keepPlace });
  } catch (err) {
    live.refreshing = false;
    log('live.refresh.error', { error: String(err.message || err).slice(0, 160) });
    return;
  }
  live.snapshotCostMs = state.core.snapshotCostMs;

  if (!keepPlace) {
    state.cursor = 0;
    state.col = 0;
    state.scroll = 0;
  }
  relayout(state);
  if (keepPlace) settleCursorOn(state, rebuilt.settled.block);
  else placeFreshDocumentCursor(state);
  const remapExact = rebuilt.settled.exact;
  const regions = rebuilt.regions;
  const reanchorMs = Date.now() - tPost;
  const diffMs = 0;

  const tDraw = Date.now();
  const repainted = patchVisibleRows(state, previousLines);
  const drawMs = Date.now() - tDraw;

  live.dirty = false;
  live.mutations = 0;
  live.lastRefreshMs = Date.now();
  live.refreshing = false;

  log('live.refresh', {
    source: state.core.source,
    totalMs: Date.now() - cycle,
    snapshotMs: live.snapshotCostMs,
    prepMs,
    reanchorMs,
    diffMs,
    drawMs,
    repainted,
    remapExact,
    lines: state.lines.length,
    changedRegions: regions.length,
    cursor: state.cursor,
  });
}

// Splices replaced text straight into the buffer, skipping the snapshot.
//
// The core does the rewriting, because which block a piece of text names and
// whether the reader is standing on it are page questions, not terminal ones.
// What is left here is the one test the core cannot make: the patched text
// must still wrap to the same number of lines. A patch that reflows the
// buffer would move the reader, and moving the reader is the one thing a
// live update may not do — so it is undone and the wholesale refresh happens
// instead. Returns the indices of the blocks it changed.
function applyTextPatches(state, patches) {
  // Protection is only owed to a reader who is actually reading: outside the
  // input grace period a tick on the cursor's own line is no more disruptive
  // than one anywhere else.
  const protect = state.core.reading();
  const previousLineCount = state.lines.length;

  const patched = state.core.patchText(patches, { protect });
  if (!patched) return null;

  relayout(state);
  if (state.lines.length !== previousLineCount) {
    patched.undo();
    relayout(state);
    return null;
  }

  return patched.touched;
}

// The rows currently on screen, which is all a splice can have changed: it
// kept the line count, so nothing scrolled. Rendering the whole buffer for
// the comparison would cost more than the patch it is there to make cheap.
function visibleRowsNow(state) {
  const height = viewportHeight();
  const rows = [];
  for (let i = 0; i < height; i += 1) {
    const lineIndex = state.scroll + i;
    rows[lineIndex] = lineIndex < state.lines.length ? renderRow(state, lineIndex) : '';
  }
  return rows;
}

function onLiveEvent(state, page, payload) {
  const { announcements, patches, mutations } = state.core.classify(payload);
  count('mutations', mutations || 0);
  count('notifies');

  for (const item of announcements) announce(state, item);

  // Try the cheap path first. Splicing text in is the reader's to attempt
  // because only the reader can see the one thing that would forbid it: new
  // text that wraps to a different number of lines.
  if (patches && state.mode === 'browse' && !state.core.live.refreshing) {
    const before = visibleRowsNow(state);
    const touched = applyTextPatches(state, patches);
    if (touched) {
      const t0 = Date.now();
      const repainted = patchVisibleRows(state, before);
      state.core.recordChanges(touched.map((index) => ({ start: index, end: index })));
      count('patched');
      log('live.patch', { patches: patches.length, blocks: touched.length, repainted, ms: Date.now() - t0 });
      return;
    }
    count('patchMissed');
  }

  state.core.live.mutations += (mutations || 0);
  state.core.live.dirty = true;
}

// ---------------------------------------------------------------------------
// Page history
//
// History belongs to a tab, unlike the reader's own tab list. Each history
// entry also keeps the terminal position it was left at, so Back and Forward
// return to the line being read rather than treating a restored page as new.
// Hold live refreshes while moving so the navigation event cannot race this
// deliberate rebuild and leave the old document in the buffer.
// ---------------------------------------------------------------------------

function placesForPage(state, page) {
  if (!state.historyPlaces) state.historyPlaces = new WeakMap();
  let places = state.historyPlaces.get(page);
  if (!places) {
    places = new Map();
    state.historyPlaces.set(page, places);
  }
  return places;
}

function rememberHistoryPlace(state, page, identity = null, url = page.url()) {
  const place = { cursor: state.cursor, col: state.col, scroll: state.scroll };
  const places = placesForPage(state, page);
  if (identity) places.set(identity, place);
  if (url) places.set(`url:${url}`, place);
  return place;
}

function restoreHistoryPlace(state, page, identity = null, url = page.url()) {
  const places = placesForPage(state, page);
  const place = (identity && places.get(identity)) || (url && places.get(`url:${url}`));
  if (!place) return false;
  state.cursor = Math.min(Math.max(place.cursor, 0), Math.max(state.lines.length - 1, 0));
  state.col = place.col;
  state.scroll = place.scroll;
  clampCol(state);
  clampScroll(state);
  return true;
}

async function historyEntryIdentity(page) {
  return page.evaluate(() => globalThis.navigation?.currentEntry?.key
    ? `entry:${globalThis.navigation.currentEntry.key}` : `url:${location.href}`)
    .catch(() => `url:${page.url()}`);
}

async function rememberCurrentHistoryPlace(state, page) {
  // Every deliberate move — an address, a link, a step through history —
  // passes here, which makes it the place to say that a reader who escaped a
  // password prompt would like to be asked again. Escaping one has to stop a
  // page of thirty protected images asking thirty times; it must not mean the
  // realm can never be signed in to again.
  if (state.credentials) state.credentials.reconsider();
  const identity = await historyEntryIdentity(page);
  const place = rememberHistoryPlace(state, page, identity);
  log('history.place.remember', {
    identity, url: page.url().slice(0, 120), cursor: place.cursor, col: place.col, scroll: place.scroll,
  });
  return place;
}

function acknowledgeHistoryNavigation(state, page) {
  // The history command already rebuilt the destination and restored its
  // cursor. The live pulse still holds the URL of the page we left; if that
  // stale baseline survives, the next tick calls this a new navigation and
  // runLiveRefresh deliberately resets the cursor to zero. Advance that
  // baseline here so a later content refresh reanchors instead of going top.
  state.core.live.href = page.url();
  state.core.live.navigated = false;
}

async function traversePageHistory(page, direction, watchMs = 1500) {
  const beforeUrl = page.url();
  const beforeEntry = await page.evaluate(() =>
    (globalThis.navigation?.currentEntry ? globalThis.navigation.currentEntry.key : null));
  await page.evaluate((delta) => window.history.go(delta), direction);

  const deadline = Date.now() + watchMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const entry = await page.evaluate(() =>
      (globalThis.navigation?.currentEntry ? globalThis.navigation.currentEntry.key : null))
      .catch(() => beforeEntry);
    if (page.url() !== beforeUrl || (entry && entry !== beforeEntry)) {
      // Attached Chromium can report the new document and then leave
      // waitForLoadState waiting until its full timeout. Ask the document
      // directly instead; this is the same readiness goto(domcontentloaded)
      // waits for and works through both drivers.
      const loadDeadline = Date.now() + 15000;
      while (Date.now() < loadDeadline) {
        const ready = await page.evaluate(() => document.readyState).catch(() => '');
        if (ready === 'interactive' || ready === 'complete') break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const url = await page.evaluate(() => location.href).catch(() => null);
      if (url && typeof page.setUrl === 'function') page.setUrl(url);
      return true;
    }
  }
  return false;
}

async function moveInHistory(state, page, direction) {
  const backwards = direction < 0;
  const verb = backwards ? 'back' : 'forward';

  while (state.core.live.refreshing) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  state.core.live.refreshing = true;
  try {
    await rememberCurrentHistoryPlace(state, page);
    const moved = await traversePageHistory(page, direction);
    if (!moved) {
      setStatus(state, `No page to go ${verb} to.`);
      return;
    }
    const destinationIdentity = await historyEntryIdentity(page);
    await refresh(state, page, { resetCursor: true });
    const restored = restoreHistoryPlace(state, page, destinationIdentity);
    acknowledgeHistoryNavigation(state, page);
    render(state, page, { force: true });
    setStatus(state, `Went ${verb} to ${page.url()}`);
    log('history.move', {
      direction, url: page.url().slice(0, 120), destinationIdentity,
      restored, cursor: state.cursor, col: state.col, scroll: state.scroll,
    });
  } catch (err) {
    setStatus(state, `Could not go ${verb}: ${err.message.split('\n')[0]}`);
    log('history.failed', { direction, error: String(err.message || err).slice(0, 160) });
  } finally {
    state.core.live.refreshing = false;
  }
}

// ---------------------------------------------------------------------------
// Tabs
//
// A link with target="_blank" opens a tab and the browser moves to it, which
// for a sighted user is the whole story. Here the reader was left on the page
// they had, reading something the browser had already left behind, with no
// way to reach what had just opened.
//
// So new tabs are followed when the browser gives them focus, and `<` and `>`
// step between everything open. Tabs from every window appear in that list:
// both protocols report tabs without saying which window they sit in, and for
// reading purposes a window is just somewhere else a tab can be.
// ---------------------------------------------------------------------------

// Pages we have already wired navigation events to. Attaching twice would
// rebuild the buffer twice for one navigation.
const attachedPages = new WeakSet();

// How long a newly opened tab is given to become the one on screen before we
// conclude it opened in the background.
const NEW_TAB_SETTLE_MS = 1200;

// Where each tab was left. A tab is not a document, and moving between tabs
// is not moving between pages in one tab: the reader expects to come back to
// the line they were on, even when the other tab is a different address and
// its buffer was rebuilt from scratch.
function rememberTabPlace(state, page) {
  if (!page) return null;
  if (!state.tabPlaces) state.tabPlaces = new WeakMap();
  try {
    const place = {
      url: page.url(), cursor: state.cursor, col: state.col, scroll: state.scroll,
    };
    state.tabPlaces.set(page, place);
    return place;
  } catch {
    return null;
  }
}

function restoreTabPlace(state, page) {
  if (!state.tabPlaces || !page) return false;
  const place = state.tabPlaces.get(page);
  if (!place) return false;
  let url;
  try { url = page.url(); } catch { return false; }
  // A tab that navigated while it was in the background is a different
  // document now; its old line number would point at something else.
  if (place.url !== url) return false;
  state.cursor = Math.min(Math.max(place.cursor, 0), Math.max(state.lines.length - 1, 0));
  state.col = place.col;
  state.scroll = place.scroll;
  clampCol(state);
  clampScroll(state);
  return true;
}

async function switchToTab(state, page, { note = '' } = {}) {
  if (!page || page === state.core.page) return false;

  const previous = state.core.page;
  rememberTabPlace(state, previous);
  if (previous && previous !== page) state.previousTab = previous;
  await state.core.adoptTab(page);

  if (!attachedPages.has(page)) {
    attachedPages.add(page);
    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return;
      armFrame(frame).catch(() => {});
      onExternalNavigation(state, page).catch(() => {});
    });
  }

  await attachLive(state, page);
  // The buffer described a different tab, so it has to be rebuilt; the tab's
  // own remembered place puts the reader back where they left it.
  await refresh(state, page, { resetCursor: true });
  const restored = restoreTabPlace(state, page);
  render(state, page, { force: true });

  const { position, of } = state.core.where(page);
  const label = await state.core.tabLabel(page);
  setStatus(state, note
    ? `${note} — tab ${position} of ${of}: ${label}`
    : `Tab ${position} of ${of}: ${label}`);
  log('tab.switch', {
    position, of, restored, cursor: state.cursor, url: page.url().slice(0, 120),
  });
  return true;
}

async function cycleTab(state, direction) {
  const next = state.core.nextTab(direction);
  if (!next) {
    setStatus(state, 'Only one tab open.');
    return;
  }
  await switchToTab(state, next);
}

function focusAddressBar(state, page, text = page.url()) {
  state.mode = 'address';
  state.address = { text, caret: text.length, scroll: 0 };
  drawHint(state);
  drawAddress(state, page, { force: true });
}

async function openNewTab(
  state, switchTab = switchToTab, focusAddress = focusAddressBar,
) {
  try {
    const page = await state.core.newTab();
    await switchTab(state, page, { note: 'Opened a new tab' });
    // A browser's new-tab command leaves the user in a blank location bar,
    // ready to type where to go. about:blank is the page's internal address,
    // not text the user should have to erase first.
    focusAddress(state, page, '');
  } catch (err) {
    setStatus(state, `Could not open a new tab: ${err.message.split('\n')[0]}`);
  }
}

// Closing the tab the reader is on, which is only ever theirs to ask for.
//
// The last tab is not closed. A reader left with no tab has no page, no
// buffer and nothing to move to — the browser would still be running with
// nothing in it — so the key does nothing and says why. Quitting is `q`.
async function closeCurrentTab(state) {
  const current = state.core.page;
  const next = state.core.tabAfter(current);
  if (!next) {
    setStatus(state, 'This is the only tab open — press q to quit.');
    return;
  }

  const { of } = state.core.where(current);
  const label = await state.core.tabLabel(current);

  try {
    await state.core.closeTab(current);
  } catch (err) {
    setStatus(state, `Could not close this tab: ${err.message.split('\n')[0]}`);
    return;
  }

  log('tab.close', { of, url: current.url ? String(current.url()).slice(0, 120) : '' });
  await switchToTab(state, next, { note: `Closed "${label}"` });
}

// A tab that opens and takes the screen is followed, because the browser has
// already moved and the reader should be where the browser is. One that opens
// behind is announced and left alone — nothing moves the reader without
// saying so.
async function onNewTab(state, page) {
  if (!state.ready || page === state.core.page) return;

  await new Promise((r) => setTimeout(r, NEW_TAB_SETTLE_MS));
  if (page === state.core.page || (page.isClosed && page.isClosed())) return;

  const foreground = await state.core.isForeground(page);
  log('tab.opened', { url: page.url().slice(0, 120), foreground });

  if (foreground) {
    await switchToTab(state, page, { note: 'Followed a new tab' });
    return;
  }
  const label = await state.core.tabLabel(page);
  setStatus(state, `A new tab opened in the background: ${label} — press > to reach it.`);
}

// ---------------------------------------------------------------------------
// Reaching the end of a feed
//
// A feed has no bottom, it has a scroll position. On Reddit, a search results
// page, a long comment thread, the posts below the fold are not in the
// document at all until something scrolls towards them — and this reader
// never scrolls, because it reads the document rather than the window onto
// it. So the last line of the buffer is not the end of the page, and from
// the reader's side the two are indistinguishable: the list simply stops,
// with no hint that there was ever more.
//
// Pressing down at the last line asks for the rest. We scroll the page to
// its bottom, wait briefly for whatever that triggers, and rebuild. New
// lines land below the cursor, which does not move until they arrive.
// ---------------------------------------------------------------------------

async function loadMore(state, page) {
  if (state.loadingMore) return;

  // Already asked, already answered. The reader gets the truth immediately
  // instead of the same two and a half seconds of waiting for it.
  if (state.core.noMoreToLoad()) {
    setStatus(state, 'End of page.');
    return;
  }

  state.loadingMore = true;
  // Hold off the live refresh: the page is about to mutate heavily, and a
  // rebuild landing in the middle of this one would fight with it.
  const wasRefreshing = state.core.live.refreshing;
  state.core.live.refreshing = true;
  setStatus(state, 'Loading more…');

  const t0 = Date.now();
  const linesBefore = state.lines.length;
  let asked;

  try {
    asked = await state.core.askForMore(page);
  } catch (err) {
    state.loadingMore = false;
    state.core.live.refreshing = wasRefreshing;
    setStatus(state, 'Could not ask the page for more.');
    log('loadmore.error', { error: String(err.message || err).slice(0, 160) });
    return;
  }

  // Nothing changed, so there is nothing to rebuild — and a rebuild here does
  // not merely cost a snapshot for no gain, it can lose content. The core has
  // put the scroll back and remembered the answer.
  if (!asked.changed) {
    state.loadingMore = false;
    state.core.live.refreshing = wasRefreshing;
    log('loadmore', {
      ms: Date.now() - t0, changed: false, scrollable: asked.scrollable,
      scrolled: asked.target, added: 0, lines: state.lines.length,
    });
    setStatus(state, 'End of page.');
    return;
  }

  const screen = screenBefore(state);
  const previousTexts = state.core.blocks.map((b) => b.text);
  const anchor = anchorFor(state);

  try {
    await refresh(state, page);
  } catch (err) {
    log('loadmore.error', { error: String(err.message || err).slice(0, 160) });
  }
  restoreCursorAfterRebuild(state, previousTexts, anchor);

  const added = state.lines.length - linesBefore;
  state.core.live.lastPulseMs = 0; // the fingerprint is stale now; re-baseline it
  state.core.live.refreshing = wasRefreshing;
  state.loadingMore = false;

  repaintList(state, page, screen);
  log('loadmore', { ms: Date.now() - t0, changed: true, scrolled: asked.target, added, lines: state.lines.length });

  if (added > 0) {
    // The reader asked to move down, so move down — onto the first of what
    // just arrived, which is where they were headed.
    moveSelection(state, state.cursor + 1, page);
    setStatus(state, `${added} more line${added === 1 ? '' : 's'}.`);
  } else {
    // The page changed but said nothing worth reading: trackers, a spinner.
    setStatus(state, 'Nothing more to read.');
  }
}

function atEnd(state) {
  return state.cursor >= state.lines.length - 1;
}

// A steady tick, deliberately not a debounce. Under continuous mutation a
// debounced timer is reset before it ever fires, so refreshes never happen at
// all — which is exactly what a page with a clock produces.
// Notices a page that changed without telling anyone, and revives the
// observer if the document it was watching has been replaced.
// A pulse that found nothing is the normal case and not worth a line each
// second; one that found something, or was slow enough to be worth knowing
// about on this page, is.
async function pulseLive(state, page) {
  // A tab can go away underneath the reader: the page closes itself, or it is
  // closed in the browser. The buffer then describes a tab that no longer
  // exists and every command against it fails, so move to one that does.
  if (page.isClosed && page.isClosed()) {
    log('tab.closed', { remaining: state.core.tabs().filter((other) => other !== page).length });
    // The same recovery a key uses: prefer the tab this one was opened from,
    // then an ordinary tab, and open a fresh one only when none is left.
    await containFrameLoss(state, page);
    return;
  }

  const result = await pulse(page, state.core.live);
  if (result && (result.changed || result.navigated || result.rearmed || result.ms > 50)) {
    log('live.pulse', result);
  }
  // A pulse that cannot run at all is worth knowing about: it is the safety
  // net, and a silent one is no net.
  if (state.core.live.pulseErrors) {
    count('pulseErrors', state.core.live.pulseErrors);
    state.core.live.pulseErrors = 0;
  }
}

function startLiveTicker(state, page) {
  if (state.core.live.ticker) return;
  state.core.live.ticker = setInterval(() => {
    // state.core.page rather than the page this was started for: the reader can
    // move to another tab, and the ticker has to follow them there.
    // Collected before pulsing, so a change the observer already saw is in
    // hand before we go asking whether anything changed.
    state.core.collectLive(state.core.page)
      .then(() => pulseLive(state, state.core.page))
      .then(() => runLiveRefresh(state, state.core.page))
      // An announcement held back while the row was busy is said as soon as
      // it is free, even when no key arrives to prompt it.
      .then(() => drainPendingAnnouncements(state))
      .catch(() => {});
  }, TICK_MS);
  if (state.core.live.ticker.unref) state.core.live.ticker.unref();
  log('live.ticker.start', { everyMs: TICK_MS });
}

async function attachLive(state, page) {
  log('live.attach', await state.core.attachLive(page, (payload) => onLiveEvent(state, page, payload)));
  startLiveTicker(state, page);
}

// Records which parts of the page changed as a result of an action, so a
// button that updates something far from the cursor is not silent.
function noteChanges(state, previousTexts) {
  return state.core.noteChanges(previousTexts);
}

function jumpToChange(state, page, direction = 1) {
  // Resolved against the buffer as it stands now, and in document order, so
  // repeated presses walk down the page rather than around the order things
  // happened to arrive in.
  const targets = state.core.changeTargets();
  if (!targets.length) {
    setStatus(state, 'No recorded changes.');
    return;
  }
  const count = targets.length;
  state.core.changeIndex = (state.core.changeIndex + direction + count) % count;
  const target = targets[state.core.changeIndex];
  const lineIndex = lineForBlock(state, target.block);
  if (lineIndex < 0) {
    setStatus(state, 'Changed area is no longer present.');
    return;
  }
  moveSelection(state, lineIndex, page, 0);
  setStatus(state, `Change ${state.core.changeIndex + 1} of ${count} (${target.size} line${target.size === 1 ? '' : 's'}).`);
}

// ---------------------------------------------------------------------------
// Key handling
// ---------------------------------------------------------------------------

function drawLinkNumberPrompt(state) {
  const text = `Follow link (or goto link or page) number: ${state.linkNumber.text}`;
  writeStatusRow(state, text);
  moveCursor(statusRow(), Math.min(text.length + 1, termSize().cols));
}

function openLinkNumberPrompt(state, digits = '') {
  const map = new Map();
  const targets = [];
  const add = (number, block, line, col) => {
    if (!number || !block || map.has(number)) return;
    map.set(number, block);
    targets.push({ number, block, line, col });
  };
  for (let lineIndex = 0; lineIndex < state.lines.length; lineIndex += 1) {
    const line = state.lines[lineIndex];
    // A composite paragraph or table row can hold several numbers, so they
    // come from its spans rather than from the line.
    if (line.spans) {
      for (const span of line.spans) add(span.displayNumber, state.core.blocks[span.blockIndex], lineIndex, span.start);
      continue;
    }
    if (line.displayNumber) add(line.displayNumber, state.core.blocks[line.blockIndex], lineIndex, 0);
  }
  state.mode = 'number';
  state.linkNumber = {
    text: digits === '0' ? '' : digits,
    map, targets, cursor: state.cursor, col: state.col || 0,
  };
  drawHint(state);
  drawLinkNumberPrompt(state);
}

// ---------------------------------------------------------------------------
// A popup is a mode
//
// A menu the page drew is a window with its own keys, and in Lynx q closes it
// rather than quitting the browser. Here it lives in the buffer like anything
// else, so the browse map would otherwise read q as quit and take the reader
// out of the program while they meant to shut the menu they are standing in.
//
// Only the closing keys are taken. Movement, activation and everything else
// fall through to the ordinary map, so a reader who wants to walk away from an
// open menu still can, and a page cannot trap them by drawing one.
// ---------------------------------------------------------------------------

// Ctrl+C is the terminal's own interrupt, and no page may swallow it: with it
// the reader can always get out, whatever has been drawn over the screen.
const ALWAYS_QUIT = '\x03';

// Whether a popup is open and still has entries to stand in. The core holds
// the control that opened it; the entries are blocks tagged with its id.
function popupIsOpen(state) {
  return !!(state.core && state.core.popup && state.core.popupAt() >= 0);
}

// What a key means while that popup is open: close it, quit for real, or fall
// through to the browse map. Lynx's popup cancels on its quit and abort
// functions, so all three readings of "leave" close the menu; only the
// terminal's own interrupt leaves the program. Escape closes it whatever it is
// bound to, because a menu that could not be shut would be a trap.
function popupKey({ action, chunk, contextAction, escape = false }) {
  if (escape || action === 'close-popup') return 'close';
  if (contextAction === 'cancel') return 'close';
  if (action === 'quit' || action === 'confirm-quit' || action === 'abort') {
    return chunk === ALWAYS_QUIT ? 'quit' : 'close';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Running a command by name
//
// The keyboard screen lists every action the interface offers, including the
// ones a reader has not bound. `:` opens the same list as a typed line: Tab
// completes a prefix, Enter runs the action, and the action is then dispatched
// through the browse map as though its key had been pressed.
// ---------------------------------------------------------------------------

function commandChoices(keys) {
  const names = keys.functionNames || new Map();
  return keys.actions.map((action) => ({
    name: names.get(action.id) || action.label,
    id: action.id,
    aliases: [action.label, action.id],
  }));
}

function commandMatches(keys, text) {
  const needle = text.trim().toLowerCase();
  if (!needle) return [];
  const choices = commandChoices(keys);
  const matches = choices.filter((choice) => choice.name.toLowerCase().startsWith(needle));
  if (matches.length) return matches;
  return choices.filter((choice) =>
    choice.aliases.some((alias) => alias.toLowerCase().startsWith(needle)));
}

function commandExact(keys, text) {
  const needle = text.trim().toLowerCase();
  const choices = commandChoices(keys);
  return choices.find((choice) => choice.name.toLowerCase() === needle)
    || choices.find((choice) =>
      choice.aliases.some((alias) => alias.toLowerCase() === needle))
    || null;
}

function commonPrefix(left, right) {
  let index = 0;
  while (index < left.length && index < right.length && left[index] === right[index]) {
    index += 1;
  }
  return left.slice(0, index);
}

// What Tab fills in: the whole name when one action matches, otherwise the
// part every matching name shares. Aliases are a fallback, so a prefix of an
// id still finds its action when no displayed name starts that way.
function commandCompletion(keys, text) {
  const matches = commandMatches(keys, text);
  const names = [...new Set(matches.map((choice) => choice.name))];
  if (!names.length) return { text, matches: [] };
  if (names.length === 1) return { text: names[0], matches: names };
  const prefix = names.reduce((left, right) => commonPrefix(left, right));
  return { text: prefix.length > text.length ? prefix : text, matches: names };
}

function focusCommandLine(state) {
  state.mode = 'command';
  state.line = { label: 'Command', buffer: { text: '', caret: 0 } };
  state.commandNote = null;
  drawHint(state);
  drawLinePrompt(state);
}

async function handleCommandKey(chunk, state, page) {
  markInput(state);
  const prompt = state.line;
  if (!prompt) { state.mode = 'browse'; return; }
  const buffer = prompt.buffer;
  const keys = state.keys || FALLBACK_KEYMAP;

  if (keyIs(chunk, 'Escape', state) || keyIs(chunk, 'Ctrl+C', state)) {
    state.mode = 'browse';
    state.line = null;
    state.commandNote = null;
    drawHint(state);
    setStatus(state, 'Command cancelled.');
    return;
  }

  if (chunk === '\t') {
    const completion = commandCompletion(keys, buffer.text);
    buffer.text = completion.text;
    buffer.caret = completion.text.length;
    if (completion.matches.length > 1) {
      state.commandNote = `Matches: ${completion.matches.join(', ')}`;
    } else if (!completion.matches.length) {
      state.commandNote = buffer.text.trim()
        ? `No command starts with "${buffer.text}".`
        : 'Type a command name.';
    } else {
      state.commandNote = null;
    }
    drawHint(state);
    drawLinePrompt(state);
    return;
  }

  if (chunk === '\r' || chunk === '\n') {
    const text = buffer.text.trim();
    let choice = commandExact(keys, text);
    const matches = commandMatches(keys, text);
    if (!choice && matches.length === 1) choice = matches[0];
    if (!choice) {
      if (!text) state.commandNote = 'Type a command name.';
      else if (!matches.length) state.commandNote = `No command starts with "${text}".`;
      else state.commandNote = `Matches: ${matches.map((entry) => entry.name).join(', ')}`;
      drawHint(state);
      drawLinePrompt(state);
      return;
    }

    state.mode = 'browse';
    state.line = null;
    state.commandNote = null;
    drawHint(state);
    if (choice.id.startsWith('edit-')) {
      setStatus(state, `${choice.name} is only available while editing.`);
      return;
    }
    return handleBrowseKey('', state, page, choice.id);
  }

  state.commandNote = null;
  const editing = editAction(chunk, keys);
  if (editing) applyBufferEdit(buffer, editing);
  else if (keyIs(chunk, 'Ctrl+L', state)) {
    buffer.text = '';
    buffer.caret = 0;
  } else if (!chunk.startsWith(ESC) && chunk >= ' ') {
    buffer.text = buffer.text.slice(0, buffer.caret) + chunk + buffer.text.slice(buffer.caret);
    buffer.caret += chunk.length;
  }
  drawHint(state);
  drawLinePrompt(state);
}

async function handleBrowseKey(chunk, state, page, actionOverride = null) {
  markInput(state);
  if (!actionOverride && LYNX_ACTIONS.digit(chunk, state)) return;
  const action = actionOverride || (state.keys || FALLBACK_KEYMAP).actionFor(chunk);
  if (popupIsOpen(state)) {
    const contextAction = contextNavigationAction(chunk, state);
    const popup = popupKey({
      action, chunk, contextAction, escape: keyIs(chunk, 'Escape', state),
    });
    if (popup === 'quit') return 'quit';
    if (popup === 'close') return closePopup(state, page);
  }
  if (action === 'quit') return 'quit';
  // Lynx tells quitting apart from aborting: QUIT asks first, ABORT does not.
  if (action === 'abort') return 'quit';
  if (action === 'confirm-quit') {
    return await askYesNo(state, 'Are you sure you want to quit?', { defaultYes: true })
      ? 'quit' : undefined;
  }
  // The actions only Lynx has. link-number is handled here without the
  // interface gate because the action exists only in the Lynx map.
  if (await LYNX_ACTIONS.action(action, state, page)) return;

  // A reader inside a menu must always have a way out that also shuts it,
  // rather than one that leaves it open and them somewhere else.
  if (action === 'close-popup' && state.core.popup) return closePopup(state, page);

  if (action === 'location-bar' || action === 'goto' || action === 'location-edit') {
    focusAddressBar(state, page, action === 'goto' ? '' : page.url());
    return;
  }

  // ELGOTO: the link's own address, which is not the document's. A reader who
  // wants to see where a link really goes before following it, or to change
  // one part of it, gets the address in front of them.
  if (action === 'link-address') {
    const item = itemUnderCursor(state);
    if (!item || !item.href) {
      setStatus(state, 'Move to a link before editing its address.');
      return;
    }
    focusAddressBar(state, page, item.href);
    return;
  }

  if (action === 'command') {
    focusCommandLine(state);
    return;
  }

  if (action === 'keyboard-wizard') {
    // The live ticker must not paint while the wizard has the screen. Let an
    // in-flight refresh finish first, then hold later snapshots and text
    // patches until the page view returns.
    state.mode = 'keyboard';
    if (state.screens) state.screens.push({ mode: 'keyboard', kind: 'wizard' });
    while (state.core.live.refreshing) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    state.core.live.refreshing = true;
    let saved;
    try {
      // The wizard uses this session's screen rather than taking one of its
      // own, so whatever it draws has to be replaced by the page afterwards.
      saved = await runKeyWizard({ keymap: state.keys, reader: state.keyReader, altScreen: false });
    } finally {
      state.core.live.refreshing = false;
      state.mode = 'browse';
      if (state.screens) state.screens.pop('keyboard');
    }
    // A resize during the wizard changed the geometry, and either way the rows
    // it wrote are not the page. Clearing first is what options does for the
    // same reason: a forced render alone leaves the address row untouched when
    // its text did not change, and never writes the blank row under the hint.
    relayout(state);
    writeTerminal('\x1b[2J');
    render(state, page, { force: true });
    setStatus(state, saved ? 'Keyboard shortcuts saved.' : 'Keyboard shortcuts unchanged.');
    return;
  }

  if (action === 'refresh') {
    if (state.core.readerView && state.core.readerView(page)) {
      return toggleReaderMode(state, page, { refreshReader: true });
    }
    const previous = state.core.blocks.map((b) => b.text);
    const anchor = anchorFor(state);
    const screen = screenBefore(state);
    await refresh(state, page, { anchor });
    noteChanges(state, previous);
    repaintList(state, page, screen);
    setStatus(state, 'Rescanned.');
    return;
  }

  if (action === 'reload-page') return reloadPage(state, page);
  if (action === 'reload-no-cache') return reloadPage(state, page, { ignoreCache: true });
  if (action === 'reader-mode') return toggleReaderMode(state, page);
  if (action === 'print-page') { openPrint(state, page); return; }
  if (action === 'interrupt') return interruptLoading(state, page);

  // Cycle views, keeping the reader on the same content.
  //
  // The place is taken before the switch and put back after it, by element
  // rather than by line number: the same page is 135 lines of accessibility
  // tree and 1500 lines of markup, so nothing about a line number survives
  // the crossing. Where the element cannot be matched — Playwright's
  // accessibility tree has no element references to match against — the
  // reader is told their place could not be kept rather than left to work
  // out why they are somewhere else.
  if (action === 'cycle-view' || action === 'source-view') {
    const viewportRow = state.cursor - state.scroll;
    const anchor = anchorFor(state);
    // The place code describes lines in terms of the view they came from,
    // which is the block list and source in effect — not the core, which has
    // already moved on by the time the place is put back.
    const before = viewOf(state);
    const place = await withTimeout(
      capturePlace(before, (item) => state.core.handleFor(item, page)),
      ACTION_TIMEOUT_MS, 'Marking your place',
    ).catch(() => null);

    const cycle = state.sources;
    if (action === 'source-view') {
      if (state.core.source === 'source') {
        state.core.source = state.lynxPresentationSource || cycle[0];
      } else {
        state.lynxPresentationSource = state.core.source;
        state.core.source = cycle.includes('source') ? 'source' : state.core.source;
      }
    } else {
      state.core.source = cycle[(cycle.indexOf(state.core.source) + 1) % cycle.length];
    }
    await refresh(state, page);

    const after = viewOf(state);
    const kept = await withTimeout(
      restorePlace(after, page, place), ACTION_TIMEOUT_MS, 'Finding your place',
    ).catch(() => null);
    state.cursor = after.cursor;
    state.col = after.col;
    if (!kept) restoreAnchor(state, anchor);
    clampCol(state);
    preserveViewportRow(state, viewportRow);

    render(state, page);
    setStatus(state, kept === 'exact' || (!place && !kept)
      ? `${SOURCE_LABELS[state.core.source]} view.`
      : `${SOURCE_LABELS[state.core.source]} view — nearest place.`);
    return;
  }

  // Diagnostic layouts keep the same view and change only how its blocks are
  // linearized. The page-side extractor is asked for geometry when the order
  // is not default, so returning to default removes that cost again. The
  // element is kept across the rebuild exactly as it is across a view switch:
  // the line number is meaningless once the order changes.
  if (action === 'layout-default' || action === 'layout-container' || action === 'layout-rectangle') {
    const mode = action.slice('layout-'.length);
    // Geometry extraction can be the slow part of this command. Replace the
    // stale previous message while it runs without making every key flash a
    // generic progress row.
    paintRow(state, 'Working…');
    const viewportRow = state.cursor - state.scroll;
    const anchor = anchorFor(state);
    const before = viewOf(state);
    const place = await withTimeout(
      capturePlace(before, (item) => state.core.handleFor(item, page)),
      ACTION_TIMEOUT_MS, 'Marking your place',
    ).catch(() => null);

    state.core.layoutOrder = mode;
    await refresh(state, page);

    const after = viewOf(state);
    const kept = await withTimeout(
      restorePlace(after, page, place), ACTION_TIMEOUT_MS, 'Finding your place',
    ).catch(() => null);
    state.cursor = after.cursor;
    state.col = after.col;
    if (!kept) restoreAnchor(state, anchor);
    clampCol(state);
    preserveViewportRow(state, viewportRow);

    render(state, page);
    setStatus(state, kept === 'exact' || (!place && !kept)
      ? `Layout: ${LAYOUT_LABELS[mode]}.`
      : `Layout: ${LAYOUT_LABELS[mode]} — nearest place.`);
    return;
  }

  // Moving past the last line is how the reader asks a feed for more.
  if (action === 'next-line') {
    if (atEnd(state)) return loadMore(state, page);
    return moveSelection(state, state.cursor + 1, page);
  }
  if (action === 'previous-line') return moveSelection(state, state.cursor - 1, page);
  if (action === 'next-character') return moveCaretRight(state, page);
  if (action === 'previous-character') return moveCaretLeft(state, page);
  if (action === 'next-screen') {
    if (atEnd(state)) return loadMore(state, page);
    return moveScreen(state, 1, page);
  }
  if (action === 'previous-screen') return moveScreen(state, -1, page);
  // Lynx moves half a page with '(' and ')'. The step is counted in lines,
  // where a screen's step is one line short of its height so that the reader
  // keeps a line of context across the join.
  if (action === 'next-half-screen') {
    return moveScreen(state, 1, page, viewportHeight(), Math.max(1, Math.floor(viewportHeight() / 2)));
  }
  if (action === 'previous-half-screen') {
    return moveScreen(state, -1, page, viewportHeight(), Math.max(1, Math.floor(viewportHeight() / 2)));
  }
  if (action === 'top') return moveSelection(state, 0, page);
  if (action === 'bottom') return moveSelection(state, state.lines.length - 1, page);
  if (action === 'line-start') return moveSelection(state, state.cursor, page, 0);
  if (action === 'line-end') {
    const line = currentLine(state);
    return moveSelection(state, state.cursor, page, line ? line.text.length - 1 : 0);
  }

  if (action === 'history-back') return moveInHistory(state, page, -1);
  if (action === 'history-forward') return moveInHistory(state, page, 1);

  if (action === 'bookmarks') return openLibrary(state, page, 'bookmarks');
  if (action === 'add-bookmark') return bookmarkPage(state, page);
  if (action === 'messages') return openMessages(state, page);

  if (action === 'visited-links') return openVisitedLinks(state, page);
  if (action === 'session-history') return openSessionHistory(state, page);
  // A list command named from the command line while a page is being read.
  // Its key belongs to the list keyboard; there is no row to remove here, so
  // say where it becomes meaningful with the reader's own bindings.
  if (action === 'delete-bookmark') {
    setStatus(state, `Open the bookmarks list with ${actionKeyLabel(state, 'bookmarks', 'Ctrl+O')}, `
      + `select a bookmark, then press ${actionKeyLabel(state, 'delete-bookmark', 'Alt+D')}.`);
    return;
  }
  if (action === 'history') return openLibrary(state, page, 'history');
  if (action === 'downloads') return openLibrary(state, page, 'downloads');
  if (action === 'list-links') return openLinkList(state, page, false);
  if (action === 'list-addresses') return openLinkList(state, page, true);
  if (action === 'download-link') return downloadCurrentLink(state, page);

  if (action === 'new-tab') return openNewTab(state);
  if (action === 'next-tab') return cycleTab(state, 1);
  if (action === 'previous-tab') return cycleTab(state, -1);
  if (action === 'close-tab') return closeCurrentTab(state);

  if (action === 'next-change') return jumpToChange(state, page, 1);
  if (action === 'previous-change') return jumpToChange(state, page, -1);

  if (action === 'document-info') return openDocumentInfo(state, page);

  if (action === 'where') {
    const block = currentBlock(state);
    const total = state.lines.length;
    const role = block && block.item ? block.item.role : 'nothing';
    setStatus(
      state, `line ${state.cursor + 1}/${total}, column ${state.col + 1} — ${role}.`,
    );
    return;
  }

  // A page that updates itself is not always welcome: a clock or a ticker
  // would keep marking changes while you are trying to read something else.
  if (action === 'toggle-live') {
    state.core.live.enabled = !state.core.live.enabled;
    setStatus(state, state.core.live.enabled
      ? 'Live updates on.'
      : 'Live updates off — press r to refresh manually.');
    return;
  }

  // A row that speaks is not always wanted. Turning it off leaves the last
  // message standing, which is what the row said before any of this existed.
  if (action === 'toggle-link-address') {
    state.linkAddress = !state.linkAddress;
    setStatus(state, state.linkAddress
      ? 'Link addresses on.'
      : 'Link addresses off.');
    return;
  }

  // The host is news only when it changes. Saying it on every link of a site
  // the reader is already reading is a sentence of nothing, over and over.
  if (action === 'toggle-short-links') {
    state.shortLinks = !state.shortLinks;
    setStatus(state, state.shortLinks
      ? 'Short link addresses on — links on this site say their path alone.'
      : 'Short link addresses off — links say their full address.');
    return;
  }

  if (action === 'real-click') return clickAsHuman(state, page);

  if (action === 'hover-line') return hoverAsHuman(state, page);

  if (action === 'page-keyboard') {
    // Key repeat can leave another copy of the exit chord queued behind the
    // one that just left page mode. Without this short guard that copy is
    // handled in browse mode and immediately puts the reader back in.
    if ((state.pageKeyboardExitUntil || 0) > Date.now()) return;
    state.mode = 'page';
    drawHint(state);
    const exit = actionKeyLabel(state, 'page-keyboard', 'Alt+K');
    setStatus(state, `Webpage keyboard on — Space can play or pause and m can mute or unmute; ${exit} returns to reading.`);
    return;
  }

  if (action === 'find-forward' || action === 'find-backward') {
    state.mode = 'find';
    state.find = { text: '', caret: 0, direction: action === 'find-forward' ? 1 : -1 };
    drawHint(state);
    drawFind(state);
    return;
  }

  if (action === 'repeat-find' || action === 'repeat-find-forward' || action === 'repeat-find-backward') {
    if (!state.lastFind) {
      setStatus(state, 'Nothing searched for yet — press / to search.');
      return;
    }
    const direction = action === 'repeat-find-backward'
      ? -1 : action === 'repeat-find-forward' ? 1 : state.lastFind.direction;
    state.lastFind.direction = direction;
    return runSearch(state, page, state.lastFind.text, direction);
  }

  if (action === 'first-focusable' || action === 'last-focusable') {
    const direction = action === 'first-focusable' ? 1 : -1;
    const found = focusableEdge(state, direction);
    if (!found) {
      setStatus(state, 'No links or form controls in this document.');
      return;
    }
    moveSelection(state, found.line, page, found.col);
    return;
  }

  if (action === 'next-paragraph' || action === 'previous-paragraph') {
    const direction = action === 'next-paragraph' ? 1 : -1;
    return jumpTo(state, page, findParagraph(state, direction), 'paragraph', direction);
  }

  if (QUICK_ACTIONS[action]) {
    const spec = QUICK_ACTIONS[action];
    const found = findQuickNav(state, spec.match, spec.direction, { sameLine: spec.sameLine });
    jumpTo(state, page, found, spec.label, spec.direction);
    await LYNX_ACTIONS.afterQuickNav(found, state, page);
    return;
  }

  if (action === 'browser-question') return reopenPendingDialog(state, page);
  if (action === 'activate') return activateCurrent(state, page);

  // An escape sequence nobody claimed is almost always a key this reader
  // could support and does not recognise from this terminal. Silence gives a
  // blind reader nothing to go on; the log gives the bytes.
  if (chunk.startsWith(ESC)) log('key.unknown', { bytes: JSON.stringify(chunk) });
}

// ---------------------------------------------------------------------------
// Fragment links
//
// "Skip to content" is the first link on most pages and the one a screen
// reader user hits first. It points at a fragment — href="#main-content" —
// and in a graphical browser it scrolls there and moves focus.
//
// Here it did the opposite of what it says. Clicking it changed the URL, so
// activation read that as a navigation, rebuilt the buffer and reset the
// cursor: the reader asked to skip the navigation and was sent to the very
// top of it instead.
//
// The buffer has no notion of document position to jump to — the AX view has
// no node identity at all — so the target is located the way everything else
// here is, by its content: ask the page what text sits at that fragment, and
// find that text in the buffer.
// ---------------------------------------------------------------------------

async function jumpToFragment(state, page, hash) {
  const blockIndex = await state.core.blockAtFragment(hash, page);
  if (blockIndex < 0) return false;

  const line = state.lines.findIndex((l) => l.blockIndex === blockIndex && !l.continuation);
  if (line < 0) return false;

  moveSelection(state, line, page);
  return true;
}

// Move only to an exact element represented in this view. Focus is the page's
// explicit keyboard destination; guessing at a nearby line would turn that
// useful signal into an unexplained jump. The element-handle half — polling
// the page for where focus landed, then resolving it to a block — lives on
// the core, which owns the handles; what is left here is the reader's own
// half: putting the cursor on the line and saying what it was.
async function followActivationFocus(state, page, focused) {
  const block = await state.core.focusDestinationBlock(focused).catch(() => -1);
  if (block < 0) return null;
  const line = lineForBlock(state, block);
  if (line < 0) return null;
  const item = state.core.blocks[block] && state.core.blocks[block].item;
  moveSelection(state, line, page, 0);
  return item && item.name ? item.name : state.core.blocks[block].text;
}

async function beginTyping(state, page, item) {
  const info = await state.core.fieldForTyping(item, page);
  if (!info) return false;

  state.mode = 'type';
  state.typing = {
    item, text: info.text, caret: info.caret, drawn: null,
    // Enter is a line break in this field, not a submission.
    multiline: !!info.multiline,
  };
  drawHint(state);
  state.typing.drawn = typingText(state).text;
  writeLine(lineRow(state, state.cursor), state.typing.drawn);
  return true;
}

// A control's document was removed while the reader was on it. The action
// cannot be completed through an element that no longer exists, and the raw
// protocol error names a discarded browsing context that means nothing to the
// reader. Read the page again, keep the place when the remap can, and say what
// happened. The reader can press the control again if it is still there.
async function recoverGoneFrame(state, page, item, previousTexts, anchor, event) {
  const name = item && item.name ? item.name : 'that control';
  const inFrame = !!(item && item.frame && item.frame !== page.mainFrame());
  log(event, {
    name: String(name).slice(0, 80), source: state.core.source, inFrame,
  });
  if (page.isClosed && page.isClosed()) {
    await containFrameLoss(state, page);
    return;
  }
  state.statusMsg = 'The page changed while that action ran; it was refreshed.';
  try {
    await refresh(state, page, { anchor, previousTexts });
  } catch (err) {
    if (!isGoneFrameError(err)) throw err;
    // The frame that went was the one the anchor lived in. A fresh reading
    // with no place to restore is the truthful state, and the place is lost
    // rather than the page.
    try {
      await refresh(state, page, { resetCursor: true });
    } catch (again) {
      if (!isGoneFrameError(again)) throw again;
      // Even reading from the top failed: the top-level context itself is
      // gone, whatever the tab inventory has heard so far. Move somewhere
      // live rather than retrying a document that no longer exists.
      await containFrameLoss(state, page);
      return;
    }
  }
  render(state, page, { force: true });
}

// The wholesale recovery boundary for a key that met a document the browser
// can no longer find. Every handler is covered by this, not only the ones
// that know about frames: `r`, activation, typing and every other key end
// here rather than printing a protocol error and
// leaving the session.
//
// A child frame that went while its tab lives is recovered by reading the
// same tab again. A tab that went is not: it is replaced from the live tab
// inventory, and a browser with no tabs left gets one.
async function containFrameLoss(state, page) {
  state.typing = null;
  state.controlling = null;
  state.chooser = null;
  state.files = null;
  state.line = null;
  state.find = null;
  state.address = null;
  state.mode = 'browse';
  while (state.screens && state.screens.depth() > 0) state.screens.pop();

  const closed = !!(page && page.isClosed && page.isClosed());
  if (!closed) {
    try {
      await refresh(state, page, {});
      render(state, page, { force: true });
      setStatus(state, 'The page changed while that action ran; it was refreshed.');
      return;
    } catch (err) {
      if (!isGoneFrameError(err)) throw err;
    }
  }

  if (typeof state.core.tabs !== 'function' || typeof state.core.newTab !== 'function') {
    setStatus(state, 'The page changed while that action ran; press r to rescan.');
    return;
  }
  const candidates = state.core.tabs()
    .filter((candidate) => candidate !== page && candidate !== state.core.page);
  // Prefer the tab this one was opened from. In an OAuth flow that is the
  // page waiting for the sign-in result, not a blank tab elsewhere.
  if (state.previousTab && candidates.includes(state.previousTab)) {
    candidates.splice(candidates.indexOf(state.previousTab), 1);
    candidates.unshift(state.previousTab);
  }
  for (const candidate of candidates) {
    try {
      await switchToTab(state, candidate, { note: 'That tab closed' });
      return;
    } catch (err) {
      if (!isGoneFrameError(err)) throw err;
    }
  }

  try {
    const fresh = await state.core.newTab();
    await switchToTab(state, fresh, { note: 'That tab closed — opened a new tab' });
  } catch (err) {
    setStatus(state, 'The page went away and no other tab could be opened.');
  }
}

async function activateCurrent(state, page) {
  const item = itemUnderCursor(state);
  if (!item || item.role === 'text') {
    setStatus(state, 'Nothing to activate on this line.');
    return;
  }

  const previousTexts = state.core.blocks.map((b) => b.text);
  const previousUrl = page.url();
  await rememberCurrentHistoryPlace(state, page);
  const anchor = anchorFor(state);
  const screen = screenBefore(state);
  // Lynx remembers the links followed during a session; VLINKS lists them.
  if (LINK_ROLES.has(item.role) && item.href) noteVisitedLink(state, item);
  let focused = null;
  let fragment = null;

  try {
    // Reading the fragment asks the item's own frame. A frame removed since
    // the buffer was built must recover here, before anything is pressed.
    if (LINK_ROLES.has(item.role)) fragment = await state.core.fragmentOf(item, page);
    setStatus(state, `Activating "${item.name}"...`);
    if (item.role === 'slider') {
      const focused = await state.core.focusControl(item, page);
      if (!focused) throw new Error('the browser could not focus that control');
      state.mode = 'control';
      state.controlling = { item };
      drawHint(state);
      setStatus(state, `Controlling "${item.name}" — use arrows, Home or End; Esc to stop.`);
      return;
    }

    // A file input is pressed by naming a file, not by pressing it. Nothing
    // is clicked here: a click would ask the desktop for a chooser that
    // neither the reader nor this program can reach, and on a machine with no
    // portal it would do nothing whatsoever — which is what it used to do.
    if (item.file) {
      const files = await askForFilePaths(state, {
        asking: item.name, multiple: !!item.file.multiple, accept: item.file.accept || '',
      });
      if (!files || !files.length) {
        setStatus(state, `Nothing attached to "${item.name}".`);
        return;
      }
      await state.core.attachFiles(item, files.map((file) => file.path), page);
      log('files.attached', {
        control: String(item.name).slice(0, 60), files: files.length, engine: state.driver.name,
      });
      await refresh(state, page, { anchor });
      repaintList(state, page, screen);
      setStatus(state, attachedNote(files, item.name));
      return;
    }

    if (FIELD_ROLES.has(item.role) && !item.nativeControl) {
      // A native select is a list of choices, not a field to type into. It
      // came through here as a combobox and landed the reader in typing mode
      // over a control that has no text in it — the only thing typing could
      // ever do there was the browser's own prefix matching, which cannot
      // say which of two entries sharing a prefix was meant.
      const listing = await withTimeout(
        state.core.optionsFor(item, page), ACTION_TIMEOUT_MS, 'Reading the choices');
      if (listing) {
        openChooser(state, page, item, listing);
        return;
      }

      // ARIA also calls select-only widgets comboboxes and listboxes. A div or
      // button carrying that role has no text caret to enter: pressing it is
      // how its choices open. Fall through to ordinary activation rather than
      // putting the reader in a typing mode that can never change it.
      if (await beginTyping(state, page, item)) {
        setStatus(state, `Typing into "${item.name}" — Esc to stop, Enter to submit.`);
        return;
      }
    }

    // Firefox can delegate a browser-chrome chooser to an XDG portal. That
    // chooser belongs to another accessibility application, so prepare a
    // one-shot desktop watch before pressing a browser-owned button. Ordinary
    // web file inputs are intercepted above and never reach the desktop.
    if (state.nativeWatch && state.nativeWatch.expectExternalFileChooser
      && BUTTON_ROLES.has(item.role) && /^(?:about|chrome):/i.test(previousUrl)) {
      await state.nativeWatch.expectExternalFileChooser().catch(() => false);
    }

    const focusWatch = await state.core.watchActivationFocus(item, page).catch(() => null);
    let done;
    try {
      done = await state.core.activate(item, page);
    } catch (err) {
      if (focusWatch) await state.core.cancelActivationFocus(focusWatch).catch(() => {});
      throw err;
    }
    focused = focusWatch
      ? await state.core.activationFocus(focusWatch).catch(() => null)
      : null;
    // A question can arrive while the action is still finishing: a chooser a
    // portal asked for, a native dialog, a path. Do not repaint the page or
    // overwrite the question while its handler owns the keyboard.
    if (prompting(state)) return;
    state.statusMsg = done.status || `Activated: ${item.name}`;
    // If this control says it opens something, follow it: the thing it opens
    // is very often rendered at the end of the document rather than here.
    if (item.controls) state.core.followPopup(item.controls);
  } catch (err) {
    const timedOut = err instanceof ActionTimeout;
    if (!timedOut && isGoneFrameError(err)) {
      await recoverGoneFrame(
        state, page, item, previousTexts, anchor, 'activate.frame-gone');
      return;
    }
    setStatus(state, timedOut
      ? `Gave up activating "${item.name}" after ${ACTION_TIMEOUT_MS / 1000}s — it may be inside a bot check or an unreachable frame.`
      : `Error activating "${item.name}": ${err.message.split('\n')[0]}`);
    log('activate.failed', { name: String(item.name).slice(0, 80), timedOut, source: state.core.source });
    return;
  }

  try {
    // A fragment link never left the document, whatever it did to the URL, so
    // the buffer still stands and the reader keeps their place — until we move
    // them deliberately, to where the link actually points.
    if (fragment) {
      await refresh(state, page, { anchor });
      repaintList(state, page, screen);
      const focusName = await followActivationFocus(state, page, focused);
      const jumped = focusName || await jumpToFragment(state, page, fragment);
      log('activate.fragment', { hash: fragment.slice(0, 60), jumped: !!jumped, focused: !!focusName });
      setStatus(state, focusName
        ? `Focus moved to "${focusName}".`
        : (jumped
          ? `Moved to ${fragment}.`
          : `"${item.name}" points at ${fragment}, which is not in this view.`));
      return;
    }

    const followed = await reportAfterAction(state, page, {
      previousTexts, previousUrl, anchor, screen, focused,
    });
    if (!followed) moveToPopup(state, page, item);
  } catch (err) {
    // The click may already have run before its frame was replaced. Refresh
    // the truthful page state, but never repeat an action with side effects.
    if (isGoneFrameError(err)) {
      await recoverGoneFrame(
        state, page, item, previousTexts, anchor, 'activate.report.frame-gone');
      return;
    }
    throw err;
  }
}

// A control that opened something takes the reader to it. Without this the
// menu is in the buffer and the reader has no way to know where, which on a
// page that renders it into the end of <body> means it may as well not be
// there.
function moveToPopup(state, page, item) {
  if (!item || !item.controls || !state.core.popup) return;
  const line = lineForBlock(state, state.core.popupAt());
  if (line < 0) return;
  moveSelection(state, line, page, 0);
  setStatus(state, `"${item.name}" opened — ${LYNX_ACTIONS.popupCloseHint(state)} closes it.`);
}

// What happened after something was pressed: a different page, a part of this
// one rewritten, or nothing at all. Nothing here moves the reader unless the
// page did — a rebuilt buffer keeps their place by content.
async function reportAfterAction(
  state, page, { previousTexts, previousUrl, anchor, screen = null, focused = null },
) {
  const navigated = page.url() !== previousUrl;
  await refresh(state, page, navigated
    ? { resetCursor: true }
    : { anchor, previousTexts });
  // A question can arrive while the refresh is in flight. When it does, the
  // terminal belongs to the question, not to this completed page action.
  if (prompting(state)) return false;

  // A handle belongs to the old document after navigation and cannot be a
  // destination in the new one. Disposal is still owed even though it cannot
  // be followed.
  const focusName = navigated
    ? (focused ? await state.core.dropFocusDestination(focused).catch(() => {}) : null)
    : await followActivationFocus(state, page, focused);
  const regions = navigated ? [] : noteChanges(state, previousTexts);
  // A different page is a different screen, so there is nothing to compare
  // against and everything to draw. Staying on the same one usually rewrites
  // a line or two.
  if (navigated) render(state, page);
  else repaintList(state, page, screen);

  if (navigated) setStatus(state, state.statusMsg);
  else if (focusName) {
    setStatus(state, `${state.statusMsg} — focus moved to "${focusName}".`);
  } else if (regions.length) {
    setStatus(state, `${state.statusMsg} — ${regions.length} area${regions.length === 1 ? '' : 's'} changed, press c to jump.`);
  } else {
    setStatus(state, `${state.statusMsg} — no visible change.`);
  }
  return !!focusName;
}

// ---------------------------------------------------------------------------
// A click the browser treats as a person's
//
// Enter activates through the DOM's own default action, which is the right
// default for reading: it needs no viewport and it reaches controls that are
// off-screen, which is where skip links and visually hidden controls live.
// What it cannot produce is *user activation*. The browser knows nobody
// touched anything, so everything gated on a real gesture — playing audio,
// fullscreen, the clipboard, opening a window — refuses, and no amount of
// page-side cleverness changes that: the gate exists precisely to tell the
// two apart.
//
// So `m` sends a click through the browser's own input pipeline, above
// content, where the events are trusted and carry activation. It is a
// separate key rather than a smarter Enter because it is a different act with
// different costs: it goes to a point on the screen, so the element has to be
// scrolled into view and whatever is on top of it gets the click. Both are
// checked first and reported instead of being discovered afterwards by
// whatever the click did instead.
// ---------------------------------------------------------------------------

// Close an open popup the way a person would: by pressing the control that
// opened it. Leaving it open and merely walking away would leave the page in
// a state the reader cannot see and did not choose.
async function closePopup(state, page) {
  const controls = state.core.popup.controls;
  const index = state.core.blocks.findIndex((block) => block.item && block.item.controls === controls);
  const control = index >= 0 ? state.core.blocks[index].item : null;
  state.core.forgetPopup();
  if (!control) {
    await refresh(state, page, { anchor: anchorFor(state) });
    render(state, page, { force: true });
    return;
  }
  try {
    await withTimeout(state.core.activate(control, page), ACTION_TIMEOUT_MS, 'Closing');
  } catch {
    // It may already be gone; the rebuild below is the truth either way.
  }
  await refresh(state, page, { resetCursor: false });
  const line = lineForBlock(state, state.core.blocks.findIndex(
    (block) => block.item && block.item.controls === controls));
  if (line >= 0) state.cursor = line;
  clampCol(state);
  clampScroll(state);
  render(state, page, { force: true });
  setStatus(state, `Closed "${control.name}".`);
}

async function clickAsHuman(state, page) {
  const item = itemUnderCursor(state);
  if (!item) {
    setStatus(state, 'Nothing on this line to click.');
    return;
  }
  if (!state.core.canRealClick()) {
    setStatus(state, `The ${state.core.driver.name} driver cannot send a real click.`);
    return;
  }

  const previousTexts = state.core.blocks.map((b) => b.text);
  const previousUrl = page.url();
  await rememberCurrentHistoryPlace(state, page);
  const anchor = anchorFor(state);
  const screen = screenBefore(state);
  const started = Date.now();

  try {
    setStatus(state, `Clicking "${item.name}" as a person would...`);
    const clicked = await state.core.realClick(item, page);
    if (!clicked.ok) {
      log('click.real.refused', { name: String(item.name).slice(0, 80), reason: clicked.reason });
      setStatus(state, `Cannot click "${item.name}": it ${clicked.reason}.`
        + ' Enter activates it without a real click.');
      return;
    }

    log('click.real', { name: String(item.name).slice(0, 80), ms: Date.now() - started, source: state.core.source });
    state.statusMsg = `Clicked "${item.name}"`;
  } catch (err) {
    const timedOut = err instanceof ActionTimeout;
    if (!timedOut && isGoneFrameError(err)) {
      await recoverGoneFrame(
        state, page, item, previousTexts, anchor, 'click.frame-gone');
      return;
    }
    setStatus(state, timedOut
      ? `Gave up clicking "${item.name}" after ${ACTION_TIMEOUT_MS / 1000}s.`
      : `Could not click "${item.name}": ${err.message.split('\n')[0]}`);
    log('click.real.failed', { name: String(item.name).slice(0, 80), timedOut, source: state.core.source });
    return;
  }

  await reportAfterAction(state, page, { previousTexts, previousUrl, anchor, screen });
}

// ---------------------------------------------------------------------------
// The pointer put somewhere, pressing nothing
//
// A dropdown menu is the case this exists for. The items under "Members" are
// not in the accessibility tree while the menu is shut — a page hides them
// with display:none, or parks them a thousand ems to the left of the
// viewport, or has not even built them yet — so a reader has nothing to move
// to, nothing to activate, and no way to find out that anything is there.
// A sighted user sweeps the pointer along the menu bar and the contents
// appear. Alt+M is that sweep, one line at a time.
//
// It is deliberately not folded into `m`. A click is a decision and a hover
// is a question, and the reader asking what is behind a menu item has not
// agreed to press it.
//
// A menu that slides or fades open is not finished when the pointer arrives,
// so the page is given a moment before it is read again. Anything slower than
// that is picked up by live updates, which are watching the page anyway.
// ---------------------------------------------------------------------------

const HOVER_SETTLE_MS = 600;

async function hoverAsHuman(state, page) {
  const item = itemUnderCursor(state);
  if (!item) {
    setStatus(state, 'Nothing on this line to hover.');
    return;
  }
  if (!state.core.canHover()) {
    setStatus(state, `The ${state.core.driver.name} driver cannot move the pointer.`);
    return;
  }

  const previousTexts = state.core.blocks.map((b) => b.text);
  const previousUrl = page.url();
  const anchor = anchorFor(state);
  const screen = screenBefore(state);
  const started = Date.now();

  try {
    setStatus(state, `Putting the pointer on "${item.name}"…`);
    const hovered = await state.core.hover(item, page);
    if (!hovered.ok) {
      log('hover.refused', { name: String(item.name).slice(0, 80), reason: hovered.reason });
      setStatus(state, `Cannot hover "${item.name}": it ${hovered.reason}.`);
      return;
    }

    log('hover', { name: String(item.name).slice(0, 80), ms: Date.now() - started, source: state.core.source });
    state.statusMsg = `Pointer on "${item.name}"`;
  } catch (err) {
    const timedOut = err instanceof ActionTimeout;
    if (!timedOut && isGoneFrameError(err)) {
      await recoverGoneFrame(
        state, page, item, previousTexts, anchor, 'hover.frame-gone');
      return;
    }
    setStatus(state, timedOut
      ? `Gave up hovering "${item.name}" after ${ACTION_TIMEOUT_MS / 1000}s.`
      : `Could not hover "${item.name}": ${String(err.message || err).split('\n')[0]}`);
    log('hover.failed', { name: String(item.name).slice(0, 80), timedOut, source: state.core.source });
    return;
  }

  await new Promise((resolve) => setTimeout(resolve, HOVER_SETTLE_MS));
  await reportAfterAction(state, page, { previousTexts, previousUrl, anchor, screen });
}

// ---------------------------------------------------------------------------
// Choosing from a dropdown
//
// The core splices the entries into the buffer under the control, so they are
// ordinary lines and everything that works on lines works on them. What this
// adds is a mode: movement that cannot wander out of the list, typing that
// filters our own lines rather than being sent at a control that may have no
// key handler at all, and Enter meaning "this one".
// ---------------------------------------------------------------------------

// The first and last screen line the open dropdown occupies.
function chooserLines(state) {
  const chooser = state.core.chooser;
  if (!chooser || !chooser.count) return null;
  let first = -1;
  let last = -1;
  state.lines.forEach((line, index) => {
    if (line.blockIndex < chooser.at || line.blockIndex >= chooser.at + chooser.count) return;
    if (first < 0) first = index;
    last = index;
  });
  return first < 0 ? null : { first, last };
}

// A chooser's rows are a list like any other. Their identity is the option
// index, which does not change while the dropdown is open, so filtering can
// keep the reader on the same choice.
function chooserRows(options) {
  return options.map((option, index) => ({
    key: `choice:${index}`,
    text: option.text,
    search: option.text,
    index,
  }));
}

function chooserEntryIndex(state) {
  const chooser = state.chooser;
  if (!chooser) return -1;
  const row = chooser.selectedKey == null ? null : chooserRows(state.core.chooser.options)
    .find((candidate) => candidate.key === chooser.selectedKey);
  return row ? row.index : -1;
}

function chooserBlockForOption(state, optionIndex) {
  const chooser = state.core.chooser;
  if (!chooser || optionIndex < 0) return -1;
  for (let index = chooser.at; index < chooser.at + chooser.count; index += 1) {
    const block = state.core.blocks[index];
    if (block && block.item && block.item.chooserIndex === optionIndex) return index;
  }
  return -1;
}

function moveChooser(state, page, action) {
  const chooser = state.chooser;
  if (!chooser) return;
  const index = moveList(chooser, action, viewportHeight());
  if (index < 0) return;
  const cursor = cursorLocation(chooser, entriesOf(chooser),
    (entry) => chooserBlockForOption(state, entry.row.index));
  const position = cursor.location >= 0 ? positionForBlock(state, cursor.location) : null;
  if (position) moveSelection(state, position.line, page, position.col);
}

function openChooser(state, page, item, listing) {
  const line = state.lines[state.cursor];
  // A control in a table row shares its line with other cells, and the
  // chooser's entries are spliced into the block list after the control. Put
  // them after the whole row so they do not land between the row's cells.
  const at = line && line.spans && line.spans.length
    ? line.spans[line.spans.length - 1].blockIndex
    : (line ? line.blockIndex : 0);
  state.core.openChooser(at, listing);
  // Hold off live rebuilds while the list is open: a refresh would replace
  // the block list and take the entries with it, mid-choice.
  state.core.live.refreshing = true;
  state.mode = 'choose';
  const chosen = listing.options.findIndex((option) => option.selected);
  const list = createListState({
    rows: chooserRows(listing.options),
    policy: EXPLICIT,
    selectedKey: chosen >= 0 ? `choice:${chosen}` : null,
    fallbackIndex: Math.max(chosen, 0),
  });
  select(list);
  state.chooser = { ...list, item, from: line ? line.blockIndex : 0 };
  if (state.screens) state.screens.push({ mode: 'choose', kind: 'select' });

  relayout(state);
  const range = chooserLines(state);
  const cursor = cursorLocation(state.chooser, entriesOf(state.chooser),
    (entry) => chooserBlockForOption(state, entry.row.index));
  const position = cursor.location >= 0 ? positionForBlock(state, cursor.location) : null;
  if (position) {
    state.cursor = position.line;
    state.col = position.col;
  } else {
    state.cursor = range ? range.first : state.cursor;
  }
  clampScroll(state);
  render(state, page, { force: true });
  setStatus(state, `${listing.options.length} choice${listing.options.length === 1 ? '' : 's'} for "${item.name}" — ${filterHint(list)}, Enter to choose, Esc to cancel.`);
}

function closeChooser(state, page, { note }) {
  const from = state.chooser ? state.chooser.from : 0;
  state.core.closeChooser();
  state.core.live.refreshing = false;
  state.mode = 'browse';
  state.chooser = null;
  if (state.screens) state.screens.pop('choose');
  relayout(state);
  const line = lineForBlock(state, from);
  if (line >= 0) state.cursor = line;
  clampCol(state);
  clampScroll(state);
  render(state, page, { force: true });
  if (note) setStatus(state, note);
}

async function handleChooseKey(chunk, state, page) {
  markInput(state);
  const coreChooser = state.core.chooser;
  const chooser = state.chooser;
  if (!coreChooser || !chooser) { state.mode = 'browse'; return; }
  const contextAction = contextNavigationAction(chunk, state);
  const accept = chunk === '\r' || chunk === '\n' || contextAction === 'accept';
  const cancel = keyIs(chunk, 'Escape', state) || contextAction === 'cancel';
  const escape = keyIs(chunk, 'Escape', state);

  // A chooser is a lookup list before it is a Lynx command surface. Printable
  // keys such as b and q are filter text here even when the page keymap calls
  // them Back or Quit; only the real Escape key ends the filter input. Passing
  // the surrounding Lynx context here would turn a printable u, bound to
  // history-back, into an escape.
  const edit = filterKey(chooser, chunk, {
    character: filterCharacter(chunk),
    backspace: keyIs(chunk, 'Backspace', state),
    clear: chunk === CLEAR_FILTER,
    enter: accept,
    escape,
  });
  if (edit.handled) {
    if (edit.changed || edit.ended) refilter(state, page, chooser.filter);
    return;
  }
  // Every list has an explicit filter input. Movement keys stay movement
  // until `/` (or the key bound to find-forward) opens it.
  if (chooser.policy === EXPLICIT && chooser.filtering) return;
  if (chooser.policy === EXPLICIT && !chooser.filtering) {
    const movementAction = (state.keys || FALLBACK_KEYMAP).actionFor(chunk);
    if (chunk === '/' || movementAction === 'find-forward') {
      beginFilter(chooser);
      refilter(state, page, chooser.filter);
      return;
    }
  }

  if (cancel) {
    closeChooser(state, page, { note: `Left "${state.chooser.item.name}" as it was.` });
    return;
  }

  if (accept) {
    const line = state.lines[state.cursor];
    const item = line ? state.core.blocks[line.blockIndex].item : null;
    if (!item || item.chooserIndex == null) {
      setStatus(state, 'Move to a choice first.');
      return;
    }
    if (item.disabled) {
      setStatus(state, `"${item.name}" is not available.`);
      return;
    }
    const control = state.chooser.item;
    const chosen = item.name;
    let outcome;
    try {
      outcome = await withTimeout(
        state.core.chooseOption(control, item.chooserIndex, page), ACTION_TIMEOUT_MS, 'Choosing');
    } catch (err) {
      closeChooser(state, page, { note: `Could not choose "${chosen}": ${err.message.split('\n')[0]}` });
      return;
    }
    log('chooser.choose', { control: String(control.name).slice(0, 60), chosen: chosen.slice(0, 60), changed: outcome.changed });
    closeChooser(state, page, { note: null });
    // The page may have reacted to the choice — a region list reloading is
    // the ordinary case — so read it again before saying anything.
    await refresh(state, page, { anchor: anchorFor(state) });
    render(state, page, { force: true });
    setStatus(state, outcome.changed ? `Chose "${chosen}".` : `"${chosen}" was already chosen.`);
    return;
  }

  const range = chooserLines(state);
  if (keyIs(chunk, 'ArrowDown', state) || contextAction === 'next') {
    if (range) moveChooser(state, page, 'next');
    return;
  }
  if (keyIs(chunk, 'ArrowUp', state) || contextAction === 'previous') {
    if (range) moveChooser(state, page, 'previous');
    return;
  }
  if (keyIs(chunk, 'PageDown', state) || contextAction === 'page-next') {
    if (range) moveChooser(state, page, 'page-next');
    return;
  }
  if (keyIs(chunk, 'PageUp', state) || contextAction === 'page-previous') {
    if (range) moveChooser(state, page, 'page-previous');
    return;
  }
  if (contextAction === 'first' && range) return moveChooser(state, page, 'first');
  if (contextAction === 'last' && range) return moveChooser(state, page, 'last');
}

function refilter(state, page, filter) {
  const chooser = state.chooser;
  const index = setFilter(chooser, filter);
  const shown = state.core.showChooser(filter);
  relayout(state);
  const range = chooserLines(state);
  if (index >= 0) {
    const optionIndex = chooserRows(state.core.chooser.options)[index].index;
    const blockIndex = chooserBlockForOption(state, optionIndex);
    const position = blockIndex >= 0 ? positionForBlock(state, blockIndex) : null;
    if (position) {
      state.cursor = position.line;
      state.col = position.col;
    }
  } else if (range) {
    state.cursor = range.first;
  }
  clampCol(state);
  clampScroll(state);
  render(state, page, { force: true });
  setStatus(state, filter
    ? `${shown} of ${state.core.chooser.options.length} matching "${filter}".`
    : `${shown} choice${shown === 1 ? '' : 's'}.`);
}

// ---------------------------------------------------------------------------
// The browser's own lists: bookmarks, history, downloads
//
// These are not pages, so they are not read like one. src/library.js takes
// them out of the profile the browser is using, and what arrives here is a
// list of entries that becomes a buffer of its own — the same lines, cursor
// and wrapping as everything else, so a braille display tracks a bookmark
// exactly as it tracks a paragraph.
//
// It borrows the dropdown's shape rather than the page's, because that is
// what a list of a thousand addresses needs: typing filters instead of
// jumping, since a reader looking for a page they saw yesterday knows a word
// of its title and not its position. The tab underneath is left alone and
// live rebuilds are held, so closing the list puts the reader back on the
// page they were reading, where they were reading it.
// ---------------------------------------------------------------------------

// Stable identity for a list row. A bookmark has the browser's own id; the
// other lists have the address or file plus the time it happened. A row with
// no identity of its own falls back to its original position, which is stable
// while the list is open because only bookmark removal changes the rows.
function libraryRowKey(kind, row, index) {
  const entry = row && row.entry;
  if (entry && kind === 'bookmarks' && entry.bookmarkId) return `bookmark:${entry.bookmarkId}`;
  if (row && row.key) return row.key;
  const identity = entry && (entry.url || entry.file)
    ? `${entry.url || entry.file}\n${entry.when == null ? '' : entry.when}`
    : (row && row.text) || '';
  return `${kind}:${index}:${identity}`;
}

// Whatever a screen hands over — browser entries, reference rows, messages —
// becomes the same kind of row: a stable key, the line to draw, and what the
// filter may read. The section and pinned row machinery is the list model's.
function keyedRows(kind, rows) {
  const seen = new Map();
  return rows.map((row, index) => {
    const base = libraryRowKey(kind, row, index);
    const occurrence = seen.get(base) || 0;
    seen.set(base, occurrence + 1);
    return {
      ...row,
      key: occurrence ? `${base}#${occurrence}` : base,
      search: row.search || row.text || '',
    };
  });
}

// One library screen: the shared list state plus this list's own metadata.
// `rows` stays beside the sections because a single-section list is what all
// of these are, and the deletion path replaces that one array.
function libraryScreen({ kind, label, rows, policy = EXPLICIT, place }) {
  const keyed = keyedRows(kind, rows);
  const list = createListState({ rows: keyed, policy });
  return {
    ...list,
    rows: keyed,
    kind,
    label,
    blocks: [],
    empty: false,
    place,
  };
}

function replaceLibraryRows(lib, rows) {
  const keyed = keyedRows(lib.kind, rows);
  lib.rows = keyed;
  lib.sections = [{ key: 'rows', title: null, rows: keyed }];
}

function libraryStatus(state) {
  const lib = state.library;
  const { total, shown } = { total: lib.rows.length, shown: entriesOf(lib).length };
  if (lib.empty) return lib.filter ? `Nothing matching "${lib.filter}".` : 'Nothing here yet.';
  if (lib.filter) {
    return shown ? `${shown} of ${total} matching "${lib.filter}".`
      : `Nothing matching "${lib.filter}".`;
  }
  if (lib.kind === 'messages') return `${total} message${total === 1 ? '' : 's'}.`;
  if (lib.kind === 'info') return `${total} line${total === 1 ? '' : 's'} — ${filterHint(lib)}.`;
  return `${total} entr${total === 1 ? 'y' : 'ies'} — ${filterHint(lib)}.`;
}

// Rebuilds the buffer from whatever the filter now admits. Selection is by
// stable row key first, so narrowing the list keeps the reader on the same
// entry; when that entry is gone, `fallbackIndex` names the nearest position
// instead. A caller that knows the displayed entry index which still means
// the same place — removal does — names it as `at`, and the screen row it was
// on as `scroll`, so the list does not move under the reader.
function showLibrary(state, page, filter, {
  at = null, scroll = 0, fallbackIndex = null, selectedKey = null,
} = {}) {
  const lib = state.library;
  if (!lib.entered) {
    if (!state.screens) state.screens = new ScreenStack();
    state.screens.push({ mode: 'library', kind: lib.kind });
    lib.entered = true;
  }
  if (selectedKey !== null) lib.selectedKey = selectedKey;
  if (fallbackIndex !== null) lib.fallbackIndex = Math.max(0, fallbackIndex);
  if (at !== null && selectedKey === null) lib.fallbackIndex = Math.max(0, at);
  setFilter(lib, filter);

  const entries = entriesOf(lib);
  lib.blocks = entries.map((entry) => {
    if (entry.kind === 'heading') {
      return { text: entry.title, item: { role: 'text', name: entry.title }, entry: null };
    }
    const row = entry.row;
    return {
      text: row.text,
      item: lib.kind === 'info'
        ? { role: 'text', name: row.text } : { role: 'link', name: row.text },
      entry: row.entry,
    };
  });
  lib.empty = lib.blocks.length === 0;
  if (lib.empty) {
    lib.blocks = [{ text: libraryStatus(state), item: null, entry: null }];
  }
  state.cursor = 0;
  state.col = 0;
  state.scroll = 0;
  relayout(state);
  const cursor = cursorLocation(lib, entries);
  const position = cursor.location >= 0 ? positionForBlock(state, cursor.location) : null;
  if (position) {
    state.cursor = position.line;
    state.col = position.col;
  }
  state.scroll = scroll;
  clampScroll(state);
  render(state, page, { force: true });
  // The count is furniture for this screen rather than something the reader
  // asked for: it is painted on the row and not kept, so it neither lands in
  // the message buffer nor outlives the list it describes.
  paintRow(state, libraryStatus(state));
}

function moveLibrary(state, page, action) {
  const lib = state.library;
  const entries = entriesOf(lib);
  const index = moveList(lib, action, viewportHeight());
  if (index < 0) return;
  const cursor = cursorLocation(lib, entries);
  const position = cursor.location >= 0 ? positionForBlock(state, cursor.location) : null;
  if (position) moveSelection(state, position.line, page, position.col);
}

// Lynx's TRACE_TOGGLE: TAWB's own private NDJSON trace, not Lynx's parser
// trace. Turning it on writes to the log; turning it off says where the file
// that was written is.
async function toggleTrace(state) {
  if (getLogPath()) {
    const disabled = await disableLog();
    setStatus(state, `Trace logging off — ${disabled}.`);
  } else {
    const enabled = enableLog({ directory: state.logDir || null });
    log('trace.enabled', { interface: 'lynx' });
    setStatus(state, `Trace logging on — ${enabled}.`);
  }
}

async function openTraceLog(state, page) {
  const file = getLogPath();
  if (!file) { setStatus(state, 'Trace logging is off — press Ctrl+T to turn it on.'); return; }
  await flushLog();
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    setStatus(state, `Could not read the trace log: ${String(err.message || err).split('\n')[0]}`);
    return;
  }
  const lines = traceRows(text);
  state.core.live.refreshing = true;
  state.mode = 'library';
  state.library = libraryScreen({
    kind: 'info', label: 'Trace Log', rows: lines, policy: EXPLICIT,
    place: { cursor: state.cursor, col: state.col, scroll: state.scroll, title: state.title },
  });
  state.title = `Trace Log — ${file}`;
  showLibrary(state, page, '');
}

// DWIMHELP. Lynx's F1 answers according to what is under the cursor rather
// than opening a fixed page, so the answer here is about the control the
// reader is standing on and what pressing it would do.
function describeCurrent(state, page) {
  const description = describeItem(itemUnderCursor(state));
  if (!description) {
    setStatus(state, 'Nothing here to describe — move to a link, button or form field.');
    return;
  }
  setStatus(state, description);
}

function openHelp(state, page) {
  const rows = helpRows({ unsupported: state.keys.unsupported });
  state.core.live.refreshing = true;
  state.mode = 'library';
  state.library = libraryScreen({
    kind: 'info', label: 'Lynx Help',
    rows: rows.map((text) => ({ text, entry: null })), policy: EXPLICIT,
    place: { cursor: state.cursor, col: state.col, scroll: state.scroll, title: state.title },
  });
  state.title = 'Lynx Help';
  showLibrary(state, page, '');
}

async function openMainMenu(state, page) {
  const home = state.homeUrl || START_URL;
  if (page.url() === home) {
    setStatus(state, 'You are already at the main screen.');
    return;
  }
  const load = state.loadAddress || loadAddress;
  return load(state, page, home);
}

// ---------------------------------------------------------------------------
// The Options menu
//
// Lynx's single-screen menu is a fixed screen, not a document: its own rows,
// its own columns, a Command prompt on the row above the status line, and the
// terminal cursor left there while nothing is being chosen. TAWB draws it the
// same way rather than through the page list, so the rows and the cursor land
// where Lynx puts them.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// The Options menu
//
// Lynx's single-screen menu is a fixed screen, not a document: its own rows,
// its own columns, a Command prompt on the row above the status line, and the
// terminal cursor left there while nothing is being chosen. TAWB draws it the
// same way rather than through the page list, so the rows and the cursor land
// where Lynx puts them. src/lynx_options_screen.js owns the screen and its two
// keyboard layers; the terminal loop supplies only the writes it needs.
// ---------------------------------------------------------------------------

const OPTIONS_HOST = {
  writeLine,
  resetScrollRegion,
  moveCursor,
  clearScreen: () => writeTerminal('\x1b[2J'),
  relayout,
  render,
  clampCol,
  clampScroll,
  setStatus,
  keyIs,
  saveSettings(state, settings) {
    const write = state.writeLynxSettings || writeLynxSettings;
    write(settings, state.lynxSettingsFile ? { file: state.lynxSettingsFile } : {});
  },
};

const PRINT_HOST = {
  writeLine,
  resetScrollRegion,
  moveCursor,
  clearScreen: () => writeTerminal('\x1b[2J'),
  relayout,
  render,
  clampCol,
  clampScroll,
  setStatus,
  keyIs,
  rows: () => termSize().rows,
};

function drawOptionsScreen(state) {
  return optionsScreen.drawOptionsScreen(OPTIONS_HOST, state);
}

function placeOptionsCursor(state, lines) {
  return optionsScreen.placeOptionsCursor(OPTIONS_HOST, state, lines);
}

function openOptions(state, page) {
  return optionsScreen.openOptions(OPTIONS_HOST, state, page);
}

function closeOptions(state, page, note) {
  return optionsScreen.closeOptions(OPTIONS_HOST, state, page, note);
}

function handleOptionsKey(chunk, state, page) {
  return optionsScreen.handleOptionsKey(OPTIONS_HOST, chunk, state, page);
}

function drawPrintScreen(state) {
  return printScreen.drawPrintScreen(PRINT_HOST, state);
}

function placePrintCursor(state, lines) {
  return printScreen.placePrintCursor(PRINT_HOST, state, lines);
}

function openPrint(state, page) {
  return printScreen.openPrint(PRINT_HOST, state, page);
}

function closePrint(state, page, note) {
  return printScreen.closePrint(PRINT_HOST, state, page, note);
}

async function handlePrintKey(chunk, state, page) {
  const verdict = printScreen.handlePrintKey(PRINT_HOST, chunk, state, page);
  if (verdict === 'save') {
    await saveCurrentPage(state, page);
    // The save prompt and its overwrite question leave the cursor on the
    // status row, where those prompts live. Put it back on the print option.
    placePrintCursor(state);
  }
  return verdict;
}

function openDocumentInfo(state, page) {
  const block = currentBlock(state);
  const rows = documentInfoRows({
    title: state.title,
    url: page.url(),
    source: state.core.source,
    size: state.lines.length,
    item: block && block.item,
  });
  state.core.live.refreshing = true;
  state.mode = 'library';
  state.library = libraryScreen({
    kind: 'info', label: 'Information about current document', rows, policy: EXPLICIT,
    place: { cursor: state.cursor, col: state.col, scroll: state.scroll, title: state.title },
  });
  state.title = 'Information about current document';
  showLibrary(state, page, '');
}

// The two lists Lynx keeps about the reader rather than about the page: the
// links followed this session, and the documents it has been through. Both are
// addresses, so Enter goes there, and both are empty on a fresh session, which
// is said rather than shown as an empty screen.
function openAddressList(state, page, { kind, label, rows, empty }) {
  if (!rows.length) {
    setStatus(state, empty);
    return;
  }
  state.core.live.refreshing = true;
  state.mode = 'library';
  state.library = libraryScreen({
    kind, label, rows,
    place: { cursor: state.cursor, col: state.col, scroll: state.scroll, title: state.title },
  });
  state.title = `${label} — ${rows.length}`;
  showLibrary(state, page, '');
}

// Everything the row has said, newest first. The same list the address screens
// use, because a reader already knows how to move through one; Enter and Escape
// both leave it, since there is nothing here to open.
function openMessages(state, page) {
  openAddressList(state, page, {
    kind: 'messages',
    label: 'Messages',
    empty: 'No messages yet.',
    rows: (state.messages || []).map((text) => ({ text, entry: null })),
  });
}

function openVisitedLinks(state, page) {
  openAddressList(state, page, {
    kind: 'visited',
    label: 'Links visited in this session',
    empty: 'No links followed in this session yet.',
    rows: visitedRows(state.visitedLinks || []),
  });
}

function openSessionHistory(state, page) {
  openAddressList(state, page, {
    kind: 'history',
    label: 'Documents held in this session',
    empty: 'Nothing read in this session yet.',
    rows: sessionRows(state.pageLog || []),
  });
}

function openLinkList(state, page, addresses = false) {
  const numbered = state.keys && state.keys.preferences
    && (state.keys.preferences.numberLinks || state.keys.preferences.numberFields);
  const rows = linkListRows({
    blocks: state.core.blocks,
    lines: state.lines,
    addresses,
    numbered,
  });
  if (!rows.length) {
    setStatus(state, 'No references in this document.');
    return;
  }

  state.core.live.refreshing = true;
  state.mode = 'library';
  const label = addresses ? 'Link addresses' : 'References';
  state.library = libraryScreen({
    kind: addresses ? 'addresses' : 'links', label, rows,
    place: { cursor: state.cursor, col: state.col, scroll: state.scroll, title: state.title },
  });
  state.title = `${label} in ${page.url()}`;
  showLibrary(state, page, '');
}

async function openLibrary(state, page, kind) {
  const label = KIND_LABELS[kind];
  // Asking costs a round trip and, on Chromium, a tab of the browser's own
  // that has to load first. Say so: silence is the one thing a reader cannot
  // interpret.
  setStatus(state, `Reading ${label.toLowerCase()}…`);

  const startedAt = Date.now();
  let entries;
  try {
    entries = await state.driver.readLibrary(kind, page);
  } catch (err) {
    const reason = String(err.message || err).split('\n')[0];
    log('library.error', { kind, engine: state.driver.name, error: reason.slice(0, 200) });
    setStatus(state, `Could not read ${label.toLowerCase()}: ${reason}`);
    return;
  }

  // Hold live rebuilds for the same reason the dropdown does: a refresh would
  // replace the buffer, and the buffer is not the page's any more.
  state.core.live.refreshing = true;
  state.mode = 'library';
  const now = Date.now();
  state.library = libraryScreen({
    kind,
    label,
    rows: entries.map((entry) => ({ text: entryLine(kind, entry, now), entry })),
    // Where the reader was standing on the page, so closing the list is not a
    // second navigation.
    place: {
      cursor: state.cursor, col: state.col, scroll: state.scroll, title: state.title,
    },
  });
  state.title = `${label} — ${entries.length}`;
  log('library.open', {
    kind, entries: entries.length, engine: state.driver.name, ms: Date.now() - startedAt,
  });
  showLibrary(state, page, '');
}

function closeLibrary(state, page, note) {
  const { place } = state.library;
  state.library = null;
  state.mode = 'browse';
  if (state.screens) state.screens.pop('library');
  state.core.live.refreshing = false;
  state.title = place.title;
  relayout(state);
  state.cursor = Math.min(place.cursor, Math.max(state.lines.length - 1, 0));
  state.col = place.col;
  state.scroll = place.scroll;
  clampCol(state);
  clampScroll(state);
  render(state, page, { force: true });
  if (note) setStatus(state, note);
}

async function deleteLibraryBookmark(state, page) {
  const lib = state.library;
  const entries = entriesOf(lib);
  const at = Math.max(0, selectedIndex(lib, entries));
  const scroll = state.scroll;
  const block = currentBlock(state);
  const entry = block && block.entry;
  if (!entry) { setStatus(state, 'Move to a bookmark first.'); return; }
  if (typeof state.driver.deleteBookmark !== 'function') {
    setStatus(state, `${state.driver.name} cannot be asked to remove a bookmark.`);
    return;
  }
  const confirmed = await askYesNo(state, `Remove bookmark "${entry.title || entry.url}"?`);
  if (!confirmed) { setStatus(state, 'Bookmark not removed.'); return; }

  try {
    await state.driver.deleteBookmark(entry, page);
  } catch (err) {
    const reason = String(err.message || err).split('\n')[0];
    setStatus(state, `Could not remove the bookmark: ${reason}`);
    return;
  }
  replaceLibraryRows(lib, lib.rows.filter((row) => row.entry !== entry));
  // The deleted row's key is gone, so the nearest remaining position is what
  // keeps the reader on the entry that took its place.
  showLibrary(state, page, lib.filter, {
    selectedKey: null, fallbackIndex: at, scroll,
  });
  setStatus(state, `Removed bookmark "${entry.title || entry.url}".`);
}

async function handleLibraryKey(chunk, state, page) {
  markInput(state);
  const lib = state.library;
  if (!lib) { state.mode = 'browse'; return; }
  const lynxAction = LYNX_ACTIONS.libraryAction(state, chunk);
  const contextAction = contextNavigationAction(chunk, state);
  const keymap = state.keys || FALLBACK_KEYMAP;
  const libraryAction = keymap.libraryActionFor(chunk);
  const movementAction = keymap.actionFor(chunk);

  if (lib.kind === 'options') return handleOptionsKey(chunk, state, page);

  const accept = chunk === '\r' || chunk === '\n' || contextAction === 'accept';
  const cancel = keyIs(chunk, 'Escape', state) || contextAction === 'cancel';
  const edit = filterKey(lib, chunk, {
    character: filterCharacter(chunk),
    backspace: keyIs(chunk, 'Backspace', state),
    clear: chunk === CLEAR_FILTER,
    enter: accept,
    // Only the real Escape key ends the input. In the Lynx profile printable
    // keys such as u carry context commands, and those must stay filter text.
    escape: keyIs(chunk, 'Escape', state),
  });
  // A typeahead list filters every printable character; a reading screen
  // filters only after / or find-forward has opened its input. Either way the
  // same function decides it, so a letter doing two jobs cannot drift between
  // screens.
  if (edit.handled) {
    if (edit.changed || edit.ended) showLibrary(state, page, lib.filter);
    return;
  }
  // While an explicit filter owns the keyboard, movement and commands wait.
  // The reader is typing, and j is a letter until Enter or Escape says it is
  // not.
  if (lib.policy === EXPLICIT && lib.filtering) return;

  if (lib.policy === EXPLICIT && !lib.filtering) {
    if (chunk === '/' || movementAction === 'find-forward') {
      beginFilter(lib);
      showLibrary(state, page, lib.filter);
      return;
    }
  }

  if (lib.kind === 'bookmarks' && libraryAction === 'delete-bookmark') {
    return deleteLibraryBookmark(state, page);
  }
  if (lynxAction === 'quit' || lynxAction === 'abort' || lynxAction === 'confirm-quit') {
    return 'quit';
  }
  if (contextAction === 'cancel') {
    closeLibrary(state, page, `Closed ${lib.label.toLowerCase()}.`);
    return;
  }
  if (keyIs(chunk, 'Escape', state)) {
    closeLibrary(state, page, `Closed ${lib.label.toLowerCase()}.`);
    return;
  }

  if (lib.kind === 'links' || lib.kind === 'addresses' || lib.kind === 'info') {
    if (keyIs(chunk, 'ArrowLeft', state)) {
      closeLibrary(state, page, `Closed ${lib.label.toLowerCase()}.`);
      return;
    }
  }

  if (accept) {
    // A message is read, not opened: there is nothing behind one to go to.
    if (lib.kind === 'messages') {
      closeLibrary(state, page, null);
      return;
    }
    const block = currentBlock(state);
    const entry = block && block.entry;
    if (!entry) {
      setStatus(state, 'Move to an entry first.');
      return;
    }
    if (!entry.url) {
      // A download whose source the browser no longer records. The file is on
      // the line; there is simply nowhere to go.
      setStatus(state, `"${entry.title}" has no address recorded.`);
      return;
    }
    // A reference list points back into the current page buffer. Use the
    // original block rather than merely loading its URL so fragments, focus,
    // authentication, and page activation keep the same path as Enter in the
    // document. Object identity also prevents a live page from retargeting a
    // stale list entry to a different block at the same index.
    if ((lib.kind === 'links' || lib.kind === 'addresses') && entry.block) {
      const target = entry.block;
      closeLibrary(state, page, null);
      const blockIndex = state.core.blocks.indexOf(target);
      const lineIndex = blockIndex < 0 ? -1 : lineForBlock(state, blockIndex);
      if (lineIndex < 0) {
        setStatus(state, 'That reference is no longer on the page.');
        return;
      }
      moveSelection(state, lineIndex, page, 0);
      await activateCurrent(state, page);
      return;
    }
    // The list closes before the load, so the reader is put back on the tab
    // and then taken to the page — rather than watching an address load
    // behind a list they can still see.
    closeLibrary(state, page, null);
    await loadAddress(state, page, entry.url);
    return;
  }

  // Which keys are movement is one list-wide answer. Left and right have no
  // entry there, so a library does not move by character either.
  const movement = listMovement(listAction(movementAction, contextAction))
    || (keyIs(chunk, 'ArrowDown', state) ? 'next' : null)
    || (keyIs(chunk, 'ArrowUp', state) ? 'previous' : null)
    || (keyIs(chunk, 'PageDown', state) ? 'page-next' : null)
    || (keyIs(chunk, 'PageUp', state) ? 'page-previous' : null)
    || (keyIs(chunk, 'Home', state) ? 'first' : null)
    || (keyIs(chunk, 'End', state) ? 'last' : null);
  if (movement) return moveLibrary(state, page, movement);
}

// ---------------------------------------------------------------------------
// Attaching a file
//
// A file input is the one control whose activation is not a press. Pressing
// it asks the desktop for a chooser, and that chooser is not the browser's
// own window: it belongs to the XDG portal, in another process, outside even
// the accessibility tree the browser publishes — and on a machine with no
// portal, which is a terminal with the browser under Xvfb, no chooser appears
// at all. Before this, pressing a file input reported "no visible change",
// which was exactly true and completely useless.
//
// So the browser hands it over instead — `Page.setInterceptFileChooserDialog`
// on Chromium, `input.fileDialogOpened` on Firefox, where a WebDriver session
// suppresses the dialog anyway — and the question is asked here, where a
// terminal is better at it than any dialog: a path, with completion, on a
// machine whose filesystem the reader already knows.
//
// Escaping is safe by construction. No dialog was ever drawn, so there is
// nothing left open anywhere; the input simply gets no files, which is what
// cancelling a chooser has always meant.
// ---------------------------------------------------------------------------

// `~` is the reader's own shorthand and the shell would have expanded it.
// Anything relative is relative to where tawb was started, which is the
// directory the reader was standing in when they typed the command.
function expandPath(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return '';
  const home = os.homedir();
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/')) return path.join(home, trimmed.slice(2));
  return path.resolve(trimmed);
}

// What the reader has typed so far, completed as far as it can go without
// guessing. A directory completes with its separator, so the next Tab carries
// on inside it.
function completePath(text) {
  const typed = String(text || '');
  const expanded = expandPath(typed || '.');
  const endsInSeparator = typed.endsWith('/');
  const dir = endsInSeparator ? expanded : path.dirname(expanded);
  const prefix = endsInSeparator ? '' : path.basename(expanded);

  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { text: typed, note: `${dir} is not a directory anybody can read.` };
  }
  const matching = entries
    .filter((entry) => entry.name.startsWith(prefix))
    .map((entry) => entry.name + (entry.isDirectory() ? '/' : ''));
  if (!matching.length) return { text: typed, note: `Nothing in ${dir} starts with "${prefix}".` };

  // The longest prefix they all share, which is as far as completing can go
  // without choosing for the reader.
  let common = matching[0];
  for (const name of matching.slice(1)) {
    let at = 0;
    while (at < common.length && at < name.length && common[at] === name[at]) at += 1;
    common = common.slice(0, at);
  }
  const base = typed.slice(0, typed.length - prefix.length);
  const completed = base + common;
  if (matching.length === 1) return { text: completed, note: null };
  return {
    text: completed,
    note: `${matching.length} match: ${matching.slice(0, 6).join('  ')}${matching.length > 6 ? ' …' : ''}`,
  };
}

function fileSize(bytes) {
  if (bytes >= 1 << 20) return `${(bytes / (1 << 20)).toFixed(1)}MB`;
  if (bytes >= 1 << 10) return `${(bytes / (1 << 10)).toFixed(1)}KB`;
  return `${bytes} bytes`;
}

// A path the browser can actually be given, or why not. The engines answer a
// bad path with nothing useful — Chromium accepts it silently and the page
// gets a file that is not there — so it is checked here first.
function fileToAttach(text) {
  const full = expandPath(text);
  if (!full) return { error: 'no file named' };
  let stat;
  try {
    stat = fs.statSync(full);
  } catch {
    return { error: `there is no ${full}` };
  }
  if (stat.isDirectory()) return { error: `${full} is a directory` };
  try {
    fs.accessSync(full, fs.constants.R_OK);
  } catch {
    return { error: `${full} cannot be read` };
  }
  return { path: full, size: stat.size, name: path.basename(full) };
}

function filePromptText(state) {
  const { label, buffer } = state.files;
  return { text: `${label}: ${buffer.text}`, caretCol: label.length + 2 + buffer.caret + 1 };
}

function drawFilePrompt(state) {
  const cols = termSize().cols;
  const { text, caretCol } = filePromptText(state);
  writeStatusRow(state, text);
  moveCursor(statusRow(), Math.min(caretCol, cols));
}

// Asks for a path, and does not return until there is one or the reader has
// said no. Like the password prompt, this takes the keyboard for itself:
// whatever asked for a file is waiting on the answer.
async function askForFilePaths(state, { asking, multiple = false, accept = '' } = {}) {
  if (!state.keyReader) return null;
  const previousMode = state.mode;
  const previousStatus = state.statusMsg;
  const chosen = [];
  state.mode = 'files';
  state.files = {
    asking, multiple, accept, chosen, label: 'File', buffer: { text: '', caret: 0 },
  };
  log('files.prompt', { asking: String(asking || '').slice(0, 60), multiple, accept: accept.slice(0, 40) });

  const token = state.keyReader.claim();
  drawHint(state, { force: true });
  // The prompt writes the row itself; a message here would be replaced on the
  // same row a line later.
  drawFilePrompt(state);

  try {
    for (;;) {
      const chunk = await state.keyReader.next(token);
      // No keyboard, no answer. The chooser is left unanswered, which is a
      // chooser cancelled — nothing is open anywhere to be left behind.
      if (chunk === EOF) return chosen.length ? chosen : null;
      markInput(state);
      const buffer = state.files.buffer;

      if (keyIs(chunk, 'Escape', state)) return chosen.length ? chosen : null;

      if (chunk === '\t') {
        const { text, note } = completePath(buffer.text);
        buffer.text = text;
        buffer.caret = text.length;
        if (note) setStatus(state, note);
        drawFilePrompt(state);
        continue;
      }

      if (chunk === '\r' || chunk === '\n') {
        if (!buffer.text.trim()) {
          // Enter on an empty prompt finishes a list of files, or cancels
          // when there is nothing in it yet.
          return chosen.length ? chosen : null;
        }
        const file = fileToAttach(buffer.text);
        if (file.error) {
          setStatus(state, `Not attached: ${file.error}.`);
          drawFilePrompt(state);
          continue;
        }
        chosen.push(file);
        if (!multiple) return chosen;
        buffer.text = '';
        buffer.caret = 0;
        setStatus(state, `${chosen.length} file${chosen.length === 1 ? '' : 's'} so far`
          + ` — another path, or Enter on an empty line to finish.`);
        drawFilePrompt(state);
        continue;
      }

      const editing = editAction(chunk, state.keys || FALLBACK_KEYMAP);
      if (editing) applyBufferEdit(buffer, editing);
      else if (keyIs(chunk, 'Ctrl+L', state)) {
        buffer.text = '';
        buffer.caret = 0;
      } else if (!chunk.startsWith(ESC) && chunk >= ' ') {
        buffer.text = buffer.text.slice(0, buffer.caret) + chunk + buffer.text.slice(buffer.caret);
        buffer.caret += chunk.length;
      }
      drawFilePrompt(state);
    }
  } finally {
    state.keyReader.release(token);
    state.mode = previousMode;
    state.files = null;
    state.statusMsg = previousStatus;
    drawHint(state, { force: true });
  }
}

// ---------------------------------------------------------------------------
// Naming a file for the page being printed
//
// Lynx's PRINT screen saves the rendered document after asking for a filename.
// The prompt is the same terminal path prompt used for file inputs, with the
// same completion, but it accepts a file that does not exist yet and checks
// the directory the reader is about to write into instead.
// ---------------------------------------------------------------------------

function savePathTarget(text) {
  const full = expandPath(text);
  if (!full) return { error: 'no filename given' };
  let info = null;
  try { info = fs.statSync(full); } catch { info = null; }
  if (info && info.isDirectory()) return { error: `${full} is a directory` };
  const directory = path.dirname(full);
  let parent = null;
  try { parent = fs.statSync(directory); } catch { parent = null; }
  if (!parent || !parent.isDirectory()) return { error: `${directory} is not a directory` };
  try { fs.accessSync(info ? full : directory, fs.constants.W_OK); } catch {
    return { error: info ? `${full} cannot be written` : `${directory} cannot be written` };
  }
  return { path: full, exists: !!info };
}

async function askForSavePath(state, initial) {
  if (!state.keyReader) return null;
  const previousMode = state.mode;
  const previousStatus = state.statusMsg;
  state.mode = 'files';
  state.files = {
    saving: true,
    label: printScreen.FILE_PROMPT_LABEL,
    buffer: { text: initial || '', caret: (initial || '').length },
  };
  const token = state.keyReader.claim();
  drawHint(state, { force: true });
  drawFilePrompt(state);

  try {
    for (;;) {
      const chunk = await state.keyReader.next(token);
      if (chunk === EOF || keyIs(chunk, 'Escape', state)) return null;
      markInput(state);
      const buffer = state.files.buffer;

      if (chunk === '\t') {
        const { text, note } = completePath(buffer.text);
        buffer.text = text;
        buffer.caret = text.length;
        if (note) setStatus(state, note);
        drawFilePrompt(state);
        continue;
      }

      if (chunk === '\r' || chunk === '\n') {
        if (!buffer.text.trim()) return null;
        const target = savePathTarget(buffer.text);
        if (target.error) {
          setStatus(state, `Not saved: ${target.error}.`);
          drawFilePrompt(state);
          continue;
        }
        return target;
      }

      const editing = editAction(chunk, state.keys || FALLBACK_KEYMAP);
      if (editing) applyBufferEdit(buffer, editing);
      else if (keyIs(chunk, 'Ctrl+L', state)) {
        buffer.text = '';
        buffer.caret = 0;
      } else if (!chunk.startsWith(ESC) && chunk >= ' ') {
        buffer.text = buffer.text.slice(0, buffer.caret) + chunk + buffer.text.slice(buffer.caret);
        buffer.caret += chunk.length;
      }
      drawFilePrompt(state);
    }
  } finally {
    state.keyReader.release(token);
    state.mode = previousMode;
    state.files = null;
    state.statusMsg = previousStatus;
    drawHint(state, { force: true });
  }
}

async function saveCurrentPage(state, page) {
  const initial = printScreen.saveFilename(state.title, page.url());
  const target = await askForSavePath(state, initial);
  if (!target) {
    setStatus(state, 'Save cancelled.');
    return false;
  }
  if (target.exists && !await askYesNo(state, 'File exists. Overwrite?')) {
    setStatus(state, 'Save cancelled.');
    return false;
  }
  try {
    const text = printScreen.pageText(state.lines);
    fs.writeFileSync(target.path, text, 'utf8');
    setStatus(state, `Saved ${state.lines.length} line${state.lines.length === 1 ? '' : 's'} to ${target.path}.`);
    return true;
  } catch (err) {
    setStatus(state, `Could not save the page: ${String(err.message || err).split('\n')[0]}`);
    return false;
  }
}

async function askYesNo(state, question, { defaultYes = false } = {}) {
  if (!state.keyReader) return false;
  const previousMode = state.mode;
  const previousStatus = state.statusMsg;
  state.mode = 'confirm';
  const token = state.keyReader.claim();
  drawHint(state, { force: true });
  setStatus(state, `${question} (${defaultYes ? 'y' : 'y/n'})`);
  moveCursor(statusRow(), Math.min(question.length + 8, termSize().cols));
  try {
    for (;;) {
      const chunk = await state.keyReader.next(token);
      if (chunk === EOF || keyIs(chunk, 'Escape', state) || /^[nN]$/.test(chunk)) return false;
      if (/^[yY]$/.test(chunk)) return true;
      // Enter is the answer the prompt is showing as its default.
      if (defaultYes && (chunk === '\r' || chunk === '\n')) return true;
    }
  } finally {
    state.keyReader.release(token);
    state.mode = previousMode;
    state.statusMsg = previousStatus;
    drawHint(state, { force: true });
  }
}

// ---------------------------------------------------------------------------
// Asking for one line
//
// The same shape as the file prompt above, without the completion: a label, a
// buffer with the usual editing keys, Enter for the answer and Escape for
// none. It takes the keyboard the way that one does, because whatever asked
// is waiting on the answer and nothing else should be reading keys meanwhile.
// ---------------------------------------------------------------------------

function drawLinePrompt(state) {
  const cols = termSize().cols;
  const { label, buffer } = state.line;
  const text = `${label}: ${buffer.text}`;
  writeStatusRow(state, text);
  moveCursor(statusRow(), Math.min(label.length + 2 + buffer.caret + 1, cols));
}

// Answers with the line, or null when the reader pressed Escape. An empty
// line is an answer in its own right where the caller wants one; callers that
// do not are the ones that check.
async function askForLine(
  state, { label, initial = '', hint = '' } = {}, existingToken = null,
) {
  if (!state.keyReader) return null;
  const previousMode = state.mode;
  const previousStatus = state.statusMsg;
  state.mode = 'line';
  state.line = { label, buffer: { text: initial, caret: initial.length } };

  const token = existingToken || state.keyReader.claim();
  const ownsToken = !existingToken;
  drawHint(state, { force: true });
  // `hint` is not written: the prompt below writes the same row, so a hint
  // would be replaced before it could be read. What the row says while it is
  // being typed into is the label and the buffer.
  drawLinePrompt(state);

  try {
    for (;;) {
      const chunk = await state.keyReader.next(token);
      if (chunk === EOF) return null;
      markInput(state);
      const buffer = state.line.buffer;

      if (keyIs(chunk, 'Escape', state)) return null;
      if (chunk === '\r' || chunk === '\n') return buffer.text;

      const editing = editAction(chunk, state.keys || FALLBACK_KEYMAP);
      if (editing) applyBufferEdit(buffer, editing);
      else if (keyIs(chunk, 'Ctrl+L', state)) {
        buffer.text = '';
        buffer.caret = 0;
      } else if (!chunk.startsWith(ESC) && chunk >= ' ') {
        buffer.text = buffer.text.slice(0, buffer.caret) + chunk + buffer.text.slice(buffer.caret);
        buffer.caret += chunk.length;
      }
      drawLinePrompt(state);
    }
  } finally {
    if (ownsToken) state.keyReader.release(token);
    state.mode = previousMode;
    state.line = null;
    state.statusMsg = previousStatus;
    drawHint(state, { force: true });
  }
}

// ---------------------------------------------------------------------------
// The file chooser a desktop portal would have drawn
//
// Both browsers ask `org.freedesktop.portal.FileChooser` for a file or folder
// rather than drawing one. On a desktop the machine's own portal answers. On a
// bus this program made for the browser there is nobody to ask, so the request
// arrives here and the reader types a path — the same prompt the file input
// already uses, which completes as far as it can without guessing.
//
// What is returned is a path, and the browser does everything else: cookies,
// proxy, filename rules and download history all stay its business.
// ---------------------------------------------------------------------------

function askPortalPath(state, request) {
  const wantedDirectory = !!request.directory;
  const initial = request.name && request.initial
    ? path.join(request.initial, request.name)
    : request.name || request.initial || '';
  const label = wantedDirectory ? 'Folder' : (request.saving ? 'Save as' : 'File');
  const hint = wantedDirectory
    ? 'Choose a folder — Enter: use it  Esc: cancel.'
    : 'Choose a file — Enter: use it  Esc: cancel.';
  const page = state.core.page;
  // The browser asked while the reader was reading a page, so whatever the
  // answer, the screen has to go back to being the page afterwards.
  const settle = (note) => {
    if (page) render(state, page, { force: true });
    setStatus(state, note);
  };
  return askForLine(state, { label, initial, hint }).then((answer) => {
    if (answer === null) {
      settle('Nothing was chosen.');
      return null;
    }
    const chosen = expandPath(answer);
    if (!chosen) {
      settle('Nothing was chosen.');
      return null;
    }
    let stats = null;
    try { stats = fs.statSync(chosen); } catch { stats = null; }
    if (wantedDirectory) {
      if (!stats || !stats.isDirectory()) {
        settle(`${chosen} is not a folder.`);
        return null;
      }
      settle(`Chose ${chosen}.`);
      return [chosen];
    }
    // A name being saved does not have to exist yet, but the folder it is
    // being saved into does — and the browser would fail later, silently,
    // if this were allowed through.
    if (stats && stats.isDirectory()) {
      settle(`${chosen} is a folder; name a file inside it.`);
      return null;
    }
    const parent = path.dirname(chosen);
    let parentStats = null;
    try { parentStats = fs.statSync(parent); } catch { parentStats = null; }
    if (!parentStats || !parentStats.isDirectory()) {
      settle(`${parent} is not a folder.`);
      return null;
    }
    log('portal.path', { saving: !!request.saving, directory: wantedDirectory });
    settle(`Chose ${chosen}.`);
    return [chosen];
  });
}

// ---------------------------------------------------------------------------
// Downloading the link under the cursor
//
// This is a browser action, not a Node fetch. The browser already owns the
// request's cookies, proxy, certificate decisions, filename rules and download
// history; reproducing any one of those here would make a different download.
// Both engines expose the ordinary Alt-click gesture through their real input
// protocol, which starts the download without taking the current tab away.
// ---------------------------------------------------------------------------

async function downloadCurrentLink(state, page) {
  const item = itemUnderCursor(state);
  if (!item || !LINK_ROLES.has(item.role)) {
    setStatus(state, 'Move to a link before downloading.');
    return;
  }

  const previousTexts = state.core.blocks.map((b) => b.text);
  const anchor = anchorFor(state);
  setStatus(state, `Downloading "${item.name}"…`);
  try {
    // Alt-click can open Firefox's browser-owned Save As chooser. On a
    // portal desktop it will not belong to Firefox's accessibility tree, so
    // take the same one-shot desktop baseline used by internal Browse buttons
    // before asking Firefox to start the operation.
    if (state.nativeWatch && state.nativeWatch.expectExternalFileChooser) {
      await state.nativeWatch.expectExternalFileChooser().catch(() => false);
    }
    const result = await state.core.downloadLink(item, page);
    // Save As is now the operation in progress; its answer, not the Alt-click
    // that opened it, determines whether anything was added to downloads.
    if (prompting(state)) return;
    if (!result.ok) {
      setStatus(state, `Could not download "${item.name}": ${result.reason}.`);
      return;
    }
    log('link.download', {
      name: String(item.name || '').slice(0, 80), href: String(item.href || '').slice(0, 160),
    });
    setStatus(state, `Added "${item.name}" to downloads.`);
  } catch (err) {
    if (isGoneFrameError(err)) {
      await recoverGoneFrame(
        state, page, item, previousTexts, anchor, 'download.frame-gone');
      return;
    }
    const reason = String(err.message || err).split('\n')[0];
    log('link.download.error', { name: String(item.name || '').slice(0, 80), error: reason.slice(0, 160) });
    setStatus(state, `Could not download "${item.name}": ${reason}`);
  }
}

// ---------------------------------------------------------------------------
// Filing the page
//
// Ctrl+D, which is what every browser files a page with. The bookmark goes
// into the browser's own tree — the same one Ctrl+O lists and the same one
// the browser's own star writes to — because a bookmark a reader cannot see
// in their browser is not a bookmark, it is a note in a second program.
//
// A browser offers the page's title as the name and lets you change it before
// it is saved. So does this, with the title already in the buffer: Enter
// accepts it, and Escape files nothing. That last part differs from a
// graphical browser, where Escape dismisses the bubble and leaves the bookmark
// saved — but Escape here has meant "leave this alone" everywhere else,
// including on the browser's own dialogs, and a reader who cannot reopen a
// bubble to undo it needs the key that backs out to back out.
// ---------------------------------------------------------------------------

async function bookmarkPage(state, page) {
  if (typeof state.driver.saveBookmark !== 'function') {
    setStatus(state, `${state.driver.name} cannot be asked to file a bookmark.`);
    return;
  }
  const url = page.url();
  if (!url || /^about:blank$/i.test(url)) {
    setStatus(state, 'There is no page here to bookmark.');
    return;
  }

  // The page's own title, which is what the browser would offer. A page that
  // never titled itself is offered its address, since a bookmark with no name
  // is one nobody will find again.
  const suggested = (state.title || '').trim() || url;
  const name = await askForLine(state, {
    label: 'Bookmark',
    initial: suggested,
    hint: `Bookmark ${shortAddress(url)} — Enter: save  Esc: do not.`,
  });
  if (name === null) { setStatus(state, 'Not bookmarked.'); return; }

  setStatus(state, 'Filing it…');
  let saved;
  try {
    saved = await state.driver.saveBookmark({ url, title: name.trim() || suggested }, page);
  } catch (err) {
    const reason = String(err.message || err).split('\n')[0];
    log('bookmark.error', { engine: state.driver.name, error: reason.slice(0, 200) });
    setStatus(state, `Could not bookmark it: ${reason}`);
    return;
  }

  const where = saved.folder ? ` in ${saved.folder}` : '';
  log('bookmark.save', { engine: state.driver.name, existed: !!saved.existed });
  setStatus(state, saved.existed
    // A browser does not file a page twice; its star opens the editor instead.
    // Saying which name it is already under is what tells the reader they are
    // looking at the same page under a name they chose months ago.
    ? `Already bookmarked as "${saved.title}"${where} — not filed again.`
    : `Bookmarked "${saved.title}"${where}.`);
}

// Back to a question the reader stepped away from.
//
// The dialog is read again rather than replayed: while it was left alone the
// browser may have closed it, or changed what it says — a save-password
// prompt whose username the reader edited in the browser is not the prompt
// they escaped from.
async function reopenPendingDialog(state, page) {
  const pending = state.pendingDialog;
  if (!pending) {
    setStatus(state, 'The browser is not asking anything.');
    return;
  }
  const open = await pending.stillOpen().catch(() => false);
  if (!open) {
    state.pendingDialog = null;
    setStatus(state, 'The browser is no longer asking that.');
    return;
  }
  const again = await pending.reread().catch(() => null);
  await answerNativeDialog(state, again || pending);
}

// What to say afterwards, which is the browser's business as much as ours:
// the page has had its change event by now.
function attachedNote(files, asking) {
  if (!files || !files.length) return `Nothing attached to "${asking}".`;
  if (files.length === 1) {
    return `Attached ${files[0].name} (${fileSize(files[0].size)}) to "${asking}".`;
  }
  return `Attached ${files.length} files to "${asking}": `
    + files.map((file) => file.name).join(', ');
}

// ---------------------------------------------------------------------------
// A dialog the browser drew for itself
//
// The browser asks things in windows of its own: an extension wanting
// consent, a file to be chosen, permission for something. None of them are
// documents, none of them are in either protocol, and a reader of a page
// cannot see one however hard they look — which before this meant a browser
// silently waiting for an answer nobody could give.
//
// It is the same move as the password prompt. The dialog's own words go on
// the terminal, the reader answers there, and the answer presses the dialog's
// own button. Nothing is bypassed and nothing is decided for them: what is on
// screen is what Chrome's own confirmation says, including the list of what
// an extension will be able to do, because that list is the reason the
// question is being asked at all.
//
// It borrows the library's shape — a buffer of its own, with the choices as
// lines to move to and press — so the question can be read at whatever pace
// reading takes, on a braille display or by ear, before anything is answered.
// ---------------------------------------------------------------------------

// A prompt of this program's own that is holding the terminal. A question can
// be raised from inside an action — a portal chooser, a password challenge, a
// path — and when one is up the action's own reporting must not repaint the
// page over it or write its status on top of the question.
const PROMPT_MODES = new Set(['dialog', 'line', 'auth', 'files', 'confirm', 'find', 'command']);

function prompting(state) {
  return PROMPT_MODES.has(state.mode);
}

// Escape presses the button the dialog itself has focused, and says which one
// that was. On Chrome's install prompt that is Cancel, not Add: the browser's
// own idea of the safe answer is the one it would give if Enter were pressed
// blind, and taking it over means keeping that rather than inventing one.
// How long to let the browser act on a press before deciding whether it did.
const PRESS_SETTLE_MS = 400;

// One control, in the vocabulary every other line of this program uses:
// `[*Name]` is something you press, `[Name: value]` holds a value, `{Name}` is
// something you go to. A dialog is not a different kind of thing from a page,
// and a reader who has learned one should not have to learn the other.
function choiceText(item) {
  return renderLine(item);
}

function dialogBlocks(dialog) {
  const said = dialog.lines.map((text) => ({
    text, item: null, button: null, toggle: null, field: null, action: null,
  }));
  // What the dialog is about, when that lives in a control rather than in its
  // words — the username and password a "Save password?" prompt is offering
  // to keep. The browser masks the password itself, so what is shown here is
  // what is on the screen a sighted user would be looking at.
  const held = (dialog.fields || [])
    .filter((field) => field.name || field.value)
    .map((field) => ({
      // A field reads the way a field on a page reads, and says so when it
      // cannot be typed into.
      text: choiceText({
        role: 'textbox',
        name: field.name,
        value: field.value,
        readonly: dialog.role === 'file chooser' && !field.editable,
      }),
      item: dialog.role === 'file chooser' && field.editable
        ? { role: 'textbox', name: field.name || 'Location' } : null,
      button: null,
      toggle: null,
      field: dialog.role === 'file chooser' && field.editable ? field : null,
      action: null,
    }));
  // Options first, because they change what answering means: Firefox's
  // doorhanger offers "Allow extension to run in private windows", and that
  // is a decision made before the answer rather than after it.
  const options = (dialog.toggles || []).map((toggle) => ({
    text: choiceText({ role: 'checkbox', name: toggle.name, checked: toggle.checked }),
    item: { role: 'checkbox', name: toggle.name },
    button: null,
    toggle,
    field: null,
    action: null,
  }));
  const choices = dialog.buttons.map((button) => ({
    text: choiceText({ role: 'button', name: button.name }),
    item: { role: 'button', name: button.name },
    button,
    toggle: null,
    field: null,
    action: null,
  }));
  // A chooser's rows are a list box and its own actions are items in it, so
  // they read the way an option on a page reads rather than as bare words.
  const actions = (dialog.actions || []).map((action) => ({
    text: choiceText({ role: 'option', name: action.name }),
    item: { role: 'option', name: action.name },
    button: null,
    toggle: null,
    field: null,
    action,
  }));
  const gap = {
    text: '', item: null, button: null, toggle: null, field: null, action: null,
  };
  // One section per kind of control, with a gap between the ones that are
  // there and nothing at either end: a leading blank line moves the reader's
  // first Down onto nothing. A chooser leads with what can be done, because
  // its prose — the Places list, the file-type filter, the Other Locations
  // panel — is a screenful before anything usable. Everything else keeps the
  // question before the answer, with the fields that are part of the question
  // read along with it.
  // A dialog with nothing to press says so rather than offering nothing: a
  // window with a sentence in it and no way to answer is worth reporting as
  // exactly that.
  if (!choices.length && !options.length && !actions.length && !held.length) {
    return [...said, {
      text: '(the browser offers nothing to press)',
      item: null, button: null, toggle: null, field: null, action: null,
    }];
  }
  const sections = dialog.role === 'file chooser'
    ? [held, options, actions, choices]
    : [[...said, ...held], options, actions, choices];
  const controls = [];
  for (const section of sections) {
    if (!section.length) continue;
    if (controls.length) controls.push(gap);
    controls.push(...section);
  }
  if (dialog.role !== 'file chooser') return controls;
  return said.length && controls.length
    ? [...controls, gap, ...said]
    : [...controls, ...said];
}

function closeNativeDialog(state, page, note) {
  const { place } = state.dialog;
  state.dialog = null;
  // The question may have been raised over a page, a library, or a chooser.
  // Its answer returns the keyboard to whichever screen it interrupted.
  state.mode = place.mode || 'browse';
  state.core.live.refreshing = false;
  state.title = place.title;
  relayout(state);
  state.cursor = Math.min(place.cursor, Math.max(state.lines.length - 1, 0));
  state.col = place.col;
  state.scroll = place.scroll;
  clampCol(state);
  clampScroll(state);
  render(state, page, { force: true });
  if (note) setStatus(state, note);
}

// Asks, and does not return until the dialog has been answered or the reader
// has decided to leave it. The watcher awaits this: one question at a time is
// the only number a single terminal can put to somebody.
async function answerNativeDialog(state, dialog) {
  if (!state.keyReader || state.mode === 'dialog') return;
  const page = state.core.page;
  // Hold live rebuilds for the same reason the library does: a refresh would
  // replace a buffer that is no longer the page's.
  state.core.live.refreshing = true;
  const previousMode = state.mode;
  state.mode = 'dialog';
  state.dialog = {
    ...dialog,
    blocks: dialogBlocks(dialog),
    place: {
      cursor: state.cursor, col: state.col, scroll: state.scroll, title: state.title,
      mode: previousMode,
    },
  };
  state.cursor = 0;
  state.col = 0;
  state.scroll = 0;
  state.title = dialog.title || 'The browser is asking';
  relayout(state);
  render(state, page, { force: true });
  drawHint(state, { force: true });
  setStatus(state, 'The browser is asking. Move to an answer and press Enter.');
  log('native.prompt', {
    title: String(dialog.title || '').slice(0, 80),
    buttons: dialog.buttons.map((button) => button.name).join(' / ').slice(0, 80),
  });

  state.pendingDialog = null;
  const token = state.keyReader.claim();
  // Pressed, and then checked. A button that answers "yes, pressed" while the
  // dialog stays where it is has not done anything — the browser can decline
  // a press, and telling the reader their answer went in when it did not is
  // worse than telling them nothing.
  const press = async (button, how) => {
    try {
      await dialog.press(button);
    } catch (err) {
      log('native.press.failed', { button: button.name, error: String(err.message || err).slice(0, 120) });
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, PRESS_SETTLE_MS));
    const answered = !(await dialog.stillOpen().catch(() => false));
    log('native.answered', { button: button.name, how, answered });
    return answered;
  };
  const keepOpen = async (note) => {
    const before = state.dialog.blocks || [];
    const fieldsBefore = new Set(
      before.filter((block) => block.field).map((block) => block.field.name || ''),
    );
    const again = await dialog.reread().catch(() => null);
    dialog = again || dialog;
    const at = state.cursor;
    state.dialog = { ...state.dialog, ...dialog, blocks: dialogBlocks(dialog) };
    state.title = dialog.title || 'The browser is asking';
    relayout(state);
    state.cursor = Math.min(at, Math.max(state.lines.length - 1, 0));

    // A press that opens something new — Create Folder reveals a folder name —
    // puts the new control wherever the browser decided, which for GTK is
    // above everything else. Leaving the cursor where it was makes the press
    // look like it did nothing, so a field that was not there before is what
    // the reader is moved to, and told about.
    const appeared = (state.dialog.blocks || [])
      .findIndex((block) => block.field
        && !fieldsBefore.has(block.field.name || ''));
    let moved = null;
    if (appeared >= 0) {
      moved = state.dialog.blocks[appeared].field.name || 'a new field';
      state.cursor = Math.min(appeared, Math.max(state.lines.length - 1, 0));
      state.col = 0;
      clampScroll(state);
    }
    render(state, page, { force: true });
    setStatus(state, moved
      ? `${String(note).replace(/\.$/, '')} — moved to "${moved}".`
      : note);
  };

  try {
    for (;;) {
      const chunk = await state.keyReader.next(token);
      // The keyboard has gone. The browser is left holding its question,
      // which is the same thing that happens to a sighted user who walks
      // away, and is better than answering it on their behalf.
      if (chunk === EOF) {
        closeNativeDialog(state, page, null);
        return;
      }
      markInput(state);
      const contextAction = contextNavigationAction(chunk, state);

      if (keyIs(chunk, 'Escape', state) || contextAction === 'cancel') {
        // Nothing is pressed. Escaping used to press whichever button the
        // dialog had focused, on the grounds that it was the browser's own
        // safe answer — and on Chrome's extension prompt it is, since that
        // focuses Cancel. Then the password prompt turned up, which focuses
        // Save: escaping would have saved a password the reader was trying to
        // walk away from. A key that means "leave this alone" must leave it
        // alone, so the question stays open and Alt+Q comes back to it.
        state.pendingDialog = dialog;
        closeNativeDialog(state, page,
          'Left the browser asking — nothing was pressed. Alt+Q goes back to it.');
        return;
      }

      if (chunk === '\r' || chunk === '\n' || contextAction === 'accept') {
        const block = currentBlock(state);
        if (block && block.field) {
          const entered = await askForLine(state, {
            label: block.field.name || 'Location',
            initial: block.field.value || '',
            hint: 'Enter a complete file or folder path; Ctrl+L empties it  Esc: cancel.',
          }, token);
          if (entered === null) {
            render(state, page, { force: true });
            setStatus(state, 'The path was not changed.');
            continue;
          }
          let acted = false;
          try { acted = await dialog.enterField(block.field, entered); } catch { acted = false; }
          await new Promise((resolve) => setTimeout(resolve, PRESS_SETTLE_MS));
          const open = await dialog.stillOpen().catch(() => false);
          if (!open) {
            closeNativeDialog(state, page, `Entered "${entered}".`);
            return;
          }
          await keepOpen(acted
            ? `Entered "${entered}"; the dialog is still open.`
            : `The browser refused "${entered}".`);
          continue;
        }
        if (block && block.action) {
          let acted = false;
          try { acted = await dialog.activate(block.action); } catch { acted = false; }
          await new Promise((resolve) => setTimeout(resolve, PRESS_SETTLE_MS));
          const open = await dialog.stillOpen().catch(() => false);
          if (!open) {
            closeNativeDialog(state, page, `Activated "${block.action.name}".`);
            return;
          }
          await keepOpen(acted
            ? `Activated "${block.action.name}"; the dialog is still open.`
            : `Could not activate "${block.action.name}".`);
          continue;
        }
        // An option is ticked in place and the dialog stays up: it is part of
        // the question, not an answer to it.
        if (block && block.toggle) {
          const now = await dialog.toggle(block.toggle).catch(() => null);
          if (now == null) {
            setStatus(state, `Could not change "${block.toggle.name}".`);
            continue;
          }
          block.toggle.checked = now;
          block.text = choiceText({
            role: 'checkbox', name: block.toggle.name, checked: now,
          });
          const at = state.cursor;
          relayout(state);
          state.cursor = Math.min(at, Math.max(state.lines.length - 1, 0));
          render(state, page, { force: true });
          setStatus(state, `${block.toggle.name}: ${now ? 'yes' : 'no'}.`);
          continue;
        }
        const button = block && block.button;
        if (!button) {
          setStatus(state, 'Move to one of the answers first.');
          continue;
        }
        const pressed = await press(button, 'chosen');
        if (pressed) {
          closeNativeDialog(state, page, `Pressed "${button.name}".`);
          return;
        }
        // File choosers use buttons for navigation as well as answers. Home,
        // Up Path, a breadcrumb, and Create Folder deliberately leave the
        // chooser open. Read its new state and keep the keyboard here instead
        // of dropping the reader back on the web page.
        await keepOpen(`Pressed "${button.name}"; the dialog is still open.`);
        continue;
      }

      const last = state.lines.length - 1;
      if (keyIs(chunk, 'ArrowDown', state) || contextAction === 'next') {
        moveSelection(state, Math.min(state.cursor + 1, last), page); continue;
      }
      if (keyIs(chunk, 'ArrowUp', state) || contextAction === 'previous') {
        moveSelection(state, Math.max(state.cursor - 1, 0), page); continue;
      }
      if (keyIs(chunk, 'PageDown', state) || contextAction === 'page-next') {
        moveScreen(state, 1, page); continue;
      }
      if (keyIs(chunk, 'PageUp', state) || contextAction === 'page-previous') {
        moveScreen(state, -1, page); continue;
      }
      if (keyIs(chunk, 'Home', state) || contextAction === 'first') {
        moveSelection(state, 0, page); continue;
      }
      if (keyIs(chunk, 'End', state) || contextAction === 'last') {
        moveSelection(state, last, page); continue;
      }

      // Every other key, including the ones that would do something on a
      // page. A reader who presses `q` at a question the browser is holding
      // open should be told why nothing happened rather than left wondering
      // whether the terminal has stopped listening.
      if (!chunk.startsWith(ESC)) {
        setStatus(state, 'Move to an answer and press Enter, or Escape to leave it unanswered.');
      }
    }
  } finally {
    state.keyReader.release(token);
    if (state.dialog) closeNativeDialog(state, page, null);
    if (state.mode === 'dialog') state.mode = previousMode;
    drawHint(state, { force: true });
  }
}

// A key sent into a field names the browsing context that owns it. A submit
// that navigates can remove that context while the keypress is still being
// answered, and a widget can replace its frame mid-edit. The key may already
// have done its work, so recover by reading the page again — never by
// sending it a second time.
async function handleTypeKey(chunk, state, page) {
  try {
    return await handleTypeKeyInner(chunk, state, page);
  } catch (err) {
    if (!isGoneFrameError(err)) throw err;
    const previousTexts = state.core.blocks.map((b) => b.text);
    const anchor = anchorFor(state);
    state.mode = 'browse';
    state.typing = null;
    await recoverGoneFrame(state, page, null, previousTexts, anchor, 'typing.frame-gone');
  }
}

async function handleTypeKeyInner(chunk, state, page) {
  markInput(state);
  const t = state.typing;
  if (!t) { state.mode = 'browse'; return; }
  // A field in an embedded document has the embedded document's keyboard.
  // Firefox's BiDi input actions name the browsing context that owns the
  // focus, so sending them to the tab's top document does nothing there.
  const keyboard = t.item && t.item.frame && t.item.frame.keyboard
    ? t.item.frame.keyboard : page.keyboard;
  const oldCaretCol = typingText(state).caretCol;
  const outputGeneration = terminalGeneration;

  if (keyIs(chunk, 'Escape', state)) {
    // Captured while the field is still drawn as it is on screen, so the one
    // row that changes — the field, back to its ordinary form — is the one
    // row repainted.
    const screen = screenBefore(state);
    state.mode = 'browse';
    state.typing = null;
    await refresh(state, page, { anchor: anchorFor(state) });
    repaintList(state, page, screen);
    setStatus(state, `Stopped typing into "${t.item.name}".`);
    return;
  }

  const lynxArrow = LYNX_ACTIONS.tabArrow(state, chunk);
  if (keyIs(chunk, 'Tab', state) || keyIs(chunk, 'Shift+Tab', state) || lynxArrow) {
    const direction = keyIs(chunk, 'Shift+Tab', state) || keyIs(chunk, 'ArrowUp', state) ? -1 : 1;
    const screen = screenBefore(state);
    const anchor = anchorFor(state);
    state.mode = 'browse';
    state.typing = null;
    await state.core.releaseTypingField().catch(() => {});
    await refresh(state, page, { anchor });
    repaintList(state, page, screen);

    const action = direction > 0 ? 'next-focusable' : 'previous-focusable';
    const spec = QUICK_ACTIONS[action];
    const found = findQuickNav(state, spec.match, direction, { sameLine: spec.sameLine });
    if (!found) {
      setStatus(state, `No ${direction > 0 ? 'next' : 'previous'} control.`);
      return;
    }
    moveSelection(state, found.line, page, found.col);
    const block = currentBlock(state);
    const item = block && block.item;
    const name = item ? item.name : spec.label;
    // Tab between editable fields stays in typing mode. Buttons, links and
    // select-only widgets stay in forms mode: they are not activated merely
    // by receiving focus, but Tab can continue through the form from them.
    const needsActivation = LYNX_ACTIONS.tabNeedsActivation(state);
    if (!needsActivation && item && FIELD_ROLES.has(item.role)
        && await beginTyping(state, page, item)) {
      setStatus(state, LYNX_ACTIONS.tabTypingStatus(state, name));
      return;
    }
    state.mode = LYNX_ACTIONS.tabLandedMode(state);
    drawHint(state);
    setStatus(state, `${direction > 0 ? 'Next' : 'Previous'} control: ${name}.`);
    return;
  }

  if (chunk === '\r' || chunk === '\n') {
    // A textarea's Enter is text: the browser inserts the line break, and
    // the field is read back like any other keystroke. An <input> has one
    // line by definition, so Enter there stays the form's submission.
    if (t.multiline) {
      await keyboard.press('Enter');
      await updateTypedRow(state, t, oldCaretCol, outputGeneration);
      return;
    }
    const previousUrl = page.url();
    await rememberCurrentHistoryPlace(state, page);
    const screen = screenBefore(state);
    const anchor = anchorFor(state);
    await keyboard.press('Enter');
    await page.waitForLoadState('domcontentloaded').catch(() => {});
    state.mode = 'browse';
    state.typing = null;

    // A submit that navigated is a new page and there is nothing to keep. One
    // that submitted in place is the same page with a different list on it,
    // and the reader is still standing in the form they just filled in —
    // resetting the cursor there threw them to the top of the document for no
    // reason they could see.
    const navigated = page.url() !== previousUrl;
    await refresh(state, page, navigated ? { resetCursor: true } : { anchor });
    if (navigated) render(state, page);
    else repaintList(state, page, screen);
    setStatus(state, navigated
      ? `Submitted "${t.item.name}" — loaded ${page.url()}`
      : `Submitted "${t.item.name}".`);
    return;
  }

  const keymap = state.keys || FALLBACK_KEYMAP;
  if (LYNX_ACTIONS.typeCommand(state, chunk)) {
    state.mode = 'field-command';
    drawHint(state);
    setStatus(state, 'Command:');
    return;
  }

  const editing = editAction(chunk, keymap);
  if (editing) {
    await sendFieldEdit(keyboard, editing);
  } else if (chunk.startsWith(ESC) || chunk < ' ') {
    return;
  } else {
    await keyboard.type(chunk);
    t.caret += chunk.length;
  }

  await updateTypedRow(state, t, oldCaretCol, outputGeneration);
}

// Read the field back after a keystroke the browser performed, and patch the
// row it is drawn on. Shared by ordinary typing and by the Enter that is text
// in a textarea, so both end the same way.
async function updateTypedRow(state, t, oldCaretCol, outputGeneration) {
  const info = await state.core.readTypingField();
  if (!info) return;
  t.text = info.text;
  t.caret = info.native ? info.caret : Math.min(Math.max(t.caret, 0), t.text.length);
  const { text, caretCol } = typingText(state);
  const row = lineRow(state, state.cursor);
  patchEditedLine(row, t.drawn, text, {
    // Browser editing is asynchronous. Use nano's relative update when no
    // concurrent refresh touched the terminal, and an absolute start when one
    // did; either way the complete edit is one write.
    currentCol: terminalGeneration === outputGeneration ? oldCaretCol : null,
    finalCol: caretCol,
  });
  t.drawn = text;
}

async function handleFieldCommandKey(chunk, state, page) {
  markInput(state);
  const typing = state.typing;
  if (!typing) { state.mode = 'browse'; return; }
  if (keyIs(chunk, 'Escape', state)) {
    state.mode = 'type';
    drawHint(state);
    setStatus(state, 'Command cancelled.');
    return;
  }
  const action = (state.keys || FALLBACK_KEYMAP).actionFor(chunk);
  if (!action) {
    state.mode = 'type';
    drawHint(state);
    setStatus(state, 'That is not a Lynx browse command.');
    return;
  }

  // Complete the field before running the command, just as Lynx hands the
  // escaped key from its line editor back to the main keymap. Refreshing first
  // keeps the ordinary reading line synchronized with the browser value.
  const screen = screenBefore(state);
  const anchor = anchorFor(state);
  state.mode = 'browse';
  state.typing = null;
  await state.core.releaseTypingField().catch(() => {});
  await refresh(state, page, { anchor });
  repaintList(state, page, screen);
  drawHint(state);
  return handleBrowseKey(chunk, state, page);
}

async function handleFormsKey(chunk, state, page) {
  markInput(state);
  const contextAction = contextNavigationAction(chunk, state);
  if (keyIs(chunk, 'Escape', state) || contextAction === 'cancel') {
    state.mode = 'browse';
    drawHint(state);
    setStatus(state, 'Left forms mode.');
    return;
  }
  if (chunk === '\r' || chunk === '\n' || contextAction === 'accept') {
    await activateCurrent(state, page);
    return;
  }
  const previous = keyIs(chunk, 'Shift+Tab', state) || contextAction === 'previous';
  const next = keyIs(chunk, 'Tab', state) || contextAction === 'next';
  if (!previous && !next) return;

  const direction = previous ? -1 : 1;
  const screen = screenBefore(state);
  const anchor = anchorFor(state);
  await refresh(state, page, { anchor });
  repaintList(state, page, screen);
  const spec = QUICK_ACTIONS[direction > 0 ? 'next-focusable' : 'previous-focusable'];
  const found = findQuickNav(state, spec.match, direction);
  if (!found) {
    setStatus(state, `No ${direction > 0 ? 'next' : 'previous'} control.`);
    return;
  }
  moveSelection(state, found.line, page, found.col);
  const block = currentBlock(state);
  const item = block && block.item;
  const name = item ? item.name : spec.label;
  if (item && FIELD_ROLES.has(item.role) && await beginTyping(state, page, item)) {
    setStatus(state, `Typing into "${name}" — Tab: next control, Esc: stop, Enter: submit.`);
    return;
  }
  state.mode = 'forms';
  setStatus(state, `${direction > 0 ? 'Next' : 'Previous'} control: ${name}.`);
}

async function handleControlKey(chunk, state, page) {
  markInput(state);
  const controlling = state.controlling;
  if (!controlling) { state.mode = 'browse'; return; }

  if (keyIs(chunk, 'Escape', state) || chunk === '\r' || chunk === '\n') {
    state.mode = 'browse';
    state.controlling = null;
    drawHint(state);
    setStatus(state, `Stopped controlling "${controlling.item.name}".`);
    return;
  }

  const names = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'];
  const name = names.find((candidate) => keyIs(chunk, candidate, state));
  if (!name) return;

  let adjusted;
  try {
    adjusted = await state.core.adjustControl(controlling.item, name, page);
  } catch (err) {
    setStatus(state, `Could not adjust "${controlling.item.name}": ${String(err.message || err).split('\n')[0]}`);
    return;
  }
  const screen = screenBefore(state);
  await refresh(state, page, { anchor: anchorFor(state) });
  repaintList(state, page, screen);
  if (!adjusted.changed) {
    setStatus(state, `The page ignored ${name} on "${controlling.item.name}".`);
  } else if (adjusted.fallback) {
    setStatus(state, `Adjusted "${controlling.item.name}" with its visual slider because it ignored ${name}.`);
  } else {
    setStatus(state, `Adjusted "${controlling.item.name}" with ${name}.`);
  }
}

async function handlePageKey(chunk, state, page) {
  markInput(state);
  const keys = state.keys || FALLBACK_KEYMAP;

  // The same configurable key enters and leaves this mode. Everything else,
  // including Escape, Ctrl+L, arrows and ordinary browse-mode commands, is
  // deliberately the webpage's rather than ours.
  if (keys.actionFor(chunk) === 'page-keyboard') {
    state.mode = 'browse';
    state.pageKeyboardExitUntil = Date.now() + 1500;
    // Do not hold the keyboard while taking a potentially multi-second
    // snapshot. Besides making the exit feel broken, key repeat queued a
    // second toggle behind that wait and re-entered page mode as soon as the
    // snapshot ended. The ordinary live-refresh path already knows how to
    // rebuild without racing subsequent input, so ask it to do so when the
    // reader becomes idle.
    if (state.core.live) {
      state.core.live.dirty = true;
      state.core.live.lastPulseMs = 0;
    }
    drawHint(state);
    setStatus(state, state.core.live && state.core.live.enabled
      ? 'Webpage keyboard off — the page will rescan when you pause.'
      : 'Webpage keyboard off — press r to rescan.');
    return;
  }

  const name = browserKeyForTerminalSequence(chunk, keys);
  if (!name) {
    setStatus(state, 'That terminal key cannot be sent to the webpage.');
    log('key.passthrough.unknown', { bytes: JSON.stringify(chunk) });
    return;
  }

  try {
    await page.keyboard.press(name);
  } catch (err) {
    setStatus(state, `Could not send ${keys.nameForSequence(chunk)} to the webpage: ${String(err.message || err).split('\n')[0]}`);
  }
}

async function handleNumberKey(chunk, state, page) {
  markInput(state);
  const prompt = state.linkNumber;
  if (!prompt) { state.mode = 'browse'; return; }

  if (keyIs(chunk, 'Escape', state) || keyIs(chunk, 'Ctrl+C', state)) {
    state.mode = 'browse';
    state.linkNumber = null;
    drawHint(state);
    setStatus(state, 'Cancelled.');
    return;
  }
  if (keyIs(chunk, 'Backspace', state)) {
    prompt.text = prompt.text.slice(0, -1);
    drawLinkNumberPrompt(state);
    return;
  }
  if (/^\d+$/.test(chunk) || /^[pP+-]$/.test(chunk)) {
    prompt.text += chunk;
    drawLinkNumberPrompt(state);
    return;
  }
  const typedGo = chunk === 'g' || chunk === 'G';
  if (!typedGo && chunk !== '\r' && chunk !== '\n') return;

  const expression = parseLynxNumberExpression(prompt.text + (typedGo ? chunk : ''));
  state.mode = 'browse';
  state.linkNumber = null;
  drawHint(state);
  if (!expression) {
    setStatus(state, `Invalid link number: ${prompt.text || 0}.`);
    return;
  }

  if (expression.command === 'page') {
    const height = Math.max(1, viewportHeight());
    const pageCount = Math.max(1, Math.ceil(state.lines.length / height));
    const currentPage = Math.floor(prompt.cursor / height) + 1;
    const requested = expression.relative
      ? currentPage + (expression.relative * expression.number) : expression.number;
    const pageNumber = Math.max(1, Math.min(requested || 1, pageCount));
    moveSelection(state, Math.min((pageNumber - 1) * height, state.lines.length - 1), page, 0);
    setStatus(state, `Page ${pageNumber} of ${pageCount}.`);
    return;
  }

  const number = expression.relative
    ? relativeLinkNumber(prompt, expression.number, expression.relative)
    : expression.number;
  const block = prompt.map.get(number);
  const blockIndex = block ? state.core.blocks.indexOf(block) : -1;
  const position = blockIndex < 0 ? null : positionForBlock(state, blockIndex);
  if (!position) {
    setStatus(state, `No link ${number || 0} on this page.`);
    return;
  }
  moveSelection(state, position.line, page, position.col);
  const item = block.item;
  if (expression.command === 'move' || !item || !LINK_ROLES.has(item.role)) {
    setStatus(state, `Link ${number}.`);
    return;
  }
  return activateCurrent(state, page);
}

async function handleFindKey(chunk, state, page) {
  markInput(state);
  const find = state.find;

  if (keyIs(chunk, 'Escape', state) || keyIs(chunk, 'Ctrl+C', state)) {
    state.mode = 'browse';
    drawHint(state);
    setStatus(state, 'Search cancelled.');
    return;
  }

  if (chunk === '\r' || chunk === '\n') {
    // Nothing typed repeats the last search, in the direction this prompt was
    // opened with — which is the only way to search backwards through what
    // you just found without retyping it.
    const needle = find.text || (state.lastFind ? state.lastFind.text : '');
    state.mode = 'browse';
    drawHint(state);
    if (!needle) {
      setStatus(state, 'Nothing searched for yet — type what to find.');
      return;
    }
    state.lastFind = { text: needle, direction: find.direction };
    return runSearch(state, page, needle, find.direction);
  }

  const editing = editAction(chunk, state.keys || FALLBACK_KEYMAP);
  if (editing) applyBufferEdit(find, editing);
  else if (!chunk.startsWith(ESC) && chunk >= ' ') {
    find.text = find.text.slice(0, find.caret) + chunk + find.text.slice(find.caret);
    find.caret += chunk.length;
  }

  drawFind(state);
}

// Going somewhere, from wherever the address came from — the address bar, or
// a line in one of the browser's own lists.
async function loadAddress(state, page, url) {
  await rememberCurrentHistoryPlace(state, page);
  setStatus(state, `Loading ${url} — Esc: stop.`);
  const went = await navigateInterruptibly(state, page, url);
  if (went.cancelled) {
    render(state, page, { force: true });
    setStatus(state, `Stopped loading ${url}.`);
    return went;
  }
  // Read the tab whether or not the navigation succeeded: a refusal leaves
  // the browser's own warning page in it, and that page is where the reader
  // finds out why and how to go on anyway.
  if (went.ok) await refresh(state, page, { resetCursor: true });
  else await settleAfterFault(state, page);
  render(state, page, { force: true });
  setStatus(state, went.ok
    ? `Loaded ${page.url()}`
    : `${url} was refused — ${went.fault}. The browser's own warning is on screen.`);
  return went;
}

async function handleAddressKey(chunk, state, page) {
  markInput(state);
  const a = state.address;

  if (keyIs(chunk, 'Escape', state)) {
    state.mode = 'browse';
    drawHint(state);
    drawAddress(state, page, { force: true });
    parkCursor(state);
    return;
  }

  if (chunk === '\r' || chunk === '\n') {
    const target = a.text.trim();
    state.mode = 'browse';
    drawHint(state);
    if (!target) { drawAddress(state, page, { force: true }); parkCursor(state); return; }
    // An address bar takes an address when it is given one and searches when
    // it is not — see address.js for which is which. Words are not an address
    // with a scheme missing, and treating them as one is how a browser sends
    // you nowhere.
    const resolved = resolveAddress(target, { search: state.search || DEFAULT_SEARCH });
    if (resolved.error) { drawAddress(state, page, { force: true }); parkCursor(state); return; }
    // https://user:password@host is deprecated for subresources in Chrome and
    // interrupted by a confirmation of its own in Firefox, so the pair is
    // taken out here and used to answer the challenge instead. It also keeps
    // the password out of the address this session then goes on holding.
    const { url, username, password } = splitCredentials(resolved.url);
    if (username && state.credentials) {
      state.credentials.remember({ url }, { username, password: password || '' });
    }
    // Say that a search happened. A reader who typed a host name with a typo
    // in it is otherwise handed a results page with no account of why.
    if (resolved.searched) setStatus(state, `Searching for "${resolved.words}"…`);
    await loadAddress(state, page, url);
    return;
  }

  const editing = editAction(chunk, state.keys || FALLBACK_KEYMAP);
  if (editing) applyBufferEdit(a, editing);
  else if (keyIs(chunk, 'Ctrl+L', state)) {
    a.text = '';
    a.caret = 0;
  } else if (!chunk.startsWith(ESC) && chunk >= ' ') {
    a.text = a.text.slice(0, a.caret) + chunk + a.text.slice(a.caret);
    a.caret += chunk.length;
  }

  drawAddress(state, page, { edit: true });
}

// ---------------------------------------------------------------------------

// Close the tab this session opened, so a page read from a temporary file does
// not outlive the file the parent is about to delete.
//
// The last tab is special: closing it takes a browser down with it, undoing
// --keep-browser and making the next session pay the cold start again. With the
// browser being kept, that tab is navigated to about:blank instead, leaving the
// browser running with nothing of the page in it. A tab already closed by the
// reader, or one that will not go blank, is simply left alone.
async function closeInitialTab({
  page, context, keepBrowser = false, log: writeLog = () => {},
} = {}) {
  if (!page) return 'none';

  let pages = [];
  try {
    pages = context && typeof context.pages === 'function' ? context.pages() : [];
  } catch { pages = []; }

  if (pages.length <= 1 && keepBrowser) {
    try {
      await page.goto('about:blank', { waitUntil: 'domcontentloaded' });
      writeLog('tab.blanked', {});
      return 'blanked';
    } catch (err) {
      // Left rather than closed: closing the only tab would take the browser
      // down, which is the one outcome --keep-browser exists to avoid.
      writeLog('tab.blank.failed', { error: String(err.message || err).slice(0, 120) });
      return 'kept';
    }
  }

  try {
    await page.close();
    writeLog('tab.closed', {});
    return 'closed';
  } catch (err) {
    writeLog('tab.close.failed', { error: String(err.message || err).slice(0, 120) });
    return 'kept';
  }
}

const USAGE = [
  'Usage: tawb [options] [address]',
  '',
  'Read a page in a full-screen terminal interface.',
  '',
  'Front end:',
  '  --front-end <name>            default, lynx or edb (TAWB_FRONT_END)',
  '',
  'Reader:',
  '  --keyboard                    open the key binding wizard and exit',
  '  --dump                        write the page as plain text and exit',
  '  --alt-screen                  use the alternate screen (default)',
  '  --no-alt-screen               keep the session on the ordinary screen',
  '  --escape-unicode              write non-ASCII text as Unicode escapes',
  '  --unicode <ascii|full>        ascii punctuation (default) or full Unicode',
  '  --link-address                announce the link under the cursor (default)',
  '  --no-link-address             start with the status row quiet',
  '  --context <inline|status|off> where to say the landmark, group or table',
  '                                cell the cursor is in (default off)',
  '  --annotations <mode>          where to say a control\'s description, error,',
  '                                keystroke or described role (default status)',
  '  --notes <mode>                where to say a note, tooltip or figure',
  '                                caption (default inline)',
  '  --short-links                 shorten same-site links to their path',
  '  --close-initial-tab-on-exit   close the tab this session opened on exit',
  '  --search <url>                search template with %s (TAWB_SEARCH)',
  '  --reader-command <command>    HTML filter for Reader view (TAWB_READER_COMMAND)',
  '',
  'Lynx front end:',
  '  --lynx-executable <path>      the Lynx to read key bindings from (TAWB_LYNX)',
  '  --lynx-config <path>          a lynx.cfg to read as well',
  '  --lynx-reimport               import the Lynx configuration again',
  '',
  'Browser:',
  '  --browser <name>              chromium or firefox',
  '  --connect <port|url>          attach to a browser already running',
  '  --profile <dir>               the browser profile to use',
  '  --keep-browser                leave the browser running after quitting',
  '  --no-keep-browser             close a browser the settings would keep',
  '  --browser-timeout <seconds>   how long to wait for the browser to start',
  '  --portal <tawb|system>        which portal answers a file chooser',
  '                                (TAWB_PORTAL; system unless the bus is ours)',
  '',
  'edb front end:',
  '  --port <number>               the port the edbrowse bridge listens on',
  '',
  'Logging:',
  '  --log                         write a diagnostic log',
  '  --log-dir <dir>               where to write it (TAWB_LOG_DIR)',
  '',
  'Other:',
  '  -h, --help                    show this help and exit',
  '',
  'Options may also be placed in the settings file; see README.md.',
  '',
].join('\n');

async function main() {
  if (ARGS.help) {
    process.stdout.write(USAGE);
    return;
  }

  // The front end is the program that runs, and only one of them does.
  // edbrowse's bridge brings its own screen, so it is not the reader with a
  // different keymap; running it is the end of this function.
  if (ARGS.frontEnd === 'edb') {
    if (ARGS.keyboard || ARGS.dump) {
      throw new Error('--front-end edb cannot be combined with --keyboard or --dump');
    }
    const { runEdb } = require('./edb');
    await runEdb(ARGS);
    return;
  }

  // --dump and --keyboard are flags on a reader front end, not front ends of
  // their own: one prints the page and the other edits the keymap, and a
  // single run cannot do both. Without this the wizard ran and the dump was
  // silently ignored.
  if (ARGS.dump && ARGS.keyboard) {
    throw new Error('--keyboard cannot be combined with --dump');
  }
  if (ARGS.lynxReimport && ARGS.frontEnd !== 'lynx') {
    throw new Error('--lynx-reimport is only for the lynx front end');
  }

  const logPath = ARGS.log ? enableLog({ directory: ARGS.logDir }) : null;
  if (ARGS.keyboard) {
    // Standalone there is no session screen, so the wizard takes the one the
    // session would have: the alternate screen unless --no-alt-screen says no.
    await runKeyWizard({ keymap: keymapForOptions(ARGS), altScreen: ARGS.altScreen });
    return;
  }

  // Resolve this before starting a browser. Unlike the interactive default,
  // a batch invocation with no input is an error rather than a request to
  // open a search page.
  const dumpTarget = ARGS.dump
    ? resolveDumpTarget(ARGS.url, { search: ARGS.search || DEFAULT_SEARCH })
    : null;

  log('start', {
    url: dumpTarget || START_URL, logPath, connect: ARGS.connect || null, engine: ARGS.engine,
    interface: ARGS.frontEnd,
  });

  // Either attach to a browser the user is already running, or start an
  // ordinary one ourselves. There is deliberately no Playwright-launched
  // fallback: that browser announces itself as automated, and sites that
  // react to it leave the reader stuck on pages that never resolve.
  //
  // This is before the full-screen interface takes the terminal. If the wait
  // lasts ten seconds, give it one stable, screen-reader-friendly status line;
  // browser-specific startup phases replace it as they advance. A normal
  // quick start stays quiet.
  // Batch output is a data stream: even a slow startup must not put a status
  // line in it. Interactive startup retains its delayed progress reporting.
  const startup = ARGS.dump
    ? { update: () => {}, finish: () => {} }
    : startupStatus();
  startup.update(`Starting ${ARGS.engine === 'firefox' ? 'Firefox' : 'Chromium'}…`);
  let driver;
  try {
    driver = await timed('browser.start', { engine: ARGS.engine }, () =>
      openDriver({
        engine: ARGS.engine,
        connect: ARGS.connect,
        profile: ARGS.profile,
        keepBrowser: ARGS.keepBrowser,
        browserTimeoutMs: ARGS.browserTimeoutMs,
        portal: ARGS.portal,
        log,
        onStartup: startup.update,
      }));
  } finally {
    startup.finish();
  }
  setCurrentDriver(driver);
  const { browser, context } = driver;
  const browserPort = driver.port;
  const rejoined = driver.rejoined;

  if (ARGS.dump) {
    try {
      await dumpAx({
        driver,
        target: dumpTarget,
        display: ARGS.display,
        frontEnd: ARGS.frontEnd,
        // The Lynx presentation needs the same preferences the reader would
        // have: which links and fields are numbered, and on which side. Read
        // rather than imported, so a dump never runs Lynx or writes config.
        preferences: ARGS.frontEnd === 'lynx' ? lynxPreferences() : {},
        escapeUnicode: ARGS.escapeUnicode,
        unicodeMode: ARGS.unicodeMode,
        width: process.stdout.columns || 80,
      });
    } finally {
      try { await driver.close(); } finally { setCurrentDriver(null); }
    }
    return;
  }

  const keys = keymapForOptions(ARGS);

  // When joining a browser that is already running, take over the tab it is
  // already showing rather than opening a blank one. Rejoining is usually
  // about reaching something already on screen — a video that is playing, a
  // form half filled in — and a fresh tab would hide exactly that.
  //
  // Never a tab another session is reading, though: two sessions on one tab
  // navigate each other around. Those are skipped, and if every candidate is
  // taken we open our own tab instead.
  let page = null;
  if (rejoined && !ARGS.url) {
    const taken = claimedTargets(browserPort);
    const existing = context.pages().filter((p) => {
      const url = p.url();
      return url && url !== 'about:blank';
    });
    for (let i = existing.length - 1; i >= 0; i -= 1) {
      const candidate = existing[i];
      const targetId = await driver.targetIdFor(candidate);
      if (targetId && taken.has(targetId)) continue;
      page = candidate;
      break;
    }
    if (page) log('page.adopt', { url: page.url().slice(0, 120), of: existing.length, taken: taken.size });
    else if (existing.length) log('page.adopt.none', { of: existing.length, taken: taken.size });
  }

  const adopted = !!page;
  if (!page) page = await context.newPage();
  // Registered for the shutdown path, which closes the tab on the way out
  // when asked. An adopted tab is somebody else's and is never closed.
  if (!adopted) setCurrentSessionTab(page, context);

  const sources = ALL_SOURCES.filter(
    (source) => !['ax', 'inspect'].includes(source) || driver.capabilities?.ax !== false);
  const core = new Core({
    driver, page, source: sources[0], sources, browserPort,
    // Only the Lynx display lays a page out with the extractor's inline-flow
    // and table-cell metadata, so only that interface asks for it.
    layout: needsLayoutMetadata(ARGS.frontEnd),
    // Where the reader wants context, annotations and notes said. See
    // src/display.js; the classes are decided per reader, not per site.
    display: ARGS.display,
  });
  const state = {
    core,
    keys,
    // The page is the base screen; a library or chooser raises a screen above
    // it. See screen_stack.js and docs/screen-contract.md.
    screens: new ScreenStack(),
    // The tab the current one was opened from, so recovery from a closed
    // sign-in popup returns to the page that asked for it.
    previousTab: null,
    interface: ARGS.frontEnd,
    keyReader: null,
    credentials: null,
    sources,
    browserPort,
    // Where words typed in the address bar go looking. See --search.
    search: ARGS.search || DEFAULT_SEARCH,
    // The browser itself, which is what answers for its own bookmarks,
    // history and downloads. Each engine reaches them its own way; see
    // driver.js.
    driver,
    // Nothing may follow a tab until the first page is drawn: the browser
    // reports the tab we open ourselves at startup as new, like any other.
    ready: false,
    lines: [],
    cursor: 0,
    col: 0,
    scroll: 0,
    statusMsg: '',
    // Everything the row has said this session, newest first. See setStatus.
    messages: [],
    // 'browse' | 'choose' | 'library' | 'type' | 'control' | 'page' | 'address'
    // | 'field-command' | 'find' | 'number' | 'auth' | 'dialog' | 'line' | 'keyboard'
    mode: 'browse',
    typing: null,
    controlling: null,
    chooser: null,
    // One of the browser's own lists, while it is open. See openLibrary().
    library: null,
    // A dialog the browser drew for itself, while the reader is answering it.
    // See answerNativeDialog().
    dialog: null,
    // A file the browser is waiting to be given. See askForFilePaths().
    files: null,
    // One line being typed on the status line — a bookmark's name, so far.
    // See askForLine().
    line: null,
    // A question the browser asked that the reader stepped away from, kept so
    // Alt+Q can go back to it. See answerNativeDialog().
    pendingDialog: null,
    portal: null,
    // The watch that notices one. Null where the browser cannot describe its
    // own windows, which is not an error — see driver.watchNativeDialogs.
    nativeWatch: null,
    address: null,
    find: null,
    lastFind: null,
    linkNumber: null,
    auth: null,
    title: '',
    drawn: { title: null, address: null, hint: null, status: null },
    linkAddress: ARGS.linkAddress,
    shortLinks: ARGS.shortLinks,
    escapeUnicode: ARGS.escapeUnicode,
    unicode: ARGS.unicodeMode,
    logDir: ARGS.logDir,
    // Lynx keeps two lists about the reader rather than the page: the links
    // followed in this session, and the documents it has been through. Both
    // are for VLINKS and HISTORY. See noteVisitedLink().
    visitedLinks: [],
    pageLog: [],
    statusHeldUntil: 0,
    loadingMore: false,
    pageKeyboardExitUntil: 0,
    // Until the reader acts, dynamic startup content should continue to open
    // at its beginning rather than following a transient first item downward.
    inputSeen: false,
    historyPlaces: new WeakMap(),
    readerPlaces: new WeakMap(),
    readerCommand: ARGS.readerCommand,
  };
  relayout(state);

  // The terminal is taken before the first navigation rather than after it,
  // because the address the reader started with may be the protected one, and
  // a password prompt with no keyboard to answer it on is a page that never
  // loads.
  setupRawInput();
  if (ARGS.altScreen) enterAlternateScreen();
  const keyReader = new KeyReader(process.stdin);
  state.keyReader = keyReader;
  writeTerminal('\x1b[2J');

  // Passwords are asked for here rather than in a browser dialog the reader
  // cannot see. Nothing is written down: what the reader types answers this
  // session's challenges and goes no further.
  const credentials = new Credentials({
    ask: (challenge, info) => askForPassword(state, challenge, info),
    log,
  });
  state.credentials = credentials;
  await driver.attachAuth((challenge, id) => credentials.answer(challenge, id)).catch(() => {});

  // A file chooser the browser was about to ask the desktop for. It never
  // gets that far: the browser hands it over, the reader names a file here,
  // and the input is given it. Escaping leaves the input with no files, which
  // is a cancelled chooser and leaves nothing open anywhere.
  //
  // This is the path for a chooser raised by something other than the input
  // itself — the "Upload" button that clicks a hidden input, which is most of
  // the upload widgets on the web and has no control a reader could find.
  if (driver.attachFileChooser) {
    await driver.attachFileChooser(async (request) => {
      const files = await askForFilePaths(state, {
        asking: 'The page', multiple: !!request.multiple,
      });
      if (!files || !files.length) {
        // Told, rather than left: Firefox holds a chooser it has not been
        // answered about and will raise no other until it is.
        await request.cancel().catch(() => {});
        setStatus(state, 'No file given to the page.');
        return;
      }
      await request.setFiles(files.map((file) => file.path)).catch((err) => {
        setStatus(state, `The browser refused the file: ${String(err.message || err).split('\n')[0]}`);
        throw err;
      });
      log('files.given', { files: files.length, engine: driver.name });
      setStatus(state, attachedNote(files, 'the page'));
    }).catch(() => {});
  }

  // The browser's own dialogs, answered here too. An extension asking for
  // consent is drawn in a window rather than a document — the same problem
  // the password prompt has, and the same answer: the question is read out on
  // the terminal and the reader's choice presses the browser's own button.
  //
  // Nothing is arranged if the browser cannot describe its windows. That is
  // an ordinary state of affairs — a browser somebody else started, a machine
  // with no D-Bus — and it costs a reader who never installs anything nothing
  // at all.
  state.nativeWatch = driver.watchNativeDialogs
    ? await driver.watchNativeDialogs((dialog) => answerNativeDialog(state, dialog)).catch(() => null)
    : null;

  // A file chooser the browser asks the desktop for. On a desktop the
  // machine's own portal answers and this is null; on a bus this program made
  // there is nobody to ask, so the question comes here instead — where the
  // answer is a path typed on the terminal rather than a chooser driven
  // through somebody else's widgets.
  state.portal = driver.servePortal
    ? await driver.servePortal({ ask: (request) => askPortalPath(state, request) }).catch(() => null)
    : null;

  // Claim whichever tab we ended up on, including one we just opened and one
  // in a browser we started: the session that joins later is the one that
  // needs to know to leave it alone.
  await core.adoptTab(page);
  let opening = { ok: true, fault: null };
  if (!adopted) {
    opening = await timed('goto', { url: START_URL }, () => navigate(page, START_URL));
  }
  await core.rescan();
  if (!opening.ok && !core.blocks.length) await settleAfterFault(state, page);
  state.title = await readTitle(page);
  relayout(state);
  render(state, page, { force: true });
  if (!opening.ok) {
    setStatus(state, `${START_URL} was refused — ${opening.fault}. `
      + "The browser's own warning is on screen.");
  }

  await attachLive(state, page);
  attachedPages.add(page);
  state.ready = true;
  driver.onNewTab((opened) => { onNewTab(state, opened).catch(() => {}); });
  // Re-arm only when the main document itself is replaced. Reacting to every
  // frame event would mean a round trip per ad iframe — hundreds of them,
  // queued on the same connection our snapshots use, which is what made
  // snapshots take seconds instead of milliseconds. Same-origin child frames
  // are covered by addInitScript without any per-frame work here.
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame()) return;
    armFrame(frame).catch(() => {});
    onExternalNavigation(state, page).catch(() => {});
  });

  process.stdout.on('resize', () => {
    if (state.mode === 'keyboard') return; // the wizard is drawing that screen
    if (state.mode === 'options') {
      // The options screen draws its own rows, so a resize redraws it rather
      // than the page underneath.
      writeTerminal('\x1b[2J');
      drawOptionsScreen(state);
      placeOptionsCursor(state);
      return;
    }
    if (state.mode === 'print') {
      writeTerminal('\x1b[2J');
      drawPrintScreen(state);
      placePrintCursor(state);
      return;
    }
    redrawAfterResize(state, state.core.page);
  });

  const counterTimer = setInterval(() => {
    flushCounters({
      refreshes: state.core.live.refreshes, lines: state.lines.length, source: state.core.source,
    });
  }, 5000);
  if (counterTimer.unref) counterTimer.unref();

  let running = true;
  while (running) {
    const chunk = await keyReader.next();
    // Nothing can be read for somebody who has no keyboard. Leaving by the
    // same door as `q` is what makes the browser be told, the tab claim be
    // given back and the terminal be put right.
    if (chunk === EOF) { log('input.eof', {}); running = false; break; }
    const clearedStatus = beginKeystroke(state);

    const t0 = Date.now();
    let result;
    // state.core.page, not the page this loop began with: `<` and `>` move the
    // reader between tabs and every handler must act on the one they are on.
    const current = state.core.page;
    // The terminal's own interrupt gets out of anything — a page, a prompt, a
    // page's own keyboard — and no mode may take it.
    if (chunk === ALWAYS_QUIT) { log('input.interrupt', {}); running = false; break; }
    // The top screen owns the keyboard. Only a mode the stack knows about is
    // dispatched this way; a prompt or a browser dialog raised above it has
    // its own mode and falls through to the mode switch below.
    const screen = state.screens ? state.screens.top() : null;
    try {
      if (screen && screen.mode === state.mode && screen.mode === 'choose') {
        result = await handleChooseKey(chunk, state, current);
      } else if (screen && screen.mode === state.mode && screen.mode === 'library') {
        result = await handleLibraryKey(chunk, state, current);
      } else if (screen && screen.mode === state.mode && screen.mode === 'options') {
        result = await handleOptionsKey(chunk, state, current);
      } else if (screen && screen.mode === state.mode && screen.mode === 'print') {
        result = await handlePrintKey(chunk, state, current);
      } else if (state.mode === 'choose') result = await handleChooseKey(chunk, state, current);
      else if (state.mode === 'options') result = await handleOptionsKey(chunk, state, current);
      else if (state.mode === 'print') result = await handlePrintKey(chunk, state, current);
      else if (state.mode === 'library') result = await handleLibraryKey(chunk, state, current);
      else if (state.mode === 'type') result = await handleTypeKey(chunk, state, current);
      else if (state.mode === 'field-command') result = await handleFieldCommandKey(chunk, state, current);
      else if (state.mode === 'forms') result = await handleFormsKey(chunk, state, current);
      else if (state.mode === 'control') result = await handleControlKey(chunk, state, current);
      else if (state.mode === 'page') result = await handlePageKey(chunk, state, current);
      else if (state.mode === 'address') result = await handleAddressKey(chunk, state, current);
      else if (state.mode === 'find') result = await handleFindKey(chunk, state, current);
      else if (state.mode === 'command') result = await handleCommandKey(chunk, state, current);
      else if (state.mode === 'number') result = await handleNumberKey(chunk, state, current);
      else result = await handleBrowseKey(chunk, state, current);
    } catch (err) {
      if (!isGoneFrameError(err)) throw err;
      // No key handler may end the session by meeting a document the browser
      // has already discarded. Recovery reads the same tab again, or moves to
      // one that still exists, and never repeats the key.
      await containFrameLoss(state, current);
      result = undefined;
    }
    const ms = Date.now() - t0;

    markInput(state);
    // The keystroke cleared the status in state without painting an
    // intermediate fallback. Let its final answer (or a waiting announcement)
    // win, then restore the link only when neither produced one.
    finishKeystrokeStatus(state, state.core.page, clearedStatus);
    // Only slow keys are worth a line each; movement is the common case and
    // would otherwise flood the log.
    if (ms >= 20) {
      log('key', { key: JSON.stringify(chunk).slice(0, 20), mode: state.mode, ms, cursor: state.cursor });
    } else {
      count('fastKeys');
    }

    if (result === 'quit') { running = false; break; }
  }

  clearInterval(counterTimer);
  if (state.portal) state.portal.stop();
  if (state.nativeWatch) state.nativeWatch.stop();
  keyReader.close();
  flushCounters({ refreshes: state.core.live.refreshes });
  log('exit', {});
  // A tab this session adopted belonged to the reader before it started and is
  // not ours to close. One we opened is, when asked, so a file the parent is
  // about to delete does not stay open in the browser.
  if (ARGS.closeInitialTabOnExit && !adopted) {
    await closeInitialTab({ page, context, keepBrowser: ARGS.keepBrowser, log });
  }
  releaseTab(browserPort);
  await driver.close();
  restoreTerminal();
  process.exit(0);
}

// Entering the alternate screen saves the parent's screen and cursor and gives
// the session one of its own; leaving puts them back untouched. That is what
// lets a mailcap viewer or a parent full-screen program keep its screen and its
// scrollback. --no-alt-screen asks to stay on the ordinary screen instead.
function enterAlternateScreen() {
  if (alternateScreen) return;
  alternateScreen = true;
  writeTerminal('\x1b[?1049h');
  // A margin left set by a run that crashed must not confine this screen.
  resetScrollRegion();
}

function leaveAlternateScreen() {
  if (!alternateScreen) return;
  alternateScreen = false;
  writeTerminal('\x1b[?1049l');
}

// A scroll region outlives the process, so leaving one set would give the
// user a terminal that only scrolls in the top few rows.
function restoreTerminal() {
  if (!terminalOwned) return;
  terminalOwned = false;
  resetScrollRegion();
  if (alternateScreen) {
    // Leaving restores the cursor saved on entry, so there is no place to
    // park it and no blank line to leave the shell below.
    leaveAlternateScreen();
  } else {
    moveCursor(termSize().rows, 1);
    writeTerminal('\n');
  }
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
}

// The browser has to be told we are leaving, however we leave.
//
// Firefox serves one session at a time and does not end it when a connection
// drops, so a reader that exits without saying so locks out the next one. That
// is recoverable — Marionette can release a stranded session — but recovering
// is not the same as never needing to, and every abnormal exit used to strand
// one: the signal handlers exited without telling the driver, the error path
// printed and exited, and an uncaught exception was not handled at all. A
// crash from a missing method took the shortest route to the worst outcome.
//
// Only SIGKILL, an out-of-memory kill and losing power can get past this now.
const SHUTDOWN_GRACE_MS = 1500;
let shuttingDown = false;

async function shutdown(code, driver) {
  // A second Ctrl-C must not restart the wait, and must still get you out.
  if (shuttingDown) process.exit(code);
  shuttingDown = true;
  restoreTerminal();
  if (driver) {
    // Bounded: a browser that will not answer must not keep the terminal.
    await Promise.race([
      (async () => {
        if (ARGS.closeInitialTabOnExit && currentSessionTab) {
          await closeInitialTab({
            ...currentSessionTab, keepBrowser: ARGS.keepBrowser, log,
          }).catch(() => {});
        }
        await driver.close();
      })().catch(() => {}),
      new Promise((r) => setTimeout(r, SHUTDOWN_GRACE_MS)),
    ]);
  }
  process.exit(code);
}

function runCli() {
  restoreInvocationDirectory();

  // Set as soon as the driver exists, so a crash during startup still tidies
  // up whatever was already opened.
  let openDriverRef = null;
  setCurrentDriver = (driver) => { openDriverRef = driver; };

  // The edbrowse front end installs its own handlers around its server. These
  // would exit before it had a chance to close it, so it gets them alone.
  if (ARGS.frontEnd !== 'edb') {
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      process.on(sig, () => { shutdown(0, openDriverRef).catch(() => process.exit(0)); });
    }

    for (const event of ['uncaughtException', 'unhandledRejection']) {
      process.on(event, (err) => {
        restoreTerminal();
        log('crash', { event, error: String(err && err.message ? err.message : err).slice(0, 300) });
        console.error(err);
        shutdown(1, openDriverRef).catch(() => process.exit(1));
      });
    }
  }

  main().catch((err) => {
    console.error(err);
    shutdown(1, openDriverRef).catch(() => process.exit(1));
  });
}

if (require.main === module) runCli();

module.exports = {
  runCli,
  handleBrowseKey, handleTypeKey, handleFieldCommandKey,
  handleFormsKey, handleControlKey, handlePageKey,
  handleAddressKey, handleFindKey, handleNumberKey, handleCommandKey, openLinkNumberPrompt,
  parseLynxNumberExpression, relativeLinkNumber,
  browserKeyForTerminalSequence, contextNavigationAction,
  findText, runSearch,
  render, drawList, drawAddress, drawHint, hintText, drawStatus, setStatus,
  patchEditedLine, moveSelection, repaintLynxSelection, moveScreen, preserveViewportRow, parkCursor,
  drawFind, drawAuthPrompt, drawLinePrompt, clampScroll, viewportHeight,
  moveCaretLeft, moveCaretRight, lineRow, relayout, redrawAfterResize,
  spanForColumn, blockUnder, positionForBlock,
  itemUnderCursor, linkTarget, shortTarget,
  findQuickNav, focusableEdge, findParagraph, jumpTo, currentLine, currentBlock, QUICK_ACTIONS,
  clickAsHuman, hoverAsHuman, reportAfterAction,
  beginTyping, openChooser, closeChooser, handleChooseKey, refilter, chooserLines,
  askForFilePaths, filePromptText,
  expandPath, completePath, fileToAttach, fileSize, attachedNote,
  anchorFor, restoreAnchor, capturePlace, restorePlace, jumpToChange, activateCurrent, ALL_SOURCES,
  attachLive, onLiveEvent, runLiveRefresh, patchVisibleRows, reanchorQuietly,
  drainPendingAnnouncements, nextPendingAnnouncement,
  markInput, keepLivePlace, popupIsOpen, popupKey, closePopup, moveToPopup, refresh,
  screenBefore, repaintList, visibleRowsNow,
  applyTextPatches, loadMore, atEnd,
  historyEntryIdentity, rememberHistoryPlace, rememberCurrentHistoryPlace,
  restoreHistoryPlace, acknowledgeHistoryNavigation, traversePageHistory, moveInHistory,
  switchToTab, focusAddressBar, openNewTab, cycleTab, closeCurrentTab, onNewTab,
  closeInitialTab,
  sameDocumentFragment, findBlockWithText, jumpToFragment,
  renderRow, typingText, parseArgs, keymapForOptions, lynxHidesCursor,
  restoreInvocationDirectory, onExternalNavigation, readTitle, drawTitle,
  navigate, navigateInterruptibly, reloadPage, interruptLoading,
  navigationFault, settleAfterFault,
  handleAuthKey, authPromptText, askForPassword,
  openLibrary, openLinkList, openDocumentInfo, openOptions, openHelp, openTraceLog, openMainMenu,
  closeOptions, drawOptionsScreen, placeOptionsCursor,
  openPrint, closePrint, drawPrintScreen, placePrintCursor, handlePrintKey,
  askForSavePath, savePathTarget, saveCurrentPage,
  openVisitedLinks, openSessionHistory, openAddressList,
  noteVisitedLink, notePageVisit,
  closeLibrary, showLibrary, handleLibraryKey, handleOptionsKey,
  // Exported for the Crystal differential, which drives the dialog screen
  // through the same two entry points the watch and the browser-question key
  // use.
  answerNativeDialog, reopenPendingDialog, dialogBlocks, closeNativeDialog,
  handleChooseKey,
  askForLine, askYesNo, bookmarkPage, deleteLibraryBookmark,
  downloadCurrentLink, drawLinePrompt, beginKeystroke, finishKeystrokeStatus,
  containFrameLoss,
};
