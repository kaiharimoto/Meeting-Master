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
  // A test that reloads the page (the app restarting) leaves the job the
  // home PC will report in sessionStorage, which survives the reload.
  const kept = sessionStorage.getItem('__job');
  window.__job = kept ? JSON.parse(kept) : { id: 'drive:abc', state: 'drive_waiting' };
  window.__jobError = null;
  window.api = {
    getConfig: async () => ({ serverUrl: 'http://test', emailMode: 'home', pageSize: 'Letter', hasToken: true, configPath: '/dev/null' }),
    onJobProgress: () => () => {},
    onRecEvent: () => () => {},
    onLiveEvent: () => () => {},
    onLiveModelEvent: () => () => {},
    uploadMeeting: (_meeting, file) => new Promise((resolve, reject) => {
      (window.__uploads = window.__uploads || []).push(file);
      window.__finishUpload = () => resolve({ jobId: 'drive:abc' });
      window.__failUpload = (message) => reject(new Error(message));
    }),
    getJobStatus: async () => {
      if (window.__jobError) throw new Error(window.__jobError);
      return window.__job;
    },
    showingJob: async (id) => { (window.__shown = window.__shown || []).push(id); return true; },
    onJobFollowed: (cb) => { window.__followed = cb; return () => {}; },
    onJobOpen: (cb) => { window.__openJob = cb; return () => {}; },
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
  expect(snap.job.state).toBe('drive_waiting'); // waiting in Drive, not yet being worked on
  const current = await page.evaluate(() => JSON.parse(localStorage.getItem('meetingmaster.meeting.v1')));
  expect(current.meetingId).not.toBe(snap.meetingId);
  expect(current.job && current.job.id).toBeFalsy();
});

test('an upload still on its way is kept when another meeting is opened from History', async ({ page }) => {
  // Untitled and empty but for the upload: opening another meeting must keep
  // it, so the job it becomes has a History entry to land in.
  await page.evaluate(() => {
    localStorage.setItem('meetingmaster.history.v1', JSON.stringify([{
      meetingId: 'm-saved', savedAt: new Date().toISOString(),
      details: { title: 'Board review', date: '2026-11-30', time: '11:00', attendees: [] },
      cards: [], recipients: [], options: {}, job: { id: null, state: null }, recording: null,
    }]));
  });
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.waitForFunction(() => typeof window.__finishUpload === 'function');
  await page.getByRole('button', { name: 'History' }).click();
  await page.locator('.history-row', { hasText: 'Board review' }).getByRole('button', { name: 'Open' }).click();
  await expect(page.locator('#meeting-title-input')).toHaveValue('Board review');
  await page.evaluate(() => window.__finishUpload());
  await expect(page.locator('body')).toContainText('The previous meeting finished uploading');
  const history = await page.evaluate(() => JSON.parse(localStorage.getItem('meetingmaster.history.v1') || '[]'));
  const kept = history.find((s) => s.meetingId !== 'm-saved');
  expect(kept, 'the uploading meeting is in History').toBeTruthy();
  expect(kept.job && kept.job.id).toBe('drive:abc');
});

test('History says where a meeting sent through Drive stands, and a clicked notification opens it', async ({ page }) => {
  // Found by review: the notification opened only the app, and History
  // showed the state the meeting had when it was saved.
  await page.locator('#meeting-title-input').fill('Board review');
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.evaluate(() => window.__finishUpload());
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('meetingmaster.meeting.v1')).job.id)).toBe('drive:abc');
  await page.locator('#new-meeting-btn').click();
  await page.evaluate(() => window.__followed({ jobId: 'drive:abc', state: 'ready' }));
  await page.getByRole('button', { name: 'History' }).click();
  const row = page.locator('.history-row', { hasText: 'Board review' });
  await expect(row).toContainText('Notes ready');
  await page.locator('#history-close-btn').click();
  // The home PC's answer, as the next look at the job finds it.
  await page.evaluate(() => {
    window.__job = {
      id: 'drive:abc', state: 'ready', transcript: { text: 'The vendor came back at twelve percent.', segments: [] },
      summary: { keyTakeaways: ['Hold the signature'], decisions: [], actionItems: [], openQuestions: [] },
      questions: [],
    };
  });
  await page.evaluate(() => window.__openJob('drive:abc'));
  await expect(page.locator('#meeting-title-input')).toHaveValue('Board review');
  // Found by review: it opened with the title and nothing else, and nothing
  // on screen could load the notes.
  await expect.poll(() => page.evaluate(() => {
    const m = JSON.parse(localStorage.getItem('meetingmaster.meeting.v1'));
    return [Boolean(m.transcript), m.summary && m.summary.keyTakeaways[0], Boolean(m.job.stale)];
  })).toEqual([true, 'Hold the signature', false]);
  await expect(page.locator('body')).toContainText('Summary & Q&A are ready');
});

test('a meeting that failed while it was in History shows why when it is opened', async ({ page }) => {
  await page.locator('#meeting-title-input').fill('Board review');
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.evaluate(() => window.__finishUpload());
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('meetingmaster.meeting.v1')).job.id)).toBe('drive:abc');
  await page.locator('#new-meeting-btn').click();
  await page.evaluate(() => {
    window.__followed({ jobId: 'drive:abc', state: 'failed' });
    window.__job = { id: 'drive:abc', state: 'failed', error: 'The home server restarted before the recording was transcribed. Upload it again.' };
  });
  await page.getByRole('button', { name: 'History' }).click();
  await page.locator('.history-row', { hasText: 'Board review' }).getByRole('button', { name: 'Open' }).click();
  await expect(problem(page, 'pipeline')).toContainText('The home PC could not transcribe the recording');
  await expect(problem(page, 'pipeline').getByRole('button', { name: 'Upload again' })).toBeVisible();
});

test('sending a recording again while the home PC still has it asks first', async ({ page }) => {
  // Found by review: Generate stayed live while the recording waited in
  // Drive, and a second press made the notes twice.
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.evaluate(() => window.__finishUpload());
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('meetingmaster.meeting.v1')).job.id)).toBe('drive:abc');
  const asked = [];
  page.once('dialog', (d) => { asked.push(d.message()); d.dismiss(); });
  await page.locator('#pick-audio-btn').dispatchEvent('click');
  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toContain('already in Google Drive, waiting for the home PC');
  expect(await page.evaluate(() => window.__uploads.length)).toBe(1);
  page.once('dialog', (d) => d.accept());
  await page.locator('#pick-audio-btn').dispatchEvent('click');
  await expect.poll(() => page.evaluate(() => window.__uploads.length)).toBe(2);
});

test('the app says which job is on screen, and that none is after New meeting', async ({ page }) => {
  // Found by review: the main process took "on screen" to mean the job the
  // window last asked about, which stayed set after New meeting, so the
  // previous meeting's "notes are ready" was held back while Notation was in
  // front, showing a different meeting.
  const lastShown = () => page.evaluate(() => (window.__shown || []).slice(-1)[0]);
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.evaluate(() => window.__finishUpload());
  await expect.poll(lastShown).toBe('drive:abc');
  await page.locator('#new-meeting-btn').click();
  await expect.poll(lastShown).toBeNull();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(lastShown).toBe('drive:abc');
});

test('an untitled meeting holding a job is kept on New meeting, and can be undone', async ({ page }) => {
  // Found by review: with no title and no cards it was neither saved nor
  // offered Undo, so a meeting sent through Drive vanished with its notes.
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.evaluate(() => window.__finishUpload());
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('meetingmaster.meeting.v1')).job.id)).toBe('drive:abc');
  await page.locator('#new-meeting-btn').click();
  const history = await page.evaluate(() => JSON.parse(localStorage.getItem('meetingmaster.history.v1') || '[]'));
  expect(history.find((s) => s.job && s.job.id === 'drive:abc'), 'in History').toBeTruthy();
  await expect(page.getByRole('button', { name: 'Undo' })).toBeVisible();
});

test('an upload of a picked file that never got there says so, with the same file one press away', async ({ page }) => {
  // Found by review: no recording attached, so the screen read as a fresh
  // meeting ("Fill in the details") with the reason folded inside Generate.
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.waitForFunction(() => typeof window.__failUpload === 'function');
  // While it goes, the strip says so — not "Fill in the details".
  await expect(page.locator('#next-step-text')).toContainText('Sending the recording');
  await page.evaluate(() => window.__failUpload(
    'Could not put the recording in Google Drive: The upload to Google Drive kept breaking off (fetch failed), so it stopped. ' +
    'Nothing reached the home PC; press Upload again to send it again.'));
  const card = problem(page, 'upload');
  await expect(card).toContainText('The recording was not sent');
  await expect(card).toContainText('kept breaking off');
  await expect(page.locator('#next-step-text')).toContainText('The recording was not sent');
  await card.getByRole('button', { name: 'Upload again' }).click();
  await expect.poll(() => page.evaluate(() => window.__uploads)).toEqual(['/tmp/meeting.wav', '/tmp/meeting.wav']);
  await expect(card).toHaveCount(0);
  await page.evaluate(() => window.__finishUpload());
  await expect(page.locator('#next-step-text')).toContainText('waiting for the home PC');
});

test('a failed upload\'s card stays with its own meeting', async ({ page }) => {
  // Found by review: the card stayed up on the meeting opened next from
  // History, and its Upload again sent the first meeting's recording into
  // the second, replacing that one's notes under its title and recipients.
  await page.evaluate(() => {
    localStorage.setItem('meetingmaster.history.v1', JSON.stringify([{
      meetingId: 'm-saved', savedAt: new Date().toISOString(),
      details: { title: 'Board review', date: '2026-11-30', time: '11:00', attendees: [] },
      cards: [], recipients: [], options: {}, job: { id: 'drive:done', state: 'review' }, recording: null,
    }]));
  });
  await page.locator('#meeting-title-input').fill('Quarterly huddle');
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.waitForFunction(() => typeof window.__failUpload === 'function');
  await page.evaluate(() => window.__failUpload('The upload to Google Drive kept breaking off.'));
  await expect(problem(page, 'upload')).toBeVisible();
  page.on('dialog', (d) => d.accept());

  await page.getByRole('button', { name: 'History' }).click();
  await page.locator('.history-row', { hasText: 'Board review' }).getByRole('button', { name: 'Open' }).click();
  await expect(page.locator('#meeting-title-input')).toHaveValue('Board review');
  await expect(problem(page, 'upload')).toHaveCount(0);

  // Opened again, the meeting that failed says so again, and sends its own file.
  await page.getByRole('button', { name: 'History' }).click();
  await page.locator('.history-row', { hasText: 'Quarterly huddle' }).getByRole('button', { name: 'Open' }).click();
  await expect(page.locator('#meeting-title-input')).toHaveValue('Quarterly huddle');
  await problem(page, 'upload').getByRole('button', { name: 'Upload again' }).click();
  await expect.poll(() => page.evaluate(() => window.__uploads)).toEqual(['/tmp/meeting.wav', '/tmp/meeting.wav']);
  const history = await page.evaluate(() => JSON.parse(localStorage.getItem('meetingmaster.history.v1') || '[]'));
  expect(history.find((s) => s.meetingId === 'm-saved').job.id, 'the other meeting keeps its notes').toBe('drive:done');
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

test('a ready job whose AI step failed says so on the strip, not "Summary ready"', async ({ page }) => {
  // Found by review: the failed summary came back as an empty one, and the
  // strip promoted Generate PDF beside the card saying the AI had failed.
  await page.evaluate(() => {
    window.__job = {
      id: 'drive:abc', state: 'ready', transcript: { text: 'hello', segments: [] },
      summary: { keyTakeaways: [], decisions: [], actionItems: [], openQuestions: [] },
      summaryError: 'The AI on the home server did not answer in time',
    };
  });
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.evaluate(() => window.__finishUpload());
  await expect(problem(page, 'pipeline')).toContainText('AI summary failed');
  await expect(page.locator('#next-step-text')).toContainText('The AI step failed');
  await expect(page.locator('#next-step-text')).not.toContainText('Summary ready');
});

test('Retry summary through Drive says so at once, and a second press is not a second run', async ({ page }) => {
  // Found by review: through Drive nothing on screen changed for up to half a
  // minute after the press, and pressing again ran the AI twice.
  await page.evaluate(() => {
    window.__job = {
      id: 'drive:abc', state: 'ready', transcript: { text: 'hello', segments: [] },
      summary: { keyTakeaways: [], decisions: [], actionItems: [], openQuestions: [] },
      summaryError: 'The AI on the home server did not answer in time',
    };
    window.__retries = 0;
    window.api.retrySummary = () => {
      window.__retries += 1;
      return new Promise((resolve) => { window.__answerRetry = () => resolve({ ok: true, queued: true }); });
    };
  });
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.evaluate(() => window.__finishUpload());
  const retry = problem(page, 'pipeline').getByRole('button', { name: 'Retry summary' });
  await retry.click();
  await expect(page.locator('#status-text')).toContainText('Asking the home PC to run the AI');
  await expect(page.locator('#start-ai-btn')).toBeDisabled();
  await retry.click();
  expect(await page.evaluate(() => window.__retries)).toBe(1);
  await page.evaluate(() => {
    window.__job = { ...window.__job, state: 'summarizing', summaryError: '' };
    window.__answerRetry();
  });
  await expect(page.locator('#status-text')).toContainText(/Running the AI|Writing the summary|summar/i);
  await expect(problem(page, 'pipeline')).toHaveCount(0);
});

test('a lost answer is titled as what happened', async ({ page }) => {
  await page.evaluate(() => {
    window.__job = { id: 'drive:abc', state: 'failed', handover: true, lost: true, error: 'The home PC collected the recording, but its answer did not come back.' };
  });
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.evaluate(() => window.__finishUpload());
  await expect(problem(page, 'pipeline')).toContainText('The home PC took the recording, but its answer went missing');
  await expect(problem(page, 'pipeline').getByRole('button', { name: 'Upload again' })).toBeVisible();
  await expect(page.locator('#next-step-text')).toContainText('its answer did not come back');
});

test('a recording that never reached the home PC is not one the home PC "could not finish"', async ({ page }) => {
  await page.evaluate(() => {
    window.__job = { id: 'drive:abc', state: 'failed', handover: true, error: 'The home PC did not collect the recording within a week.' };
  });
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.evaluate(() => window.__finishUpload());
  await expect(problem(page, 'pipeline')).toContainText('The recording did not reach the home PC');
  await expect(page.locator('#next-step-text')).toContainText('The recording did not reach the home PC');
  await expect(page.locator('#next-step-text')).not.toContainText('could not finish');
});

test('signed out of Drive while a meeting waits: the fix is one button away', async ({ page }) => {
  await page.evaluate(() => {
    window.__jobError = 'Google signed this laptop out of Drive (invalid_grant). Connect Google Drive again in Settings.';
  });
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.evaluate(() => window.__finishUpload());
  const card = problem(page, 'drive-signed-out');
  await expect(card).toBeVisible();
  // Not "the home server is working on it": from here nobody can tell.
  await expect(page.locator('#next-step-text')).toContainText('signed out of Google Drive');
  await card.getByRole('button', { name: 'Open Settings' }).click();
  await expect(page.locator('#settings-modal')).toBeVisible();
  // Signed in again: the card goes with the next good check.
  await page.evaluate(() => { window.__jobError = null; });
  await expect(card).toHaveCount(0, { timeout: 10000 });
  await expect(page.locator('#next-step-text')).not.toContainText('signed out');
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

test('a failure seen on screen shows its card again when reopened from History, and after a restart', async ({ page }) => {
  // Found by review: the card and its reason were gone; the strip said "what
  // to do is under Generate" and nothing was there.
  await page.evaluate(() => {
    window.__job = { id: 'drive:abc', state: 'failed', handover: true, error: 'The home PC refused the recording: wrong connection code.' };
    sessionStorage.setItem('__job', JSON.stringify(window.__job));
  });
  await page.locator('#meeting-title-input').fill('Pharmacy review');
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.evaluate(() => window.__finishUpload());
  await expect(problem(page, 'pipeline')).toContainText('The recording did not reach the home PC');
  await page.locator('#new-meeting-btn').click();
  await expect(problem(page, 'pipeline')).toHaveCount(0);
  await page.getByRole('button', { name: 'History' }).click();
  await page.locator('.history-row', { hasText: 'Pharmacy review' }).getByRole('button', { name: 'Open' }).click();
  await expect(problem(page, 'pipeline')).toContainText('wrong connection code');
  await expect(problem(page, 'pipeline').getByRole('button', { name: 'Upload again' })).toBeVisible();
  await page.reload();
  await expect(page.locator('#meeting-title-input')).toHaveValue('Pharmacy review');
  await expect(problem(page, 'pipeline')).toContainText('wrong connection code');
  await expect(page.locator('#next-step-text')).toContainText('did not reach the home PC');
});

test('an AI failure shows its card again after a restart', async ({ page }) => {
  await page.evaluate(() => {
    window.__job = {
      id: 'drive:abc', state: 'ready', transcript: { text: 'hello', segments: [] },
      summary: { keyTakeaways: [], decisions: [], actionItems: [], openQuestions: [] },
      summaryError: 'The AI on the home server did not answer in time',
    };
    sessionStorage.setItem('__job', JSON.stringify(window.__job));
  });
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.evaluate(() => window.__finishUpload());
  await expect(problem(page, 'pipeline')).toContainText('AI summary failed');
  await page.reload();
  await expect(problem(page, 'pipeline')).toContainText('did not answer in time');
  await expect(problem(page, 'pipeline').getByRole('button', { name: 'Retry summary' })).toBeVisible();
});

test('an upload the app closed in the middle of reopens saying it was not sent, the file one press away', async ({ page }) => {
  // Found by review: a crash mid-upload of a picked file reopened as a fresh
  // meeting ("Fill in the details"), with no sign the recording never left.
  await page.locator('#meeting-title-input').fill('Ward rounds');
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.waitForFunction(() => typeof window.__finishUpload === 'function');
  await page.reload(); // the app closed, or crashed, mid-upload
  await expect(page.locator('#meeting-title-input')).toHaveValue('Ward rounds');
  const card = problem(page, 'upload');
  await expect(card).toContainText('The recording was not sent');
  await expect(card).toContainText('did not finish uploading');
  await expect(page.locator('#next-step-text')).toContainText('The recording was not sent');
  await card.getByRole('button', { name: 'Upload again' }).click();
  await expect.poll(() => page.evaluate(() => window.__uploads)).toEqual(['/tmp/meeting.wav']);
  await page.evaluate(() => window.__finishUpload());
  await expect(page.locator('#next-step-text')).toContainText('waiting for the home PC');
  await page.reload();
  await expect(problem(page, 'upload')).toHaveCount(0); // sent: nothing to say
});

test('Retry summary moves the strip at once, not at the next check', async ({ page }) => {
  // Found by review: for a few seconds the strip still said "the AI step
  // failed" while the status said it was running again.
  await page.evaluate(() => {
    window.__job = {
      id: 'drive:abc', state: 'ready', transcript: { text: 'hello', segments: [] },
      summary: { keyTakeaways: [], decisions: [], actionItems: [], openQuestions: [] },
      summaryError: 'The AI on the home server did not answer in time',
    };
  });
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.evaluate(() => window.__finishUpload());
  await expect(page.locator('#next-step-text')).toContainText('The AI step failed');
  // Every check from here on hangs: only the press itself can move the strip.
  await page.evaluate(() => { window.api.getJobStatus = () => new Promise(() => {}); });
  await problem(page, 'pipeline').getByRole('button', { name: 'Retry summary' }).click();
  await expect(page.locator('#next-step-text')).not.toContainText('The AI step failed');
  await expect(page.locator('#next-step-text')).toContainText('working on it');
});

test('a home PC that stops answering mid-job is said plainly, on the strip as well', async ({ page }) => {
  // Found by review: the strip said "the home server is working on it" while
  // the status line carried a nested "may be asleep or off" error.
  await page.evaluate(() => { window.__job = { id: 'drive:abc', state: 'transcribing', progress: 0.4 }; });
  await page.locator('#pick-audio-btn').dispatchEvent('click'); // in a later step of the page
  await page.evaluate(() => window.__finishUpload());
  await expect(page.locator('#next-step-text')).toContainText('working on it');
  await page.evaluate(() => {
    window.__jobError = 'The home PC did not pick up this request from Google Drive in time — it may be asleep or off. ' +
      '(while checking job status, through Google Drive)';
  });
  await expect(page.locator('#next-step-text')).toContainText('not answering just now', { timeout: 10000 });
  await expect(page.locator('#status-text')).toContainText('the job carries on when it wakes');
  await expect(page.locator('#status-text')).not.toContainText('while checking job status');
  await page.evaluate(() => { window.__jobError = null; });
  await expect(page.locator('#next-step-text')).toContainText('working on it', { timeout: 10000 });
});
