// Appearance API. themeBoot.js (a plain <head> script) already applied
// contrast and text scale before first paint; this module owns changing them
// at runtime and keeping the OS titlebar overlay (Windows) light.
//
// Two INDEPENDENT preferences, deliberately:
//   contrast  normal | high              — overlays the one light palette
//   textScale 0.9 | 1 | 1.12 | 1.25      — type only, NOT display zoom
// Keep the keys and clamps identical to themeBoot.js.
//
// There is no theme preference any more: Notation is light only (AHMC brand,
// ink and Delft on white). The dark palette, its toggle and its command were
// removed together.

const CONTRAST_KEY = 'meetingmaster.contrast.v1';
const SCALE_KEY = 'meetingmaster.textscale.v1';
export const TEXT_SCALES = [0.9, 1, 1.12, 1.25];

export function initTheme(context) {
  document.documentElement.dataset.theme = 'light';
  // The native Windows titlebar overlay is created light by main.js; say so
  // once more in case an older build left it dark. The channel only exists on
  // newer preloads — guard so e2e stubs stay valid.
  const api = context && context.api;
  if (api && typeof api.setWindowOverlay === 'function') {
    api.setWindowOverlay('light').catch(() => {});
  }
}

// ---- Contrast --------------------------------------------------------------

export function getContrast() {
  try {
    return localStorage.getItem(CONTRAST_KEY) === 'high' ? 'high' : 'normal';
  } catch {
    return 'normal';
  }
}

export function setContrast(value) {
  const high = value === 'high';
  if (high) document.documentElement.dataset.contrast = 'high';
  else delete document.documentElement.dataset.contrast;
  try {
    localStorage.setItem(CONTRAST_KEY, high ? 'high' : 'normal');
  } catch {
    // Storage unavailable — the in-page attribute above still applies.
  }
}

// ---- Text size -------------------------------------------------------------

export function getTextScale() {
  try {
    const n = parseFloat(localStorage.getItem(SCALE_KEY));
    return TEXT_SCALES.includes(n) ? n : 1;
  } catch {
    return 1;
  }
}

export function setTextScale(value) {
  // Clamped to the offered steps in BOTH places that apply it — a hand-edited
  // storage value must not be able to break every layout in the app.
  //
  // Scope note: this sets --fs-scale on THIS document. The server-mode
  // Dashboard tab is an iframe with its own document and its own stylesheet,
  // so it keeps its own type size; display zoom (main process, per window)
  // does reach it.
  const scale = TEXT_SCALES.includes(Number(value)) ? Number(value) : 1;
  if (scale === 1) document.documentElement.style.removeProperty('--fs-scale');
  else document.documentElement.style.setProperty('--fs-scale', String(scale));
  try {
    localStorage.setItem(SCALE_KEY, String(scale));
  } catch {
    // As above.
  }
}
