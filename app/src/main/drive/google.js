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

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const ROOT_NAME = 'Notation';
const KIND = 'notation';

const MULTIPART_MAX = 4 * 1024 * 1024; // above this, a resumable upload
const CHUNK = 8 * 1024 * 1024; // resumable chunks: a multiple of 256 KiB, as required

class DriveError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'DriveError';
    this.status = status;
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
  return { refreshToken: body.refresh_token, email: emailFromIdToken(body.id_token) };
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
  constructor({ fetch: fetchImpl, client, refreshToken, now = () => Date.now(), chunk = CHUNK }) {
    if (chunk % (256 * 1024) !== 0) throw new Error('Upload pieces must be a multiple of 256 KiB.');
    this.chunk = chunk;
    this.fetch = fetchImpl;
    this.client = client;
    this.refreshToken = refreshToken;
    this.now = now;
    this.access = '';
    this.expires = 0;
    this.rootId = null;
  }

  async bearer() {
    if (this.access && this.now() < this.expires - 60000) return this.access;
    let res;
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
      });
    } catch (err) {
      throw new DriveError(`Could not reach Google to refresh the sign-in (${err.message}).`);
    }
    const body = await jsonOrEmpty(res);
    if (res.status !== 200 || !body.access_token) {
      if (['invalid_grant', 'unauthorized_client', 'invalid_client'].includes(body.error)) {
        // invalid_grant is OAuth's word for a refresh token that was revoked
        // or has expired. Google expires them after SEVEN DAYS while the
        // consent screen is in "Testing" — documented, and the likeliest
        // cause if this recurs weekly.
        throw new DriveAuthError(
          `Google signed this laptop out of Drive (${body.error_description || body.error}). ` +
            'Connect Google Drive again in Settings. If it happens every week, the ' +
            "Google Cloud project's consent screen is still in Testing: set it to In production.",
          res.status
        );
      }
      throw new DriveError(`Could not refresh the Google sign-in (${res.status}).`, res.status);
    }
    this.access = body.access_token;
    this.expires = this.now() + Number(body.expires_in || 3600) * 1000;
    return this.access;
  }

  async call(method, url, { headers = {}, body, retryAuth = true } = {}) {
    const auth = { ...headers, Authorization: `Bearer ${await this.bearer()}` };
    let res;
    try {
      res = await this.fetch(url, { method, headers: auth, body });
    } catch (err) {
      throw new DriveError(`Google Drive did not answer (${err.message}).`);
    }
    if (res.status === 401 && retryAuth) {
      this.access = '';
      return this.call(method, url, { headers, body, retryAuth: false });
    }
    if (res.status >= 400) {
      const text = await res.text().catch(() => '');
      let message = text.slice(0, 200);
      try {
        const err = JSON.parse(text).error;
        if (err && err.message) message = err.message;
      } catch {
        // not JSON — the snippet will do
      }
      throw new DriveError(`Google Drive returned ${res.status}: ${message}`, res.status);
    }
    return res;
  }

  async find(props, { fields = 'id,name,appProperties,createdTime', limit = 100 } = {}) {
    const params = new URLSearchParams({
      q: propsQuery(props),
      fields: `files(${fields})`,
      orderBy: 'createdTime',
      pageSize: String(limit),
      spaces: 'drive',
    });
    const res = await this.call('GET', `${API}/files?${params}`);
    return (await jsonOrEmpty(res)).files || [];
  }

  /** The Notation folder. Whichever end gets here first makes it; the oldest
   *  wins if both did at once. */
  async root() {
    if (this.rootId) return this.rootId;
    const found = await this.find({ [KIND]: 'root' }, { fields: 'id,createdTime', limit: 10 });
    if (found.length) {
      this.rootId = found[0].id;
      return this.rootId;
    }
    const res = await this.call('POST', `${API}/files?fields=id`, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: ROOT_NAME, mimeType: FOLDER_MIME, appProperties: { [KIND]: 'root' } }),
    });
    this.rootId = (await jsonOrEmpty(res)).id;
    return this.rootId;
  }

  /** A small file from memory (a request, an answer). */
  async create(name, data, props, mime = 'application/json') {
    const meta = { name, parents: [await this.root()], appProperties: props };
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    if (bytes.length > MULTIPART_MAX) {
      throw new DriveError('A relay message this large must be sent as a file.');
    }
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
    });
    return (await jsonOrEmpty(res)).id;
  }

  /**
   * A file from disk, in 8 MiB pieces: a meeting recording is ~600 MB and is
   * never held in memory whole. `onProgress(sent, total)` after each piece.
   */
  async upload(filePath, name, props, mime, { onProgress, signal } = {}) {
    const total = fs.statSync(filePath).size;
    const meta = { name, parents: [await this.root()], appProperties: props };
    const start = await this.call('POST', `${UPLOAD_API}/files?uploadType=resumable&fields=id`, {
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mime,
        'X-Upload-Content-Length': String(total),
      },
      body: JSON.stringify(meta),
    });
    const session = start.headers.get('location');
    if (!session) throw new DriveError('Google Drive opened no upload session.');
    if (total === 0) {
      const res = await this.fetch(session, { method: 'PUT', headers: { 'Content-Range': 'bytes */0' } });
      return (await jsonOrEmpty(res)).id;
    }
    const fh = await fs.promises.open(filePath, 'r');
    try {
      let offset = 0;
      let stalled = 0;
      for (;;) {
        if (signal && signal.aborted) throw new DriveError('The upload was cancelled.');
        const size = Math.min(this.chunk, total - offset);
        const chunk = Buffer.alloc(size);
        const { bytesRead } = await fh.read(chunk, 0, size, offset);
        const end = offset + bytesRead - 1;
        let res;
        try {
          // Documented: the session URI is itself the credential.
          res = await this.fetch(session, {
            method: 'PUT',
            headers: { 'Content-Range': `bytes ${offset}-${end}/${total}` },
            body: chunk.subarray(0, bytesRead),
          });
        } catch (err) {
          throw new DriveError(`The upload to Google Drive broke off (${err.message}).`);
        }
        if (res.status === 200 || res.status === 201) {
          if (onProgress) onProgress(total, total);
          return (await jsonOrEmpty(res)).id;
        }
        if (res.status !== 308) {
          throw new DriveError(`Google Drive refused part of an upload (${res.status}).`, res.status);
        }
        // Documented: the Range header says how much Google HAS — resume from
        // there, not from where we think we got to. No Range header means it
        // has nothing yet.
        const range = /bytes=0-(\d+)/.exec(res.headers.get('range') || '');
        const next = range ? Number(range[1]) + 1 : 0;
        stalled = next > offset ? 0 : stalled + 1;
        if (stalled >= 3) {
          throw new DriveError('Google Drive kept refusing the same part of the upload.', 308);
        }
        offset = next;
        if (onProgress) onProgress(offset, total);
      }
    } finally {
      await fh.close();
    }
  }

  async read(fileId) {
    const res = await this.call('GET', `${API}/files/${encodeURIComponent(fileId)}?alt=media`);
    return Buffer.from(await res.arrayBuffer());
  }

  async delete(fileId) {
    try {
      await this.call('DELETE', `${API}/files/${encodeURIComponent(fileId)}`);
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
  Drive,
  DriveError,
  DriveAuthError,
  parseClient,
  pkcePair,
  authUrl,
  exchangeCode,
  emailFromIdToken,
  propsQuery,
};
