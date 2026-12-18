// Synthetic songs and rooms for testing the fingerprint without any real recordings.
// A "song" is a seeded mix of drums, bass, chords and a melody; a "room" adds echo, a
// cheap microphone (band-limited), crowd chatter (another song, quieter) and noise.
import { RATE } from '../../frontend/fingerprint.js';

export function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

export function song(seed, seconds = 60, rate = RATE) {
  const r = rng(seed), n = Math.floor(seconds * rate), x = new Float32Array(n);
  const bpm = 84 + Math.floor(r() * 50), beat = 60 / bpm, root = 40 + Math.floor(r() * 12);
  const prog = [0, 5, 7, 3, 8, 10].sort(() => r() - 0.5).slice(0, 4);
  const scale = [0, 2, 3, 5, 7, 8, 10, 12, 14, 15];
  const hz = (m) => 440 * Math.pow(2, (m - 69) / 12);
  const tone = (t0, dur, f, amp, harm, dec) => {
    const a = Math.floor(t0 * rate), b = Math.min(n, a + Math.floor(dur * rate));
    for (let i = a; i < b; i++) {
      const t = (i - a) / rate, env = Math.exp(-t * dec) * Math.min(1, t * 200);
      let v = 0;
      for (let h = 1; h <= harm; h++) v += Math.sin(2 * Math.PI * f * h * t) / h;
      x[i] += amp * env * v;
    }
  };
  const noise = (t0, dur, amp, dec) => {
    const a = Math.floor(t0 * rate), b = Math.min(n, a + Math.floor(dur * rate));
    let prev = 0;
    for (let i = a; i < b; i++) { const w = r() * 2 - 1, hp = w - prev; prev = w; x[i] += amp * Math.exp(-((i - a) / rate) * dec) * hp; }
  };
  const melody = [];
  for (let i = 0; i < 64; i++) melody.push(r() < 0.2 ? null : scale[Math.floor(r() * scale.length)]);
  for (let b = 0, t = 0; t < seconds; b++, t = b * beat) {
    const bar = Math.floor(b / 4), chord = prog[bar % prog.length];
    tone(t, 0.25, 55 + 30 * Math.exp(-0), 0.5, 1, 18);                 // kick
    if (b % 2) noise(t, 0.18, 0.25, 22);                               // snare
    noise(t + beat / 2, 0.05, 0.12, 60);                               // hat
    tone(t, beat * 0.9, hz(root - 12 + chord), 0.28, 3, 3);            // bass
    if (b % 4 === 0) for (const iv of [0, 3, 7]) tone(t, beat * 4, hz(root + 12 + chord + iv), 0.08, 4, 0.8); // chord
    for (let k = 0; k < 2; k++) {
      const m = melody[(b * 2 + k) % melody.length];
      if (m !== null) tone(t + (k * beat) / 2, beat / 2, hz(root + 24 + chord + m), 0.16, 3, 4);
    }
  }
  let peak = 0;
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(x[i]));
  for (let i = 0; i < n; i++) x[i] /= peak || 1;
  return x;
}

/** A phone in a loud room hearing `x`. snrDb is song level over noise+chatter. */
export function room(x, seed, { snrDb = 3, chatter = 0.35, echo = 0.5, rate = RATE } = {}) {
  const r = rng(seed * 7919 + 13), n = x.length, y = new Float32Array(n);
  // echo: a few reflections
  const taps = [[0, 1]];
  for (let k = 0; k < 6; k++) taps.push([Math.floor((0.01 + r() * 0.12) * rate), echo * (0.7 - k * 0.1) * (r() < 0.5 ? -1 : 1)]);
  for (let i = 0; i < n; i++) { let v = 0; for (const [d, g] of taps) if (i >= d) v += g * x[i - d]; y[i] = v; }
  // a cheap microphone: gentle band limit
  let lp = 0, hpPrev = 0, hpOut = 0;
  for (let i = 0; i < n; i++) { lp += 0.55 * (y[i] - lp); hpOut = 0.97 * (hpOut + lp - hpPrev); hpPrev = lp; y[i] = hpOut; }
  // crowd chatter: another song, and pink-ish noise
  const other = song(seed + 1000, n / rate + 1, rate);
  let sp = 0, np = 0;
  const nz = new Float32Array(n);
  let b0 = 0, b1 = 0, b2 = 0;
  for (let i = 0; i < n; i++) {
    const w = r() * 2 - 1;
    b0 = 0.997 * b0 + 0.029591 * w; b1 = 0.985 * b1 + 0.032534 * w; b2 = 0.95 * b2 + 0.048056 * w;
    nz[i] = b0 + b1 + b2 + 0.1848 * w + chatter * other[i];
    sp += y[i] * y[i]; np += nz[i] * nz[i];
  }
  const g = Math.sqrt(sp / (np || 1) / Math.pow(10, snrDb / 10));
  for (let i = 0; i < n; i++) y[i] += g * nz[i];
  return y;
}

export const slice = (x, s0, s1, rate = RATE) => x.subarray(Math.floor(s0 * rate), Math.floor(s1 * rate));
