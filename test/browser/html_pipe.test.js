'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { tempDir, removeTempDir } = require('../tmpdir');
const { openDriver } = require('../../src/driver');
const { filteredBlocks, serializeLiveHtml } = require('../../src/html_pipe');

const ENGINE = process.env.TWEB_TEST_BROWSER || 'chromium';
const profile = tempDir('tawb-html-pipe-');
let driver;

test.before(async () => {
  driver = await openDriver({ engine: ENGINE, profile, log: () => {} });
});

test.after(async () => {
  if (driver) await driver.close().catch(() => {});
  removeTempDir(profile);
});

test('live HTML is serialized and returned HTML stays inert while becoming blocks', async () => {
  const page = driver.context.pages()[0] || await driver.context.newPage();
  await page.goto('data:text/html,<main id="live">before</main>', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => { document.querySelector('#live').textContent = 'after'; });
  const live = await page.evaluate(serializeLiveHtml);
  assert.match(live, /<main id="live">after<\/main>/);

  const blocks = await filteredBlocks(page, `
    <base href="https://example.test/articles/">
    <script>document.title = 'executed'</script>
    <article><h1>Heading</h1><p>Before <a href="next">Next</a> after.</p>
    <img alt="Diagram"></article>`, 'https://example.test/source');
  assert.deepEqual(blocks.map((block) => block.text), [
    '# Heading', 'Before', '{Next}', 'after.', '(image) Diagram',
  ]);
  assert.equal(blocks[2].item.href, 'https://example.test/articles/next');
  assert.equal(blocks[2].item.synthetic, true);
  assert.notEqual(await page.title(), 'executed');
});
