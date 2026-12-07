'use strict';

// The paragraph that opens the PDF's page 1 (v0.26.0), in the summary editor:
// it round-trips like every other section, comes in with an imported AI
// answer, and — for a meeting summarized before it existed — the home PC can
// write it from the notes as they stand in the editor, unsaved edits included.

const path = require('path');
const { pathToFileURL } = require('url');
const { test, expect } = require('@playwright/test');

const INDEX_URL = pathToFileURL(
  path.resolve(__dirname, '..', '..', 'src', 'renderer', 'index.html')
).href;

function seed(overrides) {
  return Object.assign({
    details: { title: 'Older Meeting', date: '2026-07-16', time: '10:00', attendees: ['Alice', 'Bob'] },
    cards: [],
    recipients: [],
    options: { whisperModel: 'large-v3-turbo', emailMode: 'home' },
    job: { id: 'job-123', state: 'pdf_received' },
    transcript: null,
    summary: {
      keyTakeaways: ['First takeaway.'],
      keyInsights: [],
      decisions: ['Approved the plan.'],
      actionItems: [{ task: 'Ship it', owner: 'Alice', due: 'Friday', priority: 'high' }],
      keyFigures: [],
      topics: ['Budget'],
    },
    extractedQuestions: [],
    questionsReviewed: false,
    pdfPath: null,
  }, overrides);
}

async function open(page, state, { write } = {}) {
  await page.addInitScript(({ state, write }) => {
    window.__asked = [];
    window.api = {
      getConfig: async () => ({ serverUrl: 'http://test', emailMode: 'home', pageSize: 'Letter', hasToken: true, configPath: '/dev/null' }),
      onJobProgress: () => () => {},
    };
    if (write) {
      window.api.writeOverview = async (jobId, summary) => {
        window.__asked.push({ jobId, summary });
        if (write === 'fail') throw new Error('The home PC did not answer');
        if (write === 'slow') await new Promise((r) => { window.__release = r; });
        return { overview: 'The plan was **approved**. Alice ships it by Friday.' };
      };
    }
    localStorage.setItem('meetingmaster.meeting.v1', JSON.stringify(state));
  }, { state, write });
  await page.goto(INDEX_URL);
  await page.getByRole('button', { name: 'Edit summary' }).click();
  await expect(page.locator('#summary-modal')).toBeVisible();
}

const saved = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('meetingmaster.meeting.v1')).summary);

test('the paragraph comes first and round-trips', async ({ page }) => {
  const state = seed();
  state.summary.overview = 'An  existing\nparagraph.';
  await open(page, state, { write: true });
  await expect(page.locator('#sum-overview')).toHaveValue('An  existing\nparagraph.');
  // Nothing to write: there is one already.
  await expect(page.locator('#sum-overview-write')).toBeHidden();
  await page.locator('#sum-overview').fill('A new paragraph,\n\n with a stray line break.');
  await page.locator('#sum-save-btn').click();
  // One paragraph: line breaks folded, as the server folds them.
  expect((await saved(page)).overview).toBe('A new paragraph, with a stray line break.');
});

test('an older meeting can have its paragraph written from the notes in the editor', async ({ page }) => {
  await open(page, seed(), { write: true });
  await expect(page.locator('#sum-overview')).toHaveValue('');
  await expect(page.locator('#sum-overview-write')).toBeVisible();
  // An unsaved edit counts: the paragraph must agree with what will print.
  await page.locator('#sum-decisions').fill('Approved the plan.\nMoved the launch to May.');
  await page.getByRole('button', { name: 'Write it from these notes' }).click();
  await expect(page.locator('#sum-overview')).toHaveValue('The plan was **approved**. Alice ships it by Friday.');
  await expect(page.locator('#sum-overview-note')).toHaveText('Written. Read it, change anything, then Save.');
  const asked = await page.evaluate(() => window.__asked);
  expect(asked).toHaveLength(1);
  expect(asked[0].jobId).toBe('job-123');
  expect(asked[0].summary.decisions).toEqual(['Approved the plan.', 'Moved the launch to May.']);
  expect(asked[0].summary.overview).toBeUndefined();
  // It lands in the box, not in the meeting, until Save.
  expect((await saved(page)).overview).toBeUndefined();
  await page.locator('#sum-save-btn').click();
  expect((await saved(page)).overview).toBe('The plan was **approved**. Alice ships it by Friday.');
});

test('a failure to write it says why and changes nothing', async ({ page }) => {
  await open(page, seed(), { write: 'fail' });
  await page.getByRole('button', { name: 'Write it from these notes' }).click();
  await expect(page.locator('#sum-overview-note')).toHaveText('Could not write it: The home PC did not answer');
  await expect(page.locator('#sum-overview')).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Write it from these notes' })).toBeEnabled();
});

test('a meeting never sent to the home PC is not offered it', async ({ page }) => {
  await open(page, seed({ job: { id: null, state: null } }), { write: true });
  await expect(page.locator('#sum-overview-write')).toBeHidden();
});

test('an imported AI answer brings its paragraph', async ({ page }) => {
  await open(page, seed(), { write: true });
  await page.locator('#sum-import-text').fill(JSON.stringify({
    summary: { overview: 'Imported  paragraph.', decisions: ['Imported decision.'] },
  }));
  await page.locator('#sum-import-btn').click();
  await expect(page.locator('#sum-overview')).toHaveValue('Imported paragraph.');
  await expect(page.locator('#sum-overview-write')).toBeHidden();
});

test('typing your own while it writes keeps yours, says so, and clearing the box offers it again', async ({ page }) => {
  await open(page, seed(), { write: 'slow' });
  await page.getByRole('button', { name: 'Write it from these notes' }).click();
  await page.waitForFunction(() => typeof window.__release === 'function');
  await page.locator('#sum-overview').fill('My own paragraph.');
  await page.evaluate(() => window.__release());
  await expect(page.locator('#sum-overview-note')).toHaveText(
    'You started your own while it was writing, so yours was kept. Clear the box to ask again.');
  await expect(page.locator('#sum-overview')).toHaveValue('My own paragraph.');
  await expect(page.getByRole('button', { name: 'Write it from these notes' })).toBeHidden();
  await page.locator('#sum-overview').fill('');
  await expect(page.getByRole('button', { name: 'Write it from these notes' })).toBeVisible();
});

test('the box holds no more than page 1 does', async ({ page }) => {
  await open(page, seed(), { write: true });
  await page.locator('#sum-overview').fill('x'.repeat(900));
  expect((await page.locator('#sum-overview').inputValue()).length).toBe(700);
});
