'use strict';
// The AHMC logo is only ever its own files, unchanged (logo/README.md in the
// design repository; its scripts/check_lockup.py is the full check, run on
// the whole app before a release). These pin the app's side of it: every
// logo is an <img> of a file in src/renderer/brand, nothing draws the cross
// by hand, and "AHMC Healthcare" is never typed as the brand.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const APP = path.join(__dirname, '..', '..');
const RENDERER = path.join(APP, 'src', 'renderer');
const SERVER_STATIC = path.join(APP, '..', 'server', 'app', 'setup', 'static');

function files(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!['fonts', 'brand'].includes(e.name)) files(p, out); } else if (/\.(html|js|css)$/.test(e.name)) out.push(p);
  }
  return out;
}

const SOURCES = [...files(RENDERER), ...files(SERVER_STATIC)];

test('nothing draws the AHMC cross by hand', () => {
  for (const f of SOURCES) {
    assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /<rect x="108" y="0" width="96" height="96"/, path.relative(APP, f));
  }
});

test('"AHMC Healthcare" is never typed as the brand', () => {
  const typed = /class\s*=\s*["'][^"']*(?:brand|logo|lockup|wordmark|org)[^"']*["'][^>]*>\s*AHMC\s+Healthcare\s*</i;
  for (const f of SOURCES) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), typed, path.relative(APP, f));
});

test('every logo is a brand file that exists, the plain-cross cut on screens under 32 px', () => {
  const used = new Set();
  for (const f of SOURCES) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/src="(?:\.\.\/)?(?:\/setup\/assets\/)?(?:brand\/)?(ahmc-[a-z-]+\.svg)"/g)) used.add(m[1]);
  }
  assert.ok(used.size > 0);
  for (const name of used) {
    const where = fs.existsSync(path.join(RENDERER, 'brand', name)) || fs.existsSync(path.join(SERVER_STATIC, name));
    assert.ok(where, `${name} is not in src/renderer/brand or the setup static folder`);
  }
  // The room board scales with the window, so its logo is under 32 px on any
  // screen smaller than the TV: never the rose-monogram file there.
  assert.match(fs.readFileSync(path.join(RENDERER, 'js', 'awayBoard.js'), 'utf8'), /brand\/ahmc-horizontal-small\.svg/);
  assert.ok(!used.has('ahmc-horizontal.svg'));
});

test('the server page serves the same lockup file as the app', () => {
  assert.deepEqual(
    fs.readFileSync(path.join(SERVER_STATIC, 'ahmc-horizontal-small.svg')),
    fs.readFileSync(path.join(RENDERER, 'brand', 'ahmc-horizontal-small.svg')),
  );
});
