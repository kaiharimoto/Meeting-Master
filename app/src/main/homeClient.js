'use strict';

// HTTP client for the home AI server (see docs: GET /health, POST /jobs,
// GET /jobs/{id}, POST /jobs/{id}/pdf). Uses the global fetch available in
// Electron's main process (Node >= 18).
//
// Every call goes through call(), which sends it one of two ways
// (transport.js): directly over Tailscale, or through the Google Drive relay
// when the laptop is on a network that cannot reach the home PC. Callers see
// the same thing either way — a Response, the same status codes, the same
// errors — because the relay runs the very same route on the server.

const fs = require('node:fs');
const fsp = require('fs/promises');
const path = require('path');
const config = require('./config');
const transport = require('./transport');
const link = require('./drive/link');
const { isDriveId, ridOf, PREFIX: DRIVE_PREFIX } = require('./drive/jobs');
const { AFTER_DEADLINE_MS } = require('./drive/relay');

const BODY_SNIPPET_LIMIT = 300;

// Through Drive, an answer waits for the home server's next look at the
// folder (every 30 s when idle, every 5 s for a quarter of an hour after a
// request) on top of the call itself. Every timeout gets this on top, and none
// is shorter than the floor.
const DRIVE_SLACK_MS = 75 * 1000;
const DRIVE_FLOOR_MS = 90 * 1000;
// Calls with no timeout of their own (sending the PDF) still need one through
// Drive: the relay has to stop looking for an answer at some point.
const DRIVE_UNTIMED_MS = 15 * 60 * 1000;
// A recording left in Drive waits for the home PC however long it sleeps.
const DRIVE_UPLOAD_DEADLINE_MS = 7 * 24 * 60 * 60 * 1000;
// After the deadline, how long the laptop still waits before taking the
// recording back: the home PC may be mid-claim, and clocks differ.
const DRIVE_LATE_SLACK_MS = 60 * 60 * 1000;
// The app checks a job every three seconds; through Drive each check is
// several Google calls, and nothing changes that fast. Within this window a
// check returns the last answer.
const DRIVE_JOB_CHECK_MS = 15 * 1000;
// The home server writes its heartbeat every minute.
const HEARTBEAT_STALE_MS = 5 * 60 * 1000;

function requireToken() {
  const cfg = config.get();
  if (!cfg.bearerToken) {
    throw new Error(
      `BEARER_TOKEN is not set — add it to ${cfg.configPath} (must match the home server).`
    );
  }
  return cfg.bearerToken;
}

function requireServerConfig() {
  const cfg = config.get();
  if (!cfg.serverUrl) {
    throw new Error(
      `HOME_SERVER_URL is not set — create ${cfg.configPath} from config/laptop.env.example.`
    );
  }
  const token = requireToken();
  return {
    base: cfg.serverUrl,
    headers: { Authorization: `Bearer ${token}` },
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
    transport.directFailed();
    const cause = err && err.cause && err.cause.message ? ` (${err.cause.message})` : '';
    throw new Error(
      `Could not reach the home server while ${what}${cause}. ` +
        'Check HOME_SERVER_URL and that the server (and Tailscale) is up.'
    );
  }
}

function driveTimeout(timeoutMs) {
  return Math.max(DRIVE_FLOOR_MS, (timeoutMs || DRIVE_UNTIMED_MS - DRIVE_SLACK_MS) + DRIVE_SLACK_MS);
}

/** The longest an ask given `timeoutMs` can take, whichever way it goes:
 *  through Drive it gets the slack on top, and then the relay's own clean-up
 *  once its deadline has passed (taking an uncollected request back, a last
 *  look for an answer), which it holds to AFTER_DEADLINE_MS. For the live
 *  loops' GPU lock, which must not forget an abandoned ask before it could
 *  have come back. */
function askLimitMs(timeoutMs) {
  return Math.max(timeoutMs, driveTimeout(timeoutMs) + AFTER_DEADLINE_MS) + 5000;
}

function requireRelay() {
  const relay = transport.relay();
  if (!relay) {
    throw new Error('This laptop is not connected to Google Drive — connect it in Settings.');
  }
  return relay;
}

/**
 * One request to the home server, whichever way it goes.
 * @param {string} what   for error messages: "while <what>"
 * @param {string} route  path and nothing else, e.g. '/jobs/abc/pdf'
 * @param {object} [opts]
 * @param {string} [opts.method]
 * @param {object} [opts.query]
 * @param {*} [opts.json]            a JSON body
 * @param {object} [opts.form]       plain multipart fields
 * @param {object} [opts.files]      {field: filePath} multipart file fields
 * @param {number} [opts.timeoutMs]  none means wait as long as it takes (direct)
 * @returns {Promise<Response>}
 */
async function call(what, route, { method = 'GET', query, json, form, files, timeoutMs } = {}) {
  const token = requireToken();
  const via = await transport.route();
  if (via === 'drive') {
    const relay = requireRelay();
    const attached = {};
    for (const [field, filePath] of Object.entries(files || {})) {
      attached[field] = { path: filePath, name: path.basename(filePath) };
    }
    try {
      return await relay.send(
        { method, path: route, query, auth: `Bearer ${token}`, json, form, files: attached },
        { timeoutMs: driveTimeout(timeoutMs) }
      );
    } catch (err) {
      // The words are for people; the original and the relay's own verdict
      // ride along, so a caller can name the cause (the meeting map's
      // "it may be asleep or off") without parsing the sentence.
      const wrapped = err && err.name === 'TimeoutError'
        ? new Error(`${err.message} (while ${what}, through Google Drive)`)
        : new Error(`Google Drive relay failed while ${what}: ${err.message}`);
      wrapped.cause = err;
      wrapped.via = 'drive';
      if (err && err.relay) wrapped.relay = err.relay;
      throw wrapped;
    }
  }

  const { base, headers } = requireServerConfig();
  const qs = query && Object.keys(query).length ? `?${new URLSearchParams(query)}` : '';
  const init = { method, headers: { ...headers } };
  if (json !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(json);
  } else if (files || form) {
    const body = new FormData();
    for (const [k, v] of Object.entries(form || {})) body.set(k, v);
    for (const [field, filePath] of Object.entries(files || {})) {
      body.set(field, await fileToBlob(filePath), path.basename(filePath));
    }
    init.body = body;
  }
  if (timeoutMs) init.signal = AbortSignal.timeout(timeoutMs);
  return doFetch(`${base}${route}${qs}`, init, what);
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
  // Through Google Drive, an answer the RELAY wrote rather than the route: a
  // 400 from it is "this laptop speaks another version", not a bad request.
  err.fromRelay = Boolean(res.headers && res.headers.get && res.headers.get('x-notation-relay'));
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
 * The server's job id for an id the app holds. A recording sent through
 * Drive is known as "drive:<rid>" until the home PC has collected it; after
 * that, the real id. Actions on a job the home PC has not collected yet say so.
 */
async function serverJobId(jobId, what) {
  if (!isDriveId(jobId)) return jobId;
  const real = link.getJobs().jobId(ridOf(jobId));
  if (real) return real;
  throw new Error(
    `The home PC has not collected this recording from Google Drive yet, so it cannot be ${what} until it has.`
  );
}

/**
 * POST /jobs — multipart: "meeting" = JSON string, "file" = the audio.
 * Returns the new job id. No timeout: a ~600MB WAV over a relay can be slow.
 *
 * Through Google Drive it returns at once with a stand-in id
 * ("drive:<rid>", drive/jobs.js) once the recording is in Drive; the home PC
 * collects it whenever it next looks, and getJob() follows it from there.
 * And it runs the AI without waiting: nobody may be at the laptop to click
 * Start AI after checking the names, and the owner asked for the notes to be
 * ready when they next open the app. The names can still be fixed then, and
 * Start AI run again.
 */
async function uploadMeeting(meeting, wavFilePath, { onProgress } = {}) {
  const token = requireToken();
  if ((await transport.route()) === 'drive') {
    const relay = requireRelay();
    const unattended = {
      ...meeting,
      options: { ...((meeting && meeting.options) || {}), skipAi: false },
    };
    let rid;
    try {
      rid = await relay.submit(
        {
          method: 'POST',
          path: '/jobs',
          auth: `Bearer ${token}`,
          form: { meeting: JSON.stringify(unattended) },
          files: { file: { path: wavFilePath, name: path.basename(wavFilePath), type: 'audio/wav' } },
          deadline: Date.now() + DRIVE_UPLOAD_DEADLINE_MS,
        },
        { onProgress }
      );
    } catch (err) {
      throw new Error(`Could not put the recording in Google Drive: ${err.message}`);
    }
    const title = meeting && meeting.details && typeof meeting.details.title === 'string' ? meeting.details.title.trim() : '';
    // The request is live: the home PC WILL run it. A record that cannot be
    // saved here must not turn that into "the upload failed", which invited
    // Upload again and made the notes twice. The meeting follows the job by
    // its id alone; the record is kept in memory (drive/jobs.js), so it is
    // still followed in the background this session, and written out with
    // the next save that works. Past a restart, the week deadline dates it
    // by its rid.
    try {
      return link.getJobs().sent(rid, title);
    } catch (err) {
      console.warn(`[drive] could not save the record of ${rid}: ${err.message}`);
      return `${DRIVE_PREFIX}${rid}`;
    }
  }

  const res = await call('uploading the recording', '/jobs', {
    method: 'POST',
    form: { meeting: JSON.stringify(meeting) },
    files: { file: wavFilePath },
  });
  if (!res.ok) await throwHttpError(res, 'uploading the recording'); // expect 202
  const body = await res.json();
  if (!body || typeof body.id !== 'string') {
    throw new Error('Home server accepted the upload but returned no job id.');
  }
  return body.id;
}

const recentChecks = new Map(); // jobId -> { at, promise }

/** GET /jobs/{id} — returns the full job record. */
async function getJob(jobId) {
  if ((await transport.route()) !== 'drive' && !isDriveId(jobId)) return fetchJob(jobId);
  // Through Drive each check is several Google calls: answer repeats within
  // a few seconds from the last one.
  const last = recentChecks.get(jobId);
  if (last && Date.now() - last.at < DRIVE_JOB_CHECK_MS) return last.promise;
  const promise = isDriveId(jobId) ? followDriveJob(jobId) : fetchJob(jobId);
  recentChecks.set(jobId, { at: Date.now(), promise });
  promise.catch(() => recentChecks.delete(jobId));
  return promise;
}

async function fetchJob(jobId) {
  const res = await call('checking job status', `/jobs/${encodeURIComponent(jobId)}`, {
    timeoutMs: 30000,
  });
  if (!res.ok) await throwHttpError(res, 'checking job status');
  return res.json();
}

// A request that has left the folder with no answer beside it was answered,
// and the answer then went missing (swept after 30 days, deleted by hand).
// Google's listings can lag a moment behind a change, so that is only
// believed when it is still true this long after it was first seen.
const LOST_AFTER_MS = 2 * 60 * 1000;
const lostSince = new Map(); // rid -> when the request was first seen gone

async function followDriveJob(jobId) {
  const rid = ridOf(jobId);
  const jobs = link.getJobs();
  const real = jobs.jobId(rid);
  if (real) return { ...(await fetchJob(real)), id: jobId };
  const refused = jobs.failure(rid);
  if (refused) return { id: jobId, state: 'failed', error: refused, handover: true };
  const relay = requireRelay();
  let got;
  let state = null;
  try {
    got = await relay.peek(rid);
    if (!got) {
      state = await relay.requestState(rid);
      // Answered between the two looks: the server writes the answer first
      // and deletes the request after, so look once more before believing it.
      if (state === 'gone') got = await relay.peek(rid);
    }
  } catch (err) {
    throw new Error(`Could not check Google Drive for the home PC's answer: ${err.message}`);
  }
  if (!got) {
    if (state === 'gone') {
      const since = lostSince.get(rid) || Date.now();
      lostSince.set(rid, since);
      if (Date.now() - since >= LOST_AFTER_MS) {
        lostSince.delete(rid);
        const error =
          "The home PC collected the recording, but its answer did not come back through Google Drive, " +
          'so this meeting cannot follow it. The notes are probably being written on the home PC anyway ' +
          '(its dashboard lists them under Jobs). To have them here, upload the recording again.';
        jobs.failed(rid, error);
        return { id: jobId, state: 'failed', error, handover: true, lost: true };
      }
    } else {
      lostSince.delete(rid);
    }
    // Past the upload's deadline the home PC would refuse it (410), and if it
    // never comes back nobody says so at all: the meeting said "waiting" for
    // good. Take it back out of Drive and say so — unless the home PC has
    // just claimed it, which withdraw() will not undo.
    const sent = jobs.sentAt(rid);
    if (state !== 'claimed' && state !== 'gone' && sent && Date.now() - sent > DRIVE_UPLOAD_DEADLINE_MS + DRIVE_LATE_SLACK_MS) {
      const withdrawn = await relay.withdraw(rid).catch(() => false);
      if (withdrawn) {
        const error =
          'The home PC did not collect the recording within a week, so it was taken back out of Google Drive. ' +
          'Upload it again once the home PC is on.';
        jobs.failed(rid, error);
        return { id: jobId, state: 'failed', error, handover: true };
      }
    }
    return {
      id: jobId,
      state: 'drive_waiting',
      relayNote: state === 'claimed' || state === 'gone'
        ? await takenNote(relay)
        : await waitingNote(relay),
    };
  }
  lostSince.delete(rid);
  const res = got.response;
  if (!res.ok) {
    // A terminal answer (too late, a restart mid-way, a wrong token): the job
    // fails, and stays failed. Kept before the answer is deleted from Drive.
    const error = await refusalMessage(res);
    jobs.failed(rid, error);
    await got.discard().catch(() => {});
    return { id: jobId, state: 'failed', error, handover: true };
  }
  const body = await res.json().catch(() => null);
  if (!body || typeof body.id !== 'string') {
    throw new Error('The home PC took the recording from Google Drive but returned no job id.');
  }
  // The job id is on disk before the answer leaves Drive: if the app stops
  // between the two, the next look reads the same answer again.
  jobs.resolved(rid, body.id);
  await got.discard().catch(() => {});
  return { id: jobId, state: 'queued' };
}

/** Why the home PC did not take a recording, in words the owner can act on.
 *  Every one ends in what to do, and the app offers "Upload again". */
async function refusalMessage(res) {
  let detail = '';
  try {
    const body = await res.clone().json();
    detail = typeof body.detail === 'string' ? body.detail : '';
  } catch {
    detail = (await res.text().catch(() => '')).slice(0, 200);
  }
  const relayAnswered = Boolean(res.headers.get('x-notation-relay'));
  const again = 'Upload the recording again.';
  if (res.status === 410) {
    return `The home PC did not get to the recording within a week of it being sent, so it was set aside. ${again}`;
  }
  if (res.status === 401) {
    return 'The home PC did not accept this laptop\'s connection code. Copy the code from the home PC\'s ' +
      'dashboard into Settings → Paste connection code, then upload the recording again.';
  }
  if (res.status === 503 && relayAnswered) {
    return `The home PC restarted while it was taking the recording in. ${again}`;
  }
  if (res.status === 400 && relayAnswered) {
    return `The home PC runs a different version of Notation and could not read the request. Update both computers, then upload the recording again.`;
  }
  if (res.status === 502 && relayAnswered) {
    return `The home PC could not read the recording from Google Drive${detail ? ` (${detail})` : ''}. ${again}`;
  }
  if (res.status >= 500) {
    return `The home PC failed while taking the recording in${detail ? ` (${detail})` : ''}. ${again}`;
  }
  return `The home PC did not take the recording${detail ? `: ${detail.replace(/\.?$/, '.')}` : ` (${res.status}).`} ${again}`;
}

let heartbeatCache = null; // { at, value }

/** "40 min ago", "5 hours ago", "3 days ago" — not "1560 min ago". */
function agoText(ms) {
  const min = Math.max(1, Math.round(ms / 60000));
  if (min < 90) return `${min} min ago`;
  const hours = Math.round(min / 60);
  if (hours < 36) return `${hours} hours ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/** The heartbeat; `{ unread: err }` when Drive could not be looked at, which
 *  is not the same as a home PC that never looked. */
async function lastBeat(relay) {
  if (!heartbeatCache || Date.now() - heartbeatCache.at > 60000) {
    let value;
    try {
      value = await relay.heartbeat();
    } catch (err) {
      return { unread: err }; // not cached: the next check looks again
    }
    heartbeatCache = { at: Date.now(), value };
  }
  return heartbeatCache.value;
}

/** "Tue 3:05 PM" within the week; past it, the date too ("Nov 24, 3:05 PM"),
 *  since a weekday a week back names the wrong day. */
function beatTime(at) {
  const old = Date.now() - at > 6 * 24 * 60 * 60 * 1000;
  return new Date(at).toLocaleString([], old
    ? { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }
    : { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

/** Collected: taking it in, unless the home PC has since gone quiet. Found by
 *  review: a home PC that claimed a recording and then slept or restarted
 *  left the meeting saying "taking it in" for good. */
async function takenNote(relay) {
  const beat = await lastBeat(relay);
  if (beat && beat.at && Date.now() - Number(beat.at) > HEARTBEAT_STALE_MS) {
    return `The home PC collected the recording from Google Drive, but has not checked Drive since ${beatTime(Number(beat.at))} ` +
      '— it may be asleep or off. When it is back, it carries on or says what went wrong.';
  }
  return 'The home PC has collected the recording from Google Drive and is taking it in.';
}

/** "…it last checked Drive 2 min ago." — the difference between waiting and
 *  waiting for nothing. */
async function waitingNote(relay) {
  const beat = await lastBeat(relay);
  const lead = 'The recording is in Google Drive, waiting for the home PC to collect it';
  if (beat && beat.unread) {
    return `${lead}. This laptop could not read when the home PC last checked Drive just now ` +
      `(${beat.unread.message}); the recording waits safely.`;
  }
  if (!beat || !beat.at) {
    return `${lead}. The home PC has never checked Drive: connect Google Drive on its dashboard (Overview) too, ` +
      'with the same client file and Google account as this laptop.';
  }
  const ago = Date.now() - Number(beat.at);
  if (ago > HEARTBEAT_STALE_MS) {
    const when = beatTime(Number(beat.at));
    return `${lead}. It last checked Drive ${when} — it may be asleep or off, or signed out of Drive ` +
      '(the Google Drive relay card on its dashboard says). The recording waits safely.';
  }
  return `${lead} (it checks every half minute).`;
}

/**
 * POST /jobs/{id}/pdf — multipart file field "file" = the rendered PDF.
 * The server stores it, then emails it via SMTP; returns {ok, emailed, error}.
 */
async function postPdf(jobId, pdfPath) {
  const id = await serverJobId(jobId, 'emailed');
  const res = await call('sending the PDF for emailing', `/jobs/${encodeURIComponent(id)}/pdf`, {
    method: 'POST',
    files: { file: pdfPath },
  });
  if (!res.ok) await throwHttpError(res, 'sending the PDF for emailing');
  return res.json();
}

/**
 * GET /health — unauthenticated reachability probe (5s timeout).
 *
 * Through Drive there is nothing to ask in real time, so the answer is the
 * server's heartbeat: reachable means it looked at Drive in the last few
 * minutes. `via` says which way the answer came.
 */
async function health() {
  const cfg = config.get();
  if ((await transport.route()) === 'drive') {
    let beat;
    try {
      beat = await requireRelay().heartbeat();
    } catch (err) {
      if (err && err.name === 'DriveAuthError') throw err;
      throw new Error(`Could not read the home server's heartbeat from Google Drive just now: ${err.message}`);
    }
    if (!beat || !beat.at) {
      throw new Error(
        'The home server has never checked Google Drive — connect Drive on its dashboard (Overview), with the same ' +
          'client file and Google account as this laptop.'
      );
    }
    const ago = Date.now() - Number(beat.at);
    if (ago > HEARTBEAT_STALE_MS) {
      throw new Error(
        `The home server last checked Google Drive ${agoText(ago)} — it may be asleep or off, ` +
          'or signed out of Drive (the Google Drive relay card on its dashboard says).'
      );
    }
    return { ok: true, configured: true, version: beat.version || null, via: 'drive', checkedAt: beat.at };
  }
  if (!cfg.serverUrl) throw new Error('HOME_SERVER_URL is not set.');
  const res = await doFetch(
    `${cfg.serverUrl}/health`,
    { signal: AbortSignal.timeout(5000) },
    'checking server health'
  );
  if (!res.ok) await throwHttpError(res, 'checking server health');
  return { ...(await res.json()), via: 'direct' };
}

/** GET /jobs — trimmed list of recent jobs (newest first). */
async function listJobs(limit = 50) {
  const res = await call('listing jobs', '/jobs', { query: { limit: String(limit) }, timeoutMs: 15000 });
  if (!res.ok) await throwHttpError(res, 'listing jobs');
  return res.json();
}

/** GET /jobs/{id}/prompt — the external-AI prompt harness for a job's
 *  transcript (plain text, composed by the server as the single source of
 *  truth so the format never drifts from what the local model gets). */
async function getJobPrompt(jobId) {
  const id = await serverJobId(jobId, 'turned into an AI prompt');
  const res = await call('fetching the AI prompt', `/jobs/${encodeURIComponent(id)}/prompt`, {
    timeoutMs: 30000,
  });
  if (!res.ok) await throwHttpError(res, 'fetching the AI prompt');
  return res.text();
}

/** POST /jobs/{id}/summarize — re-run ONLY the AI stages (summary + Q&A)
 *  on the job's stored transcript. */
async function retrySummary(jobId) {
  const id = await serverJobId(jobId, 'summarized');
  const res = await call('retrying the AI summary', `/jobs/${encodeURIComponent(id)}/summarize`, {
    method: 'POST',
    timeoutMs: 15000,
  });
  if (!res.ok) await throwHttpError(res, 'retrying the AI summary');
  recentChecks.delete(jobId); // the next check must see the new run, not a cached "ready"
  if (isDriveId(jobId)) {
    // Followed again in the background, whichever meeting is open next.
    try {
      link.getJobs().rerun(ridOf(jobId));
    } catch (err) {
      console.warn(`[drive] could not mark ${jobId} as running again: ${err.message}`);
    }
  }
  return res.json();
}

/** GET /jobs/{id}/email — the exact Subject/recipients/body the server
 *  would send, for manual copy-paste emailing when SMTP is down. */
async function getEmailPreview(jobId) {
  const id = await serverJobId(jobId, 'emailed');
  const res = await call('fetching the email text', `/jobs/${encodeURIComponent(id)}/email`, {
    timeoutMs: 15000,
  });
  if (!res.ok) await throwHttpError(res, 'fetching the email text');
  return res.json();
}

/** GET /jobs/{id}/names — candidate person names in the transcript. */
async function getJobNames(jobId) {
  const id = await serverJobId(jobId, 'checked for names');
  const res = await call('scanning the transcript for names', `/jobs/${encodeURIComponent(id)}/names`, {
    timeoutMs: 15000,
  });
  if (!res.ok) await throwHttpError(res, 'scanning the transcript for names');
  return res.json();
}

/** POST /jobs/{id}/names — rewrite the STORED transcript with a
 *  {wrong: corrected} name mapping so the AI reads the fixed names. */
async function applyJobNames(jobId, mapping) {
  const id = await serverJobId(jobId, 'corrected');
  const res = await call('applying the name corrections', `/jobs/${encodeURIComponent(id)}/names`, {
    method: 'POST',
    json: { mapping },
    timeoutMs: 20000,
  });
  if (!res.ok) await throwHttpError(res, 'applying the name corrections');
  return res.json();
}

/**
 * Ask the server to draft answers for questions the operator captured but left
 * blank. Each question carries WHEN it was captured, so the server can read the
 * transcript around that moment instead of the whole thing.
 * @param {string} jobId
 * @param {{questions: Array<{id, question, atMs}>, attendees: string[]}} payload
 */
async function draftAnswers(jobId, payload) {
  // (Before v0.24.0 this read {serverUrl, token} from requireServerConfig(),
  // which returns neither, so every draft went to "undefined/jobs/…".)
  const id = await serverJobId(jobId, 'used to draft answers');
  const res = await call('draft answers', `/jobs/${encodeURIComponent(id)}/answers`, {
    method: 'POST',
    json: payload,
  });
  if (!res.ok) await throwHttpError(res, 'draft answers');
  return res.json();
}

/**
 * POST /jobs/{id}/overview — the summary paragraph alone, written from the
 * notes as they stand (edits included) for a meeting summarized before the
 * paragraph existed. Nothing on the job changes.
 */
async function writeOverview(jobId, summary) {
  const id = await serverJobId(jobId, 'used to write the summary paragraph');
  const res = await call('writing the summary paragraph', `/jobs/${encodeURIComponent(id)}/overview`, {
    method: 'POST',
    json: { summary: summary && typeof summary === 'object' ? summary : {} },
    // One AI answer over the notes and, when it fits, the transcript.
    timeoutMs: 300000,
  });
  if (!res.ok) await throwHttpError(res, 'writing the summary paragraph');
  return res.json();
}

/** GET /live/config — how this server wants the mid-meeting loop driven. */
async function getLiveConfig() {
  const res = await call('reading the live-suggestion settings', '/live/config', { timeoutMs: 15000 });
  if (!res.ok) await throwHttpError(res, 'reading the live-suggestion settings');
  return res.json();
}

/** POST /live/warmup — load the live model before the meeting's first ask. */
async function postLiveWarmup(timeoutMs) {
  const res = await call('warming up the live AI model', '/live/warmup', {
    method: 'POST',
    timeoutMs: timeoutMs || 120000,
  });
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
  const res = await call('asking for live suggestions', '/live/questions', {
    method: 'POST',
    json: payload,
    timeoutMs: timeoutMs || 110000,
  });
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
  const res = await call('asking for the meeting map', '/live/map', {
    method: 'POST',
    json: payload,
    timeoutMs: timeoutMs || 110000,
  });
  if (!res.ok) await throwHttpError(res, 'asking for the meeting map');
  return res.json();
}

/**
 * POST /live/now — the map's one-line Now strip: the last couple of minutes
 * and the map's subjects in, { subject, title, gist } out.
 */
async function postLiveNow(payload, timeoutMs) {
  const res = await call('asking what the meeting is discussing now', '/live/now', {
    method: 'POST',
    json: payload,
    timeoutMs: timeoutMs || 110000,
  });
  if (!res.ok) await throwHttpError(res, 'asking what the meeting is discussing now');
  return res.json();
}

/** The spellings the room has corrected on the map, kept on the home server
 *  for every later meeting. GET reads, PUT replaces, POST adds. */
async function mapTerms(method = 'GET', terms) {
  const what = method === 'GET' ? 'reading the map spellings' : 'saving the map spellings';
  const res = await call(what, '/live/terms', {
    method,
    json: method === 'GET' ? undefined : { terms: Array.isArray(terms) ? terms : [] },
    timeoutMs: 15000,
  });
  if (!res.ok) await throwHttpError(res, what);
  return res.json();
}

/** GET /logs/tail — the last N server log lines. */
async function getLogTail(lines = 200) {
  const res = await call('fetching the server log', '/logs/tail', {
    query: { lines: String(lines) },
    timeoutMs: 15000,
  });
  if (!res.ok) await throwHttpError(res, 'fetching the server log');
  return res.json();
}

module.exports = { askLimitMs, uploadMeeting, getJob, postPdf, health, listJobs, getLogTail, getJobPrompt, retrySummary, getEmailPreview, getJobNames, applyJobNames, postLiveQuestions, postLiveMap, postLiveNow, mapTerms, getLiveConfig, postLiveWarmup, draftAnswers, writeOverview, __test: { lostSince, LOST_AFTER_MS, DRIVE_UPLOAD_DEADLINE_MS, DRIVE_LATE_SLACK_MS, driveTimeout, DRIVE_SLACK_MS, DRIVE_FLOOR_MS, DRIVE_JOB_CHECK_MS, recentChecks, resetHeartbeat: () => { heartbeatCache = null; } } };
