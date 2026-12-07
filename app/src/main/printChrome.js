'use strict';

// Page geometry shared by the PDF and its on-screen preview.
//
// From v0.26.0 print.html builds every page itself at real paper size (the
// running head, the page number and the 22 pt grid are part of the page), so
// printToPDF adds NO margins of its own and the preview draws the very same
// pages on grey (print.css, @media screen). These numbers are asserted against
// the pages print.html builds in print.spec.js instead of trusted.
//
// Kept in its own module (no electron import) so tests can require it.

// Inches. None: the pages carry their own margins.
const MARGIN_IN = { top: 0, bottom: 0, left: 0, right: 0 };

const PAPER_IN = {
  Letter: { width: 8.5, height: 11 },
  A4: { width: 8.27, height: 11.69 },
};

module.exports = { MARGIN_IN, PAPER_IN };
