'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { call } = require('./crystal_impl');

const crystal = process.env.TAWB_TEST_CRYSTAL === '1' ? test : test.skip;

crystal('Crystal pipes HTML through a reader found on a synthetic PATH', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tawb-reader-crystal-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const executable = path.join(directory, 'rdrview');
  fs.writeFileSync(executable, `#!/bin/sh
    test "$1" = -H || exit 21
    test "$2" = -u || exit 22
    test "$3" = "$TAWB_PAGE_URL" || exit 23
    printf '<article title="%s">' "$TAWB_PAGE_TITLE"
    cat
    printf '</article>'
  `, { mode: 0o755 });

  const output = call('html_pipe.run', {
    command: 'rdrview -H -u {url}',
    html: '<p>live DOM</p>',
    url: 'https://example.test/article',
    title: 'Example',
    env: { PATH: `${directory}:/usr/bin:/bin` },
  });
  assert.equal(output, '<article title="Example"><p>live DOM</p></article>');
});

crystal('Crystal tokenizes reader commands without a shell', () => {
  assert.deepEqual(call('html_pipe.command', {
    command: 'rdrview -H -u {url} --title "{title}"',
    url: 'https://example.test/?x=1&y=2',
    title: 'An article',
  }), {
    command: 'rdrview',
    args: ['-H', '-u', 'https://example.test/?x=1&y=2', '--title', 'An article'],
  });
});
