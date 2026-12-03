'use strict';

// The meeting map's own window: tall, narrow, always on top.
//
// Shaped for where it actually sits — the right 30 % of the meeting-room TV,
// beside whatever is presented on the other 70 %, read from across the table.
// Hence portrait, hence always-on-top, hence its own window rather than a
// panel inside the operator window that would be behind the thing being
// presented. The page lays itself out at the TV's real column width and
// scales to whatever width this window is given.
//
// Modelled on miniManager.js, with three deliberate differences:
//
//   * It is RESIZABLE and remembers its bounds. The mini strip is a fixed
//     300x84 remote control; this is something the operator arranges once
//     against their own screen layout and expects to find there next time.
//   * It does NOT close when recording stops. The strip's job ends with the
//     recording; the map's does not — the minute after a meeting ends is
//     exactly when someone wants to read what it turned into.
//   * Opening it does not minimize the operator window. The two are meant to be
//     on screen together.
//
// It must close when the OPERATOR window closes, though, and that is not a
// nicety: app.on('window-all-closed') only quits when the last window goes, so
// an always-on-top map left behind would keep the whole app alive — with its
// live loop still asking the home server about a meeting that ended.

const path = require('path');
const { BrowserWindow, screen } = require('electron');

let mapWindow = null;

function isOpen() {
  return Boolean(mapWindow && !mapWindow.isDestroyed());
}

/** The window itself, for the broadcast emitter in ipc.js. Never stored. */
function get() {
  return isOpen() ? mapWindow : null;
}

/**
 * Where the window opens. Portrait by default, parked against the right edge:
 * 30 % of the screen, as on the TV, within reason on a laptop. Saved bounds
 * are kept, but never larger than the display they are on: bounds saved on
 * the tall TV and opened on the laptop alone ran off the bottom of the
 * screen, with the map's newest chapter out of sight.
 */
function placement(saved, scr) {
  const ok = (n) => typeof n === 'number' && Number.isFinite(n);
  const hasXY = saved && ok(saved.x) && ok(saved.y);
  const display = hasXY && ok(saved.width) && ok(saved.height)
    ? scr.getDisplayMatching({ x: saved.x, y: saved.y, width: saved.width, height: saved.height })
    : scr.getPrimaryDisplay();
  const { workArea } = display || scr.getPrimaryDisplay();
  const fitW = (w) => Math.round(Math.max(Math.min(320, workArea.width), Math.min(w, workArea.width)));
  const fitH = (h) => Math.round(Math.max(Math.min(400, workArea.height), Math.min(h, workArea.height)));
  const width = fitW(saved && ok(saved.width) ? saved.width : Math.min(576, Math.max(360, workArea.width * 0.3)));
  const height = fitH(saved && ok(saved.height) ? saved.height : Math.max(600, workArea.height - 80));
  const inside = (v, lo, size, span) => Math.min(Math.max(v, lo), lo + span - size);
  const x = hasXY
    ? inside(saved.x, workArea.x, width, workArea.width)
    : workArea.x + workArea.width - width - 24;
  // A window as tall as the screen starts at its top: 24 px down, its last
  // line (the Now line) sat under the taskbar.
  const y = hasXY
    ? inside(saved.y, workArea.y, height, workArea.height)
    : workArea.y + Math.min(24, Math.max(0, workArea.height - height));
  return { width, height, x: Math.round(x), y: Math.round(y) };
}

function open({ loadBounds, saveBounds, onClosed } = {}) {
  if (isOpen()) {
    mapWindow.focus();
    return { ok: true };
  }
  const saved = typeof loadBounds === 'function' ? loadBounds('map') : null;
  const { width, height, x, y } = placement(saved, screen);
  mapWindow = new BrowserWindow({
    width,
    height,
    x,
    y,
    minWidth: 320,
    minHeight: 400,
    frame: false,
    resizable: true,
    maximizable: false,
    alwaysOnTop: true,
    skipTaskbar: false, // unlike the mini strip: this one is a window you find
    backgroundColor: '#ffffff', // light in every theme, like the TV it is for
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // preload require()s ../shared/schema.js
    },
  });

  mapWindow.loadFile(path.join(__dirname, '..', 'renderer', 'map.html'));
  if (typeof saveBounds === 'function') {
    const remember = () => saveBounds('map', mapWindow);
    mapWindow.on('resize', remember);
    mapWindow.on('move', remember);
  }
  mapWindow.on('closed', () => {
    mapWindow = null;
    if (typeof onClosed === 'function') onClosed();
  });
  return { ok: true };
}

function close() {
  if (isOpen()) mapWindow.close();
}

/** Always-on-top is a toggle, not a fact: it is in the way while you type into
 *  the operator window, and the point of the thing while you present. */
function setPinned(pinned) {
  if (!isOpen()) return { ok: false, pinned: false };
  mapWindow.setAlwaysOnTop(Boolean(pinned));
  return { ok: true, pinned: Boolean(pinned) };
}

function isPinned() {
  return isOpen() ? mapWindow.isAlwaysOnTop() : false;
}

/** Map state from liveMap -> the window. No-op while it is closed, which is the
 *  normal case: the map keeps building whether anyone is watching or not. */
function forwardState(channel, payload) {
  if (!isOpen()) return;
  mapWindow.webContents.send(channel, payload);
}

/** Save as PNG: the window exactly as shown, captured by the main process.
 *  Returned as base64, the shape FILE_SAVE_BINARY already takes. */
async function capturePng() {
  if (!isOpen()) return { ok: false, png: null };
  const image = await mapWindow.webContents.capturePage();
  return { ok: true, png: image.toPNG().toString('base64') };
}

module.exports = { open, close, isOpen, get, setPinned, isPinned, forwardState, capturePng, __test: { placement } };
