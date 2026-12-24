// JAM follows a live player (frontend/jam-engine.js Follower). A made-up guitarist strums
// chords and changes tempo; a made-up beat plays along, steered only by what the Follower
// reads from the "mic". The mic hears the player and, through the "speakers", the beat
// itself, late and at some level, as in a real room. The test checks the beat ends up with
// the player: same tempo, and its beats landing with theirs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

globalThis.window = globalThis.window || {};
createRequire(import.meta.url)('../../frontend/jam-engine.js');
const J = globalThis.window.JamEngine;
const SR = 22050;

function rng(seed) { let s = seed; return () => (s = (s * 16807) % 2147483647) / 2147483647; }

// a strummed chord: Karplus-Strong strings, a few ms apart
function pluck(x, t0, midi, dur, amp, rnd) {
  const f = 440 * Math.pow(2, (midi - 69) / 12), N = Math.max(2, Math.round(SR / f)), buf = new Float32Array(N);
  for (let i = 0; i < N; i++) buf[i] = rnd() * 2 - 1;
  const len = Math.floor(dur * SR); let p = 0, prev = 0;
  for (let i = 0; i < len && t0 + i < x.length; i++) {
    const v = buf[p], nx = buf[(p + 1) % N], y = 0.994 * (0.6 * v + 0.4 * 0.5 * (v + nx));
    buf[p] = 0.5 * (y + prev); prev = y; p = (p + 1) % N;
    if (t0 + i >= 0) x[t0 + i] += v * amp * (i > len - 200 ? (len - i) / 200 : 1);
  }
}

/** The player: their beat times follow bpmAt(t); a strum on every beat and a softer upstroke between. */
export function player(secs, bpmAt, seed) {
  const rnd = rng(seed), x = new Float32Array(Math.ceil(secs * SR)), beats = [];
  const chords = [[52, 59, 64, 68, 71], [57, 64, 69, 72, 76], [50, 57, 62, 66, 69], [55, 62, 67, 71, 74]];
  let t = 0.3, b = 0;
  while (t < secs - 0.5) {
    beats.push(t);
    const P = 60 / bpmAt(t), ch = chords[Math.floor(b / 4) % 4], jit = () => (rnd() - 0.5) * 0.02;
    const down = Math.round((t + jit()) * SR);
    ch.forEach((m, i) => pluck(x, down + Math.round(i * 0.007 * SR), m, P * 0.9, 0.16, rnd));
    const up = Math.round((t + P / 2 + jit()) * SR);
    ch.slice(2).reverse().forEach((m, i) => pluck(x, up + Math.round(i * 0.006 * SR), m, P * 0.45, 0.07, rnd));
    t += P; b++;
  }
  return { x, beats };
}

/** A picked riff: soft-attack chord tones on every beat, the first of each bar louder, no upstrokes. */
export function picked(secs, bpmAt, seed) {
  const rnd = rng(seed), x = new Float32Array(Math.ceil(secs * SR)), beats = [];
  const chords = [[57, 60, 64], [53, 57, 60], [48, 52, 55], [55, 59, 62]];
  let t = 0.3, b = 0;
  while (t < secs - 0.5) {
    const at = t + (rnd() - 0.5) * 0.02, P = 60 / bpmAt(t), i0 = Math.round(at * SR), acc = b % 4 ? 0.6 : 1, ch = chords[Math.floor(b / 4) % 4];
    beats.push(at);
    for (let i = 0; i < P * SR * 0.95 && i0 + i < x.length; i++) {
      const s = i / SR; let v = 0;
      ch.forEach((m, k) => { const f = 440 * Math.pow(2, (m - 69) / 12), d = s - k * 0.012; if (d > 0) v += (Math.sin(2 * Math.PI * f * d) + 0.4 * Math.sin(4 * Math.PI * f * d)) * Math.exp(-d * 5); });
      x[i0 + i] += 0.22 * acc * v;
    }
    t += P; b++;
  }
  return { x, beats };
}

function kick(out, t, amp) {
  const i0 = Math.round(t * SR);
  for (let i = 0; i < SR * 0.25 && i0 + i < out.length; i++) { const s = i / SR; if (i0 + i >= 0) out[i0 + i] += amp * Math.sin(2 * Math.PI * (48 + 110 * Math.exp(-s * 30)) * s) * Math.exp(-s * 13); }
}
function hat(out, t, amp, rnd) {
  const i0 = Math.round(t * SR);
  for (let i = 0; i < SR * 0.05 && i0 + i < out.length; i++) if (i0 + i >= 0) out[i0 + i] += amp * (rnd() * 2 - 1) * Math.exp(-i / SR * 80);
}

/**
 * Play it through: the beat starts at `start` seconds from where the analysis put the player's
 * next beat (off by `startErr` seconds and `bpmErr`), then only the Follower steers it.
 * echo: how loud the beat comes back into the mic, against the player.
 */
export function run({ secs, bpmAt, start = 6, startErr = 0.07, bpmErr = 0.02, echo = 0.6, follow = true, seed = 3, tune, play = player }) {
  const outLat = 0.06, inLat = 0.04, rnd = rng(seed + 7);
  const P0 = play(secs, bpmAt, seed), n = P0.x.length, beat = new Float32Array(n + SR), marks = new Float32Array(n + SR);
  const F = new J.Follower(SR, { bpm: bpmAt(start) * (1 + bpmErr), lagHint: outLat + inLat, tune });
  // first beat of ours: the player's first beat after `start`, heard `startErr` late
  const pb = P0.beats.find(t => t > start + 0.2);
  const E = { bpm: bpmAt(start) * (1 + bpmErr), next: pb + startErr - outLat, beats: [] };
  const block = 2048, lagIn = Math.round(inLat * SR), lagEcho = Math.round((outLat + inLat) * SR);
  let lastStep = 0, log = [];
  for (let o = 0; o + block <= n; o += block) {
    const tEnd = (o + block) / SR;
    if (tEnd > start) {
      while (E.next < tEnd + 0.15) {
        kick(beat, E.next, 0.5); hat(beat, E.next + 30 / E.bpm, 0.15, rnd);
        for (let i = 0; i < 32; i++) marks[Math.round(E.next * SR) + i] = 1;
        E.beats.push(E.next); E.next += 60 / E.bpm;
      }
    }
    const mic = new Float32Array(block), ref = beat.subarray(o, o + block);
    for (let i = 0; i < block; i++) {
      const j = o + i;
      mic[i] = (j - lagIn >= 0 ? P0.x[j - lagIn] : 0) + (j - lagEcho >= 0 ? echo * beat[j - lagEcho] : 0) + (rnd() - 0.5) * 0.002;
    }
    F.push(mic, tEnd > start ? ref : null, tEnd > start ? marks.subarray(o, o + block) : null);
    if (follow && tEnd > start && tEnd - lastStep >= 0.5) {
      const r = F.step(tEnd - (lastStep || start)); lastStep = tEnd;
      E.bpm = r.bpm; E.next += r.nudge;
      log.push({ t: tEnd, bpm: r.bpm, nudge: r.nudge, following: r.following, echo: r.echo });
    }
  }
  // how far each of our beats lands from the player's nearest beat, as the room hears it
  const off = E.beats.map(b => { const h = b + outLat; let best = 9; for (const p of P0.beats) if (Math.abs(p - h) < Math.abs(best)) best = p - h; return { t: h, d: -best }; });
  const at = (t0, t1) => off.filter(x => x.t >= t0 && x.t < t1).map(x => Math.abs(x.d));
  const mean = a => a.reduce((s, v) => s + v, 0) / (a.length || 1);
  const bpmAtT = t => { let b = null; for (const x of log) if (x.t <= t) b = x.bpm; return b; };
  return { log, async: (t0, t1) => mean(at(t0, t1)), bpm: bpmAtT, echoFound: log.some(x => x.echo) };
}

export const slowDown = t => t < 14 ? 104 : t < 22 ? 104 - (t - 14) / 8 * 18 : 86;
export const pushOn = t => t < 12 ? 92 : t < 18 ? 92 + (t - 12) / 6 * 14 : 106;

const show = (t, r, spans) => t.diagnostic(spans.map(([a, b]) => a + '-' + b + 's off by ' + Math.round(r.async(a, b) * 1000) + ' ms').join(', ') + ' · BPM at the end ' + r.bpm(r.log[r.log.length - 1].t).toFixed(1));

test('a player who slows down: the beat slows with them and stays on their beats', (t) => {
  const r = run({ secs: 34, bpmAt: slowDown, echo: 0.6 });
  show(t, r, [[9, 14], [14, 24], [26, 32.5]]);
  assert.ok(r.echoFound, 'the beat coming back through the speakers is found');
  assert.ok(r.async(9, 14) < 0.035, 'locked on before the change: ' + r.async(9, 14).toFixed(3) + ' s');
  assert.ok(r.bpm(20) < 98, 'slowing during the change: ' + r.bpm(20).toFixed(1));
  assert.ok(Math.abs(r.bpm(33) - 86) < 1.8, 'settles on 86 BPM: ' + r.bpm(33).toFixed(1));
  assert.ok(r.async(14, 24) < 0.11, 'stays close while slowing: ' + r.async(14, 24).toFixed(3) + ' s');
  assert.ok(r.async(26, 32.5) < 0.035, 'on their beats after: ' + r.async(26, 32.5).toFixed(3) + ' s');
});

test('a player who pushes on: the beat speeds up with them', (t) => {
  const r = run({ secs: 30, bpmAt: pushOn, echo: 0.6, seed: 5 });
  show(t, r, [[8, 12], [12, 20], [22, 28.5]]);
  assert.ok(Math.abs(r.bpm(29) - 106) < 2, 'settles on 106 BPM: ' + r.bpm(29).toFixed(1));
  assert.ok(r.async(8, 12) < 0.035, 'locked on before the change: ' + r.async(8, 12).toFixed(3) + ' s');
  assert.ok(r.async(22, 28.5) < 0.035, 'on their beats after: ' + r.async(22, 28.5).toFixed(3) + ' s');
});

test('headphones (no echo) and a loud room (echo louder than the player) both follow', (t) => {
  for (const echo of [0, 1.4]) {
    const r = run({ secs: 34, bpmAt: slowDown, echo, seed: 9 });
    show(t, r, [[9, 14], [14, 24], [26, 32.5]]);
    assert.ok(Math.abs(r.bpm(33) - 86) < 2, 'echo ' + echo + ': settles on 86 BPM: ' + r.bpm(33).toFixed(1));
    assert.ok(r.async(26, 32.5) < 0.045, 'echo ' + echo + ': on their beats after: ' + r.async(26, 32.5).toFixed(3) + ' s');
  }
});

test('without following, the same beat drifts off the player (so the test means something)', () => {
  const r = run({ secs: 34, bpmAt: slowDown, follow: false });
  assert.ok(r.async(26, 32.5) > 0.08, 'drifts: ' + r.async(26, 32.5).toFixed(3) + ' s');
});

test('players it was not tuned on, in three rooms, all end up on their beats', (t) => {
  const worst = { lock: 0, after: 0 };
  for (const seed of [21, 22, 23, 24, 25, 26]) for (const echo of [0, 0.6, 1.4]) {
    const r = run({ secs: 34, bpmAt: slowDown, echo, seed });
    worst.lock = Math.max(worst.lock, r.async(9, 14)); worst.after = Math.max(worst.after, r.async(26, 32.5));
  }
  t.diagnostic('worst of 18: ' + Math.round(worst.lock * 1000) + ' ms locking on, ' + Math.round(worst.after * 1000) + ' ms after slowing down');
  assert.ok(worst.lock < 0.08, 'locks on: ' + worst.lock.toFixed(3));
  assert.ok(worst.after < 0.045, 'on their beats after: ' + worst.after.toFixed(3));
});

test('lock-on: from 12 seconds of playing, JAM knows when the next beat comes and which chord it is', () => {
  const P0 = player(14, () => 104, 4), cut = Math.round(12 * SR), x = P0.x.subarray(0, cut);
  const a = J.analyze({ sampleRate: SR, length: x.length, numberOfChannels: 1, duration: x.length / SR, getChannelData: () => x });
  const nb = J.nextBeat(a, 0.15);
  assert.ok(nb, 'a next beat');
  const at = 12 + nb.in, k = P0.beats.findIndex(b => Math.abs(b - at) < 0.1);
  assert.ok(k >= 0, 'lands on a beat the player plays: ' + at.toFixed(3));
  assert.ok(Math.abs(P0.beats[k] - at) < 0.04, 'within 40 ms: ' + Math.round((P0.beats[k] - at) * 1000) + ' ms');
  // the chord JAM will play there is the chord the player is on
  let pos = nb.beat, chord = a.progression[0];
  for (const r of a.progression) { if (pos < r.beats) { chord = r; break; } pos -= r.beats; }
  const roots = [4, 9, 2, 7], want = roots[Math.floor(k / 4) % 4];
  assert.equal(chord.root, want, 'chord root ' + J.NOTE_NAMES[chord.root] + ' where the player is on ' + J.NOTE_NAMES[want]);
});

test('a steady player keeps a steady beat: no swinging while they hold a tempo', (t) => {
  const jump = t => t < 20 ? 100 : 112;
  let worst = 0, at = '';
  for (const seed of [31, 32, 33]) for (const echo of [0, 0.6]) {
    const r = run({ secs: 46, bpmAt: jump, echo, seed, play: picked, bpmErr: 0 });
    for (const x of r.log) {
      if ((x.t > 12 && x.t < 20) || x.t > 30) { const d = Math.abs(x.bpm - jump(x.t)); if (d > worst) { worst = d; at = 'seed ' + seed + ', echo ' + echo + ', ' + x.t.toFixed(1) + ' s'; } }
    }
  }
  t.diagnostic('furthest from the player while they hold a tempo: ' + worst.toFixed(1) + ' BPM (' + at + ')');
  assert.ok(worst < 3, 'stays within 3 BPM of a steady player: ' + worst.toFixed(1) + ' BPM at ' + at);
});

test('joined at the wrong tempo: the beat comes back to the player within a few seconds', () => {
  for (const [err, seed] of [[0.13, 41], [-0.1, 42]]) {
    const r = run({ secs: 30, bpmAt: () => 100, echo: 0.6, seed, play: picked, bpmErr: err });
    const back = r.log.find((x, i) => r.log.slice(i).every(y => Math.abs(y.bpm - 100) < 3));
    assert.ok(back && back.t - 6 < 6, 'joined at ' + Math.round(100 * (1 + err)) + ' BPM: back within 3 BPM of 100 after ' + (back ? (back.t - 6).toFixed(1) + ' s' : 'never'));
  }
});
