'use strict';

// The laptop's end of the Drive relay: the home server's HTTP API, asked and
// answered through a Google Drive folder, for networks where the laptop cannot
// reach the home PC at all but both can reach Google.
//
// The protocol is the server's (server/app/relay/poller.py), written down as
// files and checked against it by server/tests/test_relay_parity.py:
//
//   blob-<rid>-<field>  an attached file (the recording, the PDF), sent FIRST
//   req-<rid>.json      {v, rid, method, path, query, auth, json | form,
//                        files: {field: {id, name, type}}, deadline}
//   res-<rid>.json      {v, rid, status, contentType, encoding, body, relay?}
//   server.json         the server's heartbeat: {v, version, at, ...}
//
// Each kind is found by its appProperties ({notation: kind, rid}), never by
// name or folder. The answer is read once and deleted.

const crypto = require('node:crypto');
const path = require('node:path');
const { KIND, DriveError, passing } = require('./google');

const PROTOCOL = 1;

// How often to look for an answer. The server polls every 5 s for a quarter
// of an hour after a request and every 30 s otherwise, so looking more often
// than every few seconds buys nothing.
const ANSWER_POLL_MS = 3000;

function newRid() {
  return `${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`;
}

/** Turn an answer document into a fetch Response, so callers read it exactly
 *  as they read the server over the network. An answer the RELAY wrote (it
 *  could not read the request, the server restarted mid-way, the request was
 *  too late) rather than a route carries `x-notation-relay: 1`. */
function toResponse(doc) {
  const status = Number(doc && doc.status) || 502;
  const contentType = String((doc && doc.contentType) || 'application/octet-stream');
  const encoding = doc && doc.encoding === 'base64' ? 'base64' : 'utf-8';
  const raw = Buffer.from(String((doc && doc.body) || ''), encoding === 'base64' ? 'base64' : 'utf8');
  const nullBody = [101, 204, 205, 304].includes(status);
  const headers = { 'content-type': contentType, 'x-notation-via': 'google-drive' };
  if (doc && doc.relay === true) headers['x-notation-relay'] = '1';
  return new Response(nullBody ? null : raw, {
    status: status >= 200 && status <= 599 ? status : 502,
    headers,
  });
}

/**
 * A relay failure, as an error rather than a status. A route's 503 means
 * "switched off" to the live loops (liveMap.js, liveFlagger.js), which then
 * stop asking for the rest of the meeting; the relay's own 503 ("the home
 * server restarted while handling this") means nothing of the kind, and must
 * not read as it.
 */
async function relayFailure(res) {
  let detail = '';
  try {
    detail = String((await res.clone().json()).detail || '');
  } catch {
    // not JSON
  }
  const err = new Error(detail || `The Drive relay failed (${res.status}).`);
  err.name = 'RelayError';
  err.relayStatus = res.status;
  return err;
}

// A request file that could not be written for a passing reason (no
// answer, or a passing error: 5xx, 429 and a 403 rate limit, which Google
// documents as worth trying again, and 408, which is plain HTTP) is looked for — after a moment, for Google's listing to catch
// up — and made again, for this long: at least as long as the recording's own
// pieces ride out a dropped link (about four minutes). Found by review: three
// tries, about 35 seconds, ended an hour's upload on a workplace link that
// blinked out just after its last piece. Never past the request's own
// deadline, though: a live ask (a map rebuild, about three minutes) written
// after its caller had given up was then withdrawn unclaimed and blamed on a
// home PC "asleep or off", while it was Google that had been failing.
const SUBMIT_PATIENCE_MS = 10 * 60 * 1000;
const SUBMIT_LOOK_MS = 5000;
// The look, once the deadline has passed, for a request file whose POST got
// no answer: it may have landed, and its recording is not taken back if so.
const LAST_LOOK_MS = 15000;
// Everything a request does once its deadline has passed — the last look
// for a request file, taking back a recording or a request nobody collected,
// the late look for an answer — fits in this. With the deadline, it bounds
// the whole ask (homeClient.askLimitMs), which the live loops' GPU lock
// counts on: found by review, a look that hung after Stop kept an abandoned
// ask out for minutes past its limit, and the closing map rebuild went out
// beside it.
const AFTER_DEADLINE_MS = 20000;
// How long the home PC needs to find a request: it looks every 30 s when
// idle (poller.py), and writing its answer takes a moment more. A request
// that went in with less than this left had too little time to be collected;
// one that went in with more and was not is a home PC not looking.
const PICKUP_MS = 60000;

class Relay {
  /**
   * @param {object} opts
   * @param {import('./google').Drive} opts.drive
   * @param {() => number} [opts.now]
   * @param {(ms: number) => Promise<void>} [opts.sleep]
   */
  constructor({ drive, now = () => Date.now(), sleep, pollMs = ANSWER_POLL_MS }) {
    this.drive = drive;
    this.now = now;
    this.sleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.pollMs = pollMs;
  }

  /**
   * Leave a request in the folder and return its rid, without waiting.
   * Attachments go up first, so the server never sees a request whose file
   * is still on its way.
   *
   * @param {object} req
   * @param {string} req.method
   * @param {string} req.path       e.g. '/jobs/abc/pdf'
   * @param {object} [req.query]
   * @param {string} req.auth       'Bearer …' — the routes check it, as over the network
   * @param {*} [req.json]
   * @param {object} [req.form]     plain fields of a multipart form
   * @param {object} [req.files]    {field: {path, name?, type?}}
   * @param {number} req.deadline   ms since the epoch; after it the server answers 410
   */
  async submit(req, { onProgress, signal } = {}) {
    const rid = newRid();
    const doc = {
      v: PROTOCOL,
      rid,
      method: String(req.method || 'GET').toUpperCase(),
      path: req.path,
      auth: req.auth || '',
      deadline: req.deadline,
    };
    if (req.query && Object.keys(req.query).length) doc.query = req.query;
    if (req.files && Object.keys(req.files).length) {
      doc.files = {};
      doc.form = req.form || {};
      for (const [field, file] of Object.entries(req.files)) {
        const name = file.name || path.basename(file.path);
        const type = file.type || 'application/octet-stream';
        const id = await this.drive.upload(
          file.path,
          `blob-${rid}-${field}`,
          { [KIND]: 'blob', rid },
          type,
          { onProgress, signal }
        );
        doc.files[field] = { id, name, type };
      }
    } else if (req.json !== undefined) {
      doc.json = req.json;
    } else if (req.form) {
      doc.form = req.form;
    }
    const giveUpAt = Math.min(
      this.now() + SUBMIT_PATIENCE_MS,
      Number.isFinite(req.deadline) ? req.deadline : Infinity
    );
    // Any POST of the request file that got no answer may have landed, not
    // only the last: found by review, a first POST that landed unanswered
    // and then 503s until the deadline took the recording back out while
    // its request stayed in Drive.
    let unansweredOnce = false;
    for (;;) {
      try {
        // Never past the request's own deadline, the call in flight included.
        await this.drive.create(`req-${rid}.json`, JSON.stringify(doc), { [KIND]: 'req', rid }, 'application/json', {
          within: giveUpAt - this.now(),
        });
        return rid;
      } catch (err) {
        // A POST that got no answer may still have landed, so it is not
        // simply sent again (call() will not): the request carries its own
        // id, so look for it first, and make it again only if it is not
        // there. One dropped connection here, after an hour's recording had
        // gone up, used to throw the recording away. (The home PC runs one
        // request per id, should a lagging listing still make two.) A look
        // that fails is the same outage: wait on.
        const unanswered = err && err.name === 'DriveError' && !err.status;
        const passes = err && err.name === 'DriveError' && passing(err.status, err.reason || '');
        if (unanswered) unansweredOnce = true;
        if ((unanswered || passes) && this.now() < giveUpAt && !(signal && signal.aborted)) {
          if (onProgress) onProgress(1, 1, { retrying: err.status ? `HTTP ${err.status}` : 'no answer' });
          await this.sleep(Math.max(0, Math.min(SUBMIT_LOOK_MS, giveUpAt - this.now())));
          if (unansweredOnce && this.now() < giveUpAt && !(signal && signal.aborted)) {
            const found = await this.drive
              .find({ [KIND]: 'req', rid }, { fields: 'id', limit: 2, within: giveUpAt - this.now() })
              .catch(() => null);
            if (found && found.length) return rid;
          }
          // The wait may have used the last of the time: then no POST with
          // none of it left (found by review), but the look below.
          if (this.now() < giveUpAt && !(signal && signal.aborted)) continue;
        }
        const endAt = this.now() + AFTER_DEADLINE_MS;
        // Out of time after a POST with no answer: it may still have landed.
        // One short look before the recording is taken back, or a request
        // that IS in Drive would be left pointing at files deleted under it.
        if (unansweredOnce && !(signal && signal.aborted)) {
          const found = await this.drive
            .find({ [KIND]: 'req', rid }, { fields: 'id', limit: 2, within: Math.min(LAST_LOOK_MS, endAt - this.now()) })
            .catch(() => null);
          if (found && found.length) return rid;
        }
        // Without its request the recording is an orphan nobody will
        // collect: take it back out of Drive (best effort) before saying so.
        for (const f of Object.values(doc.files || {})) {
          await this.drive.delete(f.id, { within: Math.max(1, endAt - this.now()) }).catch(() => {});
        }
        throw err;
      }
    }
  }

  /**
   * The answer to `rid` if it has come, WITHOUT deleting it: `{response,
   * discard}`, or null if not yet. Call `discard()` only once whatever the
   * answer says has been kept, because after it the answer is gone for good:
   * an upload's answer is the only record of the job its recording became.
   */
  async peek(rid, { within } = {}) {
    const until = Number.isFinite(within) ? this.now() + within : Infinity;
    const left = () => (until === Infinity ? undefined : Math.max(1, until - this.now()));
    const found = await this.drive.find({ [KIND]: 'res', rid }, { fields: 'id', limit: 5, within: left() });
    if (!found.length) return null;
    const doc = JSON.parse((await this.drive.read(found[0].id, { within: left() })).toString('utf8'));
    const discard = async () => {
      for (const f of found) await this.drive.delete(f.id, { within: left() });
    };
    return { response: toResponse(doc), discard };
  }

  /** The answer to `rid` if it has come, as a Response; null if not yet.
   *  An answer is read once: it is deleted here. */
  async collect(rid, { within } = {}) {
    const got = await this.peek(rid, { within });
    if (!got) return null;
    await got.discard();
    return got.response;
  }

  /** Has the server picked the request up? 'waiting', 'claimed', or 'gone'
   *  (answered, or withdrawn). */
  async requestState(rid) {
    const found = await this.drive.find({ [KIND]: 'req', rid }, { fields: 'id,appProperties', limit: 5 });
    if (!found.length) return 'gone';
    return found.some((f) => (f.appProperties || {}).claimed) ? 'claimed' : 'waiting';
  }

  /**
   * Take back a request nobody has started on: the request and its
   * attachments. Returns false if the server had already claimed it (then it
   * will run, and its answer is swept on the server after a while).
   */
  async withdraw(rid, { within } = {}) {
    const until = Number.isFinite(within) ? this.now() + within : Infinity;
    const left = () => (until === Infinity ? undefined : Math.max(1, until - this.now()));
    const found = await this.drive.find({ [KIND]: 'req', rid }, { fields: 'id,appProperties', limit: 5, within: left() });
    if (found.some((f) => (f.appProperties || {}).claimed)) return false;
    // Attachments first, the request last: a withdraw that fails half way
    // then leaves the request in Drive, and the next look takes it back again.
    // The other way round, the request was gone while its recording stayed,
    // and the meeting failed as "the home PC collected it, answer lost".
    for (const b of await this.drive.find({ [KIND]: 'blob', rid }, { fields: 'id', limit: 10, within: left() })) {
      await this.drive.delete(b.id, { within: left() });
    }
    for (const f of found) await this.drive.delete(f.id, { within: left() });
    return true;
  }

  /**
   * Ask and wait: the relay's equivalent of one fetch. Rejects with a
   * TimeoutError-named error when no answer came within `timeoutMs`, after
   * withdrawing the request if the server had not started on it.
   */
  async send(req, { timeoutMs, signal, onProgress } = {}) {
    const deadline = this.now() + timeoutMs;
    // What Google did while the request file went in: a request that went in
    // only after minutes of 503s and was then not collected in the time left
    // is Google's doing, not a home PC asleep. A blip that cost seconds is
    // not: found by review, one dropped upload piece blamed Google for a home
    // PC that was simply asleep.
    let sendTrouble = null;
    const rid = await this.submit(
      { ...req, deadline },
      {
        signal,
        onProgress: (sent, total, info) => {
          if (info && info.retrying) sendTrouble = info.retrying;
          if (onProgress) onProgress(sent, total, info);
        },
      }
    );
    const starved = Boolean(sendTrouble) && deadline - this.now() < PICKUP_MS;
    let lastLookError = null;
    for (;;) {
      if (signal && signal.aborted) {
        await this.withdraw(rid, { within: AFTER_DEADLINE_MS }).catch(() => {});
        throw new DriveError('The request was cancelled.');
      }
      // A look at Drive that fails is not an answer: the home PC may be
      // running the request this minute, and giving up here made the caller
      // ask again — running it twice. Look again until the deadline; only a
      // lost sign-in, which no waiting fixes, ends it early.
      let res = null;
      if (this.now() < deadline) {
        try {
          // Each look held to the deadline (found by review: one that hung
          // took the five minutes any call may, past a three-minute ask).
          res = await this.collect(rid, { within: deadline - this.now() });
        } catch (err) {
          if (err && err.name === 'DriveAuthError') throw err;
          lastLookError = err;
        }
      }
      if (res) {
        if (res.headers.get('x-notation-relay') && res.status >= 500) throw await relayFailure(res);
        return res;
      }
      if (this.now() >= deadline) {
        // A withdraw that FAILED is Google failing, not the home PC being
        // slow: read as "not taken back", it was reported as a home server
        // that took the request and did not answer.
        const endAt = this.now() + AFTER_DEADLINE_MS;
        let withdrawn = false;
        try {
          withdrawn = await this.withdraw(rid, { within: endAt - this.now() });
        } catch (err) {
          if (!lastLookError) lastLookError = err;
        }
        // A request already gone may have been ANSWERED since the last look:
        // read as "not collected", its answer was left unread in Drive and
        // the caller invited to ask again — running it twice. Look once more.
        const late = await this.collect(rid, { within: Math.max(1, endAt - this.now()) }).catch(() => null);
        if (late) {
          if (late.headers.get('x-notation-relay') && late.status >= 500) throw await relayFailure(late);
          return late;
        }
        const googleFailed = (lastLookError && !withdrawn) || (withdrawn && starved);
        const err = new Error(
          lastLookError && !withdrawn
            ? `Google Drive kept failing while this laptop waited for the home server's answer (${lastLookError.message})`
            : withdrawn && starved
              ? `Google Drive kept failing while this laptop sent the request (${sendTrouble}), ` +
                'and the home PC did not pick it up in the time left.'
              : withdrawn
                ? 'The home PC did not pick up this request from Google Drive in time — it may be asleep or off.'
                : 'The home server took the request from Google Drive but did not answer in time.'
        );
        err.name = 'TimeoutError';
        err.relay = googleFailed ? 'unreadable' : withdrawn ? 'uncollected' : 'unanswered';
        throw err;
      }
      await this.sleep(Math.min(this.pollMs, Math.max(0, deadline - this.now())));
    }
  }

  /** The server's heartbeat, or null if it has never written one. A look
   *  that FAILS throws: read as null, a Drive blip told the owner the home
   *  PC had never checked Drive and to set it up again. */
  async heartbeat() {
    const found = await this.drive.find({ [KIND]: 'heartbeat' }, { fields: 'id', limit: 5 });
    if (!found.length) return null;
    const text = (await this.drive.read(found[0].id)).toString('utf8');
    try {
      return JSON.parse(text);
    } catch {
      return null; // half-written by the home PC: its next one will do
    }
  }
}

module.exports = { Relay, PROTOCOL, ANSWER_POLL_MS, PICKUP_MS, AFTER_DEADLINE_MS, LAST_LOOK_MS, toResponse, newRid };
