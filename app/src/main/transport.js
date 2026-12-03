'use strict';

// Which way a call to the home server goes: directly (Tailscale), or through
// the Google Drive relay (drive/relay.js) when the network the laptop is on
// cannot reach the home PC at all.
//
// RELAY_MODE in Settings: 'direct', 'drive', or 'auto' (the default). Auto
// asks the home server's /health directly — a few seconds at most — and
// keeps the answer for a minute, so a meeting's dozens of calls do not each
// pay for the question. A call that then fails to reach the server marks the
// direct way down at once, and the next call goes through Drive.
//
// Drive is only ever chosen when this laptop is signed in to it. Without
// that, every call goes direct, exactly as before the relay existed.

const config = require('./config');
const link = require('./drive/link');

const PROBE_MS = 4000;
const REMEMBER_MS = 60 * 1000;

let remembered = null; // { via, at }
let probe = null; // the probe in flight, shared by callers that arrive meanwhile

function relay() {
  return link.getAccount().getRelay();
}

function driveReady() {
  try {
    return Boolean(relay());
  } catch {
    return false;
  }
}

async function probeDirect(serverUrl) {
  try {
    const res = await fetch(`${serverUrl}/health`, { signal: AbortSignal.timeout(PROBE_MS) });
    return res.ok || res.status < 500;
  } catch {
    return false;
  }
}

/** 'direct' or 'drive' for the next call. */
async function route() {
  const cfg = config.get();
  if (cfg.mode === 'server') return 'direct'; // this machine IS the home server
  if (cfg.relayMode === 'direct') return 'direct';
  if (cfg.relayMode === 'drive') {
    if (!driveReady()) {
      throw new Error(
        'Settings say to reach the home server through Google Drive, but this laptop is not ' +
          'connected to Google Drive. Connect it in Settings, or set Reach the home server back to Automatically.'
      );
    }
    return 'drive';
  }
  if (!driveReady()) return 'direct';
  if (!cfg.serverUrl) return 'drive';
  if (remembered && Date.now() - remembered.at < REMEMBER_MS) return remembered.via;
  if (!probe) {
    probe = probeDirect(cfg.serverUrl)
      .then((ok) => {
        remembered = { via: ok ? 'direct' : 'drive', at: Date.now() };
        return remembered.via;
      })
      .finally(() => {
        probe = null;
      });
  }
  return probe;
}

/** A direct call could not reach the server: in auto, go through Drive next. */
function directFailed() {
  const cfg = config.get();
  if (cfg.relayMode === 'auto' && driveReady()) remembered = { via: 'drive', at: Date.now() };
}

/** Settings changed (mode, server URL, Drive sign-in): ask afresh next time. */
function reset() {
  remembered = null;
}

/** For the status pill: the way the last decision went, if one was made. */
function lastRoute() {
  return remembered ? remembered.via : null;
}

module.exports = { route, relay, directFailed, reset, lastRoute, driveReady, PROBE_MS, REMEMBER_MS };
