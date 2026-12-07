'use strict';

// Home-server mode: owns the bundled Python server ("sidecar").
//
// The unified installer ships the PyInstaller onedir server under
// resources/server/. In server mode this module spawns it with MM_SIDECAR=1
// (which tells the Python side to skip its own tray/browser/self-update),
// waits for /health, and keeps it alive with a bounded crash-restart loop.
// The Electron window then just shows the server's own dashboard.
//
// The sidecar reads the SAME config home the standalone server always used
// (%APPDATA%\MeetingMaster), so a machine migrating from the old
// MeetingMaster-HomeServer install keeps its settings, data and models.
//
// States surfaced to the boot page / tray:
//   starting  – spawned, waiting for /health
//   running   – healthy, dashboard is loadable
//   external  – something is already serving OUR version on the port
//               (typically a dev `python -m app.main`) — adopt it, don't spawn
//   conflict  – a DIFFERENT version is already on the port (usually the old
//               standalone Home Server install) — tell the operator to
//               uninstall it, never fight over the port
//   failed    – spawn/health/crash-loop failure; Retry available
//   stopped   – not started (operator mode) or shut down for quit/update

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { app } = require('electron');

const HEALTH_TIMEOUT_MS = 2500;
const START_DEADLINE_MS = 45 * 1000; // whisper models are NOT loaded on boot; 45s is generous
const MAX_RESTARTS = 3;
const RESTART_DELAYS_MS = [2000, 5000, 10000];

let child = null;
let stopping = false;
let restarts = 0;
let restartTimer = null;
let externalTimer = null;
let retrying = false;
// Bumped by every start()/stop()/kill(): async work from an older generation
// must abandon itself after each await, so a stop can never lose the race to
// a spawn that was mid-flight (probe → spawn window) and leak an orphan.
let generation = 0;
let state = { state: 'stopped', message: '', port: 8080, url: '', version: null };
const listeners = new Set();

// ---- Config home (mirrors server/app/config.py:config_home) -----------------

function configHome() {
  const override = process.env.MEETING_MASTER_HOME;
  if (override) return override;
  if (process.platform === 'win32') {
    const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(base, 'MeetingMaster');
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'MeetingMaster');
}

function readServerEnv() {
  try {
    const text = fs.readFileSync(path.join(configHome(), 'server.env'), 'utf8');
    const values = {};
    for (const rawLine of String(text).split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      values[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }
    return values;
  } catch {
    return {};
  }
}

function serverPort() {
  const parsed = parseInt(readServerEnv().SERVER_PORT, 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed < 65536 ? parsed : 8080;
}

/** The server's own bearer token — used by the updater to fetch the localhost
 *  update feed in server mode. Empty until the server is configured. */
function serverBearerToken() {
  return readServerEnv().BEARER_TOKEN || '';
}

function dashboardUrl() {
  return `http://127.0.0.1:${state.port}/setup`;
}

function serverLogPath() {
  return path.join(configHome(), 'server.log');
}

// ---- State ------------------------------------------------------------------

function setState(patch) {
  state = { ...state, ...patch, url: '' };
  state.url = dashboardUrl();
  for (const cb of listeners) {
    try {
      cb(state);
    } catch {
      // A broken listener must never take the manager down.
    }
  }
}

function getState() {
  return state;
}

/** Subscribe to state changes; returns an unsubscribe fn. */
function onState(cb) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

// ---- Health probe -----------------------------------------------------------

async function probeHealth(port) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/health`, { signal: controller.signal });
    if (!resp.ok) return null;
    const body = await resp.json().catch(() => ({}));
    return { version: typeof body.version === 'string' ? body.version : null };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ---- Sidecar location -------------------------------------------------------

function bundledSidecarExe() {
  const exe = process.platform === 'win32' ? 'MeetingMasterServer.exe' : 'MeetingMasterServer';
  return path.join(process.resourcesPath, 'server', exe);
}

/** How to launch the server: the bundled exe when packaged, or the dev
 *  checkout's Python (server/.venv or python3) when running from source. */
function launchSpec() {
  if (app.isPackaged) {
    const exe = bundledSidecarExe();
    if (!fs.existsSync(exe)) {
      return { error: 'The bundled home server is missing from this install (resources/server). Reinstall Notation (the MeetingMaster-Setup installer).' };
    }
    return { command: exe, args: [], cwd: path.dirname(exe) };
  }
  // Dev fallback: run the FastAPI server from the repo checkout.
  const serverDir = path.resolve(app.getAppPath(), '..', 'server');
  if (!fs.existsSync(path.join(serverDir, 'app', 'main.py'))) {
    return { error: `Dev run: server checkout not found at ${serverDir} — start it manually (python -m app.main).` };
  }
  const venvPython =
    process.platform === 'win32'
      ? path.join(serverDir, '.venv', 'Scripts', 'python.exe')
      : path.join(serverDir, '.venv', 'bin', 'python');
  const python = fs.existsSync(venvPython) ? venvPython : 'python3';
  return { command: python, args: ['-m', 'app.desktop'], cwd: serverDir };
}

// ---- Lifecycle --------------------------------------------------------------

async function start() {
  const gen = ++generation;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (externalTimer) {
    clearTimeout(externalTimer);
    externalTimer = null;
  }
  stopping = false;
  const port = serverPort();
  setState({ state: 'starting', message: 'Starting the home server…', port });

  // Adopt-or-conflict: if the port already answers /health it is either our
  // own version (a dev server — use it) or an older standalone install that
  // must be removed (two servers fighting over one port helps nobody).
  const existing = await probeHealth(port);
  if (gen !== generation) return; // a stop()/kill()/newer start superseded us
  if (existing) {
    if (existing.version === app.getVersion()) {
      setState({ state: 'external', message: 'Using the already-running home server.', version: existing.version });
      superviseExternal(port, gen);
      return;
    }
    setState({
      state: 'conflict',
      version: existing.version,
      message:
        `Another Meeting Master server (v${existing.version || 'unknown'}) is already running on port ${port} — ` +
        'probably the old standalone "Meeting Master Home Server" install. ' +
        'Uninstall it from Windows Settings → Apps (your settings and data are kept), then click Retry.',
    });
    return;
  }

  const spec = launchSpec();
  if (spec.error) {
    setState({ state: 'failed', message: spec.error });
    return;
  }

  let spawned;
  try {
    spawned = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: { ...process.env, MM_SIDECAR: '1' },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    setState({ state: 'failed', message: `Could not launch the home server: ${err.message}` });
    return;
  }
  child = spawned;

  // The frozen sidecar logs to <config home>/server.log itself; piping stdout
  // here only matters for dev runs, where seeing uvicorn output is handy.
  if (!app.isPackaged) {
    spawned.stdout?.on('data', (d) => process.stdout.write(`[sidecar] ${d}`));
    spawned.stderr?.on('data', (d) => process.stderr.write(`[sidecar] ${d}`));
  } else {
    spawned.stdout?.resume();
    spawned.stderr?.resume();
  }

  spawned.on('error', (err) => {
    if (child !== spawned) return;
    child = null;
    setState({ state: 'failed', message: `Could not launch the home server: ${err.message}` });
  });

  spawned.on('exit', (code) => {
    if (child !== spawned) return;
    child = null;
    if (stopping) {
      setState({ state: 'stopped', message: '' });
      return;
    }
    // Unexpected death: bounded restart loop, then give up loudly.
    if (restarts < MAX_RESTARTS) {
      const delay = RESTART_DELAYS_MS[Math.min(restarts, RESTART_DELAYS_MS.length - 1)];
      restarts += 1;
      setState({
        state: 'starting',
        message: `The home server stopped unexpectedly (exit ${code}) — restarting (${restarts}/${MAX_RESTARTS})…`,
      });
      restartTimer = setTimeout(() => {
        restartTimer = null;
        start();
      }, delay);
    } else {
      setState({
        state: 'failed',
        message:
          `The home server keeps crashing (exit ${code}). ` +
          `See the log at ${serverLogPath()} for the reason.`,
      });
    }
  });

  // Wait for /health. The spawn can die mid-wait (exit handler owns that
  // transition) and a stop() can land mid-probe — re-check both after every
  // await so a stale success can never stamp 'running' over 'stopped'.
  const deadline = Date.now() + START_DEADLINE_MS;
  while (Date.now() < deadline) {
    if (gen !== generation || child !== spawned) return;
    const health = await probeHealth(port);
    if (gen !== generation || child !== spawned) return;
    if (health) {
      restarts = 0;
      setState({ state: 'running', message: '', version: health.version });
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (gen === generation && child === spawned) {
    setState({
      state: 'failed',
      message:
        `The home server did not come up on port ${port} within ${START_DEADLINE_MS / 1000}s. ` +
        `See the log at ${serverLogPath()}.`,
    });
  }
}

/** An adopted external server is not our child — no exit event will tell us
 *  it died. Re-probe periodically; if it goes away, take over with our own. */
function superviseExternal(port, gen) {
  externalTimer = setTimeout(async () => {
    externalTimer = null;
    if (gen !== generation || state.state !== 'external') return;
    const health = await probeHealth(port);
    if (gen !== generation || state.state !== 'external') return;
    if (health) {
      superviseExternal(port, gen);
    } else {
      setState({ state: 'starting', message: 'The running server went away — starting our own…' });
      start();
    }
  }, 10000);
}

/** Operator clicked Retry on the boot page: reset the crash budget and start
 *  over. Single-flight — a second retry while one is in progress is a no-op. */
async function retry() {
  if (retrying) return;
  retrying = true;
  try {
    restarts = 0;
    await stop();
    await start();
  } finally {
    retrying = false;
  }
}

/** Kill the sidecar AND its process tree. On Windows, child.kill() is
 *  TerminateProcess on the direct child only — mid-job ffmpeg/whisper
 *  grandchildren would survive, holding locks on exes inside
 *  resources/server that would then break the NSIS upgrade. */
function killTree(proc) {
  try {
    if (process.platform === 'win32') {
      const tk = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      tk.on('error', () => {
        try {
          proc.kill();
        } catch {
          // Already gone.
        }
      });
    } else {
      proc.kill();
    }
  } catch {
    // Already gone.
  }
}

/** Fire-and-forget kill for quit paths that cannot await (before-quit). */
function kill() {
  generation += 1; // abort any in-flight start() at its next await
  stopping = true;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (externalTimer) {
    clearTimeout(externalTimer);
    externalTimer = null;
  }
  if (child) {
    killTree(child);
  }
}

/** Graceful stop: kill and wait (bounded) for the process to exit. Used before
 *  installing an update so the installer never hits in-use sidecar files. */
function stop() {
  return new Promise((resolve) => {
    const current = child;
    kill();
    if (!current) {
      setState({ state: 'stopped', message: '' });
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        resolve();
      }
    };
    const timer = setTimeout(() => {
      // Non-Windows dev: SIGTERM can be ignored mid-shutdown — escalate.
      try {
        current.kill('SIGKILL');
      } catch {
        // Already gone.
      }
      setTimeout(finish, 1000);
    }, 5000);
    current.once('exit', () => {
      clearTimeout(timer);
      finish();
    });
  });
}

/** Non-terminal jobs on the sidecar (loopback /setup/jobs). Used to refuse a
 *  "restart to update" while a meeting is mid-pipeline. Errors count as 0 —
 *  updates must never be blocked by a probe failure. */
async function activeJobCount() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    const resp = await fetch(`http://127.0.0.1:${serverPort()}/setup/jobs?limit=50`, {
      signal: controller.signal,
    });
    if (!resp.ok) return 0;
    const body = await resp.json();
    const terminal = new Set(['ready', 'pdf_received', 'emailed', 'failed']);
    return (Array.isArray(body.jobs) ? body.jobs : []).filter((j) => !terminal.has(j.state)).length;
  } catch {
    return 0;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  start,
  stop,
  kill,
  retry,
  getState,
  onState,
  activeJobCount,
  dashboardUrl,
  serverPort,
  serverBearerToken,
  serverLogPath,
  configHome,
};
