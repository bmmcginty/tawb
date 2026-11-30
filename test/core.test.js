'use strict';

// The rules the core keeps about a reader's place, and about what is worth
// telling them. None of this needs a browser: it is all decided over a list
// of blocks, which is the point of the buffer being blocks.
//
// Several of these encode decisions that took real pages to discover, and
// they are the ones most likely to be undone by accident, because each looks
// like an arbitrary choice until the page that forced it turns up again.

const test = require('node:test');
const assert = require('node:assert');

const { Core, sliderTarget, SCROLL_TO_BOTTOM, RESTORE_SCROLL } = require('../src/core');

const blocksOf = (texts) => texts.map((text, i) => ({ text, item: { name: text, domIndex: i } }));

function coreWith(texts, cursorBlock = 0) {
  const core = new Core({ driver: {}, page: {}, source: 'source', sources: ['source'] });
  core.blocks = blocksOf(texts);
  core.at(cursorBlock);
  return core;
}

const PAGE = ['head', 'a', 'b', 'CLOCK 10:00:00', 'c', 'd', 'tail'];

test('filtered reader blocks belong to their tab until exit or navigation', async () => {
  let firstUrl = 'https://example.test/one';
  const first = { url: () => firstUrl };
  const second = { url: () => 'https://example.test/two' };
  const core = new Core({ driver: {}, page: first, source: 'ax', sources: ['ax'] });
  const filtered = [{ text: '# Article', item: { role: 'heading', synthetic: true } }];

  core.installReaderView(first, filtered);
  assert.equal(core.source, 'reader');
  core.page = second;
  assert.equal(core.source, 'ax');
  core.page = first;
  assert.equal(core.source, 'reader', 'switching back restores the tab-local reader view');
  assert.equal(await core.rescan({ page: first }), filtered);

  firstUrl = 'https://example.test/navigated';
  assert.equal(core.readerView(first), null);
  assert.equal(core.source, 'ax');
});

test('keeping the reader in place', async (t) => {
  await t.test('nothing changed leaves them exactly where they were', () => {
    const core = coreWith(PAGE, 3);
    const anchor = core.anchor();
    const before = core.texts();
    assert.deepEqual(core.reanchor(anchor, before), { block: 3, exact: true });
  });

  await t.test('a clock rewriting itself does not move them off it', () => {
    // The line's own text is what changed, so matching on text can never
    // find it; the arithmetic can.
    const core = coreWith(PAGE, 3);
    const anchor = core.anchor();
    const before = core.texts();
    core.blocks = blocksOf(['head', 'a', 'b', 'CLOCK 10:00:01', 'c', 'd', 'tail']);
    const settled = core.reanchor(anchor, before);
    assert.equal(core.blockText(settled.block), 'CLOCK 10:00:01');
  });

  await t.test('content inserted above carries them down with it', () => {
    const core = coreWith(PAGE, 3);
    const anchor = core.anchor();
    const before = core.texts();
    core.blocks = blocksOf(['head', 'NEW', 'NEW2', 'a', 'b', 'CLOCK 10:00:00', 'c', 'd', 'tail']);
    const settled = core.reanchor(anchor, before);
    assert.equal(core.blockText(settled.block), 'CLOCK 10:00:00');
  });

  await t.test('content removed above carries them up with it', () => {
    const core = coreWith(PAGE, 3);
    const anchor = core.anchor();
    const before = core.texts();
    core.blocks = blocksOf(['a', 'b', 'CLOCK 10:00:00', 'c', 'd', 'tail']);
    const settled = core.reanchor(anchor, before);
    assert.equal(core.blockText(settled.block), 'CLOCK 10:00:00');
  });

  await t.test('two blocks reading the same: the near one wins', () => {
    // Not the first from the top. Two buttons called "Open", a page of
    // <option value=30> — the first match can be the length of the document
    // away from where the reader was standing.
    const repeated = ['x', 'same', 'y', 'same', 'z', 'same', 'w'];
    const core = coreWith(repeated, 5);
    const anchor = core.anchor();
    const before = core.texts();
    core.blocks = blocksOf(['PRE', ...repeated]);
    assert.equal(core.reanchor(anchor, before).block, 6);
  });
});

test('putting them back after a change they asked for', async (t) => {
  await t.test('finds the same block in a buffer of a different length', () => {
    const core = coreWith(PAGE, 3);
    const anchor = core.anchor();
    core.blocks = blocksOf(['q', 'w', 'e', 'r', 'CLOCK 10:00:00', 't', 'y', 'u']);
    assert.equal(core.restore(anchor), 4);
  });

  await t.test('of two that read the same it chooses the one they were on', () => {
    // This is the bug where pressing the second of two buttons called "Open"
    // left the reader standing on the first.
    const core = coreWith(['a', '[*Open]', 'b', '[*Open]', 'c'], 3);
    const anchor = core.anchor();
    core.blocks = blocksOf(['a', '[*Open]', 'b', '[*Open]', 'c']);
    assert.equal(core.restore(anchor), 3);
  });
});

test('what is worth being told about', async (t) => {
  await t.test('one thing changing does not erase another', () => {
    const core = coreWith(PAGE, 0);
    core.recordChanges([{ start: 1, end: 1 }]);
    core.recordChanges([{ start: 5, end: 5 }]);
    assert.equal(core.changeTargets().length, 2);
  });

  await t.test('a place that keeps changing stops being news', () => {
    // A clock, a countdown, a view counter. It goes on being readable; it
    // just stops drowning out the thing that actually happened.
    const core = coreWith(PAGE, 0);
    for (let tick = 0; tick < 6; tick += 1) {
      core.blocks[3].text = `CLOCK 10:00:0${tick}`;
      core.recordChanges([{ start: 3, end: 3 }]);
    }
    const clockEntries = core.changeTargets().filter((c) => c.block === 3);
    assert.equal(clockEntries.length, 0, 'the clock should have stopped counting as news');
  });

  await t.test('a change whose text is gone is dropped, not followed blindly', () => {
    const core = coreWith(PAGE, 0);
    core.recordChanges([{ start: 5, end: 5 }]);
    core.blocks = blocksOf(['completely', 'different', 'page']);
    assert.equal(core.changeTargets().length, 0);
  });

  await t.test('changes are visited in document order', () => {
    const core = coreWith(PAGE, 0);
    core.recordChanges([{ start: 5, end: 5 }]);
    core.recordChanges([{ start: 1, end: 1 }]);
    const order = core.changeTargets().map((c) => c.block);
    assert.deepEqual(order, [...order].sort((a, b) => a - b));
  });
});

test('splicing text in without a snapshot', async (t) => {
  await t.test('a replacement that names one block is applied', () => {
    const core = coreWith(PAGE, 0);
    const patched = core.patchText([{ from: '10:00:00', to: '10:00:01' }]);
    assert.ok(patched);
    assert.deepEqual(patched.touched, [3]);
    assert.equal(core.blockText(3), 'CLOCK 10:00:01');
  });

  await t.test('text that names two blocks is refused', () => {
    // Ambiguity is the whole risk: we cannot say which one the page rewrote.
    const core = coreWith(['a 12:04', 'b 12:04'], 0);
    assert.equal(core.patchText([{ from: '12:04', to: '12:05' }]), null);
  });

  await t.test('the block the reader is standing on is left alone', () => {
    const core = coreWith(PAGE, 3);
    assert.equal(core.patchText([{ from: '10:00:00', to: '10:00:01' }], { protect: true }), null);
    assert.equal(core.blockText(3), 'CLOCK 10:00:00', 'and put back as it was');
  });

  await t.test('undo returns the buffer exactly as it was', () => {
    const core = coreWith(PAGE, 0);
    const patched = core.patchText([{ from: '10:00:00', to: '10:00:01' }]);
    patched.undo();
    assert.deepEqual(core.texts(), PAGE);
  });
});

test('a dropdown becomes lines under its control', async (t) => {
  const listing = {
    multiple: false,
    selectedIndex: 1,
    options: [
      { text: 'Ukraine', selected: false, disabled: false },
      { text: 'United States', selected: true, disabled: false },
      { text: 'United States Minor Outlying Islands', selected: false, disabled: false },
    ],
  };

  await t.test('its entries are spliced in directly beneath it', () => {
    const core = coreWith(['before', '[Country: United States]', 'after'], 1);
    core.openChooser(1, listing);
    assert.equal(core.blocks.length, 3 + 3);
    assert.match(core.blockText(2), /Ukraine/);
    assert.match(core.blockText(3), /\(\*\) United States$/, 'the chosen one is marked');
    assert.equal(core.blockText(5), 'after', 'and what followed is still after them');
  });

  await t.test('typing narrows our own lines', () => {
    const core = coreWith(['before', '[Country: United States]', 'after'], 1);
    core.openChooser(1, listing);
    assert.equal(core.showChooser('Ukr'), 1);
    assert.equal(core.showChooser('United States'), 2, 'a prefix matches both, as it must');
    assert.equal(core.showChooser(''), 3);
  });

  await t.test('closing puts the buffer back', () => {
    const core = coreWith(['before', '[Country: United States]', 'after'], 1);
    core.openChooser(1, listing);
    core.closeChooser();
    assert.deepEqual(core.texts(), ['before', '[Country: United States]', 'after']);
  });
});

test('slider keys map onto an advertised ARIA range', () => {
  const state = { value: '50', min: '0', max: '100', step: '2' };
  assert.equal(sliderTarget(state, 'ArrowUp'), 52);
  assert.equal(sliderTarget(state, 'ArrowLeft'), 48);
  assert.equal(sliderTarget(state, 'PageDown'), 40);
  assert.equal(sliderTarget(state, 'Home'), 0);
  assert.equal(sliderTarget(state, 'End'), 100);
});

test('a custom slider that ignores keys falls back to a verified pointer adjustment', async () => {
  const attrs = new Map([
    ['aria-valuenow', '0'], ['aria-valuemin', '0'], ['aria-valuemax', '100'],
  ]);
  const element = {
    value: undefined, min: '', max: '', step: '',
    getAttribute: (name) => attrs.has(name) ? attrs.get(name) : null,
    focus() {},
  };
  const handle = {
    evaluate: async (fn) => fn(element),
    dispose: async () => {},
  };
  let pointer = null;
  const driver = {
    clickSlider: async (_scope, given, ratio, orientation) => {
      pointer = { given, ratio, orientation };
      attrs.set('aria-valuenow', '5');
    },
  };
  const page = { keyboard: { press: async () => {} } };
  const core = new Core({ driver, page, source: 'ax', sources: ['ax'] });
  core.handleFor = async () => handle;

  const result = await core.adjustControl({ role: 'slider', name: 'Volume' }, 'ArrowUp', page);
  assert.equal(result.changed, true);
  assert.equal(result.fallback, true);
  assert.equal(pointer.ratio, 0.05);
  assert.equal(pointer.given, handle);
});

test('a privileged native media slider can be focused for keyboard control', async () => {
  const item = { role: 'slider', name: 'Position', nativeControl: { media: 0, index: 2 } };
  let focused = null;
  const driver = {
    focusNativeControl: async (scope, given) => { focused = { scope, given }; return true; },
  };
  const page = {};
  const core = new Core({ driver, page, source: 'ax', sources: ['ax'] });

  assert.equal(await core.focusControl(item, page), true);
  assert.deepEqual(focused, { scope: page, given: item });
});

test('a privileged native media control can receive the real-click command', async () => {
  let received = null;
  const page = {};
  const driver = {
    activateNativeControl: async (scope, item) => { received = { scope, item }; return true; },
  };
  const core = new Core({ driver, page, source: 'ax', sources: ['ax'] });
  const item = { role: 'menuitemradio', name: '1.5', nativeControl: { media: 0, index: 7 } };
  assert.deepEqual(await core.realClick(item), { ok: true, reason: null });
  assert.deepEqual(received, { scope: page, item });
});

// Hovering goes through the same reachability check as a real click, because
// it is the same act minus the press: the pointer has to be somewhere a
// pointer could be, and whatever is painted over the element would receive
// the hover instead of the element.
test('a hover moves the pointer onto the element the line came from', async () => {
  let moved = null;
  let disposed = false;
  const handle = {
    evaluate: async () => ({ ok: true, x: 40, y: 12, fromX: 40, fromY: 3, placed: 'center' }),
    dispose: async () => { disposed = true; },
  };
  const page = {};
  const driver = {
    name: 'chromium',
    hover: async (scope, given, at) => { moved = { scope, given, at }; },
  };
  const core = new Core({ driver, page, source: 'ax', sources: ['ax'] });
  core.handleFor = async () => handle;

  const item = { role: 'link', name: 'Members' };
  assert.deepEqual(await core.hover(item, page), { ok: true });
  // The driver is given the point the check vetted, not left to compute its
  // own: what was established is that this point lands on the element.
  assert.deepEqual(moved, {
    scope: page,
    given: handle,
    // The approach point comes with it: a pointer already inside the element
    // crosses no boundary, and the page never learns it arrived.
    at: { x: 40, y: 12, fromX: 40, fromY: 3 },
  });
  assert.equal(disposed, true, 'the element handle was not released');
});

test('a hover is refused with the page\'s own reason, and the pointer stays put', async () => {
  let moved = false;
  const handle = {
    evaluate: async () => ({ ok: false, reason: 'is covered by <div#banner>', covered: true }),
    dispose: async () => {},
  };
  const driver = { name: 'chromium', hover: async () => { moved = true; } };
  const core = new Core({ driver, page: {}, source: 'ax', sources: ['ax'] });
  core.handleFor = async () => handle;

  const result = await core.hover({ role: 'link', name: 'Members' }, {});
  assert.deepEqual(result, { ok: false, reason: 'is covered by <div#banner>' });
  assert.equal(moved, false, 'the pointer was moved at a point known to be blocked');
});

test('a driver with no pointer of its own says so rather than appearing to hover', async () => {
  const core = new Core({ driver: { name: 'edbrowse' }, page: {}, source: 'ax', sources: ['ax'] });
  assert.equal(core.canHover(), false);
  const result = await core.hover({ role: 'link', name: 'Members' }, {});
  assert.deepEqual(result, { ok: false, reason: 'cannot be hovered with the edbrowse driver' });
});

test('a feed that changes its node count in either direction has answered', async (t) => {
  for (const [name, count] of [['more', 12], ['fewer', 8]]) {
    await t.test(name, async () => {
      let restored = false;
      const page = {
        evaluate: async (fn) => {
          if (fn === SCROLL_TO_BOTTOM) {
            return { elements: 10, scrollable: true, moved: true, target: 'document' };
          }
          if (fn === RESTORE_SCROLL) {
            restored = true;
            return true;
          }
          return undefined;
        },
        waitForFunction: async (fn, before) => {
          assert.equal(typeof fn, 'function');
          const saved = global.document;
          try {
            global.document = { getElementsByTagName: () => ({ length: before }) };
            assert.equal(fn(before), false, 'the count it started at is not a change');
            global.document = { getElementsByTagName: () => ({ length: count }) };
            assert.equal(fn(before), true, 'a count in either direction is a change');
          } finally {
            if (saved === undefined) delete global.document;
            else global.document = saved;
          }
          return true;
        },
      };
      const core = new Core({ driver: {}, page, source: 'ax', sources: ['ax'] });
      core.renderedUrl = 'https://example.test/feed';
      core.blocks = blocksOf(['page']);

      assert.deepEqual(await core.askForMore(page), {
        changed: true, scrollable: true, moved: true, target: 'document',
      });
      assert.equal(core.noMoreToLoad(), false);
      assert.equal(restored, false, 'a changed page keeps the scroll that asked for more');
    });
  }

  await t.test('unchanged', async () => {
    let restored = false;
    const page = {
      evaluate: async (fn) => {
        if (fn === SCROLL_TO_BOTTOM) {
          return { elements: 10, scrollable: true, moved: true, target: 'document' };
        }
        if (fn === RESTORE_SCROLL) {
          restored = true;
          return true;
        }
        return undefined;
      },
      waitForFunction: async () => {
        throw new Error('waitForFunction timed out');
      },
    };
    const core = new Core({ driver: {}, page, source: 'ax', sources: ['ax'] });
    core.renderedUrl = 'https://example.test/feed';
    core.blocks = blocksOf(['page']);

    assert.deepEqual(await core.askForMore(page), {
      changed: false, scrollable: true, moved: true, target: 'document',
    });
    assert.equal(core.noMoreToLoad(), true);
    assert.equal(restored, true, 'a barren scroll is put back');
  });
});

test('adopting a tab brings it to the front before arming it', async () => {
  const calls = [];
  const page = {
    url: () => 'https://example.test/',
    bringToFront: async () => { calls.push('front'); },
    setDefaultTimeout: () => {},
    setDefaultNavigationTimeout: () => {},
  };
  const driver = {
    targetIdFor: async () => 'top-1',
    armAuth: async () => { calls.push('auth'); },
    armFileChooser: async () => { calls.push('files'); },
  };
  const core = new Core({ driver, page, source: 'ax', sources: ['ax'] });

  assert.equal(await core.adoptTab(page), 'top-1');
  assert.deepEqual(calls, ['front', 'auth', 'files']);
});

test('a popup rendered at the end of the document is brought to its control', () => {
  // Frameworks render a menu into the end of <body> so nothing can clip it,
  // which in a line list puts it nowhere near the button that opened it.
  const core = new Core({ driver: {}, page: {}, source: 'ax', sources: ['ax'] });
  core.blocks = [
    { text: 'top', item: { name: 'top' } },
    { text: '[*Account, expanded]', item: { name: 'Account', controls: 'account-menu' } },
    { text: 'lots', item: { name: 'lots' } },
    { text: 'of', item: { name: 'of' } },
    { text: 'page', item: { name: 'page' } },
    { text: '[*Profile]', item: { name: 'Profile', popup: 'account-menu' } },
    { text: '[*Sign out]', item: { name: 'Sign out', popup: 'account-menu' } },
  ];
  core.followPopup('account-menu');
  assert.equal(core.relocatePopup(), 2);
  assert.deepEqual(core.texts().slice(1, 4), ['[*Account, expanded]', '[*Profile]', '[*Sign out]']);
  assert.equal(core.popupAt(), 2);
});
