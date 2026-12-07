'use strict';

// Pre-paint appearance — a plain <head> script (CSP 'self') so contrast and
// text size land on <html> BEFORE first paint. The module-side API lives in
// theme.js; both share these keys and attribute contracts:
//   (theme)                    -> <html data-theme="light">, always
//   'meetingmaster.contrast.v1' = 'normal' | 'high'
//     -> <html data-contrast="high">        (absent means normal)
//   'meetingmaster.textscale.v1' = 0.9 | 1 | 1.12 | 1.25
//     -> <html style="--fs-scale: N">       (absent means 1)
//
// Notation is light only (AHMC: ink and Delft on white). The old
// 'meetingmaster.theme.v1' choice is ignored, not deleted: a laptop that had
// picked dark simply opens light. data-theme stays set because map.html and
// older selectors read it.
//
// Contrast overlays the one palette (border/ink/accent tokens). Text scale is
// renderer-only and type-only — deliberately NOT the same thing as zoom.js's
// whole-window display zoom (see settings.js).
(function () {
  var CONTRAST_KEY = 'meetingmaster.contrast.v1';
  var SCALE_KEY = 'meetingmaster.textscale.v1';
  var SCALES = [0.9, 1, 1.12, 1.25];

  document.documentElement.dataset.theme = 'light';

  // ---- Contrast + text size (no OS signal to follow; set once, pre-paint) ---
  try {
    if (localStorage.getItem(CONTRAST_KEY) === 'high') {
      document.documentElement.dataset.contrast = 'high';
    }
    var scale = parseFloat(localStorage.getItem(SCALE_KEY));
    // Clamp to the offered steps: a hand-edited 4 would break every layout.
    if (SCALES.indexOf(scale) !== -1 && scale !== 1) {
      document.documentElement.style.setProperty('--fs-scale', String(scale));
    }
  } catch (e) {
    // Unavailable storage: defaults are already correct.
  }

})();
