'use strict';

// Recordings sent through Drive are followed from the main process until they
// settle (src/main/drive/follower.js), whichever meeting the window has open —
// and the notification says what actually happened (jobNotifier.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createFollower } = require('../../src/main/drive/follower');
const { createJobMap } = require('../../src/main/drive/jobs');
const { createJobNotifier, noteFor } = require('../../src/main/jobNotifier');

function jobMap(now = () => Date.now()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'follow-'));
  return createJobMap(path.join(dir, 'jobs.json'), now);
}

test('a meeting the window has left is still followed, announced, and then let go', async () => {
  const jobs = jobMap();
  const a = jobs.sent('ra'); // meeting A: sent from work, then a new meeting started
  const b = jobs.sent('rb');
  const states = { [a]: 'drive_waiting', [b]: 'transcribing' };
  const asked = [];
  const shown = [];
  const notify = createJobNotifier({ show: (n) => shown.push(n) });
  const follower = createFollower({
    jobs: () => jobs,
    getJob: async (id) => {
      asked.push(id);
      return { id, state: states[id], summary: states[id] === 'ready' ? { a: 1 } : null };
    },
    observe: (id, job) => notify(id, job, { focused: false }),
    ready: () => true,
  });
  await follower.tick();
  assert.deepEqual(asked, [a, b], 'oldest first, both meetings');
  states[a] = 'ready';
  await follower.tick();
  assert.deepEqual(shown.map((n) => [n.jobId, n.title]), [[a, 'Your meeting notes are ready']]);
  asked.length = 0;
  await follower.tick();
  assert.deepEqual(asked, [b], 'a settled meeting is no longer asked about');
  assert.deepEqual(jobs.following(), [b]);
});

test('nothing is asked while the laptop is not connected to Drive, and a failed look is tried next time', async () => {
  const jobs = jobMap();
  const a = jobs.sent('ra');
  let connected = false;
  let fail = true;
  const asked = [];
  const follower = createFollower({
    jobs: () => jobs,
    getJob: async (id) => {
      asked.push(id);
      if (fail) throw new Error('Google Drive did not answer');
      return { id, state: 'queued' };
    },
    observe: () => {},
    ready: () => connected,
  });
  await follower.tick();
  assert.deepEqual(asked, []);
  connected = true;
  await follower.tick();
  fail = false;
  await follower.tick();
  assert.deepEqual(asked, [a, a]);
});

test('refused, old and already-settled recordings are not followed', () => {
  let now = Date.now();
  const jobs = jobMap(() => now);
  jobs.sent('old');
  now += 9 * 24 * 3600 * 1000; // past the week a recording can wait, plus a day
  jobs.sent('refused');
  jobs.failed('refused', 'too late');
  jobs.sent('done');
  jobs.resolved('done', 'job-1');
  jobs.settled('done', 'ready');
  const live = jobs.sent('live');
  jobs.resolved('live', 'job-2');
  assert.deepEqual(jobs.following(), [live]);
  // Resolving keeps what was recorded before (a settled mark is never lost).
  jobs.resolved('done', 'job-1');
  assert.ok(!jobs.following().includes('drive:done'));
});

test('a ready job whose AI step failed says so instead of "notes are ready"', () => {
  const failed = noteFor({ state: 'ready', summary: null, summaryError: 'Claude CLI failed: usage limit' });
  assert.equal(failed.title, 'The notes could not be written');
  assert.match(failed.body, /^The transcript is ready, but the AI step failed: Claude CLI failed: usage limit\. Open Notation and press Retry summary\.$/);
  const noQuestions = noteFor({ state: 'ready', summary: { a: 1 }, questionsError: 'timeout' });
  assert.equal(noQuestions.title, 'Your meeting notes are ready');
  assert.match(noQuestions.body, /questions asked could not be picked out/);
});

// ---- The status pill follows the setting being checked -------------------------

test('set to Directly only, unreachable, with Drive connected: the pill names the route and the fix', async (t) => {
  // Found by review: the popover never said which way it was trying, and at
  // work "Directly only" was the whole reason, with Drive sitting unused.
  const CONFIG = require.resolve('../../src/main/config');
  const HOME = require.resolve('../../src/main/homeClient');
  const TRANSPORT = require.resolve('../../src/main/transport');
  const SSE = require.resolve('../../src/main/sseClient');
  const stub = (p, exports) => {
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
  };
  stub(CONFIG, { get: () => ({ mode: 'laptop', relayMode: 'direct', serverUrl: 'http://home:8080', bearerToken: 'tok' }) });
  stub(HOME, { health: () => Promise.reject(new Error('Could not reach the home server while checking it (fetch failed).')) });
  stub(TRANSPORT, { driveReady: () => true });
  delete require.cache[SSE];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('no network in this test');
  };
  const sse = require(SSE);
  t.after(() => {
    sse.stop();
    globalThis.fetch = realFetch;
    for (const p of [CONFIG, HOME, TRANSPORT, SSE]) delete require.cache[p];
  });
  sse.start(() => ({ isDestroyed: () => false, webContents: { send: () => {} } }));
  await new Promise((r) => setTimeout(r, 30));
  const st = sse.getStatus();
  assert.equal(st.relayMode, 'direct');
  assert.equal(st.reachability, 'unreachable');
  assert.match(st.reason, /Directly only: set it to Automatically to go through Drive/);
});

test('"Through Google Drive only" never opens the direct event stream, and the pill says why it is down', async (t) => {
  const CONFIG = require.resolve('../../src/main/config');
  const HOME = require.resolve('../../src/main/homeClient');
  const SSE = require.resolve('../../src/main/sseClient');
  const stub = (p, exports) => {
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
  };
  let healthAnswer = () => Promise.reject(new Error('The home server has never checked Google Drive — connect Drive on its dashboard.'));
  stub(CONFIG, { get: () => ({ mode: 'laptop', relayMode: 'drive', serverUrl: 'http://home:8080', bearerToken: 'tok' }) });
  stub(HOME, { health: () => healthAnswer() });
  delete require.cache[SSE];
  const realFetch = globalThis.fetch;
  const fetched = [];
  globalThis.fetch = async (url) => {
    fetched.push(String(url));
    throw new Error('no network in this test');
  };
  const sse = require(SSE);
  t.after(() => {
    sse.stop();
    globalThis.fetch = realFetch;
    for (const p of [CONFIG, HOME, SSE]) delete require.cache[p];
  });
  const sent = [];
  sse.start(() => ({ isDestroyed: () => false, webContents: { send: (_c, payload) => sent.push(payload) } }));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(fetched, [], 'no direct /events at home while checking the Drive setting');
  let st = sse.getStatus();
  assert.equal(st.reachability, 'unreachable');
  assert.equal(st.via, 'drive');
  assert.match(st.reason, /never checked Google Drive — connect Drive on its dashboard/);

  healthAnswer = () => Promise.resolve({ ok: true, configured: true, via: 'drive', version: '0.24.0' });
  sse.restart();
  await new Promise((r) => setTimeout(r, 20));
  st = sse.getStatus();
  assert.equal(st.reachability, 'ok');
  assert.equal(st.via, 'drive');
  assert.equal(st.reason, null);
});

test('a failed job says which way on: Retry AI with a transcript, upload again without', () => {
  const noTranscript = noteFor({ state: 'failed', error: 'The home server restarted before the recording was transcribed. Upload it again.' });
  assert.equal(noTranscript.title, 'The home PC could not transcribe the recording');
  const withTranscript = noteFor({ state: 'failed', transcript: { text: 'x' }, error: null });
  assert.equal(withTranscript.title, 'The home PC could not finish the notes');
  assert.match(withTranscript.body, /transcript is safe.*Retry AI/);
  const lost = noteFor({ state: 'failed', handover: true, lost: true, error: 'The home PC collected the recording, but…' });
  assert.equal(lost.title, 'The home PC took the recording, but its answer went missing');
  assert.match(lost.body, /under Jobs.*press Upload again\.$/, 'what to do, whole');
  assert.ok(lost.body.length <= 180);
  const refused = noteFor({ state: 'failed', handover: true, error: 'Set aside.' });
  assert.equal(refused.title, 'The recording did not reach the home PC');
});

test('a long reason is cut at a word, never mid-word', () => {
  const long = `${'The AI step failed because the model on the home server ran out of room; '.repeat(3)}see the log on the dashboard.`;
  const note = noteFor({ state: 'ready', summary: null, summaryError: long });
  assert.doesNotMatch(note.body, /dashboar\./);
  assert.match(note.body, /…/);
  assert.doesNotMatch(note.body, /…\./, 'no full stop after the ellipsis');
});

test('only the job on screen, in a window in front, counts as watched', () => {
  // ipc.js hands the notifier "focused" only for the window's own job: a job
  // followed in the background must still notify while another is on screen.
  const ipc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'ipc.js'), 'utf8');
  assert.match(ipc, /const watched = \(jobId\) => windowFocused\(\) && jobId === windowJob;/);
  // The follower also says where a job it has not looked at yet stood: it
  // lists only recordings that had not settled, so finding one finished on
  // its first look is news (found by review: notes finished while the app
  // was closed gave no notice).
  assert.match(ipc, /observe: \(jobId, job\) => observeJob\(jobId, job, \{ focused: watched\(jobId\), unseen: 'pending' \}\)/);
  // The window's own check too: a job that answered "ready" just after New
  // meeting was recorded as seen, and its notification never came. Found by
  // review.
  const focusedArgs = ipc.match(/focused: [^}]+\}/g) || [];
  assert.deepEqual(focusedArgs, ['focused: watched(jobId) }', "focused: watched(jobId), unseen: 'pending' }", 'focused: true }']);
  // ...and "on screen" is what the window SHOWS, reported on every change,
  // never the job it last asked about: that stayed set after New meeting, so
  // the previous meeting's notification was held back. Found by review.
  const assigns = ipc.match(/(?<!let )windowJob = [^;]+;/g) || [];
  assert.deepEqual(assigns, ["windowJob = typeof jobId === 'string' && jobId ? jobId : null;"]);
  assert.match(ipc, /handle\(CHANNELS\.JOB_SHOWN, async \(jobId\) => \{\n    windowJob = /);
  const app = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'renderer', 'js', 'app.js'), 'utf8');
  assert.match(app, /persist\(\) \{[\s\S]*?reportShownJob\(state\);[\s\S]*?\n    \},/);
});

test('a notification names its meeting, kept with the upload for a Drive job', () => {
  // Found by review: hours later, "Your meeting notes are ready" said not
  // which meeting, and a Drive job has no meeting of its own until answered.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-jobs-'));
  const jobs = createJobMap(path.join(dir, 'jobs.json'));
  const id = jobs.sent('abc-000000000001', '  Board review  '.trim());
  assert.equal(jobs.title('abc-000000000001'), 'Board review');
  jobs.failed('abc-000000000001', 'Set aside.');
  assert.equal(jobs.title('abc-000000000001'), 'Board review', 'kept when it fails');
  assert.equal(jobs.title('nope'), '');

  const shown = [];
  const notify = createJobNotifier({ show: (n) => shown.push(n) });
  notify(id, { state: 'drive_waiting', meetingTitle: 'Board review' }, { focused: false });
  notify(id, { state: 'ready', summary: { keyTakeaways: ['x'] }, meetingTitle: 'Board review' }, { focused: false });
  assert.equal(shown.length, 1);
  assert.match(shown[0].body, /^Board review: Open Notation to review/);
  assert.equal(shown[0].jobId, id, 'the click knows which meeting to open');
  // No title: the body as it was.
  notify('j2', { state: 'queued' }, { focused: false });
  notify('j2', { state: 'ready', summary: { keyTakeaways: ['x'] } }, { focused: false });
  assert.match(shown[1].body, /^Open Notation to review/);
});

test('the main process tells the window where followed jobs stand, and opens the one clicked', () => {
  const ipc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'ipc.js'), 'utf8');
  assert.match(ipc, /webContents\.send\(CHANNELS\.JOB_OPEN, jobId\)/);
  // How it ended rides along with the state: History said "Notes ready" for
  // a job whose AI step had failed (found by review).
  assert.match(ipc, /const observeJob = \(jobId, job, opts\) => \{[\s\S]*?webContents\.send\(CHANNELS\.JOB_FOLLOWED, \{ jobId, state: job\.state, \.\.\.jobOutcome\(job\) \}\)/);
  const { jobOutcome } = require('../../src/main/jobNotifier');
  assert.deepEqual(jobOutcome({ state: 'ready', summaryError: 'model gone', summary: {} }),
    { summaryError: 'model gone', questionsError: '', error: '', handover: false, lost: false });
  assert.deepEqual(jobOutcome({ state: 'failed', error: 'x'.repeat(5000), handover: true }),
    { summaryError: '', questionsError: '', error: 'x'.repeat(2000), handover: true, lost: false });
  assert.equal(jobOutcome({ state: 'transcribing', error: 'stale' }).error, '', 'only a failed job carries its error');
  // The window's own look settles a finished Drive job too, or notes watched
  // arriving and the app closed within the follower's minute were announced
  // again on the next launch (found by review).
  assert.match(ipc, /handle\(CHANNELS\.JOB_STATUS[\s\S]*?isDriveId\(jobId\) && job && FOLLOW_SETTLED\.has\(job\.state\)[\s\S]*?\.settled\(ridOf\(jobId\), job\.state, \{ askedAt \}\)/);
  const home = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'homeClient.js'), 'utf8');
  assert.match(home, /link\.getJobs\(\)\.sent\(rid, title\)/);
});

test('a torn jobs file does not lose which job each recording became', () => {
  // Found by review: the file was rewritten in place and read back as empty
  // when torn, so the next upload saved over every meeting's job.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-torn-'));
  const file = path.join(dir, 'jobs.json');
  const jobs = createJobMap(file);
  for (let i = 0; i < 3; i += 1) {
    jobs.sent(`r${i}`);
    jobs.resolved(`r${i}`, `job-${i}`);
  }
  const whole = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, whole.slice(0, Math.floor(whole.length / 2))); // power lost mid-write
  jobs.sent('r3');
  assert.deepEqual([0, 1, 2].map((i) => jobs.jobId(`r${i}`)), ['job-0', 'job-1', 'job-2']);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['jobs.json', 'jobs.json.bak'], 'no temporary file left behind');
});

test('the jobs file is never written where it is read: beside it, then renamed over', (t) => {
  // The torn-file test above survives an in-place write while the .bak is
  // whole; this one pins the rule itself.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-rename-'));
  const file = path.join(dir, 'jobs.json');
  const jobs = createJobMap(file);
  const written = [];
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (target, ...rest) => {
    written.push(String(target));
    return write(target, ...rest);
  });
  jobs.sent('r1');
  jobs.resolved('r1', 'job-1');
  assert.ok(written.length >= 2);
  assert.ok(!written.includes(file) && !written.includes(`${file}.bak`), `written in place: ${written.join(', ')}`);
  assert.equal(jobs.jobId('r1'), 'job-1');
});

test('one meeting whose look keeps failing does not silence the ones after it, and one tick runs at a time', async () => {
  const jobs = jobMap();
  const a = jobs.sent('ra');
  const b = jobs.sent('rb');
  const shown = [];
  const notify = createJobNotifier({ show: (n) => shown.push(n) });
  let release;
  let held = false;
  let looks = 0;
  let bState = 'transcribing';
  const follower = createFollower({
    jobs: () => jobs,
    getJob: async (id) => {
      looks += 1;
      if (held) {
        held = false; // only the first look of the tick waits
        await new Promise((r) => { release = r; });
      }
      if (id === a) throw new Error('Google Drive did not answer');
      return { id, state: bState, summary: bState === 'ready' ? { a: 1 } : null };
    },
    observe: (id, job) => notify(id, job, { focused: false }),
    ready: () => true,
  });
  await follower.tick();
  bState = 'ready';
  await follower.tick();
  assert.deepEqual(shown.map((n) => n.jobId), [b], 'B is announced though A failed first, every time');
  // A tick still waiting on Google: the next one does not start beside it.
  held = true;
  looks = 0;
  const first = follower.tick();
  await follower.tick();
  assert.equal(looks, 1, 'the second tick did not ask while the first waits');
  release();
  await first;
});

test('a record the disk will not take is still followed and dated, and written with the next save that works', () => {
  // Found by review: when jobs.json could not be saved, the recording was
  // never followed in the background (no notification) and never taken
  // back after a week.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'follow-'));
  const blocker = path.join(dir, 'state');
  fs.writeFileSync(blocker, 'a file where the folder should be');
  const now = 5_000_000;
  const jobs = createJobMap(path.join(blocker, 'jobs.json'), () => now);
  assert.throws(() => jobs.sent('ra', 'Ops'));
  assert.deepEqual(jobs.following(), ['drive:ra'], 'followed this session');
  assert.equal(jobs.sentAt('ra'), now, 'and dated, for the week deadline');
  assert.equal(jobs.title('ra'), 'Ops');
  fs.unlinkSync(blocker); // the disk takes it again
  jobs.resolved('ra', 'job-1');
  // Read back through the SAME map, as the running app does: the copy held
  // in memory is dropped once a save works, or it shadows every later save.
  assert.equal(jobs.jobId('ra'), 'job-1', 'the running app sees the save');
  jobs.sent('rb', 'Board');
  assert.equal(jobs.title('rb'), 'Board', 'and every save after it');
  const reread = createJobMap(path.join(blocker, 'jobs.json'));
  assert.equal(reread.jobId('ra'), 'job-1');
  assert.equal(reread.title('ra'), 'Ops', 'the unsaved record went out with the next save');
});

test('a recording with no record at all is dated by its rid', () => {
  const { newRid } = require('../../src/main/drive/relay');
  const { ridTime } = require('../../src/main/drive/jobs');
  const before = Date.now();
  const rid = newRid();
  assert.ok(ridTime(rid) >= before && ridTime(rid) <= Date.now());
  assert.equal(ridTime('not-a-rid!'), null);
  const jobs = jobMap();
  assert.equal(jobs.sentAt(rid), ridTime(rid), 'unknown: dated by its rid');
  jobs.sent(rid);
  jobs.resolved(rid, 'job-1');
  assert.equal(jobs.sentAt(rid), null, 'answered: no longer waiting');
});

test('a re-run on a settled meeting is followed again, and its notes announced', async () => {
  // Found by review: Retry summary on a meeting the owner then moved on from
  // was never followed; no notification, and History said "working on it".
  const jobs = jobMap();
  const a = jobs.sent('ra');
  jobs.resolved('ra', 'job-1');
  let state = 'ready';
  const shown = [];
  const notify = createJobNotifier({ show: (n) => shown.push(n) });
  const follower = createFollower({
    jobs: () => jobs,
    getJob: async (id) => ({ id, state, summary: { a: 1 } }),
    observe: (id, job) => notify(id, job, { focused: false, unseen: 'pending' }),
    ready: () => true,
  });
  await follower.tick();
  assert.deepEqual(jobs.following(), []);
  shown.length = 0;
  // Retry summary (ipc.js tells the notifier the AI runs again; homeClient
  // marks the record).
  jobs.rerun('ra');
  notify(a, { state: 'summarizing' }, { focused: true });
  assert.deepEqual(jobs.following(), [a]);
  // The home PC reads `summarizing` from the moment it queues the re-run
  // (routes/monitor.py), however long another meeting holds its worker...
  state = 'summarizing';
  await follower.tick();
  assert.equal(shown.length, 0, 'the run under way is not news');
  assert.deepEqual(jobs.following(), [a], 'and is still followed');
  // ...so `ready` after a re-run is the re-run's own notes.
  state = 'ready';
  await follower.tick();
  assert.equal(shown.length, 1, 'ready after a re-run is news');
  assert.deepEqual(jobs.following(), [], 'and settled again');
  jobs.sent('rx');
  jobs.failed('rx', 'refused');
  jobs.rerun('rx');
  assert.ok(!jobs.following().includes('drive:rx'), 'a refused recording has nothing to re-run');
});

test('notes finished while the app was closed are announced on the first look, unless on screen', async () => {
  // Found by review: the first look was never news, so notes finished
  // overnight for a meeting no longer on screen gave no notice at all.
  const jobs = jobMap();
  const a = jobs.sent('ra');
  const b = jobs.sent('rb');
  const shown = [];
  const notify = createJobNotifier({ show: (n) => shown.push(n) });
  const onScreen = b;
  // The window's own look at the meeting it shows comes first (the
  // follower's first look waits for it), and is not news.
  assert.equal(notify(b, { id: b, state: 'ready', summary: { a: 1 } }, { focused: true }), null);
  const follower = createFollower({
    jobs: () => jobs,
    getJob: async (id) => ({ id, state: 'ready', summary: { a: 1 } }),
    observe: (id, job) => notify(id, job, { focused: id === onScreen, unseen: 'pending' }),
    ready: () => true,
  });
  await follower.tick();
  assert.deepEqual(shown.map((n) => n.jobId), [a]);
  // A job first seen still running is not news either.
  assert.equal(notify('drive:rc', { state: 'transcribing' }, { focused: false, unseen: 'pending' }), null);
});

test('the follower waits a moment before its first look, for the window to say what it shows', async () => {
  const jobs = jobMap();
  jobs.sent('ra');
  const asked = [];
  const follower = createFollower({
    jobs: () => jobs,
    getJob: async (id) => { asked.push(id); return { id, state: 'queued' }; },
    observe: () => {},
    ready: () => true,
    everyMs: 60000,
    firstMs: 300,
  });
  follower.start();
  assert.deepEqual(asked, [], 'not at once');
  // Not on the next turn either: the window says what it shows within a
  // moment of opening, and the first look must come after that.
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(asked, [], 'still waiting for the window');
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(asked, ['drive:ra']);
  follower.stop();
  assert.equal(require('../../src/main/drive/follower').FIRST_MS, 15000, 'fifteen seconds in the app');
});

test('an upload through Drive says it is waiting in Drive, and says when it is riding out trouble', () => {
  // ipc.js runs under Electron, so its wiring is read: the first state after
  // a Drive upload is "waiting in Drive", not "the home server is working on
  // it", and a retry is shown instead of a frozen percentage — worded for an
  // error answer as well as no answer (found by review: a 503 was "did not
  // answer").
  const ipc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'ipc.js'), 'utf8');
  assert.match(ipc, /state: jobId\.startsWith\('drive:'\) \? 'drive_waiting' : 'queued',/);
  assert.match(ipc, /if \(info && info\.retrying\) \{[\s\S]{0,400}Google Drive is having trouble ` \+\s*`\(\$\{info\.retrying\}\); trying again — keep Notation open\.`/);
  assert.doesNotMatch(ipc, /Google Drive did not answer ` \+/);
});

test('a re-run on a meeting sent more than a week ago is followed: the re-run is dated from now', () => {
  // A meeting reopened from History weeks later and retried: following()
  // keeps only the last eight days, so an undated re-run was never followed.
  let now = 1_000_000_000;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'follow-'));
  const jobs = createJobMap(path.join(dir, 'jobs.json'), () => now);
  jobs.sent('ra', 'Board');
  jobs.resolved('ra', 'job-1');
  jobs.settled('ra', 'ready');
  now += 30 * 24 * 60 * 60 * 1000;
  jobs.rerun('ra');
  assert.deepEqual(jobs.following(), ['drive:ra']);
});

test('an old "ready" asked for before a Retry and answered after it settles nothing', async () => {
  // Found by review (round 11): the window's look at a just-reopened failed
  // meeting was still out when the owner pressed Retry; its old answer landed
  // after, marked the re-run settled while the home PC was summarizing, and
  // the re-run was never followed or announced.
  let now = 1_000_000;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'follow-'));
  const jobs = createJobMap(path.join(dir, 'jobs.json'), () => now);
  jobs.sent('ra', 'Bed management');
  jobs.resolved('ra', 'job-1');
  jobs.settled('ra', 'ready');
  // The window's look is asked…
  now += 1000;
  const asked = jobs.stamp();
  // …Retry goes in before it answers…
  now += 1000;
  jobs.rerun('ra');
  // …and the old answer lands.
  now += 1000;
  jobs.settled('ra', 'ready', { askedAt: asked });
  assert.deepEqual(jobs.following(), ['drive:ra'], 'the re-run is still followed');
  // The follower's own look, asked after the Retry, settles it as usual.
  let state = 'ready';
  let lateAnswer = null;
  const follower = createFollower({
    jobs: () => jobs,
    getJob: async (id) => {
      if (lateAnswer) { const a = lateAnswer; lateAnswer = null; await a(); }
      return { id, state, summary: { a: 1 } };
    },
    observe: () => {},
    ready: () => true,
  });
  // A follower look asked before a second Retry is no different.
  lateAnswer = async () => { now += 1000; jobs.rerun('ra'); now += 1000; };
  await follower.tick();
  assert.deepEqual(jobs.following(), ['drive:ra'], 'the follower\'s stale answer settles nothing either');
  now += 1000;
  state = 'ready';
  await follower.tick();
  assert.deepEqual(jobs.following(), [], 'a look asked after the re-run settles it');
});

test('the window\'s own look passes the time it was asked to the record (ipc.js)', () => {
  const ipc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'ipc.js'), 'utf8');
  const handler = ipc.slice(ipc.indexOf('handle(CHANNELS.JOB_STATUS'), ipc.indexOf('const follower = createFollower'));
  assert.ok(handler.indexOf('.stamp()') >= 0 && handler.indexOf('.stamp()') < handler.indexOf('homeClient.getJob(jobId)'),
    'the time is taken before the look is asked');
  assert.match(handler, /\.settled\(ridOf\(jobId\), job\.state, \{ askedAt \}\)/);
});

test('a copy that cannot be written does not fail the save it copies', (t) => {
  // The file itself is saved by then: a copy that fails is only a copy.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'follow-'));
  const file = path.join(dir, 'jobs.json');
  fs.mkdirSync(`${file}.bak`); // a folder where the copy should go: it cannot be renamed over
  fs.writeFileSync(path.join(`${file}.bak`, 'keep'), 'x');
  t.mock.method(console, 'warn', () => {});
  const jobs = createJobMap(file);
  assert.doesNotThrow(() => jobs.sent('ra', 'Board'));
  assert.equal(createJobMap(file).title('ra'), 'Board', 'saved');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), [], 'nothing left lying beside it');
});
