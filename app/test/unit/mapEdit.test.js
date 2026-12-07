'use strict';

// The operator's fixes to the meeting map: on the TV at once, kept through
// every later rebuild (the model rebuilds from a transcript that still has
// the wrong word), and their misspellings offered to later meetings.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { pathToFileURL } = require('url');

const liveMap = require('../../src/main/liveMap');

const MAP = () => ({
  upTo: 20,
  subjects: [
    { id: 's1', title: 'Prya renewal', visits: [2], points: [
      { kind: 'decided', text: 'Accept the Kaiser Permanenty quote', short: 'Accept quote', at: 5 },
      { kind: 'point', text: 'Twelve percent up', short: '', at: 6 },
    ] },
  ],
});

function setup() {
  const pushed = [];
  liveMap.setEmitter((s) => pushed.push(s));
  liveMap.__test.setMap(MAP());
  return pushed;
}

test('an edit reaches both windows at once', () => {
  const pushed = setup();
  assert.deepEqual(liveMap.editMap({ subject: 's1', field: 'title', text: 'Priya renewal' }), { ok: true });
  assert.equal(pushed.at(-1).map.subjects[0].title, 'Priya renewal');
  liveMap.editMap({ subject: 's1', field: 'point', index: 0, text: 'Accept the Kaiser Permanente quote' });
  const p = liveMap.getState().map.subjects[0].points[0];
  assert.equal(p.text, 'Accept the Kaiser Permanente quote');
  assert.equal(p.short, '', "the old wording's short form is not shown");
});

test('the next rebuild keeps the operator wording', () => {
  setup();
  liveMap.editMap({ subject: 's1', field: 'title', text: 'Priya renewal' });
  liveMap.editMap({ subject: 's1', field: 'point', index: 0, text: 'Accept the Kaiser Permanente quote' });
  liveMap.editMap({ subject: 's1', field: 'point', index: 1, remove: true });
  // The model copies forward what the transcript says, misspellings and all.
  liveMap.__test.keepMap(MAP());
  const s = liveMap.getState().map.subjects[0];
  assert.equal(s.title, 'Priya renewal');
  assert.deepEqual(s.points.map((p) => p.text), ['Accept the Kaiser Permanente quote']);
});

test('an edit of an edit still matches the model wording', () => {
  setup();
  liveMap.editMap({ subject: 's1', field: 'point', index: 0, text: 'Accept the Kaiser quote' });
  liveMap.editMap({ subject: 's1', field: 'point', index: 0, text: 'Accept the Kaiser Permanente quote' });
  liveMap.__test.keepMap(MAP());
  assert.equal(liveMap.getState().map.subjects[0].points[0].text, 'Accept the Kaiser Permanente quote');
});

test('bad edits are refused in words', () => {
  setup();
  assert.equal(liveMap.editMap({ subject: 'zz', field: 'title', text: 'x' }).ok, false);
  assert.equal(liveMap.editMap({ subject: 's1', field: 'title', text: '  ' }).ok, false);
  assert.equal(liveMap.editMap({ subject: 's1', field: 'point', index: 9, text: 'x' }).ok, false);
  liveMap.__test.setMap(null);
  assert.match(liveMap.editMap({ subject: 's1', field: 'title', text: 'x' }).error, /no map/);
});

test('a fix teaches the misspelled words, not a rewritten sentence', async () => {
  const { spellingPairs } = await import(pathToFileURL(path.resolve(__dirname, '../../src/renderer/js/mapSpellings.js')).href);
  assert.deepEqual(
    spellingPairs('Prya confirmed the Kaiser Permanenty quote,', 'Priya confirmed the Kaiser Permanente quote,'),
    [{ wrong: 'Prya', right: 'Priya' }, { wrong: 'Permanenty', right: 'Permanente' }],
  );
  assert.deepEqual(spellingPairs('Hold the signature until legal reviews it',
    'We agreed to wait for legal before anyone signs anything at all'), []);
  assert.deepEqual(spellingPairs('budget for Q3', 'budget for Q3 and Q4'), [], 'an addition is not a spelling');
});

test('map fixes stay on the map side of the line', () => {
  // Same rule as the map itself (CLAUDE.md): nothing here may write the
  // transcript the notes are made from.
  const fs = require('fs');
  for (const f of ['src/renderer/js/mapFix.js', 'src/renderer/js/mapSpellings.js']) {
    const src = fs.readFileSync(path.resolve(__dirname, '../..', f), 'utf8');
    assert.doesNotMatch(src, /state\.transcript/, `${f} must not touch state.transcript`);
  }
});
