'use strict';

// Google Drive over plain REST, for the laptop's end of the Drive relay.
//
// The home server has the same few calls in Python (server/app/relay/gdrive.py)
// and the two ends must agree on every name below: the appProperties that mark
// a file's kind, the folder, the scope. test_relay_parity.py (server) runs this
// file under Node against the server's relay and fails if they drift.
//
// No Google client library: list, create, read, delete and a token refresh are
// a page of fetch, and the library would add a dependency tree to the
// installer for no behaviour we need.
//
// DOCUMENTED, NOT OBSERVED. Every request shape here is taken from Google's
// Drive v3 and OAuth 2.0 documentation; nobody has run it against the real
// service from this repository. When the first real run disagrees, change this
// to what was OBSERVED and mark it with the date (CLAUDE.md: the stub lesson).

const fs = require('node:fs');
const crypto = require('node:crypto');

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
const SCOPES = 'openid email https://www.googleapis.com/auth/drive.file';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
// Google's consent screen gives each permission its own box, and a sign-in
// with the Drive box left empty still succeeds: every Drive call then answers
// 403 "Request had insufficient authentication scopes." (OBSERVED 2026-12-07,
// on the owner's home PC; gdrive.py says the same.)
const SCOPE_MISSING =
  'Google signed in, but without permission to use Notation\'s own files in Drive: the box ' +
  '"See, edit, create, and delete only the specific Google Drive files you use with this app" ' +
  'was left unticked. Press Connect Google Drive again and tick that box.';
const scopeMissing = (status, text) =>
  status === 403 && /insufficient authentication scopes|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(text || '');

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const ROOT_NAME = 'Notation';
const KIND = 'notation';

const MULTIPART_MAX = 4 * 1024 * 1024; // above this, a resumable upload
const CHUNK = 8 * 1024 * 1024; // resumable chunks: a multiple of 256 KiB, as required

// A workplace uplink drops now and then, and a meeting is ~600 MB. Google's
// guide for resumable uploads: on a 5xx, a 429 or a broken connection, wait
// (exponentially longer each time), ask the session how much it has, and go
// on from there. A 404 means the session itself has gone (they last a week).
// Counted only while Google gains nothing: a try that moves the upload on
// starts the count again, and one that does not (a status check included)
// adds to it, so a proxy that breaks every piece but lets the status check
// through cannot keep the upload going for ever. A dropped connection gets
// longer — twelve tries is about three and a half minutes of waiting — because
// a workplace uplink that blinks out comes back; an error answer does not.
const UPLOAD_TRIES = 6;
const DROP_TRIES = 12;
const BACKOFF_MAX_MS = 30000;
// One piece may take a while on a slow uplink, but a connection that has
// silently died must not hold the upload for ever: after this, the piece is
// treated as broken off and resumed.
const PIECE_TIMEOUT_MS = 5 * 60 * 1000;
// The Notation folder is looked up again after this long, so a folder someone
// put in the bin is replaced instead of swallowing every file sent into it
// (a file made in a binned folder is binned too, and nobody finds it).
const ROOT_TTL_MS = 5 * 60 * 1000;
// Every other call to Google: how often a passing error (5xx, 429, 408, a
// 403 rate limit, a lost connection) is tried again, with backoff, before it
// counts — Google's handle-errors page asks for this (408 is HTTP's own
// "try again", not on that page). One 503 on the
// small request file after a whole recording had gone up used to end the
// upload and strand the recording in Drive.
const CALL_TRIES = 6;
const MAX_PAGES = 50; // a listing longer than this is not one the relay made
// And how long one may take: a call that never answers held the meeting's
// follower, and the window's polling, for the rest of the session.
const CALL_TIMEOUT_MS = 5 * 60 * 1000;
// A token refresh is a few hundred bytes: a minute is generous.
const TOKEN_TIMEOUT_MS = 60 * 1000;

/** Passing errors: Google's documented ones (5xx, 429, a 403 whose reason is
 *  a rate limit), and 408, which HTTP itself says may be sent again. */
function passing(status, text = '') {
  return status >= 500 || status === 429 || status === 408 ||
    (status === 403 && /rateLimitExceeded|userRateLimitExceeded/i.test(text));
}

class DriveError extends Error {
  /** `reason` is Google's answer, as sent (its JSON names a 403's reason:
   *  a rate limit passes, a refusal does not). */
  constructor(message, status = 0, reason = '') {
    super(message);
    this.name = 'DriveError';
    this.status = status;
    this.reason = reason;
  }
}

/** The sign-in no longer works; only "Connect Google Drive" again fixes it. */
class DriveAuthError extends DriveError {
  constructor(message, status = 0) {
    super(message, status);
    this.name = 'DriveAuthError';
  }
}

/**
 * The JSON Google offers to download for a Desktop OAuth client, as
 * downloaded ({"installed": {...}}) or the inner object. The same file goes
 * on the home server: drive.file only shows an app the files made through
 * its OWN client, so two clients would never see each other's files.
 */
function parseClient(text) {
  let data;
  try {
    data = JSON.parse(String(text || ''));
  } catch (err) {
    throw new Error(`That is not the client file Google gave you (${err.message}).`);
  }
  if (data && typeof data === 'object' && data.web) {
    throw new Error(
      "That is a 'Web application' client. Create a 'Desktop app' client instead — " +
        'it is the type that can sign in on this computer.'
    );
  }
  const inner = data && typeof data === 'object' ? data.installed || data : {};
  const clientId = String(inner.client_id || '').trim();
  const clientSecret = String(inner.client_secret || '').trim();
  if (!clientId.endsWith('.apps.googleusercontent.com') || !clientSecret) {
    throw new Error('The client file has no client_id/client_secret pair in it.');
  }
  return { clientId, clientSecret };
}

function pkcePair() {
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function authUrl(client, redirectUri, state, challenge) {
  const q = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPES,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    // offline + consent: a refresh token every time, including a re-connect
    // after the owner revoked access.
    access_type: 'offline',
    prompt: 'consent',
  });
  return `${AUTH_URL}?${q}`;
}

/** The signed-in address, for display only. Not verified, never used for a
 *  decision: Google just handed it over TLS. */
function emailFromIdToken(idToken) {
  try {
    const payload = String(idToken || '').split('.')[1];
    return String(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')).email || '');
  } catch {
    return '';
  }
}

async function jsonOrEmpty(res) {
  try {
    const body = await res.json();
    return body && typeof body === 'object' ? body : {};
  } catch {
    return {};
  }
}

/** Authorization code -> { refreshToken, email }. */
async function exchangeCode(fetchImpl, client, code, verifier, redirectUri) {
  const res = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }).toString(),
  });
  const body = await jsonOrEmpty(res);
  if (res.status !== 200 || !body.refresh_token) {
    throw new DriveAuthError(
      `Google refused the sign-in: ${body.error_description || body.error || res.status}`,
      res.status
    );
  }
  // The token answer lists what was granted (RFC 6749 5.1); a missing list
  // proves nothing, so only a list without Drive in it is refused.
  const granted = String(body.scope || '').split(/\s+/).filter(Boolean);
  if (granted.length && !granted.includes(DRIVE_SCOPE)) throw new DriveAuthError(SCOPE_MISSING, 403);
  return { refreshToken: body.refresh_token, email: emailFromIdToken(body.id_token) };
}

/** The next byte Google wants, from a 308's Range header ("bytes=0-N").
 *  No Range header: it has nothing yet. */
function received(rangeHeader) {
  const m = /bytes=0-(\d+)/.exec(rangeHeader || '');
  return m ? Number(m[1]) + 1 : 0;
}

function q(value) {
  return `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function propsQuery(props) {
  const parts = Object.entries(props).map(
    ([k, v]) => `appProperties has { key=${q(k)} and value=${q(v)} }`
  );
  parts.push('trashed = false');
  return parts.join(' and ');
}

/**
 * An authorised Drive session.
 * @param {object} opts
 * @param {Function} opts.fetch      fetch-compatible (Electron's net.fetch in
 *   the app, so the work network's proxy settings apply; a fake in tests)
 * @param {{clientId, clientSecret}} opts.client
 * @param {string} opts.refreshToken
 */
class Drive {
  constructor({
    fetch: fetchImpl, client, refreshToken, now = () => Date.now(), chunk = CHUNK,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pieceTimeoutMs = PIECE_TIMEOUT_MS,
    callTimeoutMs = CALL_TIMEOUT_MS,
  }) {
    if (chunk % (256 * 1024) !== 0) throw new Error('Upload pieces must be a multiple of 256 KiB.');
    this.chunk = chunk;
    this.fetch = fetchImpl;
    this.client = client;
    this.refreshToken = refreshToken;
    this.now = now;
    this.sleep = sleep;
    this.pieceTimeoutMs = pieceTimeoutMs;
    this.callTimeoutMs = callTimeoutMs;
    this.access = '';
    this.expires = 0;
    this.rootId = null;
    this.rootAt = 0;
    this.authError = '';
  }

  /**
   * A fresh access token. The refresh is tried again on a passing error and
   * held to a time limit like every other call: it runs inside the call that
   * needed it, so after an hour-long upload ONE 503 at the token endpoint
   * used to fail the request file and take the recording back out, and one
   * that never answered held the follower and the window's checks for good.
   * Asking again is harmless — it only mints another token.
   *
   * `until`: the call's own deadline. The refresh is part of the call, so it
   * is held to it too: found by review, a refresh that hung kept a live ask
   * out for 13 minutes against its three, and the closing map rebuild went
   * out beside it.
   */
  async bearer(until = Infinity) {
    if (this.access && this.now() < this.expires - 60000) return this.access;
    let failures = 0;
    const late = () => new DriveError('Could not refresh the Google sign-in in the time the request had left.');
    for (;;) {
      // As call() does: with no time left, one try that cannot wait.
      const left = Math.max(1, until - this.now());
      const stall = new AbortController();
      const timer = setTimeout(() => stall.abort(), Math.min(this.callTimeoutMs, TOKEN_TIMEOUT_MS, left));
      let res;
      let body;
      try {
        res = await this.fetch(TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: this.client.clientId,
            client_secret: this.client.clientSecret,
            refresh_token: this.refreshToken,
            grant_type: 'refresh_token',
          }).toString(),
          signal: stall.signal,
        });
        body = await jsonOrEmpty(res);
      } catch (err) {
        const why = stall.signal.aborted ? 'no answer in time' : err.message;
        failures += 1;
        if (failures < CALL_TRIES) {
          const pause = Math.min(BACKOFF_MAX_MS, 1000 * 2 ** (failures - 1));
          if (this.now() + pause >= until) throw late();
          await this.sleep(pause);
          continue;
        }
        throw new DriveError(`Could not reach Google to refresh the sign-in (${why}).`);
      } finally {
        clearTimeout(timer);
      }
      if (res.status === 200 && body.access_token) {
        this.access = body.access_token;
        this.expires = this.now() + Number(body.expires_in || 3600) * 1000;
        this.authError = '';
        return this.access;
      }
      if (body.error === 'admin_policy_enforced') {
        // A Workspace admin has restricted this app. Google documents this
        // code for the sign-in page; what a refresh answers then has not been
        // observed, so it is matched by its code alone. No retry helps, and
        // neither does signing in alone.
        this.authError = body.error;
        throw new DriveAuthError(
          `The Google Workspace admin has blocked this app's access to Drive (${String(body.error_description || body.error).replace(/\.+$/, '')}). ` +
            'Ask them to allow it, then Connect Google Drive again in Settings.'
        );
      }
      if (body.error === 'deleted_client') {
        // Google's OAuth error list documents this code: the OAuth client
        // itself is gone (deleted in Google Cloud, or by Google after long
        // disuse). Its wording on a refresh has not been observed, so it is
        // matched by its code alone. Signing in again cannot help: the client
        // file has to be made again.
        this.authError = body.error;
        throw new DriveAuthError(
          "Google says the sign-in client this laptop uses no longer exists. Make a new OAuth client in Google Cloud " +
            '(docs/SETUP_DRIVE.md, step 1.5), load its file in Settings, then Connect Google Drive again.',
          res.status
        );
      }
      if (['invalid_grant', 'unauthorized_client', 'invalid_client'].includes(body.error)) {
        this.authError = body.error;
        // invalid_grant is OAuth's word for a refresh token that was revoked
        // or has expired. Google expires them after SEVEN DAYS while the
        // consent screen is in "Testing" — documented, and the likeliest
        // cause if this recurs weekly.
        throw new DriveAuthError(
          `Google signed this laptop out of Drive (${String(body.error_description || body.error).replace(/\.+$/, '')}). ` +
            'Connect Google Drive again in Settings. If it happens every week, the ' +
            "Google Cloud project's consent screen is still in Testing: set it to In production.",
          res.status
        );
      }
      // A passing error, or a 200 whose body broke on the way: ask again.
      if ((passing(res.status) || res.status === 200) && ++failures < CALL_TRIES) {
        const pause = Math.min(BACKOFF_MAX_MS, 1000 * 2 ** (failures - 1));
        if (this.now() + pause >= until) throw late();
        await this.sleep(pause);
        continue;
      }
      throw new DriveError(`Could not refresh the Google sign-in (${res.status}).`, res.status);
    }
  }

  /**
   * One request to Google, passing errors tried again with backoff.
   *
   * A POST whose answer never came may still have happened, and asking again
   * would make a second file; it is tried again only when Google ANSWERED
   * with a passing error, unless the caller says repeating it is harmless
   * (`repeatable`: an upload session's start, which only opens a session).
   *
   * `within` (ms): the time the caller has left. No call or wait runs past
   * it — a live ask's request file gave up at 300 s against its 185.
   */
  async call(method, url, { headers = {}, body, retryAuth = true, repeatable = method !== 'POST', within, until } = {}) {
    if (until === undefined) until = Number.isFinite(within) ? this.now() + within : Infinity;
    let failures = 0;
    const again = async () => {
      failures += 1;
      if (failures >= CALL_TRIES) return false;
      const pause = Math.min(BACKOFF_MAX_MS, 1000 * 2 ** (failures - 1));
      if (this.now() + pause >= until) return false;
      await this.sleep(pause);
      return true;
    };
    for (;;) {
      const auth = { ...headers, Authorization: `Bearer ${await this.bearer(until)}` };
      const stall = new AbortController();
      const limit = Math.max(1, Math.min(this.callTimeoutMs, until - this.now()));
      const timer = setTimeout(() => stall.abort(), limit);
      let res;
      try {
        res = await this.fetch(url, { method, headers: auth, body, signal: stall.signal });
        // Left running once Google has answered, so a body that stalls while
        // it is read is cut off too — unref'd from here, so a finished call's
        // timer never keeps anything alive.
        if (timer && typeof timer.unref === 'function') timer.unref();
      } catch (err) {
        clearTimeout(timer);
        const why = !stall.signal.aborted
          ? err.message
          : limit < this.callTimeoutMs
            ? 'no answer in the time the request had left'
            : `no answer in ${Math.round(this.callTimeoutMs / 60000)} minutes`;
        if (repeatable && (await again())) continue;
        throw new DriveError(`Google Drive did not answer (${why}).`);
      }
      if (res.status === 401 && retryAuth) {
        clearTimeout(timer);
        this.access = '';
        return this.call(method, url, { headers, body, retryAuth: false, repeatable, until });
      }
      if (res.status >= 400) {
        // Read under the call's timer: an error body that stalls is cut off
        // like any other (found by review: a 503 whose body never finished
        // held the call for good), whether or not the fetch gives up the body
        // when its signal is aborted.
        const cutOff = new Promise((resolve) => {
          if (stall.signal.aborted) resolve('');
          else stall.signal.addEventListener('abort', () => resolve(''), { once: true });
        });
        const text = await Promise.race([res.text().catch(() => ''), cutOff]);
        clearTimeout(timer);
        let message = text.slice(0, 200);
        try {
          const err = JSON.parse(text).error;
          if (err && err.message) message = err.message;
        } catch {
          // not JSON — the snippet will do
        }
        if (scopeMissing(res.status, text)) {
          this.authError = 'insufficient_scope';
          throw new DriveAuthError(SCOPE_MISSING, 403);
        }
        if (passing(res.status, text)) {
          if (await again()) continue;
          throw new DriveError(
            failures >= CALL_TRIES
              ? `Google Drive kept failing (${res.status}: ${message}), ${CALL_TRIES} tries over about half a minute.`
              : `Google Drive kept failing (${res.status}: ${message}) until the request ran out of time.`,
            res.status,
            text.slice(0, 2000)
          );
        }
        throw new DriveError(`Google Drive returned ${res.status}: ${message}`, res.status, text.slice(0, 2000));
      }
      return res;
    }
  }

  async find(props, { fields = 'id,name,appProperties,createdTime', limit = 100, within } = {}) {
    const until = Number.isFinite(within) ? this.now() + within : Infinity;
    // Google may answer with fewer files than asked for ("The service may
    // return fewer than this value"); the list ends only where nextPageToken
    // is absent. One page read as the whole list made a request still in
    // Drive look "gone" or "taken back".
    const found = [];
    let token = '';
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const params = new URLSearchParams({
        q: propsQuery(props),
        fields: `nextPageToken,files(${fields})`,
        orderBy: 'createdTime',
        pageSize: String(limit),
        spaces: 'drive',
      });
      if (token) params.set('pageToken', token);
      const body = await this.listPage(params, until);
      found.push(...body.files);
      token = body.nextPageToken || '';
      if (!token || found.length >= limit) return found.slice(0, limit);
    }
    throw new DriveError(`Google Drive's list of files did not end after ${MAX_PAGES} pages.`);
  }

  /** One page of a listing. A body that breaks off is NOT an empty folder:
   *  read as one, a request still in Drive looked "gone", the week deadline
   *  said a recording was taken back that was not, and a waiting upload
   *  failed as "answer went missing". It is a passing error, tried again
   *  like one. */
  async listPage(params, until = Infinity) {
    for (let failures = 1; ; failures += 1) {
      const res = await this.call('GET', `${API}/files?${params}`, { until });
      let body;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      if (body && Array.isArray(body.files)) return body;
      const pause = Math.min(BACKOFF_MAX_MS, 1000 * 2 ** (failures - 1));
      if (failures >= CALL_TRIES || this.now() + pause >= until) {
        throw new DriveError(`Google Drive's list of files kept breaking off, ${failures} tries.`);
      }
      await this.sleep(pause);
    }
  }

  /** The Notation folder. Whichever end gets here first makes it; the oldest
   *  wins if both did at once. */
  async root(until = Infinity) {
    if (this.rootId && this.now() - this.rootAt < ROOT_TTL_MS) return this.rootId;
    const found = await this.find({ [KIND]: 'root' }, { fields: 'id,createdTime', limit: 10, within: until - this.now() });
    if (found.length) {
      this.rootId = found[0].id;
    } else {
      const res = await this.call('POST', `${API}/files?fields=id`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: ROOT_NAME, mimeType: FOLDER_MIME, appProperties: { [KIND]: 'root' } }),
        until,
      });
      this.rootId = (await jsonOrEmpty(res)).id;
    }
    this.rootAt = this.now();
    return this.rootId;
  }

  /** Look the folder up again next time (it was binned or deleted). */
  forgetRoot() {
    this.rootId = null;
    this.rootAt = 0;
  }

  /** Run `fn(parentId)`; if Google says the folder is not there any more,
   *  find (or make) it again and run it once more. */
  async inRoot(fn, until = Infinity) {
    try {
      return await fn(await this.root(until));
    } catch (err) {
      if (!(err instanceof DriveError) || err.status !== 404) throw err;
      this.forgetRoot();
      return fn(await this.root(until));
    }
  }

  /** A small file from memory (a request, an answer), `within` a time if given. */
  async create(name, data, props, mime = 'application/json', { within } = {}) {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    if (bytes.length > MULTIPART_MAX) {
      throw new DriveError('A relay message this large must be sent as a file.');
    }
    // One deadline for the folder lookup and the POST alike: found by
    // review, a lookup that hung came first and the POST still got the
    // whole of the time left after it.
    const until = Number.isFinite(within) ? this.now() + within : Infinity;
    return this.inRoot(async (parent) => {
      const meta = { name, parents: [parent], appProperties: props };
      const boundary = `notation-${crypto.randomBytes(12).toString('hex')}`;
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`),
        Buffer.from(JSON.stringify(meta)),
        Buffer.from(`\r\n--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`),
        bytes,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const res = await this.call('POST', `${UPLOAD_API}/files?uploadType=multipart&fields=id`, {
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body,
        until,
      });
      return (await jsonOrEmpty(res)).id;
    }, until);
  }

  /**
   * A file from disk, in 8 MiB pieces: a meeting recording is ~600 MB and is
   * never held in memory whole. `onProgress(sent, total)` after each piece.
   *
   * Resumable, as Google's guide for resumable uploads describes: a piece
   * that breaks off, times out, or gets a 5xx or a 429 is followed by a wait
   * and a status check (an empty PUT that asks how much Google has), and the
   * upload goes on from what Google says it has. Only after UPLOAD_TRIES
   * failures in a row, or an answer that no retry can change, does it give up.
   */
  async upload(filePath, name, props, mime, { onProgress, signal } = {}) {
    const total = fs.statSync(filePath).size;
    const session = await this.inRoot(async (parent) => {
      const meta = { name, parents: [parent], appProperties: props };
      // Repeatable: a start whose answer was lost only leaves an unused
      // session, which Google closes after a week.
      const start = await this.call('POST', `${UPLOAD_API}/files?uploadType=resumable&fields=id`, {
        repeatable: true,
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': mime,
          'X-Upload-Content-Length': String(total),
        },
        body: JSON.stringify(meta),
      });
      const location = start.headers.get('location');
      if (!location) throw new DriveError('Google Drive opened no upload session.');
      return location;
    });
    if (total === 0) {
      const res = await this.piece(session, { range: 'bytes */0' }, signal);
      if (res.ok) return (await jsonOrEmpty(res.res)).id;
      throw new DriveError(`Google Drive refused an empty upload (${res.status || res.reason}).`, res.status);
    }
    const fh = await fs.promises.open(filePath, 'r');
    try {
      let offset = 0;
      let best = 0; // the most Google has ever said it has
      let stalled = 0;
      let failures = 0;
      let sending = true; // false: ask how much Google has before sending again
      for (;;) {
        if (signal && signal.aborted) throw new DriveError('The upload was cancelled.');
        let out;
        if (sending) {
          const size = Math.min(this.chunk, total - offset);
          const chunk = Buffer.alloc(size);
          const { bytesRead } = await fh.read(chunk, 0, size, offset);
          // Documented: the session URI is itself the credential.
          out = await this.piece(session, {
            range: `bytes ${offset}-${offset + bytesRead - 1}/${total}`,
            body: chunk.subarray(0, bytesRead),
          }, signal);
        } else {
          out = await this.piece(session, { range: `bytes */${total}` }, signal);
        }
        if (out.done) {
          if (onProgress) onProgress(total, total);
          return (await jsonOrEmpty(out.res)).id;
        }
        if (out.received !== undefined) {
          // Documented: the Range header says how much Google HAS. Resume
          // from there, not from where we think we got to.
          const next = out.received;
          if (sending) stalled = next > offset ? 0 : stalled + 1;
          if (stalled >= 3) {
            throw new DriveError('Google Drive kept refusing the same part of the upload.', 308);
          }
          offset = next;
          if (next > best) {
            best = next;
            failures = 0;
          }
          sending = true;
          if (onProgress) onProgress(offset, total);
          continue;
        }
        if (out.status === 404 || out.status === 410) {
          throw new DriveError(
            'Google Drive closed the upload before it finished (an upload is kept open for a week).',
            out.status
          );
        }
        if (!out.retry) {
          throw new DriveError(`Google Drive refused part of an upload (${out.status}).`, out.status);
        }
        failures += 1;
        if (failures >= (out.dropped ? DROP_TRIES : UPLOAD_TRIES)) {
          // Nothing was sent to the home PC, and the next try starts the
          // upload afresh: saying how much Google had suggested it was kept.
          throw new DriveError(
            `The upload to Google Drive kept breaking off (${out.reason}), so it stopped. ` +
              'Nothing reached the home PC; press Upload again to send it again.',
            out.status
          );
        }
        // Say so: progress moves only with the bytes, and a link that
        // blinked out sat at "39%" for minutes with no sign of life.
        if (onProgress) onProgress(best, total, { retrying: out.reason });
        await this.sleep(Math.min(BACKOFF_MAX_MS, 1000 * 2 ** (failures - 1)));
        sending = false;
      }
    } finally {
      await fh.close();
    }
  }

  /**
   * One PUT to an upload session. Never throws for the network: returns
   * {done, res} when the file is complete, {received} on a 308, or
   * {status, retry, reason} for anything else.
   */
  async piece(session, { range, body }, signal) {
    const stall = new AbortController();
    const timer = setTimeout(() => stall.abort(), this.pieceTimeoutMs);
    const both = signal ? AbortSignal.any([signal, stall.signal]) : stall.signal;
    let res;
    try {
      res = await this.fetch(session, {
        method: 'PUT',
        headers: { 'Content-Range': range },
        body: body || Buffer.alloc(0),
        signal: both,
      });
    } catch (err) {
      if (signal && signal.aborted) throw new DriveError('The upload was cancelled.');
      if (stall.signal.aborted) return { status: 0, retry: true, reason: 'no answer for five minutes' };
      return { status: 0, retry: true, dropped: true, reason: err.message };
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 200 || res.status === 201) return { done: true, ok: true, res };
    if (res.status === 308) return { received: received(res.headers.get('range')) };
    let reason = `HTTP ${res.status}`;
    let retry = res.status >= 500 || res.status === 429 || res.status === 408;
    if (res.status === 403) {
      // Documented: Drive answers its rate limits with 403 and a reason.
      const text = await res.text().catch(() => '');
      if (/rateLimitExceeded/i.test(text)) {
        retry = true;
        reason = 'Google asked it to slow down';
      }
    }
    return { status: res.status, retry, reason };
  }

  async read(fileId, { within } = {}) {
    const res = await this.call('GET', `${API}/files/${encodeURIComponent(fileId)}?alt=media`, { within });
    return Buffer.from(await res.arrayBuffer());
  }

  async delete(fileId, { within } = {}) {
    try {
      await this.call('DELETE', `${API}/files/${encodeURIComponent(fileId)}`, { within });
    } catch (err) {
      if (err.status !== 404) throw err;
    }
  }
}

module.exports = {
  AUTH_URL,
  TOKEN_URL,
  API,
  UPLOAD_API,
  SCOPES,
  KIND,
  ROOT_NAME,
  CHUNK,
  UPLOAD_TRIES,
  DROP_TRIES,
  CALL_TRIES,
  ROOT_TTL_MS,
  Drive,
  DriveError,
  DriveAuthError,
  SCOPE_MISSING,
  passing,
  parseClient,
  pkcePair,
  authUrl,
  exchangeCode,
  emailFromIdToken,
  propsQuery,
  received,
};
