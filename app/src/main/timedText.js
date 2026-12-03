'use strict';

// The live draft with minute markers, for the meeting map's rebuild.
//
// Pure, and in a file of its own, so the unit tests can reach it:
// liveTranscriber.js requires Electron and cannot be loaded under node:test.

/**
 * How much of the home server's context window `text` takes, in ASCII
 * characters: a non-ASCII character is about a token on its own, three ASCII
 * characters' worth (server: livemap.units, which this must match).
 */
function units(text) {
  let n = 0;
  for (const ch of String(text)) n += ch.charCodeAt(0) < 128 ? 1 : 3;
  return n;
}

/**
 * `text` from offset `from`, as whole segments with a [mm] marker wherever the
 * minute changes.
 *
 * `marks` holds one { pos, min } per segment: where it starts in `text` and
 * the minute of the meeting it arrived in. The OLDEST segments come first, and
 * at most `maxChars` of them (always at least one): when more has been said
 * than one rebuild may carry, the map catches up in order rather than skipping
 * the middle of the meeting. `end` is the offset to resume from, and `endMin`
 * the minute the returned text runs to (`fallbackMin` when there are no marks).
 * `maxChars` is counted in `units`. The slice always reaches past `atLeastTo`
 * (the caller's mark, when `from` starts in an overlap before it), even if
 * that takes one segment over the limit: otherwise a long segment after the
 * overlap would stop every slice short of new speech for good.
 */
function timedSlice(text, marks, from = 0, maxChars = Infinity, fallbackMin = 0, atLeastTo = from) {
  const all = String(text || '');
  const list = Array.isArray(marks) ? marks : [];
  if (from >= all.length || list.length === 0) {
    return { text: '', end: Math.min(from, all.length), endMin: fallbackMin };
  }
  // The segment containing `from` (an overlap may start mid-segment).
  let i = 0;
  while (i + 1 < list.length && list[i + 1].pos <= from) i += 1;
  const parts = [];
  let used = 0;
  let lastMin = -1;
  let end = from;
  let endMin = list[i].min;
  for (; i < list.length; i += 1) {
    const start = Math.max(from, list[i].pos);
    const stop = i + 1 < list.length ? list[i + 1].pos : all.length;
    const piece = all.slice(start, stop).trim();
    if (!piece) continue;
    const marker = list[i].min !== lastMin ? `[${String(list[i].min).padStart(2, '0')}] ` : '';
    const cost = units(marker + piece);
    if (parts.length && end > atLeastTo && used + cost > maxChars) break;
    parts.push(marker + piece);
    used += cost + 1;
    lastMin = list[i].min;
    end = stop;
    endMin = list[i].min;
  }
  return { text: parts.join(' '), end, endMin };
}

module.exports = { timedSlice, units };
