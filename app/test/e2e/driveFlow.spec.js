'use strict';

// The Drive relay as the owner meets it in the operator window: an upload
// that ends after New meeting, a job that failed before or after its
// transcript, a laptop signed out of Drive, and Settings on the home PC.

const path = require('path');
const { pathToFileURL } = require('url');
const { test, expect } = require('@playwright/test');

const INDEX_URL = pathToFileURL(
  path.resolve(__dirname, '..', '..', 'src', 'renderer', 'index.html')
).href;

function apiStub() {
  window.__job = { id: 'drive:abc', state: 'drive_waiting' };
  window.__jobError = null;
  window.api = {
    getConfig: async () => ({ serverUrl: 'http://test', emailMode: 'home', pageSize: 'Letter', hasToken: true, configPath: '/dev/null' }),
    onJobProgress: () => () => {},
    onRecEvent: () => () => {},
    onLiveEvent: () => () => {},
    onLiveModelEvent: () => () => {},
    uploadMeeting: () => new Promise((resolve) => { window.__finishUpload = () => resolve({ jobId: 'drive:abc' }); }),
    getJobStatus: async () => {
      if (window.__jobError) throw new Error(window.__jobError);
      return window.__job;
    },
    pickWavFile: async () => ({ filePath: '/tmp/meeting.wav' }),
    pickSavePath: async () => ({ filePath: null }),
    recListOrphans: async () => ({ orphans: [] }),
    recStat: async () => ({ exists: false, bytes: 0 }),
    liveSupportGet: async () => ({ supported: false, models: {} }),
    listJobs: async () => [],
    retrySummary: async () => ({ ok: true }),
    getMode: async () => ({ mode: window.__mode || 'operator' }),
    driveState: async () => ({ clientSaved: true, signedIn: true, email: 'a@b.c', relayMode: 'auto', mode: window.__mode || 'operator' }),
  };
}

const problem = (page, id) => page.locator(`.problem-card[data-problem-id="${id}"]`);

test.beforeEach(async ({ page }) => {
  await page.addInitScript(apiStub);
  await page.setViewportSize({ width: 1280, height: 1200 });
  await page.goto(INDEX_URL);
});

test('an upload that ends after New meeting gives its job to the meeting in History', async ({ page }) => {
  // Found by review: the job was dropped, so the notes were written on the
  // home PC for a meeting nobody could open, while a notification said ready.
  // Untitled on purpose: a meeting still uploading is kept whatever it holds.
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.waitForFunction(() => typeof window.__finishUpload === 'function');
  await page.locator('#new-meeting-btn').click();
  await page.evaluate(() => window.__finishUpload());
  await expect(page.locator('body')).toContainText('The previous meeting finished uploading');
  const history = await page.evaluate(() => JSON.parse(localStorage.getItem('meetingmaster.history.v1') || '[]'));
  const snap = history.find((s) => s.job && s.job.id === 'drive:abc');
  expect(snap, 'the uploading meeting is in History, holding its job').toBeTruthy();
  expect(snap.job.state).toBe('queued');
  const current = await page.evaluate(() => JSON.parse(localStorage.getItem('meetingmaster.meeting.v1')));
  expect(current.meetingId).not.toBe(snap.meetingId);
  expect(current.job && current.job.id).toBeFalsy();
});

test('a job that failed before its transcript offers Upload again, not Retry AI', async ({ page }) => {
  await page.evaluate(() => {
    window.__job = { id: 'drive:abc', state: 'failed', error: 'The home server restarted before the recording was transcribed. Upload it again.' };
  });
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.evaluate(() => window.__finishUpload());
  const card = problem(page, 'pipeline');
  await expect(card).toContainText('The home PC could not transcribe the recording');
  // A picked file leaves no attached recording: before the failed stage this
  // read as a fresh meeting, with the card folded away inside Generate.
  await expect(card.getByRole('button', { name: 'Upload again' })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Retry AI' })).toHaveCount(0);
  await expect(page.locator('#next-step-text')).toContainText('could not finish this recording');
});

test('a job that failed after its transcript offers Retry AI', async ({ page }) => {
  await page.evaluate(() => {
    window.__job = {
      id: 'drive:abc', state: 'failed', transcript: { text: 'hello', segments: [] },
      error: 'The home server restarted while writing the notes. The transcript is safe: press Retry AI.',
    };
  });
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.evaluate(() => window.__finishUpload());
  const card = problem(page, 'pipeline');
  await expect(card).toContainText('AI processing failed on the home server');
  await expect(card.getByRole('button', { name: 'Retry AI' })).toBeVisible();
});

test('a lost answer is titled as what happened', async ({ page }) => {
  await page.evaluate(() => {
    window.__job = { id: 'drive:abc', state: 'failed', handover: true, lost: true, error: 'The home PC collected the recording, but its answer did not come back.' };
  });
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.evaluate(() => window.__finishUpload());
  await expect(problem(page, 'pipeline')).toContainText('The home PC took the recording, but its answer went missing');
  await expect(problem(page, 'pipeline').getByRole('button', { name: 'Upload again' })).toBeVisible();
});

test('signed out of Drive while a meeting waits: the fix is one button away', async ({ page }) => {
  await page.evaluate(() => {
    window.__jobError = 'Google signed this laptop out of Drive (invalid_grant). Connect Google Drive again in Settings.';
  });
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.evaluate(() => window.__finishUpload());
  const card = problem(page, 'drive-signed-out');
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: 'Open Settings' }).click();
  await expect(page.locator('#settings-modal')).toBeVisible();
  // Signed in again: the card goes with the next good check.
  await page.evaluate(() => { window.__jobError = null; });
  await expect(card).toHaveCount(0, { timeout: 10000 });
});

test('on the home PC, Settings sends Drive to the dashboard instead of offering the laptop\'s controls', async ({ page }) => {
  await page.evaluate(() => { window.__mode = 'server'; });
  await page.locator('#settings-btn').click();
  await expect(page.locator('#settings-drive-homepc')).toBeVisible();
  await expect(page.locator('#settings-drive')).toBeHidden();
  await page.evaluate(() => { window.__mode = 'operator'; });
});

test('on the laptop, Settings shows the Drive controls', async ({ page }) => {
  await page.locator('#settings-btn').click();
  await expect(page.locator('#settings-drive')).toBeVisible();
  await expect(page.locator('#settings-drive-homepc')).toBeHidden();
});
