'use strict';

// HTTP client for the home AI server (see docs: GET /health, POST /jobs,
// GET /jobs/{id}, POST /jobs/{id}/pdf). Uses the global fetch available in
// Electron's main process (Node >= 18).

const fs = require('node:fs');
const fsp = require('fs/promises');
const path = require('path');
const config = require('./config');

const BODY_SNIPPET_LIMIT = 300;

function requireServerConfig() {
  const cfg = config.get();
  if (!cfg.serverUrl) {
    throw new Error(
      `HOME_SERVER_URL is not set — create ${cfg.configPath} from config/laptop.env.example.`
    );
  }
  if (!cfg.bearerToken) {
    throw new Error(
      `BEARER_TOKEN is not set — add it to ${cfg.configPath} (must match the home server).`
    );
  }
  return {
    base: cfg.serverUrl,
    headers: { Authorization: `Bearer ${cfg.bearerToken}` },
  };
}

// fetch() rejects with an unhelpful "fetch failed" TypeError on network
// errors; rethrow with the underlying cause and a hint the operator can act on.
async function doFetch(url, options, what) {
  try {
    return await fetch(url, options);
  } catch (err) {
    if (err && err.name === 'TimeoutError') {
      throw new Error(`The home server did not respond in time while ${what}.`);
    }
    const cause = err && err.cause && err.cause.message ? ` (${err.cause.message})` : '';
    throw new Error(
      `Could not reach the home server while ${what}${cause}. ` +
        'Check HOME_SERVER_URL and that the server (and Tailscale) is up.'
    );
  }
}

// What to DO about a 401. The server says "invalid or missing" for every
// rejection, so on its own the message sends people looking for a missing
// token when the usual cause is a stale one.
function tokenHint() {
  if (process.env.BEARER_TOKEN && config.get().mode !== 'server') {
    return (
      '. A BEARER_TOKEN environment variable is set on this PC and overrides ' +
      'Settings — remove it (Windows: Edit environment variables) and restart the app.'
    );
  }
  return (
    ". This app's token does not match the home server's: copy the connection " +
    "code from the home server's dashboard (Overview tab), paste it in Settings, and Save."
  );
}

async function throwHttpError(res, what) {
  let body = '';
  try {
    body = await res.text();
  } catch {
    // body unreadable — the status alone will have to do
  }
  if (body.length > BODY_SNIPPET_LIMIT) body = `${body.slice(0, BODY_SNIPPET_LIMIT)}…`;
  const detail = body ? ` — ${body}` : '';
  const err = new Error(
    `Home server returned ${res.status} while ${what}${detail}${res.status === 401 ? tokenHint() : ''}`
  );
  // Callers that must ACT on the status (the live loop treats 409 "GPU busy"
  // and 503 "switched off" as normal, not as failures to back off from) get it
  // as a number instead of having to pattern-match the message.
  err.status = res.status;
  try {
    err.detail = String(JSON.parse(body).detail || '');
  } catch {
    err.detail = ''; // not a FastAPI error envelope — the message carries it
  }
  throw err;
}

/**
 * Wrap a file as a Blob for multipart upload WITHOUT reading it into RAM.
 * fs.openAsBlob (Node >= 20, present in Electron 37) returns a file-backed
 * Blob that undici streams from disk. The buffer fallback exists only for
 * exotic runtimes and is loudly warned about — meeting WAVs run ~600MB.
 */
async function fileToBlob(filePath) {
  if (typeof fs.openAsBlob === 'function') {
    return fs.openAsBlob(filePath);
  }
  console.warn(
    '[homeClient] fs.openAsBlob is unavailable — falling back to reading the ' +
      'whole file into memory. Large uploads may exhaust RAM.'
  );
  const buffer = await fsp.readFile(filePath);
  return new Blob([buffer]);
}

/**
 * POST /jobs — multipart: "meeting" = JSON string, "file" = the audio.
 * Returns the new job id. No timeout: a ~600MB WAV over a relay can be slow.
 */
async function uploadMeeting(meeting, wavFilePath) {
  const { base, headers } = requireServerConfig();
  const form = new FormData();
  form.set('meeting', JSON.stringify(meeting));
  form.set('file', await fileToBlob(wavFilePath), path.basename(wavFilePath));

  const res = await doFetch(
    `${base}/jobs`,
    { method: 'POST', headers, body: form },
    'uploading the recording'
  );
  if (!res.ok) await throwHttpError(res, 'uploading the recording'); // expect 202
  const body = await res.json();
  if (!body || typeof body.id !== 'string') {
    throw new Error('Home server accepted the upload but returned no job id.');
  }
  return body.id;
}

/** GET /jobs/{id} — returns the full job record. */
async function getJob(jobId) {
  const { base, headers } = requireServerConfig();
  const res = await doFetch(
    `${base}/jobs/${encodeURIComponent(jobId)}`,
    { headers, signal: AbortSignal.timeout(30000) },
    'checking job status'
  );
  if (!res.ok) await throwHttpError(res, 'checking job status');
  return res.json();
}

/**
 * POST /jobs/{id}/pdf — multipart file field "file" = the rendered PDF.
 * The server stores it, then emails it via SMTP; returns {ok, emailed, error}.
 */
async function postPdf(jobId, pdfPath) {
  const { base, headers } = requireServerConfig();
  const form = new FormData();
  form.set('file', await fileToBlob(pdfPath), path.basename(pdfPath));

  const res = await doFetch(
    `${base}/jobs/${encodeURIComponent(jobId)}/pdf`,
    { method: 'POST', headers, body: form },
    'sending the PDF for emailing'
  );
  if (!res.ok) await throwHttpError(res, 'sending the PDF for emailing');
  return res.json();
}

/** GET /health — unauthenticated reachability probe (5s timeout). */
async function health() {
  const cfg = config.get();
  if (!cfg.serverUrl) throw new Error('HOME_SERVER_URL is not set.');
  const res = await doFetch(
    `${cfg.serverUrl}/health`,
    { signal: AbortSignal.timeout(5000) },
    'checking server health'
  );
  if (!res.ok) await throwHttpError(res, 'checking server health');
  return res.json();
}

/** GET /jobs — trimmed list of recent jobs (newest first). */
async function listJobs(limit = 50) {
  const { base, headers } = requireServerConfig();
  const res = await doFetch(
    `${base}/jobs?limit=${encodeURIComponent(limit)}`,
    { headers, signal: AbortSignal.timeout(15000) },
    'listing jobs'
  );
  if (!res.ok) await throwHttpError(res, 'listing jobs');
  return res.json();
}

/** GET /jobs/{id}/prompt — the external-AI prompt harness for a job's
 *  transcript (plain text, composed by the server as the single source of
 *  truth so the format never drifts from what the local model gets). */
async function getJobPrompt(jobId) {
  const { base, headers } = requireServerConfig();
  const res = await doFetch(
    `${base}/jobs/${encodeURIComponent(jobId)}/prompt`,
    { headers, signal: AbortSignal.timeout(30000) },
    'fetching the AI prompt'
  );
  if (!res.ok) await throwHttpError(res, 'fetching the AI prompt');
  return res.text();
}

/** POST /jobs/{id}/summarize — re-run ONLY the AI stages (summary + Q&A)
 *  on the job's stored transcript. */
async function retrySummary(jobId) {
  const { base, headers } = requireServerConfig();
  const res = await doFetch(
    `${base}/jobs/${encodeURIComponent(jobId)}/summarize`,
    { method: 'POST', headers, signal: AbortSignal.timeout(15000) },
    'retrying the AI summary'
  );
  if (!res.ok) await throwHttpError(res, 'retrying the AI summary');
  return res.json();
}

/** GET /jobs/{id}/email — the exact Subject/recipients/body the server
 *  would send, for manual copy-paste emailing when SMTP is down. */
async function getEmailPreview(jobId) {
  const { base, headers } = requireServerConfig();
  const res = await doFetch(
    `${base}/jobs/${encodeURIComponent(jobId)}/email`,
    { headers, signal: AbortSignal.timeout(15000) },
    'fetching the email text'
  );
  if (!res.ok) await throwHttpError(res, 'fetching the email text');
  return res.json();
}

/** GET /jobs/{id}/names — candidate person names in the transcript. */
async function getJobNames(jobId) {
  const { base, headers } = requireServerConfig();
  const res = await doFetch(
    `${base}/jobs/${encodeURIComponent(jobId)}/names`,
    { headers, signal: AbortSignal.timeout(15000) },
    'scanning the transcript for names'
  );
  if (!res.ok) await throwHttpError(res, 'scanning the transcript for names');
  return res.json();
}

/** POST /jobs/{id}/names — rewrite the STORED transcript with a
 *  {wrong: corrected} name mapping so the AI reads the fixed names. */
async function applyJobNames(jobId, mapping) {
  const { base, headers } = requireServerConfig();
  const res = await doFetch(
    `${base}/jobs/${encodeURIComponent(jobId)}/names`,
    {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mapping }),
      signal: AbortSignal.timeout(20000),
    },
    'applying the name corrections'
  );
  if (!res.ok) await throwHttpError(res, 'applying the name corrections');
  return res.json();
}

/** POST /live/questions — mid-meeting Q&A flagging over a live-transcript
 *  window. Callers treat any failure as a silent skip (live is advisory). */
/**
 * Ask the server to draft answers for questions the operator captured but left
 * blank. Each question carries WHEN it was captured, so the server can read the
 * transcript around that moment instead of the whole thing.
 * @param {string} jobId
 * @param {{questions: Array<{id, question, atMs}>, attendees: string[]}} payload
 */
async function draftAnswers(jobId, payload) {
  const { serverUrl, token } = requireServerConfig();
  const res = await doFetch(
    `${serverUrl}/jobs/${encodeURIComponent(jobId)}/answers`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    'draft answers'
  );
  if (!res.ok) await throwHttpError(res, 'draft answers');
  return res.json();
}

/** GET /live/config — how this server wants the mid-meeting loop driven. */
async function getLiveConfig() {
  const { base, headers } = requireServerConfig();
  const res = await doFetch(
    `${base}/live/config`,
    { headers, signal: AbortSignal.timeout(15000) },
    'reading the live-suggestion settings'
  );
  if (!res.ok) await throwHttpError(res, 'reading the live-suggestion settings');
  return res.json();
}

/** POST /live/warmup — load the live model before the meeting's first ask. */
async function postLiveWarmup(timeoutMs) {
  const { base, headers } = requireServerConfig();
  const res = await doFetch(
    `${base}/live/warmup`,
    { method: 'POST', headers, signal: AbortSignal.timeout(timeoutMs || 120000) },
    'warming up the live AI model'
  );
  if (!res.ok) await throwHttpError(res, 'warming up the live AI model');
  return res.json();
}

/**
 * POST /live/questions — one mid-meeting ask: recent transcript in, candidate
 * Q&A pairs out.
 *
 * The timeout is passed IN (from GET /live/config) and is deliberately longer
 * than the server's own budget. A client that gives up first turns a slow but
 * working server into a permanent failure: every tick records an error, the
 * loop backs off, and the operator sees nothing for the whole meeting.
 */
async function postLiveQuestions(payload, timeoutMs) {
  const { base, headers } = requireServerConfig();
  const res = await doFetch(
    `${base}/live/questions`,
    {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs || 110000),
    },
    'asking for live suggestions'
  );
  if (!res.ok) await throwHttpError(res, 'asking for live suggestions');
  return res.json();
}

/**
 * POST /live/map — one rebuild of the meeting map: the map as it stands plus
 * everything said since (with [mm] minute markers) in, the whole map out.
 *
 * Same timeout rule as postLiveQuestions: the budget is passed in from
 * GET /live/config and is deliberately longer than the server's own — which,
 * for a rebuild, is longer than a questions ask's.
 */
async function postLiveMap(payload, timeoutMs) {
  const { base, headers } = requireServerConfig();
  const res = await doFetch(
    `${base}/live/map`,
    {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs || 110000),
    },
    'asking for the meeting map'
  );
  if (!res.ok) await throwHttpError(res, 'asking for the meeting map');
  return res.json();
}

/**
 * POST /live/now — the map's one-line Now strip: the last couple of minutes
 * and the map's subjects in, { subject, title, gist } out.
 */
async function postLiveNow(payload, timeoutMs) {
  const { base, headers } = requireServerConfig();
  const res = await doFetch(
    `${base}/live/now`,
    {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs || 110000),
    },
    'asking what the meeting is discussing now'
  );
  if (!res.ok) await throwHttpError(res, 'asking what the meeting is discussing now');
  return res.json();
}

/** GET /logs/tail — the last N server log lines. */
async function getLogTail(lines = 200) {
  const { base, headers } = requireServerConfig();
  const res = await doFetch(
    `${base}/logs/tail?lines=${encodeURIComponent(lines)}`,
    { headers, signal: AbortSignal.timeout(15000) },
    'fetching the server log'
  );
  if (!res.ok) await throwHttpError(res, 'fetching the server log');
  return res.json();
}

module.exports = { uploadMeeting, getJob, postPdf, health, listJobs, getLogTail, getJobPrompt, retrySummary, getEmailPreview, getJobNames, applyJobNames, postLiveQuestions, postLiveMap, postLiveNow, getLiveConfig, postLiveWarmup, draftAnswers };
