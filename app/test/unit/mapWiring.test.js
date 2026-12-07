'use strict';

// Structural guards for the meeting map, in the spirit of pdfWiring.test.js.
//
// These read source rather than running it, deliberately: they cover wiring no
// functional test reaches. Playwright drives plain Chromium with window.api
// stubbed, so a map window wired into two of its three hops would pass every
// browser test and do nothing in the real app. When one of these fails, fix the
// code, not the test.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const APP = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

const { CHANNELS } = require('../../src/shared/schema');

const MAP_CHANNELS = [
  'MAP_OPEN', 'MAP_CLOSE', 'MAP_PIN', 'MAP_GET', 'MAP_NOTICE', 'MAP_CAPTURE', 'MAP_NOW_WANTED',
  'MAP_ROOM', 'MAP_SCREEN', 'MAP_SCREEN_GET', 'MAP_EDIT', 'MAP_TERMS',
];

test('every map channel is declared, handled and exposed', () => {
  const ipc = read('src/main/ipc.js');
  const preload = read('src/preload/preload.js');
  for (const key of [...MAP_CHANNELS, 'MAP_STATE', 'FILE_SAVE_BINARY']) {
    assert.ok(CHANNELS[key], `schema.js declares ${key}`);
    assert.match(preload, new RegExp(`CHANNELS\\.${key}`), `preload exposes ${key}`);
  }
  for (const key of MAP_CHANNELS) {
    assert.match(
      ipc,
      new RegExp(`handleLocal\\(CHANNELS\\.${key},`),
      `ipc.js registers ${key} as handleLocal`
    );
  }
});

test('the privileged map channels are handleLocal, never handle', () => {
  // The server-mode window loads the loopback dashboard with this same
  // preload attached. handle() would let that page open and drive the map.
  const ipc = read('src/main/ipc.js');
  for (const key of MAP_CHANNELS) {
    assert.doesNotMatch(
      ipc,
      new RegExp(`\\bhandle\\(CHANNELS\\.${key},`),
      `${key} must not be registered with the un-gated handle()`
    );
  }
});

test('map state is pushed to BOTH windows, not just the main one', () => {
  // pushTo() resolves getMainWindow() and nothing else, so wiring liveMap
  // through it would leave the pop-out — the window the operator is actually
  // watching — permanently blank.
  const ipc = read('src/main/ipc.js');
  assert.match(
    ipc,
    /liveMap\.setEmitter\(pushToBoth\(CHANNELS\.MAP_STATE\)\)/,
    'liveMap must emit through the two-window fan-out'
  );
  assert.match(ipc, /mapWindow\.forwardState\(channel, payload\)/);
});

test('the fan-out names its recipients rather than broadcasting', () => {
  // getAllWindows() would also reach the admin window, which loads remote HTTP
  // content and is deliberately given no preload at all.
  // Comments are stripped first, as whisperFlags.test.js does: prose ABOUT the
  // rule must not be able to satisfy or violate it.
  const ipc = read('src/main/ipc.js')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  assert.doesNotMatch(
    ipc,
    /getAllWindows\(\)/,
    'map state must never go to every window indiscriminately'
  );
});

test('the map window is always-on-top, resizable, and has the preload', () => {
  const source = read('src/main/mapWindow.js');
  assert.match(source, /alwaysOnTop:\s*true/);
  assert.match(source, /resizable:\s*true/);
  assert.match(source, /preload:\s*path\.join\(__dirname, '\.\.', 'preload', 'preload\.js'\)/);
  assert.match(source, /contextIsolation:\s*true/);
  assert.match(source, /nodeIntegration:\s*false/);
});

test('the map window closes when the window that owns it does', () => {
  // app.on('window-all-closed') only quits on the LAST window. An always-on-top
  // map left behind would keep the whole app alive with its live loop still
  // asking the home server about a meeting that finished.
  const main = read('src/main/main.js');
  const closedBlocks = main.match(/mainWindow\.on\('closed'[\s\S]{0,420}?\n  \}\);/g) || [];
  const closing = closedBlocks.filter((b) => b.includes('mapWindow.close()'));
  assert.ok(
    closing.length >= 2,
    'both the operator and server-mode windows must close the map on their way out'
  );
});

test('the map window does NOT close when recording stops', () => {
  // Unlike the mini strip, whose job ends with the recording. The minute after
  // a meeting ends is exactly when someone reads what it turned into.
  const ipc = read('src/main/ipc.js');
  const stop = ipc.slice(
    ipc.indexOf('CHANNELS.LIVE_STOP'),
    ipc.indexOf('CHANNELS.MAP_OPEN')
  );
  assert.match(stop, /liveMap\.stop\(\)/, 'the loop stops');
  assert.doesNotMatch(stop, /mapWindow\.close\(\)/, 'the window stays');
});

test('both live loops take the GPU lock, and release it in a finally', () => {
  // Two asks in flight against one home GPU is the thrash the server's own
  // 409 guard exists to prevent; the server cannot see it, because from its
  // side these are two unrelated clients.
  // Every hold is a TOKEN (liveGpuLock.js): an ask abandoned by stop() runs
  // its finally later, and a bare release() there would free a lock a LATER
  // ask had taken. mapLoop.test.js runs that case; this pins the shape.
  const flagger = read('src/main/liveFlagger.js');
  assert.match(flagger, /const token = gpuLock\.tryAcquire\(/, 'the questions loop takes the lock');
  assert.match(flagger.slice(flagger.indexOf('} finally {')), /gpuLock\.release\(token\)/,
    'and releases its own hold in finally');
  // abandon(): frees the lock AND remembers the ask as still out, so the
  // map's closing rebuild is not sent beside it (liveGpuLock.whenSettled).
  // ...for as long as that ask could still take (found by review: a fixed
  // 210 s lapsed before an ask with a longer limit came back).
  assert.match(flagger, /if \(lockToken\) gpuLock\.abandon\(lockToken, homeClient\.askLimitMs\(cfg\.clientTimeoutSec \* 1000\)\);/,
    'and frees a lock its abandoned ask still holds on stop()');
  assert.doesNotMatch(flagger, /gpuLock\.release\(\)/, 'never a release without a token');

  // The map runs three asks (rebuild, the closing rebuild at Stop, and Now)
  // against the same lock.
  const map = read('src/main/liveMap.js');
  assert.match(map, /gpuLock\.tryAcquire\(/, 'the map takes the lock');
  const finallies = map.split('} finally {').slice(1);
  assert.equal(finallies.length, 3, 'one finally per ask');
  for (const block of finallies) {
    assert.match(block.slice(0, 200), /dropLock\(token\)/, 'each ask releases its own hold in finally');
  }
  assert.match(map, /function dropLock\(token\) \{[\s\S]{0,120}gpuLock\.release\(token\)/,
    'and only its own');
  const stop = map.slice(map.indexOf('function stop()'), map.indexOf('function idle('));
  assert.match(stop, /if \(lockToken\) \{[\s\S]{0,300}gpuLock\.abandon\(\s*lockToken,\s*homeClient\.askLimitMs\(Math\.max\(cfg\.clientTimeoutSec, cfg\.nowClientTimeoutSec\) \* 1000\)/,
    'stop() frees a lock an abandoned ask still holds, remembered for as long as it could take');
  const closing = map.slice(map.indexOf('async function runClosing('), map.indexOf('function keepMap('));
  assert.ok(closing.indexOf('await gpuLock.whenSettled()') > 0
    && closing.indexOf('await gpuLock.whenSettled()') < closing.indexOf("takeLock('map')"),
  'the closing rebuild waits for asks Stop walked away from before it takes the lock');
  assert.doesNotMatch(map, /gpuLock\.release\(\)/, 'never a release without a token');
});

test('a recording without live transcription tells the map why', () => {
  // The map is built from the live draft. Without it the TV used to keep the
  // LAST meeting's map up, looking current, or say "Listening" forever.
  const ipc = read('src/main/ipc.js');
  const start = ipc.slice(ipc.indexOf('CHANNELS.LIVE_START'), ipc.indexOf('CHANNELS.LIVE_PCM'));
  assert.match(start, /catch \(err\) \{[\s\S]{0,400}liveMap\.idle\(/,
    'a live session that cannot start tells the map');
  assert.match(ipc, /handleLocal\(CHANNELS\.MAP_NOTICE,[\s\S]{0,200}liveMap\.idle\(/);

  const recorder = read('src/renderer/js/recorder.js');
  const maybe = recorder.slice(recorder.indexOf('async function maybeStartLive'),
    recorder.indexOf('function queueLivePcm'));
  assert.match(maybe, /noticeMap\(/, 'live transcript off -> the map is told');
  // In words for the room: the raw error goes to the console, never the TV.
  for (const [name, src] of [['ipc.js', start], ['recorder.js', maybe]]) {
    for (const call of src.match(/(?:liveMap\.idle|noticeMap)\([^;]*\)/g) || []) {
      assert.doesNotMatch(call, /err\b|message/, `${name}: ${call} puts a raw error on the TV`);
    }
  }
});

test('a live session that started is always stopped, even if the audio tap failed', () => {
  // liveStart succeeding and the worklet then failing used to leave the main
  // side running: the next recording was refused as "already running", and
  // the map's loops kept asking about a meeting with no audio.
  const recorder = read('src/renderer/js/recorder.js');
  const maybe = recorder.slice(recorder.indexOf('async function maybeStartLive'),
    recorder.indexOf('function queueLivePcm'));
  assert.match(maybe, /await ctx\.api\.liveStart\([^)]*\);\s*liveStarted = true;/,
    'the session is marked started the moment liveStart resolves');
  const stopLive = recorder.slice(recorder.indexOf('async function stopLive'),
    recorder.indexOf('// ---- Capture pipeline'));
  assert.match(stopLive, /if \(!liveActive && !liveStarted\) return;/,
    'stopLive() ends a session that started, tap or no tap');
});

test('the map never reaches state.transcript, the AI prompt, or the PDF', () => {
  // The same rule the live draft transcript lives under: this is a small model
  // reading 15-second windows, and it must not become an input to the document
  // anyone keeps. transcriptSource.test.js guards the transcript side; this
  // guards the map's.
  for (const rel of ['src/renderer/js/map.js']) {
    const source = read(rel);
    assert.doesNotMatch(source, /state\.transcript/, `${rel} must not touch the transcript`);
    assert.doesNotMatch(source, /renderPdf|pdf:render/, `${rel} must not reach the PDF`);
    assert.doesNotMatch(source, /ctx\.persist|localStorage\.setItem\('meetingmaster\.meeting/,
      `${rel} must not write the saved meeting`);
  }
  const liveMap = read('src/main/liveMap.js');
  assert.doesNotMatch(liveMap, /writeFileSync|job\.transcript/,
    'the map is live-only: it is never written to disk or mixed into a job');
});

test('the map is built at the TV column size, in AHMC light, and scaled to the window', () => {
  // Option A as the owner chose it: a 576 px column (30 % of a 1920 px TV),
  // light in every app theme. The type sizes are TV tokens, never literals.
  const css = read('src/renderer/styles/map.css');
  // Text size reaches the TV, but only upward: the board-approved sizes are
  // the floor for someone reading from the back of the room, so a smaller
  // setting chosen for the operator's laptop does not shrink them.
  assert.match(css, /--tv-scale:\s*max\(1, var\(--fs-scale, 1\)\);/);
  for (const token of ['--fs-tv-xs', '--fs-tv-m', '--fs-tv-l', '--fs-tv-xl']) {
    assert.match(css, new RegExp(`${token}:\\s*calc\\([0-9]+px \\* var\\(--tv-scale\\)\\)`),
      `${token} follows the Text size setting`);
  }
  // The time column grows with the type, or a larger setting runs the times
  // into the rail.
  assert.match(css, /--tv-when:\s*calc\([0-9]+px \* var\(--tv-scale\)\)/);
  assert.match(read('src/renderer/js/map.js'), /const DESIGN_WIDTH = 576;/);
  assert.match(read('src/main/mapWindow.js'), /backgroundColor: '#ffffff'/);
});

test('map.css carries no literal font-size', () => {
  // The same invariant app.css holds, so the Text size setting reaches this
  // window. appearance.spec.js only probes index.html, so nothing else would
  // catch a literal here — and this page is read from across a desk, which is
  // exactly when someone reaches for that setting.
  const css = read('src/renderer/styles/map.css');
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(
    stripped,
    /font-size:\s*[0-9]/,
    'every size must be a --fs-* token so --fs-scale applies'
  );
  assert.match(stripped, /font-size:\s*var\(--fs-/, 'the tokens are actually used');
});

test('away.css (the TV room screen) carries no literal font-size either', () => {
  // The Who's-away board beside the map is read from the back of the room:
  // Text size has to reach it, and nothing on it goes under 24 px.
  const stripped = read('src/renderer/styles/away.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(stripped, /font-size:\s*[0-9]/);
  assert.match(stripped, /font-size:\s*var\(--fs-tv-/);
  for (const m of stripped.matchAll(/--fs-tv-[a-z0-9]+:\s*calc\((\d+)px/g)) {
    assert.ok(Number(m[1]) >= 24, `--fs-tv token at ${m[1]}px is under the 24 px floor`);
  }
});

test('the operator drives the TV window: display and full screen', () => {
  const mw = read('src/main/mapWindow.js');
  assert.match(mw, /function setScreen\(/);
  assert.match(mw, /setFullScreen\(true\)/);
  assert.match(read('src/main/ipc.js'), /mapWindow\.setScreenListener\(pushTo\(CHANNELS\.MAP_SCREEN_STATE\)\)/);
  assert.match(read('src/preload/preload.js'), /CHANNELS\.MAP_SCREEN_STATE/);
});

test('the map page links the real stylesheet and boots the theme', () => {
  // Rather than hand-copying a palette, which is how mini.html came to ignore
  // the operator's contrast and text-size settings entirely. (Its colours are
  // its own — a light TV display — but those two settings still reach it.)
  const html = read('src/renderer/map.html');
  assert.match(html, /<link rel="stylesheet" href="styles\/app\.css"/);
  assert.match(html, /<link rel="stylesheet" href="styles\/map\.css"/);
  assert.match(html, /<script src="js\/themeBoot\.js"><\/script>/);
  // Save as PNG is a main-side capture now, so the page needs no data: images.
  assert.doesNotMatch(html, /img-src[^"]*data:/, 'no data: images to allow');
  assert.match(read('src/main/mapWindow.js'), /webContents\.capturePage\(\)/);
});

test('the AHMC faces the map names are bundled, with their licences', () => {
  // The fit measures text: a face that fails to load means the column is
  // fitted in a wider fallback, and the 90-minute map has less room for what
  // was decided. Both are OFL 1.1, which requires the licence to travel with
  // the fonts.
  const css = read('src/renderer/styles/map.css');
  const faces = [...css.matchAll(/@font-face\s*\{[^}]*font-family:\s*"([^"]+)"[^}]*url\("([^"]+)"\)/g)];
  const families = faces.map((m) => m[1]).sort();
  assert.deepEqual(families, ['AHMC Sans', 'AHMC Serif']);
  for (const [, family, url] of faces) {
    const file = path.join(APP, 'src', 'renderer', 'styles', url);
    assert.ok(fs.existsSync(file), `${family}: ${url} is in the app`);
    const licence = path.join(path.dirname(file), `OFL-${path.basename(file, '.woff2')}.txt`);
    assert.match(fs.readFileSync(licence, 'utf8'), /SIL Open Font License/, `${family} ships its licence`);
  }
  assert.match(read('src/renderer/map.html'), /font-src 'self'/, 'the CSP lets the page load them');
  assert.match(read('src/renderer/js/map.js'), /document\.fonts\.ready\.then\(render\)/,
    'and the column is fitted again once they have loaded');
});

test('live transcription giving up on its own tells the map', () => {
  // Whisper failing three times running stops live transcription mid-meeting.
  // Without this hook the TV went on counting minutes over a map that had
  // stopped updating. The loops' own check (noticeLostTranscription) is the
  // net under it, at the next tick.
  const transcriber = read('src/main/liveTranscriber.js');
  assert.match(transcriber, /stop\(\);\s*onSelfStop\(/, 'the hook runs after the transcriber has stopped');
  assert.match(transcriber, /module\.exports = \{[^}]*\bsetOnSelfStop\b/);
  const ipc = read('src/main/ipc.js');
  assert.match(ipc, /liveTranscriber\.setOnSelfStop\(\(\) => liveMap\.transcriptionLost\(\)\)/);
  const map = read('src/main/liveMap.js');
  for (const tick of ['rebuildTick', 'nowTick']) {
    const body = map.slice(map.indexOf(`async function ${tick}(`)).split('\n').slice(0, 5).join('\n');
    assert.match(body, /if \(noticeLostTranscription\(gen\)\) return;/, `${tick} checks first`);
  }
});

test('the map window opens inside the display it is on, whatever size was saved', () => {
  const Module = require('module');
  const real = Module._load;
  Module._load = function (req, ...rest) {
    if (req === 'electron') return { BrowserWindow: class {}, screen: {} };
    return real.call(this, req, ...rest);
  };
  let placement;
  try {
    delete require.cache[require.resolve('../../src/main/mapWindow')];
    ({ placement } = require('../../src/main/mapWindow').__test);
  } finally {
    Module._load = real;
  }
  const laptop = { x: 0, y: 0, width: 1536, height: 816 };
  const scr = { getPrimaryDisplay: () => ({ workArea: laptop }), getDisplayMatching: () => ({ workArea: laptop }) };
  // Saved on the tall TV, opened on the laptop alone: it used to run off the
  // bottom, with the newest chapter out of sight.
  const p = placement({ x: 1344, y: 0, width: 576, height: 2100 }, scr);
  assert.ok(p.height <= laptop.height && p.y + p.height <= laptop.y + laptop.height, JSON.stringify(p));
  assert.ok(p.x >= laptop.x && p.x + p.width <= laptop.x + laptop.width, JSON.stringify(p));
  // A saved window that fits stays exactly where it was.
  assert.deepEqual(placement({ x: 900, y: 20, width: 500, height: 700 }, scr), { x: 900, y: 20, width: 500, height: 700 });
  // A saved size with no place (found by review): full height, it opened
  // 24 px down and its Now line sat under the taskbar.
  const tall = placement({ width: 576, height: 2100 }, scr);
  assert.ok(tall.y + tall.height <= laptop.y + laptop.height, JSON.stringify(tall));
  // Nothing saved: portrait against the right edge.
  const d = placement(null, scr);
  assert.equal(d.x + d.width, laptop.width - 24);
});

test('closing the map window stops the Now asks', () => {
  // Run, with a fake BrowserWindow: the window's own "closed" must reach the
  // caller's onClosed …
  const Module = require('module');
  const real = Module._load;
  const handlers = {};
  class FakeWindow {
    constructor() { this.webContents = {}; }
    loadFile() {}
    on(ev, fn) { handlers[ev] = fn; }
    isDestroyed() { return false; }
  }
  const scr = { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }), getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) };
  Module._load = function (req, ...rest) {
    if (req === 'electron') return { BrowserWindow: FakeWindow, screen: scr };
    return real.call(this, req, ...rest);
  };
  let mod;
  try {
    delete require.cache[require.resolve('../../src/main/mapWindow')];
    mod = require('../../src/main/mapWindow');
  } finally {
    Module._load = real;
  }
  let closed = 0;
  mod.open({ onClosed: () => { closed += 1; } });
  assert.equal(typeof handlers.closed, 'function');
  handlers.closed();
  assert.equal(closed, 1);
  // … and the caller's onClosed is the one that stops the asks.
  assert.match(read('src/main/ipc.js'), /onClosed: \(\) => liveMap\.setNowWanted\(false\)/);
});
