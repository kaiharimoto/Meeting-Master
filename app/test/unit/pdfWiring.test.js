'use strict';

// The PDF preview crosses three files that no e2e spec can reach: the channel
// list, the IPC registration, and the preload surface. Playwright drives plain
// Chromium with window.api stubbed, so a preview wired into two of the three
// would pass every browser test and do nothing in the app. These assertions are
// cheap and they close exactly that gap.
//
// They also pin the transcript appendix, which is OPT-IN and off by default.
// That default is the load-bearing part: a full transcript swamps a notes PDF,
// which is why it was kept out of the printed document for years. The argument
// exists again so an operator can ask for it — not so it can drift back on.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const APP = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

const { CHANNELS } = require('../../src/shared/schema');

test('PDF_PREVIEW is a declared channel', () => {
  assert.strictEqual(CHANNELS.PDF_PREVIEW, 'pdf:preview');
});

test('every PDF channel has an ipcMain handler', () => {
  const ipc = read('src/main/ipc.js');
  for (const key of ['PDF_RENDER', 'PDF_PREVIEW', 'PDF_OPEN']) {
    assert.match(
      ipc,
      new RegExp(`handle\\(CHANNELS\\.${key},`),
      `ipc.js registers ${key}`
    );
  }
});

test('the preload exposes previewPdf on the same channel', () => {
  const preload = read('src/preload/preload.js');
  assert.match(
    preload,
    /previewPdf: \(meeting, summary, transcript\) =>\s*call\(CHANNELS\.PDF_PREVIEW/
  );
});

test('the preview and the PDF share one render path', () => {
  const pdf = read('src/main/pdf.js');
  // Both must go through renderIntoWindow — a preview that resolves its own
  // HTML path or injects its own fonts is a preview that lies.
  const calls = pdf.match(/renderIntoWindow\(/g) || [];
  assert.ok(calls.length >= 3, 'renderIntoWindow is defined and called twice');
  assert.match(pdf, /async function renderMeetingPdf[\s\S]*?renderIntoWindow\(win,/);
  assert.match(pdf, /async function openPdfPreview[\s\S]*?renderIntoWindow\(win,/);
  // Exactly one preview window, ever.
  assert.match(pdf, /let previewWin = null;/);
});

test('the transcript reaches the print payload, all three layers', () => {
  const pdf = read('src/main/pdf.js');
  const preload = read('src/preload/preload.js');
  const ipc = read('src/main/ipc.js');

  // Half-wiring this is the failure mode: a checkbox that ticks and changes
  // nothing, because one of the three hops still drops the argument.
  assert.match(preload, /renderPdf: \(meeting, summary, transcript\)/);
  assert.match(ipc, /handle\(CHANNELS\.PDF_RENDER, \(meeting, summary, transcript\)/);
  assert.match(ipc, /handle\(CHANNELS\.PDF_PREVIEW, \(meeting, summary, transcript\)/);
  assert.match(pdf, /async function renderIntoWindow\(win, \{ meeting, summary, transcript, pageSize \}\)/);
  assert.match(pdf, /transcript: transcript \|\| null/);
  // …and the decision is written down where the next reader will look.
  assert.match(pdf, /NOTE ON THE TRANSCRIPT/);
});

test('the appendix is opt-in: nothing is printed unless it was asked for', () => {
  const generate = read('src/renderer/js/generate.js');

  // The gate reads the meeting's own option, NOT the checkbox element — a
  // History restore swaps the state out from under the DOM, and the printed
  // document has to follow the meeting.
  assert.match(
    generate,
    /function transcriptForPdf\(\)[\s\S]*?options \|\| \{\}\)\.includeTranscriptInPdf\) return undefined;/
  );
  // Both render paths go through that gate — a preview that prints a
  // transcript the PDF won't (or vice versa) is a preview that lies.
  const gated = generate.match(/transcriptForPdf\(\)/g) || [];
  assert.ok(gated.length >= 3, 'defined once, used by both renderPdf and previewPdf');
});

test('the print template prints an appendix only for a transcript with words in it', () => {
  const html = read('src/renderer/print/print.html');
  // No transcript, or one of nothing but silence, is no lines, and no lines
  // is no Transcript page (print.spec.js renders each case).
  assert.match(html, /function transcriptLines\(transcript\) \{\s*if \(!transcript\) return \[\];/);
  assert.match(html, /var lines = transcriptLines\(data\.transcript\);\s*if \(lines\.length\) \{/);
});

test('the PDF prints the map the home PC rebuilt from the final transcript, never the live one', () => {
  const generate = read('src/renderer/js/generate.js');
  // It rides on the meeting object handed to both render paths…
  assert.match(generate, /function pdfMeetingJson\(\) \{[\s\S]*?ctx\.state\.notesMap/);
  assert.equal((generate.match(/api\.(renderPdf|previewPdf)\(\s*pdfMeetingJson\(\)/g) || []).length, 2);
  // …and comes from the job, with the summary, only once the job is ready.
  assert.match(generate, /ctx\.state\.notesMap = job\.map/);
  // The live map's modules never write it (mapWiring.test.js keeps the live
  // map out of the saved meeting and the PDF).
  for (const rel of ['src/renderer/js/map.js', 'src/main/liveMap.js', 'src/main/mapWindow.js']) {
    assert.doesNotMatch(read(rel), /notesMap/, `${rel} must not touch the notes' map`);
  }
  // The upload is not where it goes: the home PC is where it came from.
  const build = generate.slice(generate.indexOf('function buildMeetingJson'), generate.indexOf('// What the PDF is made from'));
  assert.doesNotMatch(build, /notesMap|\bmap:/);
});

test('another meeting\'s map never prints in this one', () => {
  // Found by review: three ways a meeting comes onto the screen without a
  // poll, each of which used to keep the last meeting's map.
  const activity = read('src/renderer/js/activity.js');
  const open = activity.slice(activity.indexOf('async function openJobInMeeting'));
  assert.match(open.slice(0, open.indexOf('ctx.persist()')), /ctx\.state\.notesMap = job\.map && /);
  assert.match(read('src/renderer/js/history.js'), /if \(snap\.notesMap === undefined\) ctx\.state\.notesMap = null;/);
  const generate = read('src/renderer/js/generate.js');
  const load = generate.slice(generate.indexOf('async function onLoadTranscript'));
  assert.match(load.slice(0, load.indexOf('ctx.persist()')), /ctx\.state\.notesMap = null;/);
  // And a map that could not be drawn is said when the PDF is saved.
  assert.match(generate, /The meeting map is not in it: \$\{mapError\}/);
  assert.equal((generate.match(/missingMapNote\(\)/g) || []).length, 3, 'defined once, used on Preview and on save');
});

test('the overview is held to what fits page 1, on both sides', () => {
  assert.match(read('src/renderer/index.html'), /<textarea id="sum-overview"[^>]*maxlength="700"/);
  const py = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'server', 'app', 'pipeline', 'summarize.py'), 'utf8');
  assert.match(py, /^_MAX_OVERVIEW_CHARS = 700$/m);
});

test('the print window needs no margins and no fonts of its own', () => {
  const pdf = read('src/main/pdf.js');
  const { MARGIN_IN } = require('../../src/main/printChrome');
  assert.deepEqual(MARGIN_IN, { top: 0, bottom: 0, left: 0, right: 0 });
  assert.match(pdf, /margins: MARGIN_IN/);
  // The AHMC faces are declared by print.css from the bundled files; nothing
  // is injected, and the old licensed face is gone from the PDF.
  assert.doesNotMatch(pdf, /insertCSS|Neue Haas/);
  assert.match(read('src/renderer/print/print.css'), /url\("\.\.\/fonts\/AHMCSans\.woff2"\)/);
  // Packaged, the template is loaded from beside its fonts and lockup.
  assert.doesNotMatch(read('electron-builder.yml'), /from: src\/renderer\/print/);
  assert.match(read('src/main/paths.js'), /function printHtmlPath\(\) \{\s*return path\.join\(appRoot, 'src', 'renderer', 'print', 'print\.html'\);/);
});
