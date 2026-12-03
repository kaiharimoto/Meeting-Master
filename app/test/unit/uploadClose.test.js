'use strict';

// Closing the operator window mid-upload used to quit without a word, with
// nothing sent to the home PC (found by review). uploads.js counts what is on
// its way; ipc.js brackets every upload with it; main.js asks before closing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const uploads = require('../../src/main/uploads');

test('an upload counts from its start until it ends, once, however it ends', () => {
  assert.equal(uploads.inFlight(), false);
  const a = uploads.begin();
  const b = uploads.begin();
  assert.equal(uploads.inFlight(), true);
  a();
  a(); // ending twice does not end the other one
  assert.equal(uploads.inFlight(), true);
  b();
  assert.equal(uploads.inFlight(), false);
});

const src = (rel) => fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', rel), 'utf8');

test('every upload is counted, and the count ends in a finally', () => {
  const ipc = src('ipc.js');
  const upload = ipc.slice(ipc.indexOf('handle(CHANNELS.JOB_UPLOAD'), ipc.indexOf('handle(CHANNELS.JOB_SHOWN'));
  assert.match(upload, /const done = uploads\.begin\(\);[\s\S]*?try \{[\s\S]*?\} finally \{\s*done\(\);\s*\}/);
});

test('the operator window asks before closing on an upload', () => {
  const main = src('main.js');
  const close = main.slice(main.indexOf("mainWindow.on('close'"), main.indexOf("mainWindow.on('closed'"));
  assert.match(close, /uploads\.inFlight\(\) && !forceCloseWithUpload\) \{\s*event\.preventDefault\(\);/);
  assert.match(close, /'Keep Notation open', 'Close and stop the upload'/);
});
