// The AI DJ's set (frontend/dj-engine.js planSet): order, fillers, the part of each song it plays,
// and how it mixes from one to the next, on made-up songs whose tempo, key and loud parts are known.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const DJ = createRequire(import.meta.url)('../../frontend/dj-engine.js');

// a song's loudness outline: quiet intro, loud from `from` to `to` seconds, quieter after
function shape(d, from, to) { const P = []; for (let i = 0; i < 256; i++) { const t = i / 256 * d; P.push(t < 16 ? 20 : t >= from && t < to ? 95 : 55); } return P; }
let n = 0;
function song({ bpm, key, genre = 'Funk', busy = 0.5, d = 220, loud = [70, 140], mine = true }) {
  n++;
  // colour(): [tempo, low, low-mid, high-mid, air, brightness, noisiness, hits a second, swing, pulse, minor]
  return { id: (mine ? 'up:' : 'lib:') + n, t: 'Song ' + n, a: 'Artist', bpm, key, genre, d, beat0: 0.1, peaks: shape(d, loud[0], loud[1]),
    f: [bpm, 0.4 + busy * 0.3, 0.2, 0.15, 0.05, 10 + busy, 0.1, 1 + busy * 6, 0.1, 0.1 + busy * 0.3, /minor/.test(key) ? 1 : 0] };
}

test('every one of your songs plays once, each from a phrase, its loud part included', () => {
  const mine = [song({ bpm: 120, key: 'A minor', busy: 0.2 }), song({ bpm: 122, key: 'C major', busy: 0.9 }), song({ bpm: 124, key: 'E minor', busy: 0.6 }),
    song({ bpm: 118, key: 'G major', busy: 0.4 }), song({ bpm: 125, key: 'D minor', busy: 0.8 }), song({ bpm: 121, key: 'F major', busy: 0.3 })];
  const S = DJ.planSet({ mine, lib: [], len: 150 });
  const ids = S.items.map(x => x.id);
  assert.equal(ids.length, 6); assert.equal(new Set(ids).size, 6);
  mine.forEach(m => assert.ok(ids.includes(m.id), m.t + ' is in the set'));
  for (const it of S.items) {
    const T = mine.find(m => m.id === it.id), phrases = (it.out - it.in) / it.phSec;
    assert.ok(it.in >= 0 && it.out <= T.d && it.out > it.in, 'inside the song');
    assert.ok(Math.abs(phrases - Math.round(phrases)) < 1e-3, 'whole phrases: ' + phrases);
    assert.ok(it.in <= 70 + it.phSec && it.out >= 140 - it.phSec, it.t + ' keeps its loud part (70-140 s): plays ' + Math.round(it.in) + '-' + Math.round(it.out));
    assert.ok(it.in > 10, 'skips the quiet intro');
  }
  assert.ok(S.items.slice(0, -1).every(x => x.mix && x.mix.beats >= 8), 'a mix into each next song');
  assert.equal(S.items[S.items.length - 1].mix, null);
});

test('a party builds up: calmer songs early, the busiest near the end, then a little lower', () => {
  const mine = [];
  for (let i = 0; i < 12; i++) mine.push(song({ bpm: 120 + (i % 4), key: ['A minor', 'C major', 'E minor', 'G major'][i % 4], busy: i / 11 }));
  const S = DJ.planSet({ mine, lib: [], vibe: 'party', len: 150 }), e = S.items.map(x => x.e);
  const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
  assert.ok(mean(e.slice(0, 4)) < mean(e.slice(5, 10)) - 0.25, 'builds up: ' + e.join(' '));
  assert.ok(e.indexOf(Math.max(...e)) >= 6, 'peaks late: ' + e.join(' '));
  const chill = DJ.planSet({ mine, lib: [], vibe: 'chill', len: 150 }).items.map(x => x.e);
  assert.ok(Math.max(chill[0], chill[chill.length - 1]) < 0.5, 'chill starts and ends calm: ' + chill.join(' '));
});

test('two of your songs too far apart: a royalty-free song bridges them; with fillers off, it echoes out', () => {
  const a = song({ bpm: 92, key: 'A minor', busy: 0.4 }), b = song({ bpm: 128, key: 'A minor', busy: 0.5 });
  const lib = [song({ bpm: 110, key: 'A minor', busy: 0.45, mine: false }), song({ bpm: 70, key: 'F# major', busy: 0.1, mine: false, genre: 'Jazz' })];
  const S = DJ.planSet({ mine: [a, b], lib, keep: true, len: 150 });
  assert.deepEqual(S.items.map(x => x.id), [a.id, lib[0].id, b.id], 'the 110 BPM song goes between');
  assert.ok(S.items[1].filler && !S.items[1].mine, 'marked as a filler');
  const S2 = DJ.planSet({ mine: [a, b], lib, keep: true, fillers: false, len: 150 });
  assert.deepEqual(S2.items.map(x => x.id), [a.id, b.id]);
  assert.equal(S2.items[0].mix.type, 'echo', 'too far to beatmatch');
});

test('keys are matched after pitching: 119 BPM G# minor played at 126 is A minor', () => {
  const a = { id: 'x', bpm: 126, key: 'A minor', genre: 'Funk' }, b = { id: 'y', bpm: 119, key: 'G# minor', genre: 'Funk' };
  const F = DJ.fit(a, b);
  assert.ok(F.match, 'close enough to beatmatch');
  assert.equal(F.rel, 'same key');
  const c = { id: 'z', bpm: 126, key: 'G# minor', genre: 'Funk' };
  assert.equal(DJ.fit(a, c).rel, null, 'at the same tempo those keys clash');
});

test('you can keep your order, and a set from the library alone has no repeats', () => {
  const mine = [song({ bpm: 120, key: 'A minor', busy: 0.9 }), song({ bpm: 120, key: 'A minor', busy: 0.1 }), song({ bpm: 120, key: 'A minor', busy: 0.5 })];
  assert.deepEqual(DJ.planSet({ mine, lib: [], keep: true }).items.map(x => x.id), mine.map(m => m.id));
  const lib = []; for (let i = 0; i < 30; i++) lib.push(song({ bpm: 90 + i * 2, key: ['A minor', 'C major', 'E minor'][i % 3], busy: (i * 7 % 30) / 30, mine: false }));
  const S = DJ.planSet({ mine: [], lib, count: 10 });
  assert.equal(S.items.length, 10); assert.equal(new Set(S.items.map(x => x.id)).size, 10);
  assert.ok(S.total > 10 * 60, 'a set of at least ten minutes: ' + S.total + ' s');
});

test('full songs play from the first phrase with something in it to the end of the last', () => {
  const T = song({ bpm: 120, key: 'C major', d: 180 });
  const h = DJ.highlight(T, 'full');
  assert.ok(h.in > 10 && h.in < 20, 'skips the quiet intro: ' + h.in);
  assert.ok(h.out > 180 - h.phSec - 0.1 && h.out <= 180, 'to the end: ' + h.out);
});
