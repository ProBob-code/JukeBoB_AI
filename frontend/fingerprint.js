// JukeBoBs fingerprint: turns sound into short codes, and lines codes up to tell songs apart.
//
// Same file runs on the phone (making codes from the microphone), in the Worker (matching
// codes against songs JukeBoBs knows) and in the tests. No audio ever leaves the phone: only
// the codes do, and a song cannot be rebuilt from them.
//
// How it works:
//   1. The sound is cut to 8 kHz mono and turned into a spectrogram: 1024-sample frames,
//      a new frame every 256 samples (32 ms), so 31.25 frames a second.
//   2. A "peak" is a point that is louder than everything around it (about ±256 ms and
//      ±190 Hz). Peaks survive noise, echo and a cheap phone microphone far better than
//      the rest of the sound does.
//   3. Each peak is paired with the next few peaks after it. A pair becomes one 24-bit code:
//      first frequency, second frequency and the time gap between them. The code is stored
//      with the time of its first peak.
//   4. To match, look up each code of a clip in a song and note how far apart in time the
//      two copies are. For the right song most codes agree on one time gap; for any other
//      song the gaps are scattered. The size of that pile is the score.

export const RATE = 8000;
export const N = 1024;
export const HOP = 256;
export const FPS = RATE / HOP; // 31.25 frames a second

const B0 = 32;            // lowest bin used: 250 Hz (a bin is 7.8125 Hz wide)
const B1 = 400;           // highest bin used: 3125 Hz
const NB = B1 - B0;       // 368 bins
const PT = 8;             // peak neighbourhood in frames (each side): ±256 ms
const PF = 24;            // peak neighbourhood in bins (each side): ±190 Hz
const MAXPEAKS = 3;       // at most this many peaks in one frame
const MINDB = 3;          // a peak must be this many dB above its frame's average
const FAN = 8;            // pair each peak with up to this many later peaks
const FQ = 2;             // codes use 15.6 Hz steps (two bins), so a peak that moves one bin still matches
const DTMAX = 63;         // up to 63 frames (2 s) later, so the gap fits in 6 bits
const DFMAX = 120;        // and at most 120 bins (940 Hz) apart

// ---------------------------------------------------------------- FFT (radix 2, in place)
const WIN = new Float32Array(N);
const COS = new Float32Array(N / 2);
const SIN = new Float32Array(N / 2);
const REV = new Uint16Array(N);
for (let i = 0; i < N; i++) WIN[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
for (let i = 0; i < N / 2; i++) { COS[i] = Math.cos((2 * Math.PI * i) / N); SIN[i] = -Math.sin((2 * Math.PI * i) / N); }
for (let i = 0, bits = Math.log2(N); i < N; i++) {
  let r = 0;
  for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
  REV[i] = r;
}

function fft(re, im) {
  for (let i = 0; i < N; i++) {
    const j = REV[i];
    if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let size = 2; size <= N; size <<= 1) {
    const half = size >> 1, step = N / size;
    for (let i = 0; i < N; i += size) {
      for (let j = 0, k = 0; j < half; j++, k += step) {
        const a = i + j, b = a + half;
        const tr = re[b] * COS[k] - im[b] * SIN[k];
        const ti = re[b] * SIN[k] + im[b] * COS[k];
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
      }
    }
  }
}

// ---------------------------------------------------------------- resampling to 8 kHz
/** Low-passes and resamples a stream from the microphone's rate to 8 kHz. */
export class Resampler {
  constructor(srcRate) {
    this.ratio = srcRate / RATE;
    this.K = Math.max(4, Math.ceil(4 * this.ratio));
    const fc = 3600 / srcRate, taps = 2 * this.K + 1, h = new Float32Array(taps);
    let sum = 0;
    for (let j = 0; j < taps; j++) {
      const x = j - this.K;
      const sinc = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
      h[j] = sinc * (0.54 - 0.46 * Math.cos((2 * Math.PI * j) / (taps - 1)));
      sum += h[j];
    }
    for (let j = 0; j < taps; j++) h[j] /= sum;
    this.h = h;
    this.tail = new Float32Array(0); // input kept from the last call
    this.pos = this.K;                // next output position, in tail+input samples
  }

  push(input) {
    if (this.ratio === 1) return Float32Array.from(input);
    const x = new Float32Array(this.tail.length + input.length);
    x.set(this.tail); x.set(input, this.tail.length);
    const out = [], h = this.h, K = this.K;
    while (this.pos + K < x.length) {
      const c = Math.round(this.pos);
      let s = 0;
      for (let j = -K; j <= K; j++) s += h[j + K] * x[c + j];
      out.push(s);
      this.pos += this.ratio;
    }
    const keep = Math.max(0, Math.floor(this.pos) - K);
    this.tail = x.slice(keep);
    this.pos -= keep;
    return Float32Array.from(out);
  }
}

// ---------------------------------------------------------------- codes from sound
/**
 * Streams 8 kHz samples in and codes out. Times are frame numbers counted from the first
 * sample pushed. drain() returns the codes finished since the last call as a Uint32Array of
 * [code, time, code, time, ...].
 */
export class Printer {
  constructor() {
    this.buf = new Float32Array(N);
    this.fill = 0;        // samples waiting in buf
    this.frames = 0;      // frames made so far
    this.cols = new Map(); // frame -> Float32Array(NB) of dB
    this.peaks = [];      // finished peaks not yet paired away: {t, f}
    this.nextPeakCol = 0; // next column to look for peaks in
    this.out = [];
    this.re = new Float32Array(N);
    this.im = new Float32Array(N);
  }

  push(x) {
    let i = 0;
    while (i < x.length) {
      const n = Math.min(N - this.fill, x.length - i);
      this.buf.set(x.subarray ? x.subarray(i, i + n) : x.slice(i, i + n), this.fill);
      this.fill += n; i += n;
      if (this.fill === N) {
        this.frame();
        this.buf.copyWithin(0, HOP);
        this.fill = N - HOP;
      }
    }
    this.findPeaks(false);
    this.pair(false);
  }

  /** Finishes everything (end of a recording). */
  flush() { this.findPeaks(true); this.pair(true); }

  drain() {
    const a = Uint32Array.from(this.out);
    this.out = [];
    return a;
  }

  frame() {
    const re = this.re, im = this.im, b = this.buf;
    for (let i = 0; i < N; i++) { re[i] = b[i] * WIN[i]; im[i] = 0; }
    fft(re, im);
    const col = new Float32Array(NB);
    for (let f = 0; f < NB; f++) {
      const k = f + B0;
      col[f] = 10 * Math.log10(re[k] * re[k] + im[k] * im[k] + 1e-10);
    }
    this.cols.set(this.frames++, col);
  }

  findPeaks(all) {
    const last = all ? this.frames - 1 : this.frames - 1 - PT;
    for (let c = this.nextPeakCol; c <= last; c++) {
      const col = this.cols.get(c);
      let mean = 0;
      for (let f = 0; f < NB; f++) mean += col[f];
      mean /= NB;
      const cand = [];
      for (let f = 0; f < NB; f++) {
        const v = col[f];
        if (v < mean + MINDB) continue;
        let ok = true;
        const f0 = Math.max(0, f - PF), f1 = Math.min(NB - 1, f + PF);
        for (let t = Math.max(0, c - PT); ok && t <= Math.min(this.frames - 1, c + PT); t++) {
          const o = this.cols.get(t);
          for (let g = f0; g <= f1; g++) {
            if (t === c && g === f) continue;
            const w = o[g];
            // ties go to the earlier point, so a flat top gives one peak
            if (w > v || (w === v && (t < c || (t === c && g < f)))) { ok = false; break; }
          }
        }
        if (ok) cand.push([v, f]);
      }
      cand.sort((a, b) => b[0] - a[0]);
      const keep = cand.slice(0, MAXPEAKS).map((x) => x[1]).sort((a, b) => a - b);
      for (const f of keep) this.peaks.push({ t: c, f });
      this.nextPeakCol = c + 1;
      this.cols.delete(c - PT - 1);
    }
  }

  pair(all) {
    const P = this.peaks;
    let used = 0;
    for (let i = 0; i < P.length; i++) {
      const a = P[i];
      // pair only once every peak that could be in its window has been found
      if (!all && a.t + DTMAX >= this.nextPeakCol) break;
      let n = 0;
      for (let j = i + 1; j < P.length && n < FAN; j++) {
        const b = P[j], dt = b.t - a.t;
        if (dt > DTMAX) break;
        if (dt < 1 || Math.abs(b.f - a.f) > DFMAX) continue;
        this.out.push(((((a.f / FQ) | 0) << 15) | (((b.f / FQ) | 0) << 6) | dt) >>> 0, a.t);
        n++;
      }
      used = i + 1;
    }
    if (used) this.peaks = P.slice(used);
  }
}

/** Codes for a whole recording at 8 kHz. */
export function codes(samples) {
  const p = new Printer();
  p.push(samples);
  p.flush();
  return p.drain();
}

// ---------------------------------------------------------------- matching
/** Sorted keys code * 65536 + time for fast lookup. Times must be 0..65535 (35 minutes). */
export function index(pairs) {
  const n = pairs.length >> 1, keys = new Float64Array(n);
  let m = 0;
  for (let i = 0; i < n; i++) {
    const t = pairs[2 * i + 1];
    if (t > 65535) continue;
    keys[m++] = pairs[2 * i] * 65536 + t;
  }
  return keys.subarray(0, m).sort();
}

function lowerBound(keys, x) {
  let lo = 0, hi = keys.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (keys[mid] < x) lo = mid + 1; else hi = mid; }
  return lo;
}

/**
 * Lines a clip up against a song. Returns { score, offset, piles, n }: score is how many codes
 * agree on the best time gap (with ±1 frame of slack), offset is that gap (song time minus clip
 * time, in frames), piles are the three best gaps as { score, offset }, n is codes in the clip.
 */
export function match(clip, keys) {
  const votes = new Map(), n = clip.length >> 1;
  const seen = new Set();
  for (let i = 0; i < n; i++) {
    const h = clip[2 * i], tc = clip[2 * i + 1];
    const base = h * 65536;
    for (let k = lowerBound(keys, base); k < keys.length && keys[k] < base + 65536; k++) {
      const d = keys[k] - base - tc;
      const key = d * 16777216 + h; // count each code once per gap
      if (seen.has(key)) continue;
      seen.add(key);
      votes.set(d, (votes.get(d) || 0) + 1);
    }
  }
  // the biggest piles, each at least 7 frames from the others: a chorus that comes back
  // later in the song gives a second pile as real as the first
  const near = (d) => (votes.get(d - 1) || 0) + (votes.get(d) || 0) + (votes.get(d + 1) || 0);
  const piles = [...votes.keys()].map((d) => [near(d), d]).sort((x, y) => y[0] - x[0] || x[1] - y[1]);
  const top = [];
  for (const [sc, d] of piles) {
    if (top.length === 3 || sc < 2) break;
    if (top.every((t) => Math.abs(t.offset - d) > 6)) top.push({ score: sc, offset: d });
  }
  const first = top[0] || { score: 0, offset: 0 };
  return { score: first.score, offset: first.offset, piles: top, n };
}

// One 10-second clip is not proof: a wrong song can pile up 10 or so codes by chance, and a
// right one in a loud room can score as little as 12. What chance cannot do is put several
// clips in a row at the same place in the song. So a song counts as heard only when clips line
// up: same offset (±4 frames), each with a real pile, together covering enough time.
export const CLIP_MIN = 8;      // a clip counts only with at least this many codes in its pile
export const LINE_SLACK = 4;    // frames clips may disagree by and still line up
export const CLIP_SECONDS = 10; // the phone sends codes about this often

/**
 * hits: match() results with t0/t1 added, one per clip, t0/t1 in seconds of the song as the host
 * plays it. Returns the best line-up: { n, score, span, offset }.
 */
export function lineUp(hits) {
  const cand = [];
  hits.forEach((h, i) => { for (const p of h.piles || [h]) if (p.score >= CLIP_MIN) cand.push({ i, score: p.score, offset: p.offset, t0: h.t0, t1: h.t1 }); });
  let best = { n: 0, score: 0, span: 0, offset: 0 };
  for (const a of cand) {
    const per = new Map(); // one pile per clip
    for (const c of cand) if (Math.abs(c.offset - a.offset) <= LINE_SLACK && (!per.has(c.i) || per.get(c.i).score < c.score)) per.set(c.i, c);
    const g = [...per.values()], score = g.reduce((s, h) => s + h.score, 0);
    if (score > best.score) {
      best = { n: g.length, score, offset: a.offset,
        span: Math.max(...g.map((h) => h.t1)) - Math.min(...g.map((h) => h.t0)) };
    }
  }
  return best;
}

// Songs at the same tempo with the same stock drums share some codes, so a wrong song can line
// up a few weak clips. The right song's clips are strong: over 20 codes each, even in a room
// louder than the music. So the clips that line up must also be strong on average.
/** 30 seconds of the song heard: the rule for charging a bid. */
export const confirmed = (L) => L.n >= 3 && L.span >= 29 && L.score >= 54 && L.score / L.n >= 16;
/** Enough to say which song is playing. */
export const recognised = (L) => L.n >= 2 && L.score >= 40 && L.score / L.n >= 18;

/**
 * The codes kept in the "name that song" lookup table: 1 in 8, spread evenly. (A code's low
 * bits are the time gap between its peaks, which is far from even, so they are mixed first.)
 */
export const indexed = (h) => (Math.imul(h, 2654435761) >>> 29) === 0;

/** Splits codes into clips of `secs` seconds by time. */
export function clips(pairs, secs = CLIP_SECONDS) {
  const w = Math.round(secs * FPS), out = new Map();
  for (let i = 0; i + 1 < pairs.length; i += 2) {
    const k = Math.floor(pairs[i + 1] / w);
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(pairs[i], pairs[i + 1]);
  }
  return [...out.keys()].sort((a, b) => a - b).map((k) => ({ t0: k * secs, t1: (k + 1) * secs, pairs: Uint32Array.from(out.get(k)) }));
}

/** Do two recordings hold the same song? Lines up the second's clips in the first. */
export function agree(a, b) {
  const keys = index(a);
  const L = lineUp(clips(b).map((c) => ({ ...match(c.pairs, keys), t0: c.t0, t1: c.t1 })));
  return { ...L, same: confirmed(L) };
}

/**
 * Codes that two recordings of the same song share, in the first recording's time. These are
 * the codes that survived two different rooms, so they are the song and not the room.
 * `offset` is first-recording time minus second-recording time, as match(b, index(a)) gives it.
 */
export function shared(a, b, offset) {
  const keys = index(a), out = [], seen = new Set(), n = b.length >> 1;
  for (let i = 0; i < n; i++) {
    const h = b[2 * i], t = b[2 * i + 1] + offset;
    for (let d = -1; d <= 1; d++) {
      const tt = t + d;
      if (tt < 0 || tt > 65535) continue;
      const k = h * 65536 + tt, j = lowerBound(keys, k);
      if (j < keys.length && keys[j] === k) {
        if (!seen.has(k)) { seen.add(k); out.push(h, tt); }
        break;
      }
    }
  }
  return Uint32Array.from(out);
}

/** Union of code lists, without repeats, sorted by time. */
export function union(...lists) {
  const keys = new Set();
  for (const l of lists) for (let i = 0; i + 1 < l.length; i += 2) keys.add(l[i + 1] * 16777216 + l[i]);
  const s = [...keys].sort((x, y) => x - y), out = new Uint32Array(s.length * 2);
  s.forEach((k, i) => { out[2 * i] = k % 16777216; out[2 * i + 1] = Math.floor(k / 16777216); });
  return out;
}

/** Moves every code's time by `by` frames, dropping codes that would fall outside 0..65535. */
export function shift(pairs, by) {
  const out = [];
  for (let i = 0; i + 1 < pairs.length; i += 2) {
    const t = pairs[i + 1] + by;
    if (t >= 0 && t <= 65535) out.push(pairs[i], t);
  }
  return Uint32Array.from(out);
}

// ---------------------------------------------------------------- transport
export function toB64(pairs) {
  const u8 = new Uint8Array(pairs.buffer, pairs.byteOffset, pairs.byteLength);
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromB64(b64) {
  const s = atob(b64), n = s.length & ~7, u8 = new Uint8Array(n);
  for (let i = 0; i < n; i++) u8[i] = s.charCodeAt(i);
  return new Uint32Array(u8.buffer);
}

// ---------------------------------------------------------------- the phone's microphone
/**
 * Makes codes from a microphone stream, on the phone. Start it from a tap (iPhones only let
 * sound start from one). frames() is how far it has got; take() returns the codes made
 * since the last call, timed in frames since it started.
 */
export class Listener {
  constructor(stream) {
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    this.ctx = new AC();
    if (this.ctx.resume) this.ctx.resume();
    this.rs = new Resampler(this.ctx.sampleRate);
    this.p = new Printer();
    this.src = this.ctx.createMediaStreamSource(stream);
    this.proc = this.ctx.createScriptProcessor(4096, 1, 1);
    this.proc.onaudioprocess = (e) => { this.p.push(this.rs.push(e.inputBuffer.getChannelData(0))); };
    this.src.connect(this.proc);
    this.proc.connect(this.ctx.destination); // silent: the output buffer is left empty
  }
  frames() { return this.p.frames; }
  take() { return this.p.drain(); }
  stop() {
    try { this.proc.onaudioprocess = null; this.proc.disconnect(); this.src.disconnect(); } catch (e) { /* already gone */ }
    try { this.ctx.close(); } catch (e) { /* already closed */ }
  }
}
