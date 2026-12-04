'use strict';

// homeClient through the Google Drive relay: a recording handed over while
// the home PC is unreachable, followed until it becomes a job, and the calls
// after that. Google is the fake in helpers/fakeGoogle.js; the home server's
// end is FakeGoogle.serve(), answering as the server's routes do.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const google = require('../../src/main/drive/google');
const { Relay } = require('../../src/main/drive/relay');
const { createJobMap } = require('../../src/main/drive/jobs');
const { FakeGoogle } = require('./helpers/fakeGoogle');

const CONFIG = require.resolve('../../src/main/config');
const LINK = require.resolve('../../src/main/drive/link');
const TRANSPORT = require.resolve('../../src/main/transport');
const HOME_CLIENT = require.resolve('../../src/main/homeClient');

const CLIENT = { clientId: 'abc.apps.googleusercontent.com', clientSecret: 'shh' };

/**
 * homeClient with Drive connected. `server(req)` plays the home server: it is
 * called for each request found in the folder while the laptop waits, and
 * returns {status, body}, or null to leave the request for later.
 */
function load({ relayMode = 'drive', server = null } = {}) {
  const fake = new FakeGoogle();
  const drive = new google.Drive({ fetch: fake.fetch, client: CLIENT, refreshToken: 'fake-refresh', chunk: 256 * 1024 });
  const serveNow = () => {
    if (server) fake.serve(server);
  };
  const relay = new Relay({ drive, sleep: async () => serveNow() });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-drive-'));
  const jobs = createJobMap(path.join(dir, 'jobs.json'));
  const stub = (p, exports) => {
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
  };
  stub(CONFIG, {
    get: () => ({
      mode: 'laptop',
      relayMode,
      serverUrl: 'http://home:8080',
      bearerToken: 'tok',
      configPath: '/x/laptop.env',
    }),
  });
  stub(LINK, { getAccount: () => ({ getRelay: () => relay }), getJobs: () => jobs });
  delete require.cache[TRANSPORT];
  delete require.cache[HOME_CLIENT];
  const homeClient = require(HOME_CLIENT);
  homeClient.__test.recentChecks.clear();
  homeClient.__test.resetHeartbeat();
  return { fake, homeClient, jobs, dir, relay };
}

function wav(dir) {
  const file = path.join(dir, 'meeting.wav');
  fs.writeFileSync(file, Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(300 * 1024)]));
  return file;
}

test.afterEach(() => {
  for (const p of [CONFIG, LINK, TRANSPORT, HOME_CLIENT]) delete require.cache[p];
});

test('an upload through Drive returns at once with a stand-in id, and asks for the AI too', async () => {
  const { fake, homeClient, jobs, dir } = load();
  const progress = [];
  const before = Date.now();
  const id = await homeClient.uploadMeeting(
    { details: { title: 'Sync' }, options: { skipAi: true, whisperModel: 'x' } },
    wav(dir),
    { onProgress: (sent, total) => progress.push([sent, total]) }
  );
  assert.match(id, /^drive:/);
  assert.ok(jobs.known(id.slice('drive:'.length)));
  const [req] = fake.byKind('req').map((f) => JSON.parse(f.content.toString()));
  assert.equal(req.method, 'POST');
  assert.equal(req.path, '/jobs');
  assert.equal(req.auth, 'Bearer tok');
  // Nobody may be at the laptop to click Start AI: the notes are made unattended.
  assert.deepEqual(JSON.parse(req.form.meeting).options, { skipAi: false, whisperModel: 'x' });
  assert.deepEqual(Object.keys(req.files), ['file']);
  assert.equal(req.files.file.type, 'audio/wav');
  // The recording waits a week for a home PC that is asleep.
  assert.ok(req.deadline - before >= 7 * 24 * 3600 * 1000 - 5000);
  assert.deepEqual(progress.at(-1), [300 * 1024 + 4, 300 * 1024 + 4]);
});

test('until the home PC collects it, the job says it is waiting, and why', async () => {
  const { fake, homeClient, dir } = load();
  const id = await homeClient.uploadMeeting({ details: {} }, wav(dir));
  let job = await homeClient.getJob(id);
  assert.equal(job.state, 'drive_waiting');
  assert.equal(job.id, id);
  assert.match(job.relayNote, /never checked Drive: connect Google Drive on its dashboard \(Overview\) too, with the same client file and Google account/);

  fake.heartbeat(Date.now() - 20 * 60 * 1000);
  homeClient.__test.recentChecks.clear();
  homeClient.__test.resetHeartbeat();
  job = await homeClient.getJob(id);
  assert.match(job.relayNote, /may be asleep or off, or signed out of Drive \(the Google Drive relay card on its dashboard says\)\. The recording waits safely/);

  fake.heartbeat(Date.now());
  homeClient.__test.recentChecks.clear();
  homeClient.__test.resetHeartbeat();
  job = await homeClient.getJob(id);
  assert.match(job.relayNote, /checks every half minute/);
});

test('a collected recording says when the home PC has gone quiet since, with a date past a week', async () => {
  // Found by review: a home PC that claimed it and then slept or restarted
  // left the meeting saying "taking it in" for good.
  const { fake, homeClient, dir } = load();
  const id = await homeClient.uploadMeeting({ details: {} }, wav(dir));
  fake.byKind('req')[0].appProperties.claimed = 'boot-x';
  fake.heartbeat(Date.now());
  homeClient.__test.recentChecks.clear();
  homeClient.__test.resetHeartbeat();
  let job = await homeClient.getJob(id);
  assert.match(job.relayNote, /has collected the recording from Google Drive and is taking it in/);

  fake.heartbeat(Date.now() - 20 * 60 * 1000);
  homeClient.__test.recentChecks.clear();
  homeClient.__test.resetHeartbeat();
  job = await homeClient.getJob(id);
  assert.match(job.relayNote, /collected the recording from Google Drive, but has not checked Drive since .* it may be asleep or off/);

  const eightDays = Date.now() - 8 * 24 * 60 * 60 * 1000;
  fake.heartbeat(eightDays);
  homeClient.__test.recentChecks.clear();
  homeClient.__test.resetHeartbeat();
  job = await homeClient.getJob(id);
  const month = new Date(eightDays).toLocaleString([], { month: 'short' });
  assert.ok(job.relayNote.includes(month), `the date, not only a weekday: ${job.relayNote}`);
});

test('checks through Drive are spaced out: a repeat within seconds is the last answer', async () => {
  const { fake, homeClient, dir } = load();
  const id = await homeClient.uploadMeeting({ details: {} }, wav(dir));
  const calls = fake.calls.length;
  const a = await homeClient.getJob(id);
  const mid = fake.calls.length;
  const b = await homeClient.getJob(id);
  assert.equal(a, b);
  assert.ok(mid > calls);
  assert.equal(fake.calls.length, mid, 'no second round of Google calls');
});

test('once collected, the stand-in id follows the real job, through Drive or direct', async () => {
  const seen = [];
  const { fake, homeClient, jobs, dir } = load({
    server: (req) => {
      seen.push(`${req.method} ${req.path}`);
      if (req.path === '/jobs/job-7') return { status: 200, body: { id: 'job-7', state: 'transcribing' } };
      return null;
    },
  });
  const id = await homeClient.uploadMeeting({ details: {} }, wav(dir));
  // The home PC wakes and collects it.
  fake.serve(() => ({ status: 202, body: { id: 'job-7' } }));
  assert.deepEqual(await homeClient.getJob(id), { id, state: 'queued' });
  assert.equal(jobs.jobId(id.slice('drive:'.length)), 'job-7');
  homeClient.__test.recentChecks.clear();
  // From now on the app's id keeps working; the server sees its own.
  assert.deepEqual(await homeClient.getJob(id), { id, state: 'transcribing' });
  assert.deepEqual(seen, ['GET /jobs/job-7']);
});

test('the home PC refusing the upload fails the job, and it stays failed', async () => {
  const { fake, homeClient, dir } = load();
  const id = await homeClient.uploadMeeting({ details: {} }, wav(dir));
  fake.serve(() => ({ status: 410, relay: true, body: { detail: 'This request reached the home server after the laptop stopped waiting.' } }));
  const job = await homeClient.getJob(id);
  assert.equal(job.state, 'failed');
  assert.equal(job.handover, true, 'the app offers Upload again, not Retry AI');
  assert.equal(
    job.error,
    'The home PC did not get to the recording within a week of it being sent, so it was set aside. ' +
      'Upload the recording again.'
  );
  // The answer was read once and is gone from Drive; the next check (and the
  // next start of the app) must not go back to waiting.
  assert.deepEqual(fake.byKind('res'), []);
  homeClient.__test.recentChecks.clear();
  assert.deepEqual(await homeClient.getJob(id), job);
});

test('a job the home PC has not collected cannot be emailed yet, and says so', async () => {
  const { homeClient, dir } = load();
  const id = await homeClient.uploadMeeting({ details: {} }, wav(dir));
  await assert.rejects(homeClient.postPdf(id, wav(dir)), /has not collected this recording from Google Drive yet/);
  await assert.rejects(homeClient.draftAnswers(id, ['q'], []), /has not collected this recording/);
});

test('health through Drive is the heartbeat: fresh, stale, or never', async () => {
  const { fake, homeClient } = load();
  await assert.rejects(homeClient.health(), /never checked Google Drive/);
  fake.heartbeat(Date.now() - 30 * 60 * 1000);
  await assert.rejects(homeClient.health(), /last checked Google Drive 30 min ago — it may be asleep or off, or signed out/);
  fake.heartbeat(Date.now() - 10 * 1000, '0.24.0');
  const h = await homeClient.health();
  assert.equal(h.ok, true);
  assert.equal(h.via, 'drive');
  assert.equal(h.version, '0.24.0');
});

test('a heartbeat Drive cannot show right now is not "never checked"', async () => {
  // Found by review: a failed look read as no heartbeat at all, and the owner
  // was told to set the home PC up again because of a Drive blip.
  const { fake, homeClient, dir } = load();
  fake.heartbeat(Date.now() - 10 * 1000);
  fake.fail('GET', /\/drive\/v3\/files\?q=/, 400, 1);
  await assert.rejects(homeClient.health(), (err) =>
    /Could not read the home server's heartbeat from Google Drive just now/.test(err.message) &&
    !/never checked/.test(err.message));
  const id = await homeClient.uploadMeeting({ details: {} }, wav(dir));
  homeClient.__test.resetHeartbeat();
  fake.fail('GET', /value%3D%27heartbeat%27/, 400, 1); // the heartbeat's listing only
  const job = await homeClient.getJob(id);
  assert.equal(job.state, 'drive_waiting');
  assert.match(job.relayNote, /could not read when the home PC last checked Drive just now .*the recording waits safely/);
  assert.doesNotMatch(job.relayNote, /never checked/);
  homeClient.__test.recentChecks.clear();
  assert.match((await homeClient.getJob(id)).relayNote, /checks every half minute/, 'looked at again, not remembered');
});

test('an upload whose local record cannot be saved is still an upload, not a failure', async () => {
  // Found by review: the request was already live, so the home PC would run
  // it, but the upload was reported failed and Upload again made the notes twice.
  const { fake, homeClient, jobs, dir } = load();
  jobs.sent = () => {
    throw new Error('EPERM: operation not permitted, rename');
  };
  const id = await homeClient.uploadMeeting({ details: { title: 'Ops' } }, wav(dir));
  assert.match(id, /^drive:/);
  assert.equal(fake.byKind('req').length, 1);
  fake.serve(() => ({ status: 202, body: { id: 'job-77' } }));
  homeClient.__test.recentChecks.clear();
  fake.serve(() => ({ status: 200, body: { id: 'job-77', state: 'queued' } }));
  const job = await homeClient.getJob(id);
  assert.equal(job.id, id);
  assert.equal(jobs.jobId(id.slice('drive:'.length)), 'job-77', 'the record is written when the answer is read');
});

test('an ordinary call goes through Drive and comes back as the route answered it', async () => {
  const { homeClient } = load({
    server: (req) => {
      assert.equal(req.auth, 'Bearer tok', 'the route checks the token, as over the network');
      if (req.path === '/live/config') return { status: 200, body: { map: { enabled: true } } };
      return { status: 404, body: { detail: 'no' } };
    },
  });
  assert.deepEqual(await homeClient.getLiveConfig(), { map: { enabled: true } });
});

test('in auto, a server that cannot be reached sends the next call through Drive', async (t) => {
  const real = globalThis.fetch;
  let healthOk = true;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/health') && healthOk) return new Response('{}', { status: 200 });
    throw new TypeError('fetch failed', { cause: new Error('connect ETIMEDOUT') });
  };
  t.after(() => {
    globalThis.fetch = real;
  });
  const { homeClient } = load({
    relayMode: 'auto',
    server: () => ({ status: 200, body: { id: 'j', state: 'ready' } }),
  });
  healthOk = true;
  await assert.rejects(homeClient.getJob('j'), /Could not reach the home server while checking job status \(connect ETIMEDOUT\)/);
  homeClient.__test.recentChecks.clear();
  assert.deepEqual(await homeClient.getJob('j'), { id: 'j', state: 'ready' });
});

test('each refusal says why in plain words and ends in what to do', async () => {
  const cases = [
    [{ status: 503, relay: true, body: { detail: 'The home server restarted while handling this. Try again.' } },
      /^The home PC restarted while it was taking the recording in\. Upload the recording again\.$/],
    [{ status: 401, body: { detail: 'Unauthorized' } },
      /did not accept this laptop's connection code\. Copy the code from the home PC's dashboard into Settings → Paste connection code/],
    [{ status: 400, relay: true, body: { detail: 'This laptop speaks a different relay version — update both.' } },
      /runs a different version of Notation.*Update both computers/],
    [{ status: 502, relay: true, body: { detail: 'The Drive relay could not read this request: boom' } },
      /could not read the recording from Google Drive \(The Drive relay could not read this request: boom\)\. Upload/],
    [{ status: 422, body: { detail: 'meeting: not valid JSON' } },
      /^The home PC did not take the recording: meeting: not valid JSON\. Upload the recording again\.$/],
  ];
  for (const [answer, expected] of cases) {
    const { fake, homeClient, dir } = load();
    const id = await homeClient.uploadMeeting({ details: {} }, wav(dir));
    fake.serve(() => answer);
    const job = await homeClient.getJob(id);
    assert.equal(job.state, 'failed');
    assert.equal(job.handover, true);
    assert.match(job.error, expected);
    for (const p of [CONFIG, LINK, TRANSPORT, HOME_CLIENT]) delete require.cache[p];
  }
});

test("an upload's answer stays in Drive until the job id is kept on disk", async () => {
  const { fake, homeClient, jobs, dir } = load();
  const id = await homeClient.uploadMeeting({ details: {} }, wav(dir));
  fake.serve(() => ({ status: 202, body: { id: 'job-7' } }));
  // The app stops (or the disk refuses) between reading the answer and
  // keeping it: the answer must still be there for the next look.
  const real = jobs.resolved;
  jobs.resolved = () => {
    throw new Error('disk full');
  };
  await assert.rejects(homeClient.getJob(id), /disk full/);
  assert.equal(fake.byKind('res').length, 1, 'the answer was not deleted');
  jobs.resolved = real;
  homeClient.__test.recentChecks.clear();
  assert.deepEqual(await homeClient.getJob(id), { id, state: 'queued' });
  assert.equal(jobs.jobId(id.slice('drive:'.length)), 'job-7');
  assert.deepEqual(fake.byKind('res'), [], 'deleted once kept');
});

test('collected but not answered yet says so; an answer that went missing fails the job, after a grace', async () => {
  const { fake, homeClient, dir } = load();
  const id = await homeClient.uploadMeeting({ details: {} }, wav(dir));
  const rid = id.slice('drive:'.length);
  const [req] = fake.byKind('req');
  req.appProperties.claimed = '1';
  let job = await homeClient.getJob(id);
  assert.equal(job.state, 'drive_waiting');
  assert.match(job.relayNote, /has collected the recording from Google Drive and is taking it in/);

  // Answered, and the answer then lost (deleted by hand, swept): the request
  // is gone and nothing is beside it.
  fake.files.delete(req.id);
  homeClient.__test.recentChecks.clear();
  job = await homeClient.getJob(id);
  assert.equal(job.state, 'drive_waiting', "Google's listings can lag: not believed at once");
  assert.ok(homeClient.__test.lostSince.has(rid));

  homeClient.__test.lostSince.set(rid, Date.now() - homeClient.__test.LOST_AFTER_MS - 1);
  homeClient.__test.recentChecks.clear();
  job = await homeClient.getJob(id);
  assert.equal(job.state, 'failed');
  assert.equal(job.handover, true);
  assert.equal(job.lost, true);
  assert.match(job.error, /answer did not come back through Google Drive.*under Jobs.*upload the recording again/);
  homeClient.__test.recentChecks.clear();
  assert.equal((await homeClient.getJob(id)).state, 'failed', 'and stays failed');
});

test('a request seen gone once and then back starts the lost-answer clock again', async () => {
  // One listing that lagged hours ago must not make a later lag fail the
  // meeting at once, and for good.
  const { fake, homeClient, dir } = load();
  const id = await homeClient.uploadMeeting({ details: {} }, wav(dir));
  const rid = id.slice('drive:'.length);
  const [req] = fake.byKind('req');
  fake.files.delete(req.id); // a listing that lags: the request looks gone
  homeClient.__test.recentChecks.clear();
  assert.equal((await homeClient.getJob(id)).state, 'drive_waiting');
  assert.ok(homeClient.__test.lostSince.has(rid));
  fake.files.set(req.id, req); // ...and is back
  homeClient.__test.recentChecks.clear();
  assert.equal((await homeClient.getJob(id)).state, 'drive_waiting');
  assert.equal(homeClient.__test.lostSince.has(rid), false, 'the clock is reset');
});

test('an answer that arrives between the two looks is not taken for lost', async () => {
  const { fake, homeClient, dir } = load();
  const id = await homeClient.uploadMeeting({ details: {} }, wav(dir));
  // The server answers just as the laptop asks whether the request is still
  // there: first look finds no answer, the request is then gone, and the
  // answer is in place.
  const relay = require(LINK).getAccount().getRelay();
  const realState = relay.requestState.bind(relay);
  relay.requestState = async (rid) => {
    fake.serve(() => ({ status: 202, body: { id: 'job-9' } }));
    return realState(rid);
  };
  assert.deepEqual(await homeClient.getJob(id), { id, state: 'queued' });
});

test("a relay failure on an ordinary call is an error, never the route's 503", async () => {
  const { homeClient } = load({
    server: () => ({ status: 503, relay: true, body: { detail: 'The home server restarted while handling this. Try again.' } }),
  });
  await assert.rejects(homeClient.getLiveConfig(), (err) =>
    err.status === undefined && /Google Drive relay failed while .*restarted while handling this/.test(err.message) &&
    // The cause rides along, so the meeting map can name it for the room.
    err.via === 'drive' && err.cause && err.cause.name === 'RelayError');
});

test("the relay's own 400 comes back marked as the relay's, for the map to name", async () => {
  const detail = 'This laptop speaks a different relay version — update both.';
  const { homeClient } = load({ server: () => ({ status: 400, relay: true, body: { detail } }) });
  await assert.rejects(homeClient.postLiveMap({ transcriptWindow: '[00] hi', attendees: [], previous: null, elapsedMin: 1 }),
    (err) => err.status === 400 && err.fromRelay === true && err.detail === detail);
  // A route's own 400, through the same relay, is not marked.
  for (const p of [CONFIG, LINK, TRANSPORT, HOME_CLIENT]) delete require.cache[p];
  const route = load({ server: () => ({ status: 400, body: { detail: 'bad window' } }) });
  await assert.rejects(route.homeClient.postLiveMap({ transcriptWindow: '[00] hi', attendees: [], previous: null, elapsedMin: 1 }),
    (err) => err.status === 400 && err.fromRelay === false);
});

test('a recording nobody collects within a week is taken back and the meeting says so', async () => {
  const { fake, homeClient, jobs, dir } = load();
  const id = await homeClient.uploadMeeting({ details: {} }, wav(dir));
  const rid = id.replace(/^drive:/, '');
  // Sent eight days ago, never claimed: the home PC never came back.
  const file = path.join(dir, 'jobs.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const { DRIVE_UPLOAD_DEADLINE_MS, DRIVE_LATE_SLACK_MS } = homeClient.__test;
  data[rid].at = Date.now() - DRIVE_UPLOAD_DEADLINE_MS - DRIVE_LATE_SLACK_MS - 1000;
  fs.writeFileSync(file, JSON.stringify(data));
  homeClient.__test.recentChecks.clear();
  const job = await homeClient.getJob(id);
  assert.equal(job.state, 'failed');
  assert.equal(job.handover, true);
  assert.match(job.error, /did not collect the recording within a week.*Upload it again once the home PC is on/);
  assert.equal(fake.byKind('req').length, 0, 'the request is taken back');
  assert.equal(fake.byKind('blob').length, 0, 'and the recording with it');
  assert.ok(jobs.failure(rid), 'and it stays failed');
});

test('a recording just past its week is given the hour of slack before it is taken back', async () => {
  // The home PC may be waking this minute, and the two clocks need not
  // agree: taking it back at the stroke of the week raced a claim.
  const { fake, homeClient, dir } = load();
  const id = await homeClient.uploadMeeting({ details: {} }, wav(dir));
  const rid = id.replace(/^drive:/, '');
  const file = path.join(dir, 'jobs.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const { DRIVE_UPLOAD_DEADLINE_MS, DRIVE_LATE_SLACK_MS } = homeClient.__test;
  data[rid].at = Date.now() - DRIVE_UPLOAD_DEADLINE_MS - DRIVE_LATE_SLACK_MS / 2;
  fs.writeFileSync(file, JSON.stringify(data));
  homeClient.__test.recentChecks.clear();
  const job = await homeClient.getJob(id);
  assert.equal(job.state, 'drive_waiting');
  assert.equal(fake.byKind('req').length, 1, 'still in Drive');
  assert.equal(fake.byKind('blob').length, 1);
});

test('a week-old recording the home PC has just claimed is left to run', async () => {
  const { fake, homeClient, dir } = load();
  const id = await homeClient.uploadMeeting({ details: {} }, wav(dir));
  const rid = id.replace(/^drive:/, '');
  const file = path.join(dir, 'jobs.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data[rid].at = Date.now() - homeClient.__test.DRIVE_UPLOAD_DEADLINE_MS * 2;
  fs.writeFileSync(file, JSON.stringify(data));
  fake.byKind('req')[0].appProperties.claimed = 'boot-x';
  homeClient.__test.recentChecks.clear();
  const job = await homeClient.getJob(id);
  assert.equal(job.state, 'drive_waiting');
  assert.equal(fake.byKind('req').length, 1);
});

// ---- Guarantees a review found no test for ------------------------------------

test("the relay's verdict on a wait that ran out reaches the caller, for the map to name", async () => {
  const { homeClient, relay } = load();
  let t = 1_000_000;
  relay.now = () => t;
  relay.sleep = async (ms) => { t += ms; };
  await assert.rejects(homeClient.getLiveConfig(), (err) =>
    err.relay === 'uncollected' && err.via === 'drive' &&
    /did not pick up this request from Google Drive in time .*\(while /.test(err.message));
});

test('a check that failed is asked again at once, not served from the last few seconds', async () => {
  let n = 0;
  const { homeClient } = load({
    server: (req) => {
      if (req.path !== '/jobs/job-7') return null;
      n += 1;
      return n === 1
        ? { status: 503, relay: true, body: { detail: 'The home server restarted while handling this. Try again.' } }
        : { status: 200, body: { id: 'job-7', state: 'transcribing' } };
    },
  });
  await assert.rejects(homeClient.getJob('job-7'), /restarted while handling this/);
  assert.deepEqual(await homeClient.getJob('job-7'), { id: 'job-7', state: 'transcribing' });
  assert.equal(n, 2);
});

test('Retry summary makes the next check ask the home PC, not repeat "ready"', async () => {
  let state = 'ready';
  const { homeClient } = load({
    server: (req) => {
      if (req.method === 'POST' && req.path === '/jobs/job-7/summarize') {
        // The route's real answer (routes/monitor.py): 200, and the job
        // reads `summarizing` from the moment the run is queued.
        state = 'summarizing';
        return { status: 200, body: { ok: true, id: 'job-7', queued: true } };
      }
      if (req.path === '/jobs/job-7') return { status: 200, body: { id: 'job-7', state } };
      return null;
    },
  });
  assert.equal((await homeClient.getJob('job-7')).state, 'ready');
  await homeClient.retrySummary('job-7');
  assert.equal((await homeClient.getJob('job-7')).state, 'summarizing');
});

test('every wait through Drive allows the home PC a look, and none is shorter than the floor', () => {
  const { homeClient } = load();
  const { driveTimeout, DRIVE_SLACK_MS, DRIVE_FLOOR_MS } = homeClient.__test;
  assert.equal(driveTimeout(5000), DRIVE_FLOOR_MS, 'a five-second call still waits out a 30 s idle look and the call');
  assert.equal(driveTimeout(60000), 60000 + DRIVE_SLACK_MS);
  assert.equal(driveTimeout(undefined), 15 * 60 * 1000, 'a call with no time limit of its own still ends');
});

test('Retry summary on a Drive meeting follows it again in the background', async () => {
  let state = 'ready';
  const { fake, homeClient, jobs, dir } = load({
    server: (req) => {
      if (req.method === 'POST' && req.path === '/jobs/job-7/summarize') {
        // The route's real answer (routes/monitor.py): 200, and the job
        // reads `summarizing` from the moment the run is queued.
        state = 'summarizing';
        return { status: 200, body: { ok: true, id: 'job-7', queued: true } };
      }
      if (req.path === '/jobs/job-7') return { status: 200, body: { id: 'job-7', state } };
      return null;
    },
  });
  const id = await homeClient.uploadMeeting({ details: {} }, wav(dir));
  fake.serve(() => ({ status: 202, body: { id: 'job-7' } }));
  await homeClient.getJob(id);
  const rid = id.slice('drive:'.length);
  jobs.settled(rid, 'ready');
  assert.deepEqual(jobs.following(), []);
  await homeClient.retrySummary(id);
  assert.deepEqual(jobs.following(), [id]);
});

test('a recording whose record was lost is still taken back after its week, dated by its id', async (t) => {
  const { fake, homeClient, dir } = load();
  const id = await homeClient.uploadMeeting({ details: {} }, wav(dir));
  // The record is gone (it could not be saved, and the app restarted).
  for (const name of ['jobs.json', 'jobs.json.bak']) fs.rmSync(path.join(dir, name), { force: true });
  const { DRIVE_UPLOAD_DEADLINE_MS, DRIVE_LATE_SLACK_MS } = homeClient.__test;
  const realNow = Date.now;
  const later = realNow() + DRIVE_UPLOAD_DEADLINE_MS + DRIVE_LATE_SLACK_MS + 60000;
  Date.now = () => later;
  t.after(() => { Date.now = realNow; });
  homeClient.__test.recentChecks.clear();
  const job = await homeClient.getJob(id);
  assert.equal(job.state, 'failed');
  assert.match(job.error, /did not collect the recording within a week/);
  assert.equal(fake.byKind('req').length, 0);
  assert.equal(fake.byKind('blob').length, 0);
});

test('an ask\'s longest wait counts Drive\'s slack, for the GPU lock to remember an abandoned one by', () => {
  const { homeClient } = load();
  const { DRIVE_SLACK_MS } = homeClient.__test;
  assert.ok(homeClient.askLimitMs(250000) >= 250000 + DRIVE_SLACK_MS);
  assert.ok(homeClient.askLimitMs(110000) > 110000 + DRIVE_SLACK_MS - 1);
  // Found by review (round 11, H3): a margin over the ask's own limit, for
  // its abort to land and its `finally` to run before the lock forgets it.
  const { driveTimeout } = homeClient.__test;
  for (const ms of [110000, 250000, 5000]) {
    assert.ok(homeClient.askLimitMs(ms) >= Math.max(ms, driveTimeout(ms)) + 5000, `margin at ${ms}`);
  }
});
