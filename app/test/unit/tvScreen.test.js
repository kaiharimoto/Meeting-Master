'use strict';

// The TV window, driven from the laptop beside it (extended displays): which
// display, full screen or not, and back where it was. Run against a fake
// Electron with a laptop panel and a 4K TV.

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');

const LAPTOP = { id: 1, label: 'Built-in Retina Display', scaleFactor: 1.5, size: { width: 1280, height: 800 },
  bounds: { x: 0, y: 0, width: 1280, height: 800 }, workArea: { x: 0, y: 0, width: 1280, height: 760 } };
const TV = { id: 2, label: '', scaleFactor: 2, size: { width: 1920, height: 1080 },
  bounds: { x: 1280, y: 0, width: 1920, height: 1080 }, workArea: { x: 1280, y: 0, width: 1920, height: 1040 } };

function load() {
  const real = Module._load;
  const handlers = {};
  const calls = [];
  class FakeWindow {
    constructor(o) {
      this.b = { x: o.x, y: o.y, width: o.width, height: o.height };
      this.full = false;
      this.webContents = {};
    }
    loadFile() {}
    on(ev, fn) { handlers[ev] = fn; }
    isDestroyed() { return false; }
    getBounds() { return { ...this.b }; }
    setBounds(b) { calls.push(['bounds', b]); this.b = { ...b }; }
    isFullScreen() { return this.full; }
    setFullScreen(on) { calls.push(['full', on]); this.full = on; }
  }
  const inside = (d, b) => b.x >= d.bounds.x && b.x < d.bounds.x + d.bounds.width;
  const scr = {
    getAllDisplays: () => [LAPTOP, TV],
    getPrimaryDisplay: () => LAPTOP,
    getDisplayMatching: (b) => (inside(TV, b) ? TV : LAPTOP),
    on() {},
  };
  Module._load = function (req, ...rest) {
    if (req === 'electron') return { BrowserWindow: FakeWindow, screen: scr };
    return real.call(this, req, ...rest);
  };
  try {
    delete require.cache[require.resolve('../../src/main/mapWindow')];
    return { mod: require('../../src/main/mapWindow'), calls, handlers };
  } finally {
    Module._load = real;
  }
}

test('closed, the TV panel still lists every display, named', () => {
  const { mod } = load();
  const st = mod.screenState();
  assert.equal(st.open, false);
  assert.equal(st.fullscreen, false);
  assert.deepEqual(st.displays.map((d) => d.name), ['Built-in Retina Display', 'Screen 2']);
  assert.equal(st.displays[1].size, '3840 × 2160', 'real pixels, not scaled ones');
  assert.ok(st.displays[0].primary && st.displays[1].largest);
});

test('full screen on the TV from the laptop, and back where it was', () => {
  const { mod, calls } = load();
  mod.open();
  const before = mod.screenState();
  assert.equal(before.displayId, 1, 'opens on the laptop');
  const windowed = mod.get().getBounds();

  let st = mod.setScreen({ displayId: 2, fullscreen: true });
  assert.equal(st.fullscreen, true);
  assert.equal(st.displayId, 2);
  assert.deepEqual(calls.at(-2), ['bounds', TV.bounds], 'moved to the TV before going full screen');
  assert.deepEqual(calls.at(-1), ['full', true]);

  st = mod.setScreen({ fullscreen: false });
  assert.equal(st.fullscreen, false);
  assert.deepEqual(mod.get().getBounds(), windowed, 'back to the bounds it had');
});

test('moving a windowed map to the TV keeps its size and stays windowed', () => {
  const { mod } = load();
  mod.open();
  const { width, height } = mod.get().getBounds();
  const st = mod.setScreen({ displayId: 2 });
  const b = mod.get().getBounds();
  assert.equal(st.fullscreen, false);
  assert.equal(st.displayId, 2);
  assert.equal(b.width, width);
  assert.equal(b.height, height);
  assert.ok(b.x >= TV.workArea.x && b.x + b.width <= TV.workArea.x + TV.workArea.width);
});

test("the map's own button picks the largest display", () => {
  const { mod } = load();
  mod.open();
  const st = mod.setRoom(true);
  assert.equal(st.displayId, 2);
  assert.equal(st.fullscreen, true);
});

test('changes are pushed to the operator window', () => {
  const { mod, handlers } = load();
  const seen = [];
  mod.setScreenListener((s) => seen.push(s));
  mod.open();
  mod.setScreen({ displayId: 2, fullscreen: true });
  assert.ok(seen.at(-1).fullscreen);
  handlers.closed();
  assert.equal(seen.at(-1).open, false);
  mod.setScreenListener(null);
});
