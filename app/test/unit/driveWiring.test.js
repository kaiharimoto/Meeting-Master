'use strict';

// Wiring around the Drive relay that no functional test reaches: it lives in
// main.js and the pages, which need Electron. Read as source, as the other
// *Wiring tests do (CLAUDE.md: when one fails, fix the code, not the test).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const APP = path.join(__dirname, '..', '..');
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');
const main = read(APP, 'src', 'main', 'main.js');

test('no page in the app opens a window of its own: outside links go to the system browser', () => {
  // A child window inherits its opener's preload (window.api); and Google
  // refuses to sign in inside an app's own window, which is where the home
  // PC's dashboard — and its Connect Google Drive button — lives.
  assert.doesNotMatch(main, /action:\s*'allow'/, 'nothing is allowed to open in the app');
  assert.match(main, /app\.on\('web-contents-created',[\s\S]{0,200}setWindowOpenHandler\([\s\S]{0,120}openOutside\(url\);\s*return \{ action: 'deny' \}/);
  const outside = /function openOutside\(url\) \{([\s\S]*?)\n\}/.exec(main);
  assert.ok(outside, 'openOutside exists');
  assert.match(outside[1], /protocol === 'https:' \|\| protocol === 'http:'/, 'only web links leave the app');
  assert.match(main, /setWindowOpenHandler\(\(\{ url \}\) => \{\s*if \(!handleDashboardAction\(url\)\) openOutside\(url\);\s*return \{ action: 'deny' \};/);
});

test("Windows notifications carry the installer's app id", () => {
  const appId = /^appId:\s*(\S+)/m.exec(read(APP, 'electron-builder.yml'))[1];
  assert.match(main, new RegExp(`app\\.setAppUserModelId\\('${appId.replace(/\./g, '\\.')}'\\)`));
});

test('both Connect buttons carry the patient-information line', () => {
  const settings = read(APP, 'src', 'renderer', 'index.html');
  const section = /<div class="field" id="settings-drive">([\s\S]*?)\n {6}<\/div>/.exec(settings)[1];
  assert.match(section, /Patient information:[\s\S]*compliance\s+office[\s\S]*test\s+recordings[\s\S]*Disconnect/);
  const dashboard = read(APP, '..', 'server', 'app', 'setup', 'static', 'setup.html');
  const card = /<div class="card" id="drive-card">([\s\S]*?)\n {4}<\/div>/.exec(dashboard)[1];
  assert.match(card, /Patient information:[\s\S]*compliance\s+office[\s\S]*test\s+recordings[\s\S]*Disconnect/);
  assert.match(card, /in\s+your\s+web\s+browser/);
});

test('every recording sent through Drive is followed from the main process', () => {
  const ipc = read(APP, 'src', 'main', 'ipc.js');
  assert.match(ipc, /createFollower\(\{[\s\S]*?getJob: \(jobId\) => homeClient\.getJob\(jobId\)[\s\S]*?\}\);\s*follower\.start\(\);/);
  // Only on a laptop: the home PC answers Drive requests, and a follower
  // there would ask itself about its own jobs through the folder.
  assert.match(ipc, /createFollower\(\{[\s\S]*?ready: \(\) => config\.get\(\)\.mode !== 'server' && transport\.driveReady\(\),[\s\S]*?\}\);/);
});
