'use strict';

// A stand-in for the slice of Google's REST API the Drive relay uses, as a
// fetch function — the laptop's twin of server/tests/drive_fake.py, and
// written from the same documentation.
//
// DOCUMENTED, NOT OBSERVED. Every shape is taken from Google's Drive v3 and
// OAuth 2.0 documentation; nobody has run the relay against the real service.
// When the first real run disagrees, change this file to what was OBSERVED
// and mark it with the date (CLAUDE.md, the fake_claude.py lesson).

const crypto = require('node:crypto');

const ACCESS = 'fake-access-token';
const PROP = /appProperties has \{ key='((?:[^'\\]|\\.)*)' and value='((?:[^'\\]|\\.)*)' \}/g;

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** The file fields a files.list field mask asks for (`files(a,b)`). */
function masked(fields) {
  const m = /files\(([^)]*)\)/.exec(fields || '');
  if (!m) return ['kind', 'id', 'name', 'mimeType'];
  return m[1].split(',').map((k) => k.trim()).filter(Boolean);
}

class FakeGoogle {
  constructor({ refreshToken = 'fake-refresh', email = 'owner@example.com' } = {}) {
    this.refreshTokens = new Set([refreshToken]);
    this.email = email;
    this.codes = new Map(); // code -> { challenge, redirectUri }
    this.files = new Map();
    this.sessions = new Map();
    this.calls = [];
    this.clock = Date.now();
    this.failures = []; // [{method, path: RegExp, status, times}] — status 0 = connection dropped
    this.partialNext = 0; // keep only this many bytes of the next upload piece
    this.pageMax = 0; // >0: list no more than this many files a page
    this.emptyPages = 0; // the next N listings start with an empty page that says more follow
    this.fetch = this.fetch.bind(this);
  }

  /** The next `times` calls matching `method` and `path` fail: with `status`,
   *  or with a dropped connection when `status` is 0, or never answering
   *  when `status` is 'hang'. `reason` goes in errors[0].reason, the shape
   *  Google's handle-errors page documents ("userRateLimitExceeded" on a
   *  403 is a rate limit; anything else on a 403 is not). */
  fail(method, path, status, times = 1, reason = 'backendError') {
    this.failures.push({ method, path, status, times, reason });
  }

  /** What the owner does with the folder in the Drive web page: into the bin,
   *  with everything in it. */
  trash(fid) {
    const f = this.files.get(fid);
    if (f) f.trashed = true;
  }

  isTrashed(f) {
    if (f.trashed) return true;
    return (f.parents || []).some((p) => this.files.has(p) && this.isTrashed(this.files.get(p)));
  }

  add(name, content, props, { mime = 'application/json' } = {}) {
    const id = crypto.randomBytes(8).toString('hex');
    this.files.set(id, {
      id,
      name,
      mimeType: mime,
      parents: [],
      appProperties: { ...props },
      createdTime: new Date(this.clock).toISOString(),
      content: Buffer.from(content),
    });
    this.clock += 1000;
    return id;
  }

  byKind(kind) {
    return [...this.files.values()].filter((f) => f.appProperties.notation === kind);
  }

  async fetch(url, init = {}) {
    const u = new URL(url);
    const method = (init.method || 'GET').toUpperCase();
    this.calls.push(`${method} ${u.pathname}`);
    const failure = this.failures.find((f) => f.times > 0 && f.method === method && f.path.test(`${u.pathname}${u.search}`));
    if (failure) {
      failure.times -= 1;
      if (failure.status === 'hang') {
        return new Promise((resolve, reject) => {
          if (init.signal) init.signal.addEventListener('abort', () => reject(new Error('This operation was aborted')));
        });
      }
      if (!failure.status) throw new TypeError('fetch failed', { cause: new Error('ECONNRESET') });
      return json(failure.status, {
        error: { code: failure.status, message: 'Backend Error', errors: [{ reason: failure.reason }] },
      });
    }
    const headers = new Headers(init.headers || {});
    const body = init.body === undefined || init.body === null ? Buffer.alloc(0) : Buffer.from(
      typeof init.body === 'string' ? init.body : init.body instanceof Uint8Array ? init.body : String(init.body)
    );

    if (u.host === 'oauth2.googleapis.com' && u.pathname === '/token') {
      const form = new URLSearchParams(body.toString());
      if (form.get('grant_type') === 'refresh_token') {
        if (this.refreshTokens.has(form.get('refresh_token')) && !this.adminBlocked && !this.clientDeleted) {
          return json(200, { access_token: ACCESS, expires_in: 3599 });
        }
        if (form.get('refresh_token') === 'deleted-client' || this.clientDeleted) {
          // Google's documented code for an OAuth client that no longer
          // exists; the status and wording on a refresh have not been
          // observed (placeholders), and the client matches the code alone.
          return json(401, { error: 'deleted_client', error_description: 'The OAuth client was deleted.' });
        }
        if (form.get('refresh_token') === 'admin-blocked' || this.adminBlocked) {
          // Google's documented code for a Workspace admin's restriction; its
          // wording on a refresh has not been observed (placeholder reason).
          return json(400, { error: 'admin_policy_enforced', error_description: 'Blocked by the admin.' });
        }
        return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
      }
      if (form.get('grant_type') === 'authorization_code') {
        // Documented PKCE: the verifier must hash to the challenge the
        // authorisation request carried, and the redirect URI must match.
        const code = this.codes.get(form.get('code'));
        const hashed = crypto.createHash('sha256').update(form.get('code_verifier') || '').digest('base64url');
        if (!code || code.challenge !== hashed || code.redirectUri !== form.get('redirect_uri')) {
          return json(400, { error: 'invalid_grant', error_description: 'Bad Request' });
        }
        this.codes.delete(form.get('code'));
        const refresh = `refresh-${crypto.randomBytes(4).toString('hex')}`;
        this.refreshTokens.add(refresh);
        const idToken = ['e30', Buffer.from(JSON.stringify({ email: this.email })).toString('base64url'), 'sig'].join('.');
        return json(200, { access_token: ACCESS, expires_in: 3599, refresh_token: refresh, id_token: idToken });
      }
      return json(400, { error: 'unsupported_grant_type' });
    }

    // Documented: the resumable session URI is itself the credential.
    if (u.pathname.startsWith('/upload/drive/v3/files') && u.searchParams.get('upload_id')) {
      return this.resume(u.searchParams.get('upload_id'), headers, body);
    }
    if (headers.get('authorization') !== `Bearer ${ACCESS}`) {
      return json(401, { error: { code: 401, message: 'Invalid Credentials' } });
    }
    const m = /^\/(upload\/)?drive\/v3\/files(?:\/([^/]+))?$/.exec(u.pathname);
    if (!m) return json(404, { error: { message: `no route ${u.pathname}` } });
    const upload = Boolean(m[1]);
    const fid = m[2] ? decodeURIComponent(m[2]) : null;

    if (method === 'GET' && !fid) return this.list(u.searchParams);
    if (method === 'POST' && !fid) {
      const type = u.searchParams.get('uploadType');
      if (upload && type === 'multipart') return this.multipart(headers, body);
      if (upload && type === 'resumable') {
        const sid = crypto.randomBytes(8).toString('hex');
        // Documented: X-Upload-Content-Type is the media's type when the
        // metadata names none.
        const meta = JSON.parse(body.toString());
        if (!meta.mimeType && headers.get('x-upload-content-type')) meta.mimeType = headers.get('x-upload-content-type');
        this.sessions.set(sid, {
          meta,
          buf: Buffer.alloc(0),
          total: Number(headers.get('x-upload-content-length')),
        });
        return json(200, {}, {
          location: `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=${sid}`,
        });
      }
      return json(200, { id: this.create(JSON.parse(body.toString()), Buffer.alloc(0)) });
    }
    const f = this.files.get(fid);
    if (!f) return json(404, { error: { code: 404, message: 'File not found' } });
    if (method === 'GET' && u.searchParams.get('alt') === 'media') return new Response(f.content);
    if (method === 'PATCH') {
      // Documented: appProperties in an update MERGE; a null value clears a key.
      for (const [k, v] of Object.entries(JSON.parse(body.toString()).appProperties || {})) {
        if (v === null) delete f.appProperties[k];
        else f.appProperties[k] = v;
      }
      return json(200, { id: fid });
    }
    if (method === 'DELETE') {
      this.files.delete(fid);
      return new Response(null, { status: 204 });
    }
    return json(405, {});
  }

  create(meta, content) {
    const id = this.add(meta.name || '', content, meta.appProperties || {}, {
      mime: meta.mimeType || 'application/octet-stream',
    });
    this.files.get(id).parents = [...(meta.parents || [])];
    return id;
  }

  list(params) {
    const q = params.get('q') || '';
    if (!q.includes('trashed = false')) throw new Error('every relay query must exclude the bin');
    const wanted = [...q.matchAll(PROP)].map(([, k, v]) => [k.replace(/\\'/g, "'"), v.replace(/\\'/g, "'")]);
    const hits = [...this.files.values()]
      .filter((f) => !this.isTrashed(f))
      .filter((f) => wanted.every(([k, v]) => f.appProperties[k] === v))
      .sort((a, b) => a.createdTime.localeCompare(b.createdTime));
    // Documented: "The service may return fewer than this value"; the list
    // ends only where nextPageToken is absent. `pageMax` makes it do so.
    const wantsPages = /nextPageToken/.test(params.get('fields') || '');
    if (this.emptyPages && !params.get('pageToken')) {
      this.emptyPages -= 1;
      return json(200, { files: [], ...(wantsPages ? { nextPageToken: '0' } : {}) });
    }
    const from = Number(params.get('pageToken') || 0);
    const size = Math.min(Number(params.get('pageSize') || 100), this.pageMax || Infinity);
    const page = hits.slice(from, from + size);
    const more = from + size < hits.length;
    // Documented: a field mask filters the response to the fields asked for;
    // without one, files.list gives each file's kind, id, name and mimeType.
    // Found by review: returning every field, the fake could not catch a
    // listing that forgot appProperties.
    const keys = masked(params.get('fields') || '');
    return json(200, {
      files: page.map((f) => Object.fromEntries(keys.filter((k) => k in f).map((k) => [k, f[k]]))),
      ...(more && wantsPages ? { nextPageToken: String(from + size) } : {}),
    });
  }

  multipart(headers, body) {
    const ctype = headers.get('content-type') || '';
    if (!ctype.startsWith('multipart/related; boundary=')) throw new Error(`bad content-type ${ctype}`);
    const boundary = Buffer.from(`--${ctype.split('boundary=')[1]}`);
    const parts = [];
    let at = body.indexOf(boundary);
    while (at !== -1) {
      const next = body.indexOf(boundary, at + boundary.length);
      if (next === -1) break;
      parts.push(body.subarray(at + boundary.length, next));
      at = next;
    }
    const sep = Buffer.from('\r\n\r\n');
    const strip = (b) => (b.subarray(-2).toString() === '\r\n' ? b.subarray(0, -2) : b);
    const meta = JSON.parse(strip(parts[0].subarray(parts[0].indexOf(sep) + 4)).toString());
    const data = strip(parts[1].subarray(parts[1].indexOf(sep) + 4));
    return json(200, { id: this.create(meta, data) });
  }

  resume(sid, headers, body) {
    const sess = this.sessions.get(sid);
    if (!sess) return json(404, { error: { code: 404, message: 'Not Found' } });
    const range = headers.get('content-range') || '';
    const held = () => (sess.buf.length
      ? new Response(null, { status: 308, headers: { range: `bytes=0-${sess.buf.length - 1}` } })
      : new Response(null, { status: 308 }));
    // Documented status check: an empty PUT with "bytes */total" asks how
    // much the session has.
    if (/^bytes \*\/\d+$/.test(range)) {
      if (sess.done) return json(200, { id: sess.done });
      return held();
    }
    const m = /bytes (\d+)-(\d+)\/(\d+)/.exec(range);
    if (!m) throw new Error('every chunk carries a Content-Range');
    const [start, , total] = m.slice(1).map(Number);
    if (start !== sess.buf.length) throw new Error('chunks must arrive in order');
    let piece = body;
    if (this.partialNext) {
      piece = body.subarray(0, this.partialNext);
      this.partialNext = 0;
    }
    sess.buf = Buffer.concat([sess.buf, piece]);
    if (sess.buf.length < total) return held();
    const id = this.create(sess.meta, sess.buf);
    sess.done = id;
    return json(200, { id });
  }

  /** What Google does when the owner approves in the browser: a code bound
   *  to the authorisation request's PKCE challenge and redirect URI. */
  approve(authUrl) {
    const u = new URL(authUrl);
    const code = `code-${crypto.randomBytes(4).toString('hex')}`;
    this.codes.set(code, {
      challenge: u.searchParams.get('code_challenge'),
      redirectUri: u.searchParams.get('redirect_uri'),
    });
    const back = new URL(u.searchParams.get('redirect_uri'));
    back.searchParams.set('code', code);
    back.searchParams.set('state', u.searchParams.get('state'));
    return back.toString();
  }

  // ---- What the home server does, for the laptop's tests ------------------

  /** Answer the requests in the folder with `answer(req) -> {status, body}`;
   *  a request it returns nothing for is left where it is. */
  serve(answer) {
    for (const f of this.byKind('req')) {
      const req = JSON.parse(f.content.toString());
      const out = answer(req, this);
      if (!out) continue;
      const { status, body, contentType = 'application/json', relay = false } = out;
      const doc = {
        v: 1,
        rid: req.rid,
        status,
        contentType,
        encoding: 'utf-8',
        body: typeof body === 'string' ? body : JSON.stringify(body),
      };
      if (relay) doc.relay = true;
      this.add(`res-${req.rid}.json`, JSON.stringify(doc), { notation: 'res', rid: req.rid });
      this.files.delete(f.id);
    }
  }

  heartbeat(at, version = '0.24.0') {
    for (const f of this.byKind('heartbeat')) this.files.delete(f.id);
    this.add('server.json', JSON.stringify({ v: 1, version, at }), { notation: 'heartbeat' });
  }
}

module.exports = { FakeGoogle, ACCESS };
