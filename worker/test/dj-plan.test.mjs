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
  const a = song({ bpm: 96, key: 'A minor', busy: 0.4 }), b = song({ bpm: 128, key: 'A minor', busy: 0.5 });
  const lib = [song({ bpm: 110, key: 'A minor', busy: 0.45, mine: false }), song({ bpm: 70, key: 'F# major', busy: 0.1, mine: false, genre: 'Jazz' })];
  const S = DJ.planSet({ mine: [a, b], lib, keep: true, len: 150 });
  assert.deepEqual(S.items.map(x => x.id), [a.id, lib[0].id, b.id], 'the 110 BPM song goes between');
  assert.ok(S.items[1].filler && !S.items[1].mine, 'marked as a filler');
  assert.ok(S.items.slice(0, -1).every(x => x.mix.type !== 'echo'), 'both joins beatmatched');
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

test('"let the AI decide" plays each song for as long as it stays strong', () => {
  const short = song({ bpm: 120, key: 'A minor', d: 300, loud: [100, 140] }), long = song({ bpm: 120, key: 'A minor', d: 300, loud: [40, 250] });
  const a = DJ.highlight(short, 'auto'), b = DJ.highlight(long, 'auto');
  assert.ok(a.auto && b.auto);
  assert.ok(a.out - a.in >= 90 - 1e-6, 'never shorter than a minute and a half: ' + (a.out - a.in));
  assert.ok(b.out - b.in > a.out - a.in + 60, 'a song that holds the room plays longer: ' + Math.round(b.out - b.in) + ' s vs ' + Math.round(a.out - a.in) + ' s');
  assert.ok(b.in <= 40 + b.phSec * 2 && b.out >= 250 - b.phSec, 'it covers the loud part');
});

test('every night shape has its own arc, and a reshuffle gives a new order', () => {
  assert.ok(DJ.VIBES.length >= 7);
  assert.ok(DJ.arc(0.1, 'late') < DJ.arc(0.95, 'late'), 'slow start, big finish');
  assert.ok(DJ.arc(0.05, 'down') > DJ.arc(0.95, 'down'), 'wind it down');
  assert.ok(DJ.arc(0.9, 'climb') > DJ.arc(0.5, 'climb') && DJ.arc(0.5, 'climb') > DJ.arc(0.1, 'climb'));
  const mine = [];
  for (let i = 0; i < 8; i++) mine.push(song({ bpm: 118 + i, key: ['A minor', 'C major', 'E minor', 'G major'][i % 4], busy: i / 7 }));
  const base = DJ.planSet({ mine, lib: [], len: 150 }).items.map(x => x.id).join(',');
  let other = false;
  for (let t = 0; t < 6 && !other; t++) other = DJ.planSet({ mine, lib: [], len: 150, shuffle: true }).items.map(x => x.id).join(',') !== base;
  assert.ok(other, 'reshuffle finds another order');
  const first = mine[3], o = DJ.orderSet([first].concat(mine.filter(m => m !== first)).map(m => Object.assign({}, m, { e: 0.5 })), 'party', { rand: true, first: true });
  assert.equal(o[0].id, first.id, 'the song playing stays first');
});

test('a mix you pick is kept, unless the two can\'t be beatmatched', () => {
  const a = Object.assign(song({ bpm: 120, key: 'A minor' }), { in: 30, out: 150, phSec: 16 }), b = Object.assign(song({ bpm: 122, key: 'C major' }), { in: 30, out: 150, phSec: 16 });
  const far = Object.assign(song({ bpm: 80, key: 'F# major' }), { in: 30, out: 150, phSec: 16 });
  const m = DJ.mixAs(a, b, 'filter', 32);
  assert.equal(m.type, 'filter'); assert.equal(m.beats, 32); assert.ok(!m.forced);
  const e = DJ.mixAs(a, far, 'blend', 16);
  assert.equal(e.type, 'echo'); assert.ok(e.forced, 'too far apart in tempo: an echo out');
  assert.equal(e.pitch, 0);
});

test('your AI\'s plan: its sections stay, the device orders inside them and puts back what it left out', () => {
  const mine = [song({ bpm: 90, key: 'A minor', busy: 0.1 }), song({ bpm: 128, key: 'C major', busy: 0.9 }), song({ bpm: 92, key: 'E minor', busy: 0.2 }),
    song({ bpm: 126, key: 'G major', busy: 0.8 }), song({ bpm: 124, key: 'D minor', busy: 0.7 })];
  const [s1, s2, s3, s4, s5] = mine;
  const order = [
    { id: s1.id, section: 'Warm-up', play: 'short', genre: 'Soul', mix: 'blend', beats: 16 }, { id: s2.id, section: 'Warm-up' }, { id: s3.id, section: 'Warm-up' },
    { id: s4.id, section: 'Peak', mix: 'drop' }, { id: s5.id, missing: true }];
  const P = DJ.planFrom({ mine, lib: [], order, vibe: 'party', len: 'auto', polish: true });
  const ids = P.items.map(x => x.id);
  assert.equal(ids.length, 5); assert.equal(new Set(ids).size, 5);
  assert.ok(ids.indexOf(s4.id) > ids.indexOf(s1.id) && ids.indexOf(s4.id) > ids.indexOf(s3.id), 'the Peak section stays after the warm-up');
  assert.ok(ids.includes(s5.id), 'the song it left out is in');
  const it1 = P.items.find(x => x.id === s1.id);
  assert.equal(it1.play, 'short'); assert.equal(it1.aiGenre, 'Soul');
  assert.ok(Math.abs((it1.out - it1.in) - 95) < it1.phSec + 1e-6, 'short is about a minute and a half');
  // keep: the AI's order stays exactly
  const K = DJ.planFrom({ mine, lib: [], order: order.slice(0, 4), keep: true, polish: true });
  assert.deepEqual(K.items.map(x => x.id), [s1.id, s2.id, s3.id, s4.id]);
  assert.ok(P.total > 0 && P.items.slice(0, -1).every(x => x.mix));
});

test('a join your AI left that can\'t be beatmatched gets a royalty-free filler between', () => {
  const a = song({ bpm: 90, key: 'A minor' }), b = song({ bpm: 120, key: 'A minor' }), c = song({ bpm: 121, key: 'C major' });
  const lib = [song({ bpm: 104, key: 'A minor', mine: false }), song({ bpm: 70, key: 'F# major', mine: false })];
  const order = [{ id: a.id, mix: 'echo' }, { id: b.id }, { id: c.id }];
  const P = DJ.planFrom({ mine: [a, b, c], lib, order, fillers: true, len: 150 });
  assert.deepEqual(P.items.map(x => x.id), [a.id, lib[0].id, b.id, c.id]);
  assert.equal(P.bridged, 1); assert.ok(P.items[1].filler);
  assert.equal(DJ.planFrom({ mine: [a, b, c], lib, order, fillers: false, len: 150 }).items.length, 3, 'fillers off: none');
});

test('a tempo ride: 16% apart, this song eases its tempo over 8 bars and the two meet halfway', () => {
  const a = { id: 'x', bpm: 110, key: 'A minor', genre: 'Funk' }, b = { id: 'y', bpm: 128, key: 'A minor', genre: 'Funk' };
  const F = DJ.fit(a, b);
  assert.ok(F.match, 'beatmatched with a ride');
  assert.ok(F.ride > 0.07 && F.ride <= 0.08 && 1 - F.rate > 0.07 && 1 - F.rate <= 0.08, 'each moves under 8%');
  const m = DJ.mixOf(a, b);
  assert.notEqual(m.type, 'echo'); assert.ok(m.ride > 7 && m.ride <= 8); assert.ok(m.pitch < -7);
  assert.ok(Math.abs(110 * (1 + m.ride / 100) - 128 * (1 + m.pitch / 100)) < 0.3, 'they meet at the same tempo');
  assert.ok(!DJ.fit({ bpm: 100, key: 'A minor' }, { bpm: 125, key: 'A minor' }).match, '25% is too far: a filler, or an echo out');
  assert.equal(DJ.fit({ bpm: 120, key: 'A minor' }, { bpm: 124, key: 'A minor' }).ride, 0, 'close tempos: only the next one moves');
});

test('with fillers on, every join is beatmatched, even across a wide tempo range', () => {
  const mine = [song({ bpm: 82, key: 'A minor' }), song({ bpm: 140, key: 'C major', busy: 0.9 }), song({ bpm: 96, key: 'E minor' }), song({ bpm: 120, key: 'G major', busy: 0.7 })];
  const lib = [90, 104, 110, 128, 132, 75, 150].map((bpm, i) => song({ bpm, key: ['A minor', 'C major', 'G major', 'E minor'][i % 4], mine: false }));
  const S = DJ.planSet({ mine, lib, vibe: 'party', len: 150 });
  assert.ok(mine.every(m => S.items.some(x => x.id === m.id)), 'all your songs');
  assert.ok(S.fillers <= mine.length, 'never more fillers than your songs');
  for (let i = 1; i < S.items.length; i++) assert.ok(DJ.fit(S.items[i - 1], S.items[i]).match, Math.round(S.items[i - 1].bpm) + ' > ' + Math.round(S.items[i].bpm) + ' is beatmatched');
});

test('your AI\'s echo out between two songs that can be beatmatched becomes a mix in time', () => {
  const a = song({ bpm: 96, key: 'A minor' }), b = song({ bpm: 101, key: 'A minor' }), c = song({ bpm: 80, key: 'F# major' });
  const P = DJ.planFrom({ mine: [a, b, c], lib: [], order: [{ id: a.id, mix: 'echo' }, { id: b.id, mix: 'blend', beats: 32 }, { id: c.id }], keep: true, len: 150 });
  assert.notEqual(P.items[0].mix.type, 'echo', '96 > 101 is mixed in time');
  assert.equal(P.items[1].mix.type, 'echo', '101 > 80 is too far, even with a ride');
});
// six songs from slow to fast, the way a host's own mix of songs often is (crowd test 5)
function spread() { return [[90, 'A minor', 0.3], [96, 'A minor', 0.35], [110, 'C minor', 0.5], [120, 'G minor', 0.6], [128, 'E minor', 0.75], [135, 'D minor', 0.85]].map(([bpm, key, busy]) => song({ bpm, key, busy })); }
function library() { const lib = []; for (let i = 0; i < 30; i++) lib.push(song({ bpm: 80 + i * 2.2, key: ['A minor', 'C major', 'E minor', 'G major', 'D minor'][i % 5], busy: (i * 11 % 30) / 30, mine: false })); return lib; }

test('the three night shapes give three different sets, each doing what its name and summary say', () => {
  const mine = spread(), lib = library(), plan = vibe => DJ.planSet({ mine, lib, vibe, len: 150 });
  const P = { party: plan('party'), chill: plan('chill'), peak: plan('peak') }, ids = v => P[v].items.map(x => x.id).join(',');
  assert.notEqual(ids('party'), ids('chill')); assert.notEqual(ids('party'), ids('peak')); assert.notEqual(ids('chill'), ids('peak'));
  const es = v => P[v].items.map(x => x.e), mid = a => a.slice().sort((x, y) => x - y)[(a.length - 1) >> 1];
  // build up: the busiest of yours comes late, not last, and the summary says it comes down
  const pe = es('party'), top = pe.indexOf(Math.max(...pe));
  assert.ok(top >= pe.length / 2 && top < pe.length - 1, 'party peaks late, then comes down: ' + pe.join(' '));
  assert.match(P.party.shape, /comes down a little/);
  // chill: opens on a calm song, no peak-time fillers
  const ce = es('chill');
  assert.ok(ce[0] <= mid(ce), 'chill opens calm: ' + ce.join(' '));
  assert.ok(P.chill.items.filter(x => x.filler).every(x => x.e <= 0.6), 'no busy fillers in a chill set');
  assert.match(P.chill.shape, /^starts calm/);
  // peak: opens and ends on busy songs, no calm fillers
  const ke = es('peak');
  assert.ok(ke[0] >= mid(ke) && ke[ke.length - 1] >= mid(ke), 'peak opens and ends big: ' + ke.join(' '));
  assert.ok(P.peak.items.filter(x => x.filler).every(x => x.e >= 0.45), 'no calm fillers in a peak set');
  assert.match(P.peak.shape, /^opens big/);
});

test('the key reason under each song talks about the two keys on its badges', () => {
  for (const vibe of ['party', 'chill', 'peak']) {
    const S = DJ.planSet({ mine: spread(), lib: library(), vibe, len: 150 });
    S.items.forEach((it, i) => {
      const nx = S.items[i + 1]; if (!it.mix || !/clash|next door|same key|relative/.test(it.mix.why)) return;
      const F = DJ.fit(it, nx);
      // the keys the two are in during the mix, each one starting from its badge
      assert.equal(F.ka, it.cam); assert.equal(F.kb, nx.cam);
      assert.ok(it.mix.why.includes(F.kan + ' and ' + F.kn) || it.mix.why.includes('in ' + F.kn + ', the same key'), it.t + ' → ' + nx.t + ': names ' + F.kan + ' and ' + F.kn + ': ' + it.mix.why);
      if (F.kn !== nx.cam) assert.ok(it.mix.why.includes('from ' + nx.cam + ' to ' + F.kn), 'says the speed change moves ' + nx.cam + ' to ' + F.kn + ': ' + it.mix.why);
      if (F.kan !== it.cam) assert.ok(it.mix.why.includes('from ' + it.cam + ' to ' + F.kan), 'says the ride moves ' + it.cam + ' to ' + F.kan + ': ' + it.mix.why);
      const says = /next door/.test(it.mix.why) ? 'next door on the wheel' : /same key/.test(it.mix.why) ? 'same key' : /clash/.test(it.mix.why) ? null : 'relative';
      assert.equal(says === 'relative' ? (F.rel || '').startsWith('relative') : F.rel === says, true, 'the reason agrees with the wheel: ' + it.mix.why);
    });
  }
  // the crowd-test case: 5A into 6A, with 6A slowed 6% to 124 BPM, is a clash because 6A moves to 11A
  const a = { id: 'a', t: 'City Run', bpm: 124, key: 'C minor', genre: 'Funk', e: 0.6 }, b = { id: 'b', t: 'Peak Hour', bpm: 132, key: 'G minor', genre: 'Funk', e: 0.7 };
  const m = DJ.mixOf(a, b);
  assert.match(m.why, /Peak Hour plays 6\.1% slower to match, which moves it from 6A to 11A\. 5A and 11A clash/);
});
