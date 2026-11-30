'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { commandArguments, runHtmlPipe } = require('../src/html_pipe');

function syntheticPath(t, body) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tawb-reader-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const executable = path.join(directory, 'rdrview');
  fs.writeFileSync(executable, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return directory;
}

test('reader command is tokenized without a shell and substitutes page metadata', () => {
  assert.deepEqual(commandArguments('rdrview -H -u {url} --title "{title}"', {
    url: 'https://example.test/a?x=1&y=2', title: 'An article',
  }), {
    command: 'rdrview',
    args: ['-H', '-u', 'https://example.test/a?x=1&y=2', '--title', 'An article'],
  });
});

test('HTML is piped through a command found only on the supplied PATH', async (t) => {
  const directory = syntheticPath(t, `
    test "$1" = -H || exit 21
    test "$2" = -u || exit 22
    test "$3" = "$TAWB_PAGE_URL" || exit 23
    printf '<main data-title="%s">' "$TAWB_PAGE_TITLE"
    cat
    printf '</main>'
  `);
  const output = await runHtmlPipe('rdrview -H -u {url}', '<p>live DOM</p>', {
    url: 'https://example.test/article', title: 'Example',
    env: { PATH: `${directory}:/usr/bin:/bin` }, timeoutMs: 2000,
  });
  assert.equal(output, '<main data-title="Example"><p>live DOM</p></main>');
});

test('reader command failures include its first diagnostic line', async (t) => {
  const directory = syntheticPath(t, 'echo "not an article" >&2; exit 7');
  await assert.rejects(
    runHtmlPipe('rdrview -H', '<p>x</p>', {
      env: { PATH: `${directory}:/usr/bin:/bin` }, timeoutMs: 2000,
    }),
    /exited with status 7: not an article/,
  );
});
