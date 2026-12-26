// JAM follows a live player in a harsh room: a phone speaker (no bass, a little distortion),
// room echo, and a phone that reports the wrong delay between playing a sound and hearing it
// back (real phones are often 150-320 ms out). JAM has to measure the real delay itself, land
// the band on the player's beats, and say when they are together, so it can stop listening.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

globalThis.window = globalThis.window || {};
createRequire(import.meta.url)('../../frontend/jam-engine.js');
const J = globalThis.window.JamEngine;
const SR = 22050;
function rng(seed) { let s = seed; return () => (s = (s * 16807) % 2147483647) / 2147483647; }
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
function kick(out, t, amp) { const i0 = Math.round(t * SR); for (let i = 0; i < SR * 0.25 && i0 + i < out.length; i++) { const s = i / SR; if (i0 + i >= 0) out[i0 + i] += amp * Math.sin(2 * Math.PI * (48 + 110 * Math.exp(-s * 30)) * s) * Math.exp(-s * 13); } }
function snare(out, t, amp, rnd) { const i0 = Math.round(t * SR); for (let i = 0; i < SR * 0.18 && i0 + i < out.length; i++) { const s = i / SR; if (i0 + i >= 0) out[i0 + i] += amp * ((rnd() * 2 - 1) * Math.exp(-s * 22) + 0.5 * Math.sin(2 * Math.PI * 190 * s) * Math.exp(-s * 30)); } }
function hat(out, t, amp, rnd) { const i0 = Math.round(t * SR); for (let i = 0; i < SR * 0.05 && i0 + i < out.length; i++) if (i0 + i >= 0) out[i0 + i] += amp * (rnd() * 2 - 1) * Math.exp(-i / SR * 80); }
// what the beat sounds like after a phone speaker (one-pole high-pass, a little distortion) and a room
// (a small feedback reverb: four combs into two allpasses), worked out sample by sample as the beat plays
function speakerRoom(rnd, { hp = 300, rev = 0.35 }) {
  const a = Math.exp(-2 * Math.PI * hp / SR);
  const combs = [0.0297, 0.0371, 0.0411, 0.0437].map((s) => ({ d: Math.round(s * SR * (0.95 + 0.1 * rnd())), g: 0.8, buf: null, i: 0 }));
  const alls = [0.005, 0.0017].map((s) => ({ d: Math.round(s * SR), g: 0.7, buf: null, i: 0 }));
  for (const c of [...combs, ...alls]) c.buf = new Float32Array(c.d);
  let px = 0, py = 0, done = 0, out = new Float32Array(0);
  return (beat, upTo) => {
    if (out.length < beat.length) { const o2 = new Float32Array(beat.length); o2.set(out); out = o2; }
    for (let i = done; i < upTo; i++) {
      py = a * (py + beat[i] - px); px = beat[i];
      const y = Math.tanh(py * 1.6);
      let w = 0;
      if (rev) {
        for (const c of combs) { const v = c.buf[c.i]; c.buf[c.i] = y + v * c.g; c.i = (c.i + 1) % c.d; w += v; }
        w *= 0.25;
        for (const c of alls) { const v = c.buf[c.i], u = w + v * c.g; c.buf[c.i] = u; c.i = (c.i + 1) % c.d; w = v - u * c.g; }
      }
      out[i] = y + rev * w;
    }
    done = Math.max(done, upTo);
    return out;
  };
}
/**
 * The player strums on their own beat. listen: how much each beat moves toward the band's nearest beat
 * (a person playing along does this without thinking; 0 is a stubborn player who never listens).
 */
function room({ secs = 40, bpmAt = () => 100, start = 6, startErr = 0.05, bpmErr = 0.0, echo = 0.8, lag = 0.22, hint = 0.05,
  listen = 0, seed = 3, room = { hp: 300, rev: 0.35 }, tune, stepFn } = {}) {
  const rnd = rng(seed), rnd2 = rng(seed + 7), n = Math.ceil(secs * SR), x = new Float32Array(n), beat = new Float32Array(n + SR), marks = new Float32Array(n + SR);
  const chords = [[52, 59, 64, 68, 71], [57, 64, 69, 72, 76], [50, 57, 62, 66, 69], [55, 62, 67, 71, 74]];
  const F = new J.Follower(SR, { bpm: bpmAt(start) * (1 + bpmErr), lagHint: hint, tune });
  const E = { bpm: bpmAt(start) * (1 + bpmErr), next: null, beats: [] };
  const pBeats = []; let pt = 0.3, pb = 0;
  const block = 2048, inLat = 0.02, outLat = lag - inLat;
  let lastStep = 0; const log = [];
  const roomOut = speakerRoom(rng(seed + 99), room);
  for (let o = 0; o + block <= n; o += block) {
    const tEnd = (o + block) / SR;
    // the player: strum every beat; once the band plays, nudge toward the band's beat as the player hears it
    while (pt < tEnd + 1.2 && pt < secs - 0.5) {
      pBeats.push(pt);
      const P = 60 / bpmAt(pt), ch = chords[Math.floor(pb / 4) % 4], jit = () => (rnd() - 0.5) * 0.02, down = Math.round((pt + jit()) * SR);
      ch.forEach((m, i) => pluck(x, down + Math.round(i * 0.007 * SR), m, P * 0.9, 0.16, rnd));
      const up = Math.round((pt + P / 2 + jit()) * SR);
      ch.slice(2).reverse().forEach((m, i) => pluck(x, up + Math.round(i * 0.006 * SR), m, P * 0.45, 0.07, rnd));
      let next = pt + P;
      if (listen && E.beats.length) {
        const heard = E.beats.map((b) => b + outLat); let d = 9;
        for (const h of heard) if (Math.abs(h - next) < Math.abs(d)) d = h - next;
        if (Math.abs(d) < P / 2) next += listen * d;
      }
      pt = next; pb++;
    }
    if (tEnd > start) {
      if (E.next == null) E.next = pBeats.find((t) => t > start + 0.2) + inLat + startErr - hint; // joined using the delay the phone reports
      while (E.next < tEnd + 0.15) {
        kick(beat, E.next, 0.5); hat(beat, E.next + 30 / E.bpm, 0.15, rnd2);
        if (E.beats.length % 2) snare(beat, E.next, 0.35, rnd2);
        for (let i = 0; i < 32; i++) marks[Math.round(E.next * SR) + i] = 1;
        E.beats.push(E.next); E.next += 60 / E.bpm;
      }
    }
    // the room: what came out of the speakers, `lag` ago (all of it already played)
    const mic = new Float32Array(block), ref = beat.subarray(o, o + block), L = Math.round(lag * SR), echoBuf = roomOut(beat, Math.max(0, o + block - L));
    for (let i = 0; i < block; i++) {
      const j = o + i, k = j - L;
      mic[i] = (j - Math.round(inLat * SR) >= 0 ? x[j - Math.round(inLat * SR)] : 0) + (k >= 0 ? echo * echoBuf[k] : 0) + (rnd() - 0.5) * 0.002;
    }
    F.push(mic, tEnd > start ? ref : null, tEnd > start ? marks.subarray(o, o + block) : null);
    if (tEnd > start && tEnd - lastStep >= 0.5) {
      const r = (stepFn || ((F, dt) => F.step(dt)))(F, tEnd - (lastStep || start)); lastStep = tEnd;
      E.bpm = r.bpm; E.next += r.nudge || 0;
      log.push({ t: tEnd, bpm: r.bpm, nudge: r.nudge, following: r.following, echo: r.echo, conf: r.conf, r });
    }
  }
  // the player's actual tempo over time: from their beat times
  const pTempo = (t) => { const i = pBeats.findIndex((b) => b > t); if (i < 2) return null; return 60 / ((pBeats[i] - pBeats[i - 2]) / 2); };
  const off = E.beats.map((b) => { const h = b + outLat; let best = 9; for (const p of pBeats) if (Math.abs(p - h) < Math.abs(best)) best = p - h; return { t: h, d: -best }; });
  const async = (t0, t1) => { const a = off.filter((q) => q.t >= t0 && q.t < t1).map((q) => Math.abs(q.d)); return a.reduce((s, v) => s + v, 0) / (a.length || 1); };
  return { log, pTempo, async, F, E };
}

const slow = (t) => (t < 16 ? 104 : t < 24 ? 104 - (t - 16) / 8 * 16 : 88);
const firstTogether = (r) => r.log.find((q) => q.r.together === true);

test('the phone reports the wrong delay: JAM measures the real one and lands on the player', (t) => {
  for (const [name, o] of [['phone speaker, 220 ms reported as 50', { lag: 0.22, hint: 0.05 }],
    ['phone speaker, 300 ms reported as 50, loud', { lag: 0.3, hint: 0.05, echo: 1.4 }],
    ['bluetooth, 250 ms reported right', { lag: 0.25, hint: 0.25 }]]) {
    const r = room({ ...o, bpmAt: slow, secs: 40 });
    t.diagnostic(name + ': measured ' + Math.round(r.F.lagSec * 1000) + ' ms, 30-38 s off by ' + Math.round(r.async(30, 38) * 1000) + ' ms');
    assert.ok(r.F.lagSec != null && Math.abs(r.F.lagSec - o.lag) < 0.012, name + ': measures the delay: ' + r.F.lagSec);
    assert.ok(r.async(30, 38) < 0.045, name + ': on their beats after they slow down: ' + r.async(30, 38).toFixed(3) + ' s');
  }
});

test('headphones: nothing comes back, so no delay is made up, and the band still lands on the player', () => {
  for (const seed of [3, 4]) {
    const r = room({ echo: 0, lag: 0.05, hint: 0.05, bpmAt: slow, secs: 40, seed });
    assert.equal(r.F.lagSec, null, 'no delay measured from silence');
    assert.ok(r.async(30, 38) < 0.03, 'on their beats: ' + r.async(30, 38).toFixed(3) + ' s');
  }
});

test('together: said once the band is with a steady player, and not while they change tempo', (t) => {
  for (const [name, o] of [['headphones', { echo: 0, lag: 0.05, hint: 0.05 }], ['phone, wrong delay', { lag: 0.22, hint: 0.05 }], ['bluetooth', { lag: 0.25, hint: 0.25 }]]) {
    const r = room({ ...o, bpmAt: () => 100, bpmErr: 0.05, secs: 30 }), f = firstTogether(r);
    assert.ok(f && f.t < 18, name + ': together within 12 s of joining 5% fast: ' + (f ? f.t.toFixed(1) : 'never'));
    assert.ok(r.async(f.t, f.t + 5) < 0.035, name + ': and really on their beats then: ' + r.async(f.t, f.t + 5).toFixed(3) + ' s');
    assert.ok(Math.abs(f.bpm - 100) < 1.5, name + ': at their tempo: ' + f.bpm.toFixed(1));
    const s = room({ ...o, bpmAt: slow, secs: 40 }), during = s.log.filter((q) => q.t > 20.5 && q.t < 24 && q.r.together);
    t.diagnostic(name + ': together after ' + (f.t - 6).toFixed(1) + ' s; while slowing, together ' + during.length + ' times');
    assert.equal(during.length, 0, name + ': not together once they are 4.5 s into slowing down');
  }
});

test('settled: once together it stops listening, and the band stays with a steady player with nobody steering', (t) => {
  let worst = 0, at = '';
  for (const [name, o] of [['headphones', { echo: 0, lag: 0.05, hint: 0.05 }], ['phone, wrong delay', { lag: 0.22, hint: 0.05 }],
    ['loud phone, 300 ms', { lag: 0.3, hint: 0.05, echo: 1.4 }], ['bluetooth', { lag: 0.25, hint: 0.25 }]]) {
    for (const [bpm, err] of [[100, 0.05], [86, -0.04], [132, 0]]) {
      // as the app does it: 6 seconds together in a row, then settle() and play on at that tempo
      let togAt = null, stopAt = null, clock = 0, z = null;
      const stepFn = (F, dt) => {
        clock += dt;
        if (stopAt != null) return { bpm: z.bpm, nudge: 0 };
        const r = F.step(dt);
        togAt = r.together ? (togAt ?? clock) : null;
        if (togAt != null && clock - togAt >= 6) { stopAt = clock; z = F.settle(); return { bpm: z.bpm, nudge: r.nudge + z.nudge }; }
        return r;
      };
      const r = room({ ...o, bpmAt: () => bpm, bpmErr: err, secs: 56, stepFn });
      assert.ok(stopAt != null && stopAt < 30, name + ' at ' + bpm + ': stops listening within 30 s of joining: ' + stopAt);
      const s0 = 6 + stopAt, off = r.async(s0 + 15, s0 + 22);
      assert.ok(Math.abs(z.bpm - bpm) < 0.3, name + ': settles on ' + bpm + ' BPM: ' + z.bpm.toFixed(2));
      if (off > worst) { worst = off; at = name + ' at ' + bpm + ' BPM'; }
    }
  }
  t.diagnostic('15-22 s after it stops listening, worst ' + Math.round(worst * 1000) + ' ms off (' + at + ')');
  assert.ok(worst < 0.08, 'still on their beats 15-22 s later: ' + Math.round(worst * 1000) + ' ms (' + at + ')');
});
