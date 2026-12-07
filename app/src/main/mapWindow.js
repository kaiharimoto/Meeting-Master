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
// Full screen on the TV, and the bounds it comes back to where the operator
// had it. Driven from the operator window (the laptop beside an extended TV),
// or from the map's own button.
let full = { on: false, restore: null };
// Told whenever the window's screen changes (opened, closed, moved to another
// display, in or out of full screen, a display plugged in): ipc.js sends it
// on to the operator window so its TV panel never shows a stale state.
let onScreenChange = null;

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
    // Full screen on the TV is not where the operator keeps the window.
    const remember = () => {
      if (!full.on && !mapWindow.isFullScreen()) saveBounds('map', mapWindow);
    };
    mapWindow.on('resize', remember);
    mapWindow.on('move', remember);
  }
  mapWindow.on('moved', notify);
  mapWindow.on('enter-full-screen', notify);
  mapWindow.on('leave-full-screen', () => {
    // Left by the OS rather than by us (a shortcut, a display unplugged).
    if (full.on) {
      const back = full.restore;
      full = { on: false, restore: null };
      if (back && isOpen()) mapWindow.setBounds(back);
    }
    notify();
  });
  mapWindow.on('closed', () => {
    mapWindow = null;
    full = { on: false, restore: null };
    notify();
    if (typeof onClosed === 'function') onClosed();
  });
  mapWindow.on('ready-to-show', notify);
  return { ok: true };
}

function close() {
  if (isOpen()) mapWindow.close();
}

/**
 * The display the TV screen belongs on when nobody chose one: the largest,
 * which in a meeting room is the TV rather than the laptop's own panel. With
 * one screen, that screen.
 */
function roomDisplay(scr) {
  const all = scr.getAllDisplays();
  if (!all.length) return scr.getPrimaryDisplay();
  const area = (d) => d.size.width * d.size.height;
  return all.reduce((best, d) => (area(d) > area(best) ? d : best), all[0]);
}

/**
 * Every display, named the way the operator will recognise it: the name the
 * OS gives the monitor when there is one, its size, and which is the laptop
 * (the primary) and which the map is on now.
 */
function displays(scr, current) {
  const all = scr.getAllDisplays();
  const primary = scr.getPrimaryDisplay();
  const largest = roomDisplay(scr);
  return all.map((d, i) => {
    const w = Math.round(d.size.width * (d.scaleFactor || 1));
    const h = Math.round(d.size.height * (d.scaleFactor || 1));
    return {
      id: d.id,
      name: (d.label && String(d.label).trim()) || `Screen ${i + 1}`,
      size: `${w} × ${h}`,
      primary: Boolean(primary && d.id === primary.id),
      largest: Boolean(largest && d.id === largest.id && all.length > 1),
      current: Boolean(current && d.id === current.id),
    };
  });
}

/** What the operator's TV panel shows. Safe to call with the window closed. */
function screenState(scr = screen) {
  const here = isOpen() ? scr.getDisplayMatching(full.on && full.at ? full.at : mapWindow.getBounds()) : null;
  return {
    open: isOpen(),
    fullscreen: isOpen() && (full.on || mapWindow.isFullScreen()),
    displayId: here ? here.id : null,
    displays: displays(scr, here),
  };
}

function notify() {
  if (typeof onScreenChange === 'function') {
    try {
      onScreenChange(screenState());
    } catch {
      // The operator window is closing; nothing to tell.
    }
  }
}

let watching = false;
function setScreenListener(fn, scr = screen) {
  onScreenChange = typeof fn === 'function' ? fn : null;
  // A TV plugged in or out changes the operator's list of displays.
  if (!watching && scr && typeof scr.on === 'function') {
    watching = true;
    scr.on('display-added', notify);
    scr.on('display-removed', notify);
  }
}

/** Where a windowed map goes on `display`: its size, parked on the right. */
function windowedOn(display, current) {
  const wa = display.workArea;
  const width = Math.min(current.width, wa.width);
  const height = Math.min(current.height, wa.height);
  return {
    width,
    height,
    x: Math.round(wa.x + wa.width - width - Math.min(24, wa.width - width)),
    y: Math.round(wa.y + Math.min(24, Math.max(0, wa.height - height))),
  };
}

/**
 * Put the map on a display, full screen or not. Either half may be left out:
 * `{ fullscreen: true }` keeps the display it is on (or, with `tv`, picks the
 * largest), `{ displayId }` keeps it full screen or windowed as it is.
 */
function setScreen({ displayId, fullscreen, tv } = {}, scr = screen) {
  if (!isOpen()) return { ok: false, ...screenState(scr) };
  const all = scr.getAllDisplays();
  const wantFull = typeof fullscreen === 'boolean' ? fullscreen : (full.on || mapWindow.isFullScreen());
  const here = scr.getDisplayMatching(mapWindow.getBounds());
  let target = all.find((d) => d.id === displayId) || null;
  if (!target) target = wantFull && tv && !full.on ? roomDisplay(scr) : here;

  if (wantFull) {
    if (!full.on) full = { on: true, restore: mapWindow.getBounds(), at: null };
    // A window already full screen does not move: out, across, back in.
    if (mapWindow.isFullScreen() && (!here || here.id !== target.id)) mapWindow.setFullScreen(false);
    mapWindow.setBounds(target.bounds);
    full.at = target.bounds;
    mapWindow.setFullScreen(true);
  } else {
    const back = full.restore;
    const was = full.on;
    full = { on: false, restore: null };
    if (mapWindow.isFullScreen()) mapWindow.setFullScreen(false);
    if (was && back) {
      // Back where the operator had it, unless they asked for another display.
      const backOn = scr.getDisplayMatching(back);
      mapWindow.setBounds(displayId != null && backOn && backOn.id !== target.id ? windowedOn(target, back) : back);
    } else if (!here || here.id !== target.id) {
      mapWindow.setBounds(windowedOn(target, mapWindow.getBounds()));
    }
  }
  notify();
  return { ok: true, ...screenState(scr) };
}

/** The map's own TV button: full screen on the TV, or back. */
function setRoom(on) {
  return setScreen({ fullscreen: Boolean(on), tv: true });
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

module.exports = {
  open, close, isOpen, get, setPinned, isPinned, setRoom, setScreen, screenState,
  setScreenListener, forwardState, capturePng,
  __test: { placement, roomDisplay, displays, windowedOn },
};
