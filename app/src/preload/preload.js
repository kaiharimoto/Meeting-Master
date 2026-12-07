'use strict';

// Preload: the ONLY bridge between the renderer and the main process.
// Exposes exactly the window.api surface documented in the project contract —
// nothing else (no ipcRenderer, no Node globals). Requires sandbox:false on
// the window because of the require() below.

const { contextBridge, ipcRenderer } = require('electron');
const { CHANNELS } = require('../shared/schema');

// Main-side handlers never reject; failures come back as a bare
// {error: string} object (exactly one key — see src/main/ipc.js). Re-throw
// those as clean Errors so renderer code can use ordinary try/catch. Payloads
// that legitimately carry an `error` field (e.g. {ok, emailed, error}) have
// other keys too and pass through untouched.
async function call(channel, ...args) {
  const result = await ipcRenderer.invoke(channel, ...args);
  if (
    result &&
    typeof result === 'object' &&
    typeof result.error === 'string' &&
    Object.keys(result).length === 1
  ) {
    throw new Error(result.error);
  }
  return result;
}

contextBridge.exposeInMainWorld('api', {
  uploadMeeting: (meeting, wavFilePath) => call(CHANNELS.JOB_UPLOAD, meeting, wavFilePath),
  getJobStatus: (jobId) => call(CHANNELS.JOB_STATUS, jobId),
  // Which job the Meeting screen shows (null for none), so a notification for
  // any other job is never held back as "already on screen" (ipc.js).
  showingJob: (jobId) => call(CHANNELS.JOB_SHOWN, jobId),
  // The transcript is OPT-IN and off by default (see src/main/pdf.js): the
  // renderer passes it only when "Include the transcript" is ticked, and
  // undefined produces exactly the lean notes document it always did.
  renderPdf: (meeting, summary, transcript) =>
    call(CHANNELS.PDF_RENDER, meeting, summary, transcript),
  previewPdf: (meeting, summary, transcript) =>
    call(CHANNELS.PDF_PREVIEW, meeting, summary, transcript),
  writeOverview: (jobId, summary) => call(CHANNELS.JOB_WRITE_OVERVIEW, jobId, summary),
  draftAnswers: (jobId, questions, attendees) =>
    call(CHANNELS.JOB_DRAFT_ANSWERS, jobId, questions, attendees),
  openPdf: (pdfPath) => call(CHANNELS.PDF_OPEN, pdfPath),
  sendPdfViaHome: (jobId, pdfPath) => call(CHANNELS.PDF_SEND_HOME, jobId, pdfPath),
  sendPdfViaLaptop: (meeting, pdfPath) => call(CHANNELS.PDF_SEND_LAPTOP, meeting, pdfPath),
  pickWavFile: () => call(CHANNELS.FILE_PICK_WAV),
  pickSavePath: (defaultName) => call(CHANNELS.FILE_PICK_SAVE, defaultName),
  getConfig: () => call(CHANNELS.CONFIG_GET),
  getFullConfig: () => call(CHANNELS.CONFIG_GET_FULL),
  saveConfig: (values) => call(CHANNELS.CONFIG_SAVE, values),

  // App shell + live monitoring (v0.2.0)
  getAppInfo: () => call(CHANNELS.APP_INFO),
  setWindowOverlay: (theme) => call(CHANNELS.WINDOW_SET_OVERLAY, theme),
  getServerStatus: () => call(CHANNELS.SERVER_STATUS_GET),
  listJobs: (limit) => call(CHANNELS.JOBS_LIST, limit),
  getLogTail: (lines) => call(CHANNELS.LOGS_TAIL, lines),

  // Auto-update + fonts (v0.2.1)
  getUpdateState: () => call(CHANNELS.UPDATE_STATE_GET),
  checkForUpdate: () => call(CHANNELS.UPDATE_CHECK),
  installUpdate: () => call(CHANNELS.UPDATE_INSTALL),
  openFontsFolder: () => call(CHANNELS.FONTS_OPEN),
  getFontFaces: () => call(CHANNELS.FONTS_FACES),

  // One app, two modes (v0.3.0)
  getMode: () => call(CHANNELS.MODE_GET),
  setMode: (mode) => call(CHANNELS.MODE_SET, mode),

  // External-AI escape hatch (v0.4.0)
  getJobPrompt: (jobId) => call(CHANNELS.JOB_PROMPT, jobId),
  retrySummary: (jobId) => call(CHANNELS.JOB_SUMMARIZE_RETRY, jobId),
  getEmailPreview: (jobId) => call(CHANNELS.JOB_EMAIL_PREVIEW, jobId),
  getJobNames: (jobId) => call(CHANNELS.JOB_NAMES_GET, jobId),
  applyJobNames: (jobId, mapping) => call(CHANNELS.JOB_NAMES_APPLY, jobId, mapping),
  saveTextFile: (filePath, text) => call(CHANNELS.FILE_SAVE_TEXT, filePath, text),
  openTranscriptFile: () => call(CHANNELS.FILE_OPEN_TEXT),
  saveBinaryFile: (filePath, base64) =>
    call(CHANNELS.FILE_SAVE_BINARY, filePath, base64),

  // In-app recording (v0.8.0)
  recStart: (meta) => call(CHANNELS.REC_START, meta),
  recAppend: (recId, seq, chunk, elapsedMs) =>
    call(CHANNELS.REC_APPEND, recId, seq, chunk, elapsedMs),
  recStop: (recId, info) => call(CHANNELS.REC_STOP, recId, info),
  recDiscard: (recId) => call(CHANNELS.REC_DISCARD, recId),
  recListOrphans: () => call(CHANNELS.REC_ORPHANS),
  recResolveOrphan: (recId, action) => call(CHANNELS.REC_ORPHAN_RESOLVE, recId, action),
  recStat: (filePath) => call(CHANNELS.REC_STAT, filePath),
  recOpenFolder: () => call(CHANNELS.REC_OPEN_FOLDER),
  onRecEvent: (cb) => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on(CHANNELS.REC_EVENT, listener);
    return () => ipcRenderer.removeListener(CHANNELS.REC_EVENT, listener);
  },

  // Live mid-meeting transcription (v0.9.0)
  liveSupportGet: () => call(CHANNELS.LIVE_SUPPORT_GET),
  liveModelDownload: (name) => call(CHANNELS.LIVE_MODEL_DOWNLOAD, name),
  liveModelDelete: (name) => call(CHANNELS.LIVE_MODEL_DELETE, name),
  liveStart: (opts) => call(CHANNELS.LIVE_START, opts),
  livePcm: (chunk, rms) => call(CHANNELS.LIVE_PCM, chunk, rms),
  liveStop: () => call(CHANNELS.LIVE_STOP),
  onLiveEvent: (cb) => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on(CHANNELS.LIVE_EVENT, listener);
    return () => ipcRenderer.removeListener(CHANNELS.LIVE_EVENT, listener);
  },
  onLiveModelEvent: (cb) => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on(CHANNELS.LIVE_MODEL_EVENT, listener);
    return () => ipcRenderer.removeListener(CHANNELS.LIVE_MODEL_EVENT, listener);
  },

  // Meeting progress map (v0.22.0). getMap() is the PULL half: the map window
  // opens mid-meeting, so it asks for the current map on load rather than
  // sitting blank until the next push.
  mapOpen: () => call(CHANNELS.MAP_OPEN),
  mapClose: () => call(CHANNELS.MAP_CLOSE),
  mapPin: (pinned) => call(CHANNELS.MAP_PIN, pinned),
  mapRoom: (on) => call(CHANNELS.MAP_ROOM, Boolean(on)),
  mapScreen: (opts) => call(CHANNELS.MAP_SCREEN, {
    displayId: opts && Number.isFinite(opts.displayId) ? opts.displayId : undefined,
    fullscreen: opts && typeof opts.fullscreen === 'boolean' ? opts.fullscreen : undefined,
  }),
  mapScreenState: () => call(CHANNELS.MAP_SCREEN_GET),
  mapEdit: (edit) => call(CHANNELS.MAP_EDIT, edit),
  // method: 'GET' to read, 'PUT' to replace the list, 'POST' to add to it.
  mapTerms: (method, terms) => call(CHANNELS.MAP_TERMS, method, terms),
  onMapScreen: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on(CHANNELS.MAP_SCREEN_STATE, listener);
    return () => ipcRenderer.removeListener(CHANNELS.MAP_SCREEN_STATE, listener);
  },
  getMap: () => call(CHANNELS.MAP_GET),
  mapNotice: (reason) => call(CHANNELS.MAP_NOTICE, reason),
  mapCapture: () => call(CHANNELS.MAP_CAPTURE),
  mapNowWanted: (on) => call(CHANNELS.MAP_NOW_WANTED, Boolean(on)),
  driveState: () => call(CHANNELS.DRIVE_STATE),
  driveLoadClient: () => call(CHANNELS.DRIVE_LOAD_CLIENT),
  driveConnect: () => call(CHANNELS.DRIVE_CONNECT),
  driveDisconnect: () => call(CHANNELS.DRIVE_DISCONNECT),
  onMapState: (cb) => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on(CHANNELS.MAP_STATE, listener);
    return () => ipcRenderer.removeListener(CHANNELS.MAP_STATE, listener);
  },

  // Usability batch (v0.10.0)
  getPreflight: () => call(CHANNELS.PREFLIGHT_GET),
  miniOpen: () => call(CHANNELS.MINI_OPEN),
  // Opens the home server's dashboard over Tailscale (v0.21.0).
  openServerAdmin: () => call(CHANNELS.ADMIN_OPEN),
  miniCmd: (cmd) => call(CHANNELS.MINI_CMD, cmd),
  miniStatus: (payload) => call(CHANNELS.MINI_STATUS, payload),
  onMiniCmd: (cb) => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on(CHANNELS.MINI_CMD, listener);
    return () => ipcRenderer.removeListener(CHANNELS.MINI_CMD, listener);
  },
  onMiniState: (cb) => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on(CHANNELS.MINI_STATE, listener);
    return () => ipcRenderer.removeListener(CHANNELS.MINI_STATE, listener);
  },

  // Server-mode window pages (boot page + Dashboard tab in the one window)
  getSidecarState: () => call(CHANNELS.SIDECAR_STATE_GET),
  retrySidecar: () => call(CHANNELS.SIDECAR_RETRY),
  openServerLog: () => call(CHANNELS.SIDECAR_OPEN_LOG),
  onSidecarState: (cb) => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on(CHANNELS.SIDECAR_STATE, listener);
    return () => ipcRenderer.removeListener(CHANNELS.SIDECAR_STATE, listener);
  },

  // A recording sent through Drive moved on (main's follower saw it), and a
  // notification about one was clicked. Each returns an unsubscribe fn.
  onJobFollowed: (cb) => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on(CHANNELS.JOB_FOLLOWED, listener);
    return () => ipcRenderer.removeListener(CHANNELS.JOB_FOLLOWED, listener);
  },
  onJobOpen: (cb) => {
    const listener = (_event, jobId) => cb(jobId);
    ipcRenderer.on(CHANNELS.JOB_OPEN, listener);
    return () => ipcRenderer.removeListener(CHANNELS.JOB_OPEN, listener);
  },

  // Subscribe to main->renderer progress events; returns an unsubscribe fn.
  onJobProgress: (cb) => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on(CHANNELS.JOB_PROGRESS, listener);
    return () => ipcRenderer.removeListener(CHANNELS.JOB_PROGRESS, listener);
  },

  // Subscribe to main->renderer server events (SSE relays + reachability
  // status changes); returns an unsubscribe fn.
  onServerEvent: (cb) => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on(CHANNELS.SERVER_EVENT, listener);
    return () => ipcRenderer.removeListener(CHANNELS.SERVER_EVENT, listener);
  },

  // Subscribe to app-update state changes; returns an unsubscribe fn.
  onAppUpdate: (cb) => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on(CHANNELS.APP_UPDATE, listener);
    return () => ipcRenderer.removeListener(CHANNELS.APP_UPDATE, listener);
  },
});
