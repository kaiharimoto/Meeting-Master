'use strict';

// THE QUALITY-CRITICAL PATH: renders the meeting notes PDF in a BrowserWindow
// using src/renderer/print/print.html + print.css.
//
// TWO consumers, ONE render: renderMeetingPdf() prints a hidden window to
// disk, openPdfPreview() shows the same window on screen. Both go through
// renderIntoWindow(), because a preview that resolves a different HTML path or
// injects different fonts is a preview that lies.
//
// The fonts are the bundled AHMC faces (src/renderer/fonts, OFL), declared by
// print.css itself; print.html fills the pages only once they have loaded, so
// the column is measured in the face it prints in.
//
// The pages are built at real paper size by print.html, running head and page
// number included, so printToPDF adds no margins of its own.

const path = require('path');
const fsp = require('fs/promises');
const { app, BrowserWindow } = require('electron');
const paths = require('./paths');
const { MARGIN_IN } = require('./printChrome');

// Strip characters Windows forbids in filenames, collapse whitespace.
function sanitizeFileBase(name) {
  const cleaned = String(name || '')
    .replace(/[<>:"\/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'meeting-notes';
  // Windows reserves device names (CON, PRN, AUX, NUL, COM1-9, LPT1-9) as
  // bare base names — "CON.pdf" cannot be created.
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned)) {
    return `${cleaned}-notes`;
  }
  return cleaned;
}

// First free path: base.pdf, base-2.pdf, base-3.pdf, ...
async function uniquePdfPath(dir, base) {
  let candidate = path.join(dir, `${base}.pdf`);
  for (let n = 2; ; n += 1) {
    try {
      await fsp.access(candidate); // exists -> try the next suffix
    } catch {
      return candidate;
    }
    candidate = path.join(dir, `${base}-${n}.pdf`);
  }
}

// Load print.html into `win`, render the meeting into it at the configured
// paper size and wait for the pages. Shared by the PDF and the preview.
// Returns {fontUsed, warning, pages}.
async function renderIntoWindow(win, { meeting, summary, transcript, pageSize }) {
  await win.loadFile(paths.printHtmlPath());

  // ---- Inject the data ---------------------------------------------------
  // NOTE ON THE TRANSCRIPT: it is OPT-IN, and off by default. A full
  // transcript swamps a notes PDF; "Include the transcript" on the Generate
  // panel appends it as a final section for finding a moment by keyword
  // afterwards. The caller passes transcript ONLY when that box is ticked.
  //
  // The meeting map rides on `meeting.map` (generate.js pdfMeetingJson): the
  // one the home PC rebuilt from the final transcript, never the live map.
  //
  // JSON is not quite a subset of JS source: U+2028/U+2029 are valid in JSON
  // strings but are line terminators in JS, so escape them or the
  // executeJavaScript call would throw a SyntaxError.
  const data = Object.assign({}, meeting, {
    summary: summary || null,
    transcript: transcript || null,
    pageSize: pageSize === 'A4' ? 'A4' : 'Letter',
  });
  const payload = JSON.stringify(data)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  // renderMeeting waits for the fonts itself, then fills the pages.
  const result = await win.webContents.executeJavaScript(`window.renderMeeting(${payload})`);

  // A face that did not load would print in the fallback: say so.
  const fontUsed = await win.webContents.executeJavaScript(
    `document.fonts.ready.then(() => document.fonts.check('16px "AHMC Sans"') && document.fonts.check('16px "AHMC Serif"'))`
  );
  const warning = fontUsed
    ? null
    : 'The AHMC fonts did not load, so this PDF uses a fallback face. Reinstalling Notation puts them back.';
  return { fontUsed, warning, pages: result && result.pages };
}

/**
 * Render the meeting PDF.
 * @param {object} args {meeting, summary, pageSize ('Letter'|'A4')}
 * @returns {Promise<{pdfPath: string, fontUsed: boolean, warning: string|null}>}
 */
async function renderMeetingPdf({ meeting, summary, transcript, pageSize }) {
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  try {
    const { fontUsed, warning } = await renderIntoWindow(win, { meeting, summary, transcript, pageSize });

    // ---- Print -------------------------------------------------------------
    // printBackground:true or the table rules (drawn as backgrounds) drop.
    // The running head and page number are part of each page print.html
    // builds, so no header/footer templates and no margins here.
    const pdfBuffer = await win.webContents.printToPDF({
      printBackground: true,
      pageSize: pageSize === 'A4' ? 'A4' : 'Letter',
      margins: MARGIN_IN, // none: the pages carry their own
    });

    // ---- Save --------------------------------------------------------------
    const outDir = path.join(app.getPath('documents'), 'MeetingMaster');
    await fsp.mkdir(outDir, { recursive: true });

    const details = (meeting && meeting.details) || {};
    const titlePart = sanitizeFileBase(details.title);
    // The date is YYYY-MM-DD (filename-safe); skip it when absent.
    const base = details.date ? `${titlePart}-${details.date}` : titlePart;
    const pdfPath = await uniquePdfPath(outDir, base);
    await fsp.writeFile(pdfPath, pdfBuffer);

    return { pdfPath, fontUsed, warning };
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

// ---- Live preview ------------------------------------------------------------

// Exactly one preview window, reused. Re-rendering into the window the
// operator already has open is the whole point — a preview that piles up
// windows is a preview nobody opens twice.
let previewWin = null;

/**
 * Show (or refresh) the on-screen preview of the printed document.
 * @param {object} args {meeting, summary, pageSize, parent}
 * @returns {Promise<{ok: true, fontUsed: boolean, warning: string|null}>}
 */
async function openPdfPreview({ meeting, summary, transcript, pageSize, parent }) {
  if (!previewWin || previewWin.isDestroyed()) {
    previewWin = new BrowserWindow({
      width: 900,
      height: 1000,
      show: false,
      title: 'PDF preview',
      // A child window closes with its parent — otherwise closing the app's
      // main window would leave the preview running and the app alive.
      parent: parent && !parent.isDestroyed() ? parent : undefined,
      backgroundColor: '#55595f',
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    previewWin.setMenuBarVisibility(false);
    previewWin.on('closed', () => {
      previewWin = null;
    });
  }

  const win = previewWin;
  // The same pages; print.css draws them on grey on screen.
  const { fontUsed, warning } = await renderIntoWindow(win, { meeting, summary, transcript, pageSize });

  if (win.isDestroyed()) return { ok: true, fontUsed, warning };
  win.show();
  win.focus();
  return { ok: true, fontUsed, warning };
}

module.exports = { renderMeetingPdf, openPdfPreview };
