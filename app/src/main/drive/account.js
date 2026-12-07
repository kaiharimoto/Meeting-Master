'use strict';

// This laptop's Google Drive connection: the OAuth client file, the sign-in,
// and the Drive session built from them.
//
// The client file is the SAME one the home server has (a Desktop app client
// from one Google Cloud project). drive.file lets an app see only the files
// made through its own client, so a second client would see an empty folder
// and the relay would look exactly like a home server that never answers.
//
// The sign-in is Google's documented flow for desktop apps: the system
// browser, a one-shot listener on 127.0.0.1 at a free port, PKCE, and a state
// value checked on the way back. The refresh token is kept encrypted with the
// operating system's key store (Electron safeStorage); without one it is not
// kept at all, and Drive asks again next time.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const google = require('./google');
const { Relay } = require('./relay');

const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;

function page(title, text) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  return (
    '<!doctype html><meta charset=utf-8><title>Notation</title>' +
    "<body style=\"font:18px/1.5 'Segoe UI',Arial,sans-serif;color:#1a1a18;max-width:36em;margin:4em auto;padding:0 1em\">" +
    `<h1 style="font-weight:400;color:#2349a0">${esc(title)}</h1><p>${esc(text)}</p></body>`
  );
}

/**
 * @param {object} deps
 * @param {string} deps.dir                  where the client and sign-in live (userData/drive)
 * @param {Function} deps.fetch              fetch-compatible (Electron net.fetch in the app)
 * @param {(url: string) => Promise<void>} deps.openExternal  the system browser
 * @param {{isEncryptionAvailable(): boolean, encryptString(s): Buffer, decryptString(b): string}} deps.safeStorage
 */
function createAccount({ dir, fetch: fetchImpl, openExternal, safeStorage }) {
  const clientPath = path.join(dir, 'client.json');
  const tokenPath = path.join(dir, 'signin.bin');
  let drive = null;
  let relay = null;
  let flow = null; // { server, done: Promise }

  function readClient() {
    try {
      return google.parseClient(fs.readFileSync(clientPath, 'utf8'));
    } catch {
      return null;
    }
  }

  function readToken() {
    try {
      if (!safeStorage.isEncryptionAvailable()) return null;
      const data = JSON.parse(safeStorage.decryptString(fs.readFileSync(tokenPath)));
      return data && data.refreshToken ? data : null;
    } catch {
      return null;
    }
  }

  function writeToken(token) {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error(
        'This computer has no secure key store for the Google sign-in, so it cannot be kept. ' +
          '(On Linux, install and unlock a keyring such as GNOME Keyring.)'
      );
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tokenPath, safeStorage.encryptString(JSON.stringify(token)));
  }

  function forget() {
    drive = null;
    relay = null;
  }

  function state() {
    const client = readClient();
    const token = client ? readToken() : null;
    return {
      clientSaved: Boolean(client),
      clientId: client ? client.clientId : '',
      signedIn: Boolean(token),
      email: token ? token.email || '' : '',
      signingIn: Boolean(flow),
      // Google refused the saved sign-in the last time it was used (revoked,
      // or a week in "Testing"). The token file is still there, so without
      // this the laptop went on saying "Connected as …".
      lapsed: Boolean(token && drive && drive.authError),
      // ...and the two cases where connecting again does not help by itself:
      // an admin's block, and a sign-in client Google no longer has (found by
      // review: Settings told the owner to connect again, which cannot work).
      blocked: Boolean(token && drive && drive.authError === 'admin_policy_enforced'),
      clientGone: Boolean(token && drive && drive.authError === 'deleted_client'),
      scopeMissing: Boolean(token && drive && drive.authError === 'insufficient_scope'),
    };
  }

  /** Save the client file's text. A different client signs the laptop out:
   *  a sign-in belongs to the client it was made with. */
  function saveClient(text) {
    const client = google.parseClient(text);
    const previous = readClient();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      clientPath,
      JSON.stringify({ installed: { client_id: client.clientId, client_secret: client.clientSecret } })
    );
    if (previous && previous.clientId !== client.clientId) disconnect();
    forget();
    return state();
  }

  function disconnect() {
    try {
      fs.unlinkSync(tokenPath);
    } catch {
      // already gone
    }
    forget();
    return state();
  }

  /**
   * Sign in through the system browser. Resolves with the new state once
   * Google has redirected back, or rejects (refused, timed out, replaced by
   * a newer sign-in).
   */
  async function connect() {
    const client = readClient();
    if (!client) throw new Error('Load the Google client file first.');
    if (flow) flow.cancel(new Error('A newer sign-in replaced this one.'));

    const { verifier, challenge } = google.pkcePair();
    const expected = crypto.randomBytes(24).toString('base64url');
    let finish;
    const done = new Promise((resolve, reject) => {
      finish = { resolve, reject };
    });
    let redirectUri = '';
    let timer = null;
    let settled = false;
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const reply = (status, title, text) => {
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
        res.end(page(title, text));
      };
      if (url.pathname !== '/') return reply(404, 'Not found', 'Nothing here.');
      if (settled || url.searchParams.get('state') !== expected) {
        return reply(400, 'Not this sign-in', 'This page was not opened by Notation. Start again from Settings.');
      }
      if (url.searchParams.get('error')) {
        const why = `Google said: ${url.searchParams.get('error')}`;
        reply(200, 'Not connected', `${why}. You can close this tab and try again from Settings.`);
        return end(new Error(why));
      }
      try {
        const token = await google.exchangeCode(
          fetchImpl, client, url.searchParams.get('code') || '', verifier, redirectUri
        );
        writeToken(token);
        forget();
        const who = token.email ? ` as ${token.email}` : '';
        reply(200, 'Connected to Google Drive', `This laptop is signed in${who}. You can close this tab.`);
        end(null);
      } catch (err) {
        reply(200, 'Not connected', `${err.message} You can close this tab and try again from Settings.`);
        end(err);
      }
    });
    // This sign-in is the current one from this moment, before any await: a
    // second Connect click arriving while the listener is still starting must
    // find it, or both would run and the first would never finish.
    const mine = { cancel: (err) => end(err) };
    flow = mine;
    function end(err) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (flow === mine) flow = null;
      if (server.listening) server.close();
      if (err) finish.reject(err);
      else finish.resolve(state());
    }
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
    } catch (err) {
      end(new Error(`Could not start the sign-in on this computer (${err.message}).`));
      return done;
    }
    if (settled) {
      server.close(); // replaced while the listener was starting
      return done;
    }
    redirectUri = `http://127.0.0.1:${server.address().port}/`;
    timer = setTimeout(
      () => end(new Error('The sign-in was not finished within ten minutes. Try again.')),
      SIGN_IN_TIMEOUT_MS
    );
    try {
      await openExternal(google.authUrl(client, redirectUri, expected, challenge));
    } catch (err) {
      end(new Error(`Could not open the browser for the sign-in (${err.message}).`));
    }
    return done;
  }

  /** The relay, or null when the laptop is not connected. */
  function getRelay() {
    if (relay) return relay;
    const client = readClient();
    const token = client && readToken();
    if (!client || !token) return null;
    drive = new google.Drive({ fetch: fetchImpl, client, refreshToken: token.refreshToken });
    relay = new Relay({ drive });
    return relay;
  }

  return { state, saveClient, connect, disconnect, getRelay, ready: () => Boolean(getRelay()) };
}

module.exports = { createAccount, SIGN_IN_TIMEOUT_MS };
