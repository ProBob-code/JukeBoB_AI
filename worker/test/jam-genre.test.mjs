// JAM genre detection (frontend/jam-engine.js): plucked-string riffs played the way each
// genre is usually played, two per genre, each heard twice (as written, then in another key,
// a little faster, another take). The bar is set a little under what the engine gets today, so a change that
// makes detection worse fails here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

globalThis.window = globalThis.window || {};
createRequire(import.meta.url)('../../frontend/jam-engine.js');
const J = globalThis.window.JamEngine;
const SR = 22050;
let seed = 1; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

// Karplus-Strong string: decays like a real string, brighter when picked hard
function pluck(x, t0, midi, dur, amp, bright) {
  const f = 440 * Math.pow(2, (midi - 69) / 12), N = Math.max(2, Math.round(SR / f)), buf = new Float32Array(N);
  for (let i = 0; i < N; i++) buf[i] = rnd() * 2 - 1;
  const len = Math.floor(dur * SR), damp = 0.996 - (1 - bright) * 0.01; let p = 0, prev = 0;
  for (let i = 0; i < len && t0 + i < x.length; i++) {
    const v = buf[p], nx = buf[(p + 1) % N], y = damp * (bright * v + (1 - bright) * 0.5 * (v + nx));
    buf[p] = 0.5 * (y + prev); prev = y; p = (p + 1) % N;
    const rel = i > len - 300 ? (len - i) / 300 : 1;
    if (t0 + i >= 0) x[t0 + i] += v * amp * rel;
  }
}
function riff({ bpm, chords, hits, swing = 0, bars = 8, dur = 0.9, bright = 0.6, drive = 0, beatsPerChord = 4 }) {
  const beat = 60 / bpm, n = Math.ceil(bars * 4 * beat * SR) + SR, x = new Float32Array(n);
  for (let b = 0; b < bars * 4; b += beatsPerChord) {
    const ch = chords[(b / beatsPerChord) % chords.length];
    for (const [pos, acc, len] of hits) {
      if (pos >= beatsPerChord) continue;
      let at = b + pos; const fr = pos % 1;
      if (swing && Math.abs(fr - 0.5) < 1e-6) at = b + Math.floor(pos) + 0.5 + swing * 0.17;
      const t0 = Math.round((at * beat + (rnd() - 0.5) * 0.01) * SR), down = Math.round(pos * 2) % 2 === 0;
      const notes = down ? ch : ch.slice().reverse();
      notes.forEach((m, i) => pluck(x, t0 + Math.round(i * 0.008 * SR), m, (len || dur) * beat, 0.18 * acc, bright));
    }
  }
  if (drive) for (let i = 0; i < n; i++) x[i] = Math.tanh(x[i] * (1 + drive * 6)) / (1 + drive);
  return { sampleRate: SR, length: n, numberOfChannels: 1, duration: n / SR, getChannelData: () => x };
}
// chord shapes (MIDI)
const tri = (r, minor) => [r, r + 7, r + 12, r + (minor ? 15 : 16), r + 19];
const sev = (r, q) => q === 'maj7' ? [r, r + 7, r + 11, r + 16] : q === 'min7' ? [r, r + 7, r + 10, r + 15] : [r, r + 7, r + 10, r + 16];
const pow = (r) => [r, r + 7, r + 12];
const E8 = [[0, 1], [0.5, 0.7], [1, 0.9], [1.5, 0.7], [2, 1], [2.5, 0.7], [3, 0.9], [3.5, 0.7]];
const POP = [[0, 1], [1, 0.8], [1.5, 0.7], [2.5, 0.7], [3, 0.9], [3.5, 0.7]];
const S16 = []; for (let i = 0; i < 16; i++) S16.push([i / 4, [1, 0.35, 0.6, 0.4][i % 4] * (i % 3 === 0 ? 1.1 : 0.8), 0.12]);
const cases = [
  ['Pop', { bpm: 104, chords: [tri(48), tri(43), tri(45, 1), tri(41)], hits: POP }],
  ['Pop', { bpm: 112, chords: [tri(50), tri(45), tri(47, 1), tri(43)], hits: POP, bright: 0.7 }],
  ['Rock', { bpm: 132, chords: [pow(40), pow(43), pow(45), pow(43)], hits: E8.map(([p]) => [p, 1, 0.4]), bright: 0.9, drive: 0.8, beatsPerChord: 4 }],
  ['Rock', { bpm: 124, chords: [pow(45), pow(48), pow(43), pow(50)], hits: E8.map(([p]) => [p, 1, 0.45]), bright: 0.9, drive: 0.7 }],
  ['Lo-fi Hip-hop', { bpm: 80, chords: [sev(53, 'maj7'), sev(52, 'min7'), sev(50, 'min7'), sev(48, 'maj7')], hits: [[0, 0.9, 1.6], [1.5, 0.6, 1], [2.5, 0.7, 1.2]], swing: 1, bright: 0.35 }],
  ['Lo-fi Hip-hop', { bpm: 86, chords: [sev(45, 'min7'), sev(50, 'min7'), sev(43, 'maj7'), sev(48, 'maj7')], hits: [[0, 0.9, 2], [2.5, 0.6, 1.2]], swing: 1, bright: 0.3 }],
  ['House', { bpm: 124, chords: [sev(45, 'min7'), sev(45, 'min7'), sev(41, 'maj7'), sev(43, 'dom7')], hits: [[0.5, 1, 0.2], [1.5, 1, 0.2], [2.5, 1, 0.2], [3.5, 1, 0.2]], bright: 0.8 }],
  ['House', { bpm: 122, chords: [sev(50, 'min7'), sev(47, 'min7')], hits: [[0.5, 1, 0.18], [1.5, 1, 0.18], [2.5, 1, 0.18], [3.25, 0.6, 0.15], [3.5, 1, 0.18]], bright: 0.85 }],
  ['Funk', { bpm: 102, chords: [sev(40, 'dom7')], hits: S16, bright: 0.9 }],
  ['Funk', { bpm: 108, chords: [sev(45, 'min7'), sev(50, 'dom7')], hits: S16, bright: 0.9 }],
  ['Reggae', { bpm: 76, chords: [tri(48), tri(53), tri(43), tri(48)], hits: [[1, 1, 0.15], [3, 1, 0.15]], bright: 0.85 }],
  ['Reggae', { bpm: 84, chords: [tri(45, 1), tri(50, 1), tri(52), tri(45, 1)], hits: [[0.5, 1, 0.15], [1.5, 1, 0.15], [2.5, 1, 0.15], [3.5, 1, 0.15]], bright: 0.85 }],
  ['Blues Shuffle', { bpm: 96, chords: [sev(40, 'dom7'), sev(45, 'dom7'), sev(40, 'dom7'), sev(47, 'dom7')], hits: E8, swing: 1, bright: 0.6 }],
  ['Blues Shuffle', { bpm: 110, chords: [sev(45, 'dom7'), sev(50, 'dom7'), sev(45, 'dom7'), sev(52, 'dom7')], hits: E8, swing: 1, bright: 0.65 }],
  ['Jazz', { bpm: 140, chords: [sev(50, 'min7'), sev(43, 'dom7'), sev(48, 'maj7'), sev(48, 'maj7')], hits: [[0, 0.8, 0.8], [1.5, 0.9, 0.7]], swing: 1, bright: 0.45 }],
  ['Jazz', { bpm: 152, chords: [sev(45, 'min7'), sev(50, 'dom7'), sev(43, 'maj7'), sev(52, 'dom7')], hits: [[0, 0.8, 0.6], [2.5, 0.9, 0.6]], swing: 1, bright: 0.45, beatsPerChord: 4 }],
  ['Ballad', { bpm: 66, chords: [tri(48), tri(45, 1), tri(41), tri(43)], hits: [[0, 1, 2], [2, 0.8, 2]], bright: 0.4, dur: 2 }],
  ['Ballad', { bpm: 70, chords: [tri(50), tri(47, 1), tri(43), tri(45)], hits: [[0, 1, 4]], bright: 0.35 }],
];

test('JAM names the genre of riffs played two ways', () => {
  let right = 0, top2 = 0, total = 0; const misses = [];
  for (const [TR, TS, SEED] of [[0, 1, 1], [3, 1.04, 7]]) {
    seed = SEED;
    for (const [want, spec0] of cases) {
      const spec = { ...spec0, bpm: Math.round(spec0.bpm * TS * 10) / 10, chords: spec0.chords.map((ch) => ch.map((m) => m + TR)) };
      const g = J.analyze(riff(spec)).genres;
      total++; right += g[0].name === want; top2 += g[0].name === want || g[1].name === want;
      if (g[0].name !== want) misses.push(`${want} at ${spec.bpm} BPM heard as ${g[0].name}`);
    }
  }
  console.log(`${right}/${total} right, ${top2}/${total} in the top two`);
  assert.ok(right >= 28, `${right}/${total} right: ${misses.join('; ')}`);
  assert.ok(top2 >= 34, `${top2}/${total} in the top two`);
});

test('JAM offers every tone, and auto picks one that exists', () => {
  for (const id of Object.keys(J.GENRES)) {
    for (const part of ['bass', 'keys']) {
      const t = J.toneOf({ genre: id }, part);
      assert.ok(J.TONES[part].some((x) => x.id === t), `${id} ${part} default ${t}`);
      assert.equal(J.toneOf({ genre: id, bassTone: 'nope', keysTone: 'nope' }, part), t);
    }
  }
  assert.equal(J.toneOf({ genre: 'pop', keysTone: 'organ' }, 'keys'), 'organ');
});
