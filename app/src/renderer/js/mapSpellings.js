// What a correction to the meeting map teaches the next map.
//
// The operator fixes the words; this finds which words were the fix. "Prya
// confirmed the Kaiser Permanenty quote" -> "Priya confirmed the Kaiser
// Permanente quote" is two spellings, Prya -> Priya and Permanenty ->
// Permanente, and those go to the home server so every later map writes
// them right. A rewritten sentence is not a spelling: a changed run of more
// than MAX_WORDS words on either side is left out, or one reworded point
// would teach the model to replace half a sentence wherever it appears.

const MAX_WORDS = 4;
const MAX_LEN = 60;

const words = (s) => String(s == null ? '' : s).split(/\s+/).filter(Boolean);
// Punctuation at the edges is the sentence's, not the word's: "Prya," -> "Priya,".
const bare = (w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

/** [{ wrong, right }] for each short run of words that changed. */
export function spellingPairs(before, after) {
  const a = words(before);
  const b = words(after);
  if (!a.length || !b.length || a.length * b.length > 40000) return [];
  // Longest common subsequence of words, compared without edge punctuation
  // and case, so a fixed word next to an unchanged comma still lines up.
  const key = (w) => bare(w).toLowerCase();
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] || (key(a[i]) && key(a[i]) === key(b[j]) && bare(a[i]) === bare(b[j]))
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const same = (i, j) => a[i] === b[j] || (bare(a[i]) && bare(a[i]) === bare(b[j]));
  const pairs = [];
  let i = 0;
  let j = 0;
  let ra = [];
  let rb = [];
  const flush = () => {
    if (ra.length && rb.length && ra.length <= MAX_WORDS && rb.length <= MAX_WORDS) {
      const wrong = bare(ra.join(' ')) || ra.join(' ');
      const right = bare(rb.join(' ')) || rb.join(' ');
      if (wrong && right && wrong !== right && wrong.length <= MAX_LEN && right.length <= MAX_LEN) {
        pairs.push({ wrong, right });
      }
    }
    ra = [];
    rb = [];
  };
  while (i < n || j < m) {
    if (i < n && j < m && same(i, j)) {
      flush();
      i += 1;
      j += 1;
    } else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) {
      rb.push(b[j]);
      j += 1;
    } else {
      ra.push(a[i]);
      i += 1;
    }
  }
  flush();
  const seen = new Set();
  return pairs.filter((p) => {
    const k = p.wrong.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
