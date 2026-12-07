'use strict';

// The laptop's Google Drive connection (src/main/drive/account.js): the client
// file, the sign-in through the system browser, and where the sign-in is kept.
// The browser is played by the test: it takes the URL the app opened, lets the
// fake Google "approve" it, and follows the redirect to the app's one-shot
// listener on 127.0.0.1, exactly as a real browser would.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAccount } = require('../../src/main/drive/account');
const { FakeGoogle } = require('./helpers/fakeGoogle');

const CLIENT_FILE = JSON.stringify({
  installed: { client_id: 'abc.apps.googleusercontent.com', client_secret: 'shh' },
});
const OTHER_CLIENT = JSON.stringify({
  installed: { client_id: 'other.apps.googleusercontent.com', client_secret: 'shh2' },
});

/** The OS key store: reversible, but never plain text on disk. */
const keyStore = (available = true) => ({
  isEncryptionAvailable: () => available,
  encryptString: (s) => Buffer.from(`sealed:${Buffer.from(s).toString('base64')}`),
  decryptString: (b) => Buffer.from(String(b).slice('sealed:'.length), 'base64').toString(),
});

function setup({ browser, available = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-account-'));
  const fake = new FakeGoogle({ email: 'owner@example.com' });
  const opened = [];
  const account = createAccount({
    dir,
    fetch: fake.fetch,
    openExternal: async (url) => {
      opened.push(url);
      if (browser) setImmediate(() => browser(url, fake));
    },
    safeStorage: keyStore(available),
  });
  return { dir, fake, account, opened };
}

/** A browser that approves and follows the redirect home. */
const approving = async (url, fake) => {
  await fetch(fake.approve(url));
};

test('nothing is ready until a client file is saved and the laptop signed in', async () => {
  const { account } = setup();
  assert.deepEqual(account.state(), {
    clientSaved: false, clientId: '', signedIn: false, email: '', signingIn: false, lapsed: false, scopeMissing: false, blocked: false,
    clientGone: false,
  });
  assert.equal(account.getRelay(), null);
  assert.equal(account.ready(), false);
  await assert.rejects(account.connect(), /Load the Google client file first/);
});

test('the sign-in round trip keeps the refresh token sealed, and the relay comes up', async () => {
  const { dir, account, fake } = setup({ browser: approving });
  account.saveClient(CLIENT_FILE);
  const state = await account.connect();
  assert.equal(state.signedIn, true);
  assert.equal(state.email, 'owner@example.com');
  assert.equal(state.signingIn, false);
  const sealed = fs.readFileSync(path.join(dir, 'signin.bin'), 'utf8');
  assert.match(sealed, /^sealed:/, 'kept through the OS key store');
  for (const token of fake.refreshTokens) {
    if (token !== 'fake-refresh') assert.ok(!sealed.includes(token), 'never in plain text');
  }
  assert.ok(account.ready());
  // The client secret is kept, but not the redirect URIs or anything else.
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'client.json'), 'utf8')).installed), [
    'client_id',
    'client_secret',
  ]);
});

test('the listener answers only its own sign-in, on loopback', async () => {
  let listener;
  const { account } = setup({
    browser: async (url) => {
      listener = new URL(new URL(url).searchParams.get('redirect_uri'));
      // A page that did not come from this sign-in (no state, wrong state).
      const bad = await fetch(`${listener.origin}/?code=x&state=forged`);
      assert.equal(bad.status, 400);
      const elsewhere = await fetch(`${listener.origin}/favicon.ico`);
      assert.equal(elsewhere.status, 404);
      // Then the owner says no.
      const u = new URL(url);
      await fetch(`${listener.origin}/?error=access_denied&state=${u.searchParams.get('state')}`);
    },
  });
  account.saveClient(CLIENT_FILE);
  await assert.rejects(account.connect(), /access_denied/);
  assert.equal(listener.hostname, '127.0.0.1');
  assert.equal(account.state().signedIn, false);
  await assert.rejects(fetch(listener.origin), 'the listener is closed afterwards');
});

test('a newer sign-in replaces one still waiting', async () => {
  const { account, opened } = setup();
  account.saveClient(CLIENT_FILE);
  const first = account.connect();
  await new Promise((r) => setImmediate(r));
  const second = account.connect();
  const secondEnds = assert.rejects(second, /Google said: cancelled/);
  await assert.rejects(first, /newer sign-in replaced/);
  assert.equal(account.state().signingIn, true);
  // Finish the second one by hand.
  while (opened.length < 2) await new Promise((r) => setImmediate(r));
  const u = new URL(opened.at(-1));
  await fetch(`${u.searchParams.get('redirect_uri')}?error=cancelled&state=${u.searchParams.get('state')}`);
  await secondEnds;
  assert.equal(account.state().signingIn, false);
});

test('two sign-ins started at once: the first is replaced, never left waiting', async () => {
  // The second click lands while the first listener is still starting.
  const { account, opened } = setup();
  account.saveClient(CLIENT_FILE);
  const first = account.connect();
  const second = account.connect();
  const secondEnds = assert.rejects(second, /Google said: no/);
  await assert.rejects(first, /newer sign-in replaced/);
  while (opened.length < 1) await new Promise((r) => setImmediate(r));
  assert.equal(opened.length, 1, 'only the live sign-in opens the browser');
  const u = new URL(opened[0]);
  await fetch(`${u.searchParams.get('redirect_uri')}?error=no&state=${u.searchParams.get('state')}`);
  await secondEnds;
});

test('a different client file signs the laptop out; the same one does not', async () => {
  const { account } = setup({ browser: approving });
  account.saveClient(CLIENT_FILE);
  await account.connect();
  account.saveClient(CLIENT_FILE);
  assert.equal(account.state().signedIn, true);
  account.saveClient(OTHER_CLIENT);
  assert.equal(account.state().signedIn, false, 'a sign-in belongs to the client it was made with');
  assert.equal(account.state().clientId, 'other.apps.googleusercontent.com');
});

test('a sign-in Google has revoked shows as lapsed, not "Connected as", until connected again', async () => {
  const { account, fake } = setup({ browser: approving });
  account.saveClient(CLIENT_FILE);
  await account.connect();
  assert.equal(account.state().lapsed, false);
  fake.refreshTokens.clear(); // revoked in the Google account, or a week in "Testing"
  await assert.rejects(account.getRelay().heartbeat(), /signed this laptop out of Drive/);
  assert.equal(account.state().signedIn, true, 'the token file is still there');
  assert.equal(account.state().lapsed, true);
  assert.equal(account.state().blocked, false, 'signed out, not blocked: connecting again fixes it');
  await account.connect();
  assert.equal(account.state().lapsed, false);
});

test('a Workspace admin block is told apart from a lapsed sign-in, in the same words everywhere', async () => {
  // Found by review: one cause, three wordings — Settings said "signed this
  // laptop out", the map said the same, and the meeting's card missed it.
  const { account, fake } = setup({ browser: approving });
  account.saveClient(CLIENT_FILE);
  await account.connect();
  fake.adminBlocked = true;
  await assert.rejects(account.getRelay().heartbeat(), /Workspace admin has blocked this app's access to Drive/);
  assert.equal(account.state().lapsed, true);
  assert.equal(account.state().blocked, true);
  const root = path.join(__dirname, '..', '..', 'src');
  const settings = fs.readFileSync(path.join(root, 'renderer', 'js', 'settings.js'), 'utf8');
  assert.match(settings, /s\.blocked[\s\S]{0,200}Workspace admin has blocked this app's access to Drive/);
  const generate = fs.readFileSync(path.join(root, 'renderer', 'js', 'generate.js'), 'utf8');
  assert.match(generate, /const blocked = \/Workspace admin has blocked\/\.test\(err\.message\);/);
  assert.match(generate, /signed this laptop out of Drive\|not connected to Google Drive\|Workspace admin has blocked/);
  const liveMap = fs.readFileSync(path.join(root, 'main', 'liveMap.js'), 'utf8');
  assert.ok(
    liveMap.indexOf('/Workspace admin has blocked/i') > -1 &&
      liveMap.indexOf('/Workspace admin has blocked/i') < liveMap.indexOf("cause.name === 'DriveAuthError'"),
    'the map names the block before it falls back to "signed out"'
  );
});

test('a sign-in client Google no longer has is told apart from a lapsed sign-in, everywhere', async () => {
  // Found by review (round 11): the laptop knew the client was gone, but
  // Settings said to connect again (which cannot work: the client file has
  // to be made again), the upload card offered no Settings, and the map
  // said "signed out".
  const { account, fake } = setup({ browser: approving });
  account.saveClient(CLIENT_FILE);
  await account.connect();
  fake.clientDeleted = true;
  await assert.rejects(account.getRelay().heartbeat(), /sign-in client this laptop uses no longer exists/);
  assert.equal(account.state().lapsed, true);
  assert.equal(account.state().clientGone, true);
  assert.equal(account.state().blocked, false);
  const root = path.join(__dirname, '..', '..', 'src');
  const settings = fs.readFileSync(path.join(root, 'renderer', 'js', 'settings.js'), 'utf8');
  assert.ok(
    settings.indexOf('s.clientGone') > -1 && settings.indexOf('s.clientGone') < settings.indexOf('s.lapsed)'),
    'Settings names a gone client before it falls back to "signed out"'
  );
  assert.match(settings, /s\.clientGone[\s\S]{0,200}no longer exists[\s\S]{0,200}SETUP_DRIVE\.md, step 1\.5/);
  const generate = fs.readFileSync(path.join(root, 'renderer', 'js', 'generate.js'), 'utf8');
  assert.match(generate, /Workspace admin has blocked\|sign-in client this laptop uses no longer exists\/i\.test\(failed\.message/);
  assert.match(generate, /const clientGone = \/sign-in client this laptop uses no longer exists\/\.test\(err\.message\);/);
  const liveMap = fs.readFileSync(path.join(root, 'main', 'liveMap.js'), 'utf8');
  assert.ok(
    liveMap.indexOf('/sign-in client this laptop uses no longer exists/i') > -1 &&
      liveMap.indexOf('/sign-in client this laptop uses no longer exists/i') < liveMap.indexOf("cause.name === 'DriveAuthError'"),
    'the map names a gone client before it falls back to "signed out"'
  );
});

test('disconnect forgets the sign-in and drops the relay', async () => {
  const { account } = setup({ browser: approving });
  account.saveClient(CLIENT_FILE);
  await account.connect();
  assert.ok(account.getRelay());
  account.disconnect();
  assert.equal(account.getRelay(), null);
  assert.equal(account.state().signedIn, false);
});

test('without an OS key store the sign-in is refused, not kept in the clear', async () => {
  const { dir, account } = setup({ browser: approving, available: false });
  account.saveClient(CLIENT_FILE);
  await assert.rejects(account.connect(), /no secure key store/);
  assert.equal(fs.existsSync(path.join(dir, 'signin.bin')), false);
});
