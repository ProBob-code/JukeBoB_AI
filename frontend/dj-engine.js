/* =====================================================================
   JukeBoBs AI DJ audio. Everything here runs on the device:
     analyse()   reads a track's tempo, beat grid, key, waveform and sound colour
     guessFeel() names a song's feel from the library songs that sound most like it
     pack()      keeps a song someone adds from their phone small, in memory only
     unpack()    turns it back into sound for a deck
     Voice       plays one deck: pitch, loops, seeking and scratching
   Songs people add never leave their phone and are never stored by JukeBoBs:
   they live in this tab's memory and are gone when it closes.
   The same file runs in Node (tools/build-music.mjs) to analyse the library.
   ===================================================================== */
(function (root) {
  'use strict';

  var AN_SR = 11025;
  var ONSET_AT = 0.72; // where in the onset window an attack shows (calibrated by the tests) // analysis runs at about this rate: plenty for rhythm and key
  var NOTES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
  // Krumhansl-Kessler key profiles
  var KK_MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  var KK_MIN = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

  // ---------------------------------------------------------------- FFT (radix 2, in place)
  var TW = {};
  function twiddles(n) {
    if (TW[n]) return TW[n];
    var c = new Float64Array(n / 2), s = new Float64Array(n / 2), r = new Uint32Array(n), bits = Math.round(Math.log2(n)), i;
    for (i = 0; i < n / 2; i++) { c[i] = Math.cos(2 * Math.PI * i / n); s[i] = -Math.sin(2 * Math.PI * i / n); }
    for (i = 0; i < n; i++) { var x = 0; for (var b = 0; b < bits; b++) x |= ((i >> b) & 1) << (bits - 1 - b); r[i] = x; }
    return (TW[n] = { c: c, s: s, r: r });
  }
  function fft(re, im) {
    var n = re.length, T = twiddles(n), i, j, t;
    for (i = 0; i < n; i++) { j = T.r[i]; if (j > i) { t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (var size = 2; size <= n; size <<= 1) {
      var half = size >> 1, step = n / size;
      for (i = 0; i < n; i += size) {
        for (j = 0; j < half; j++) {
          var a = i + j, b = a + half, k = j * step;
          var tr = re[b] * T.c[k] - im[b] * T.s[k], ti = re[b] * T.s[k] + im[b] * T.c[k];
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        }
      }
    }
  }
  function hann(n) { var w = new Float32Array(n); for (var i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n); return w; }

  /** Mono, at about 11 kHz, peak 1. chans: Float32Arrays of one length. */
  function toMono(chans, sr) {
    var f = Math.max(1, Math.round(sr / AN_SR)), n = Math.floor(chans[0].length / f), x = new Float32Array(n), peak = 0, nc = chans.length;
    for (var i = 0; i < n; i++) {
      var s = 0;
      for (var c = 0; c < nc; c++) { var d = chans[c]; for (var j = i * f, e = j + f; j < e; j++) s += d[j]; }
      x[i] = s / (f * nc); if (Math.abs(x[i]) > peak) peak = Math.abs(x[i]);
    }
    if (peak > 0) for (i = 0; i < n; i++) x[i] /= peak;
    return { x: x, sr: sr / f, peak: peak };
  }

  // ---------------------------------------------------------------- tempo and beat grid
  /** How much the sound jumps at each moment (spectral flux), about 86 values a second. */
  function onsets(x, sr) {
    var N = 512, hop = 128, frames = Math.max(0, Math.floor((x.length - N) / hop) + 1), W = hann(N);
    var kmax = Math.min(N / 2, Math.round(6000 / (sr / N))), prev = new Float32Array(kmax), env = new Float32Array(frames);
    var re = new Float64Array(N), im = new Float64Array(N);
    for (var f = 0; f < frames; f++) {
      var o = f * hop, i, flux = 0;
      for (i = 0; i < N; i++) { re[i] = x[o + i] * W[i]; im[i] = 0; }
      fft(re, im);
      for (var k = 1; k < kmax; k++) { var m = Math.log(1 + 100 * Math.sqrt(re[k] * re[k] + im[k] * im[k])), d = m - prev[k]; if (d > 0) flux += d; prev[k] = m; }
      env[f] = flux;
    }
    // keep only the rises above the local level, so steady loud parts don't count as beats
    var fps = sr / hop, R = Math.round(fps * 0.25), out = new Float32Array(frames), acc = 0, lo = 0, hi = -1;
    for (f = 0; f < frames; f++) {
      while (hi < Math.min(frames - 1, f + R)) acc += env[++hi];
      while (lo < f - R) acc -= env[lo++];
      out[f] = Math.max(0, env[f] - acc / (hi - lo + 1));
    }
    // a frame's flux peaks when an attack reaches about the middle of its window
    return { env: out, fps: fps, lag: (N * ONSET_AT) / sr };
  }

  /** How strongly the onsets line up with one beat grid: the best phase and its share. */
  function comb(env, fps, bpm) {
    var P = fps * 60 / bpm, B = 48, h = new Float64Array(B), tot = 0;
    for (var t = 0; t < env.length; t++) { var v = env[t]; if (!v) continue; var ph = t / P; h[Math.floor((ph - Math.floor(ph)) * B) % B] += v; tot += v; }
    var best = 0, bi = 0;
    for (var i = 0; i < B; i++) { var s = h[(i + B - 1) % B] * 0.5 + h[i] + h[(i + 1) % B] * 0.5; if (s > best) { best = s; bi = i; } }
    // centre of mass around the peak for a finer phase
    var a = h[(bi + B - 1) % B], b = h[bi], c = h[(bi + 1) % B], den = a + b + c, frac = den ? (c - a) / den : 0;
    return { score: tot ? best / tot : 0, phase: ((bi + 0.5 + frac) / B) % 1, period: P };
  }

  function tempo(env, fps) {
    var n = env.length, mean = 0, t, L;
    if (n < fps * 8) return { bpm: 0, phase: 0, ok: false };
    for (t = 0; t < n; t++) mean += env[t];
    mean /= n;
    var o = new Float32Array(n); for (t = 0; t < n; t++) o[t] = env[t] - mean;
    var minL = Math.floor(fps * 60 / 200), maxL = Math.ceil(fps * 60 / 60), top = Math.min(n - 1, 4 * maxL + 4), acf = new Float64Array(top + 1);
    for (L = 1; L <= top; L++) { var s = 0; for (t = 0; t + L < n; t++) s += o[t] * o[t + L]; acf[L] = s / (n - L); }
    var near = function (c, w) { var m = -Infinity; for (var i = Math.max(1, Math.round(c - w)); i <= Math.min(top, Math.round(c + w)); i++) m = Math.max(m, acf[i]); return m === -Infinity ? 0 : m; };
    var best = minL, bestS = -Infinity;
    for (L = minL; L <= maxL; L++) {
      var bpm = 60 * fps / L, prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 118) / 0.6, 2));
      var sc = prior * (acf[L] + 0.5 * near(2 * L, 1) + 0.25 * near(4 * L, 2));
      if (sc > bestS) { bestS = sc; best = L; }
    }
    var coarse = 60 * fps / best;
    // the grid that lines up best with the onsets, among tempos a beat could be read as.
    // Octaves can't be told apart (hats on the off-beat look like double time), so every
    // tempo is folded into 80-160 BPM, as most DJ software does.
    var fold = function (b) { while (b >= 160) b /= 2; while (b < 80) b *= 2; return b; };
    var cands = [], bestB = 0, bestC = { score: -1 }, b, c;
    [1, 2 / 3, 3 / 4, 4 / 3, 3 / 2].forEach(function (r) { var x = fold(coarse * r); if (!cands.some(function (y) { return Math.abs(y / x - 1) < 0.01; })) cands.push(x); });
    cands.forEach(function (x) { for (b = x * 0.985; b <= x * 1.015; b += 0.05) { c = comb(env, fps, b); if (c.score > bestC.score) { bestC = c; bestB = b; } } });
    for (b = bestB * 0.97; b <= bestB * 1.03; b += 0.05) { c = comb(env, fps, b); if (c.score > bestC.score) { bestC = c; bestB = b; } }
    for (b = bestB - 0.05; b <= bestB + 0.05; b += 0.005) { c = comb(env, fps, b); if (c.score > bestC.score) { bestC = c; bestB = b; } }
    // a grid this sharp is a real beat; ambient pieces spread out evenly (score near 1/24)
    return { bpm: Math.round(bestB * 100) / 100, phase: bestC.phase * bestC.period / fps, ok: bestC.score > 0.075, sharp: bestC.score };
  }

  // ---------------------------------------------------------------- key
  function key(x, sr) {
    var N = 4096, hop = 4096, frames = Math.floor((x.length - N) / hop) + 1, W = hann(N), chroma = new Float64Array(12);
    if (frames < 4) return { name: '', conf: 0 };
    var k0 = Math.ceil(60 / (sr / N)), k1 = Math.min(N / 2 - 1, Math.floor(2100 / (sr / N))), pc = new Int8Array(k1 + 1), wt = new Float32Array(k1 + 1), k;
    for (k = k0; k <= k1; k++) { var midi = 69 + 12 * Math.log2(k * sr / N / 440), r = Math.round(midi); pc[k] = ((r % 12) + 12) % 12; wt[k] = Math.max(0, 1 - 2 * Math.abs(midi - r)); }
    var re = new Float64Array(N), im = new Float64Array(N), cf = new Float64Array(12);
    for (var f = 0; f < frames; f++) {
      var o = f * hop, i;
      for (i = 0; i < N; i++) { re[i] = x[o + i] * W[i]; im[i] = 0; }
      fft(re, im);
      cf.fill(0);
      for (k = k0; k <= k1; k++) if (wt[k]) cf[pc[k]] += wt[k] * Math.sqrt(re[k] * re[k] + im[k] * im[k]);
      var mx = 0; for (i = 0; i < 12; i++) mx = Math.max(mx, cf[i]);
      if (mx > 0) for (i = 0; i < 12; i++) chroma[i] += cf[i] / mx;
    }
    var res = [];
    for (var tn = 0; tn < 12; tn++) for (var m = 0; m < 2; m++) {
      var P = m ? KK_MIN : KK_MAJ, rot = []; for (i = 0; i < 12; i++) rot.push(P[(i - tn + 12) % 12]);
      res.push({ t: tn, minor: !!m, s: pearson(chroma, rot) });
    }
    res.sort(function (a, b) { return b.s - a.s; });
    return { name: NOTES[res[0].t] + (res[0].minor ? ' minor' : ' major'), conf: Math.round(Math.max(0, Math.min(1, (res[0].s - res[1].s) * 5 + 0.4)) * 100) / 100 };
  }
  function pearson(a, b) {
    var n = a.length, ma = 0, mb = 0, i; for (i = 0; i < n; i++) { ma += a[i]; mb += b[i]; } ma /= n; mb /= n;
    var num = 0, da = 0, db = 0; for (i = 0; i < n; i++) { num += (a[i] - ma) * (b[i] - mb); da += (a[i] - ma) * (a[i] - ma); db += (b[i] - mb) * (b[i] - mb); }
    return num / (Math.sqrt(da * db) || 1);
  }

  // ---------------------------------------------------------------- sound colour, for the feel guess
  /** A short description of how a track sounds: where its energy sits, how bright, busy and steady it is.
      The library build and songs people add get the same numbers, so they can be compared. */
  function colour(x, sr, on, tp, k) {
    var N = 2048, W = hann(N), total = Math.max(0, Math.floor((x.length - N) / N)), use = Math.min(total, 360), step = total / (use || 1);
    var edges = [120, 400, 1500, 4000], band = [0, 0, 0, 0, 0], re = new Float64Array(N), im = new Float64Array(N), fb = [0, 0, 0, 0, 0];
    var cen = 0, flat = 0, fr = 0, lv = [];
    for (var u = 0; u < use; u++) {
      var o = Math.floor(u * step) * N, i, e = 0;
      for (i = 0; i < N; i++) { re[i] = x[o + i] * W[i]; im[i] = 0; e += x[o + i] * x[o + i]; }
      e = Math.sqrt(e / N); if (e < 0.003) continue; // quiet gaps say nothing about the sound
      lv.push(20 * Math.log10(e));
      fft(re, im);
      var tot = 0, wsum = 0, lg = 0, nb = 0, b = 0; fb.fill(0);
      for (var q = 1; q < N / 2; q++) {
        var hz = q * sr / N, pw = re[q] * re[q] + im[q] * im[q];
        while (b < 4 && hz >= edges[b]) b++;
        fb[b] += pw; tot += pw; wsum += pw * hz; lg += Math.log(pw + 1e-12); nb++;
      }
      if (tot > 0) { for (i = 0; i < 5; i++) band[i] += fb[i] / tot; cen += wsum / tot; flat += Math.exp(lg / nb) / (tot / nb); fr++; }
    }
    if (!fr) return null;
    // how many hits a second: peaks in the onset curve well above its usual level
    var env = on.env, n = env.length, mean = 0, sd = 0, j;
    for (j = 0; j < n; j++) mean += env[j]; mean /= n || 1;
    for (j = 0; j < n; j++) sd += (env[j] - mean) * (env[j] - mean); sd = Math.sqrt(sd / (n || 1));
    var gap = Math.round(on.fps * 0.06), last = -gap, hits = 0, th = mean + sd;
    for (j = 1; j < n - 1; j++) if (env[j] > th && env[j] >= env[j - 1] && env[j] >= env[j + 1] && j - last >= gap) { hits++; last = j; }
    var lm = 0, ls = 0; for (j = 0; j < lv.length; j++) lm += lv[j]; lm /= lv.length;
    for (j = 0; j < lv.length; j++) ls += (lv[j] - lm) * (lv[j] - lm); ls = Math.sqrt(ls / lv.length);
    var r3 = function (v) { return Math.round(v * 1000) / 1000; };
    // [tempo, low, low-mid, high-mid, air, brightness, noisiness, hits a second, loudness swing, pulse, minor]
    return [r3(tp.bpm || 0), r3((band[0] + band[1]) / fr), r3(band[2] / fr), r3(band[3] / fr), r3(band[4] / fr), r3(Math.log2(cen / fr)),
      r3(flat / fr), r3(hits / (n / on.fps)), r3(ls), r3(tp.sharp || 0), /minor/.test(k.name) ? 1 : 0];
  }
  // tempo and where the energy sits say the most; checked leave-one-out on the 30 library songs (about half right)
  var COL_W = [1, 0.8, 0.8, 0.3, 0.8, 0.8, 0.3, 0.3, 0.2, 0.2, 0.2];
  /** The broad feel a library genre belongs to. */
  function family(genre) {
    var g = String(genre || '').toLowerCase();
    return /techno/.test(g) ? 'Techno' : /hip-hop|hip hop|rap/.test(g) ? 'Hip-hop' : /disco|feel-good/.test(g) ? 'Disco & feel-good'
      : /electro|electronic|chiptune|house/.test(g) ? 'Electronic' : /funk|groove/.test(g) ? 'Funk & groove' : /jazz|lounge|soul/.test(g) ? 'Jazz & soul' : (genre || 'Other');
  }
  /** Guess a song's feel from the library songs that sound most like it.
      f: colour() numbers; lib: [{ f, genre, t }]. Returns { feel, conf (0-1), near: [two titles] } or null. */
  function guessFeel(f, lib) {
    lib = (lib || []).filter(function (x) { return x && x.f && x.f.length === (f || []).length; });
    if (!f || lib.length < 3) return null;
    var D = f.length, mu = [], sd = [], d, i;
    for (d = 0; d < D; d++) {
      var m = 0, v = 0; for (i = 0; i < lib.length; i++) m += lib[i].f[d]; m /= lib.length;
      for (i = 0; i < lib.length; i++) v += (lib[i].f[d] - m) * (lib[i].f[d] - m);
      mu.push(m); sd.push(Math.sqrt(v / lib.length) || 1);
    }
    var near = lib.map(function (x) {
      var s = 0; for (var e = 0; e < D; e++) { var z = ((f[e] - mu[e]) - (x.f[e] - mu[e])) / sd[e]; s += COL_W[e] * z * z; }
      return { x: x, d: Math.sqrt(s) };
    }).sort(function (a, b) { return a.d - b.d; }).slice(0, 5);
    var vote = {}, tot = 0;
    near.forEach(function (n) { var w = 1 / (0.25 + n.d), fam = family(n.x.genre); vote[fam] = (vote[fam] || 0) + w; tot += w; });
    var best = Object.keys(vote).sort(function (a, b) { return vote[b] - vote[a]; })[0];
    return { feel: best, conf: Math.round(vote[best] / tot * 100) / 100, near: near.filter(function (n) { return family(n.x.genre) === best; }).slice(0, 2).map(function (n) { return n.x.t; }) };
  }

  /** The waveform the deck draws: n loudness values, 4 to 100. */
  function peaks(x, n) {
    var out = [], per = x.length / n, mx = 0, raw = [];
    for (var i = 0; i < n; i++) { var s = 0, a = Math.floor(i * per), e = Math.max(a + 1, Math.floor((i + 1) * per)); for (var j = a; j < e && j < x.length; j++) s += x[j] * x[j]; var v = Math.sqrt(s / (e - a)); raw.push(v); mx = Math.max(mx, v); }
    for (i = 0; i < n; i++) out.push(Math.max(4, Math.round(raw[i] / (mx || 1) * 100)));
    return out;
  }

  /** Tempo, beat grid, key and waveform of a whole track. chans: one Float32Array per channel. */
  function analyse(chans, sr) {
    var m = toMono(chans, sr), dur = chans[0].length / sr;
    if (dur < 10) throw new Error('That song is too short for the decks: it needs at least 10 seconds.');
    if (m.peak < 0.001) throw new Error('That file is silent.');
    var on = onsets(m.x, m.sr), tp = tempo(on.env, on.fps), k = key(m.x, m.sr), beat = tp.bpm ? 60 / tp.bpm : 0;
    var b0 = beat ? ((tp.phase + on.lag) % beat + beat) % beat : 0;
    return { dur: Math.round(dur * 100) / 100, bpm: tp.bpm, beat0: Math.round(b0 * 1000) / 1000, bpmOk: tp.ok, key: k.name, keyConf: k.conf, peaks: peaks(m.x, 256), f: colour(m.x, m.sr, on, tp, k) };
  }

  // ---------------------------------------------------------------- browser: decode, pack, unpack
  function decode(ac, ab) {
    return new Promise(function (res, rej) {
      var p;
      try { p = ac.decodeAudioData(ab, res, function (e) { rej(e || new Error('decode')); }); } catch (e) { rej(e); return; }
      if (p && p.then) p.then(res, rej);
    }).catch(function () { throw new Error('That file isn\'t a song this browser can play. Try an MP3 or M4A.'); });
  }
  function chansOf(buf) { var c = []; for (var i = 0; i < buf.numberOfChannels; i++) c.push(buf.getChannelData(i)); return c; }
  function analyseBuffer(buf) { return analyse(chansOf(buf), buf.sampleRate); }

  var OPUS_BPS = 128000;
  function opusConfig(sr, ch) { return { codec: 'opus', sampleRate: sr, numberOfChannels: ch, bitrate: OPUS_BPS }; }
  function canOpus(sr, ch) {
    if (typeof AudioEncoder === 'undefined' || typeof AudioDecoder === 'undefined' || !AudioEncoder.isConfigSupported) return Promise.resolve(false);
    return AudioEncoder.isConfigSupported(opusConfig(sr, ch)).then(function (r) { return !!(r && r.supported); }, function () { return false; });
  }
  function resample(buf, sr) {
    var O = root.OfflineAudioContext || root.webkitOfflineAudioContext;
    var oc = new O(buf.numberOfChannels, Math.ceil(buf.duration * sr), sr), s = oc.createBufferSource();
    s.buffer = buf; s.connect(oc.destination); s.start(0);
    return oc.startRendering();
  }
  function encodeOpus(buf) {
    var sr = buf.sampleRate, ch = Math.min(2, buf.numberOfChannels), chunks = [], dcfg = null, bytes = 0;
    return new Promise(function (res, rej) {
      var enc = new AudioEncoder({
        output: function (chunk, meta) { var d = new Uint8Array(chunk.byteLength); chunk.copyTo(d); bytes += d.length; chunks.push({ d: d, ts: chunk.timestamp, du: chunk.duration || 0 }); if (meta && meta.decoderConfig) dcfg = meta.decoderConfig; },
        error: rej
      });
      enc.configure(opusConfig(sr, ch));
      var step = sr, n = buf.length, c;
      for (var o = 0; o < n; o += step) {
        var len = Math.min(step, n - o), plane = new Float32Array(len * ch);
        for (c = 0; c < ch; c++) plane.set(buf.getChannelData(c).subarray(o, o + len), c * len);
        var ad = new AudioData({ format: 'f32-planar', sampleRate: sr, numberOfFrames: len, numberOfChannels: ch, timestamp: Math.round(o / sr * 1e6), data: plane });
        enc.encode(ad); ad.close();
      }
      enc.flush().then(function () { enc.close(); res({ kind: 'opus', chunks: chunks, cfg: dcfg || { codec: 'opus', sampleRate: sr, numberOfChannels: ch }, frames: n, srcRate: sr, bytes: bytes }); }, rej);
    });
  }
  /**
   * Keep a song small while it waits in the library. A file that is already compressed
   * (MP3, M4A, Ogg under ~200 kbps) is kept as it is: squeezing it again would only lose
   * quality. A big one (WAV, FLAC, AIFF, high-bitrate MP3) is turned into 128 kbps Opus
   * when the browser can, which is a tenth of a WAV. Returns { kind, bytes, ... }.
   */
  function pack(buf, file) {
    var kbps = file.size * 8 / 1000 / Math.max(1, buf.duration), keep = { kind: 'file', blob: file, bytes: file.size };
    if (kbps < 200) return Promise.resolve(keep);
    var ch = Math.min(2, buf.numberOfChannels);
    return canOpus(buf.sampleRate, ch).then(function (ok) {
      if (ok) return encodeOpus(buf);
      return canOpus(48000, ch).then(function (ok48) { return ok48 ? resample(buf, 48000).then(encodeOpus) : null; });
    }).then(function (p) { return p && p.bytes < file.size ? p : keep; }, function () { return keep; });
  }
  function decodeOpus(ac, p) {
    return new Promise(function (res, rej) {
      var parts = [], frames = 0, sr = p.cfg.sampleRate, ch = p.cfg.numberOfChannels;
      var dec = new AudioDecoder({
        output: function (ad) {
          var n = ad.numberOfFrames, planes = [];
          for (var c = 0; c < ch; c++) { var a = new Float32Array(n); ad.copyTo(a, { planeIndex: Math.min(c, ad.numberOfChannels - 1), format: 'f32-planar' }); planes.push(a); }
          sr = ad.sampleRate; frames += n; parts.push(planes); ad.close();
        },
        error: rej
      });
      dec.configure(p.cfg);
      p.chunks.forEach(function (x) { dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: x.ts, duration: x.du, data: x.d })); });
      dec.flush().then(function () {
        dec.close();
        var len = Math.min(frames, Math.ceil(p.frames * sr / (p.srcRate || sr)) || frames), b = ac.createBuffer(ch, Math.max(1, len), sr);
        for (var c = 0; c < ch; c++) { var out = b.getChannelData(c), at = 0; for (var i = 0; i < parts.length && at < len; i++) { var pl = parts[i][c]; out.set(pl.subarray(0, Math.min(pl.length, len - at)), at); at += pl.length; } }
        res(b);
      }, rej);
    });
  }
  /** The sound of a packed song, ready for a deck. */
  function unpack(ac, p) {
    if (p.kind === 'opus') return decodeOpus(ac, p);
    return p.blob.arrayBuffer().then(function (ab) { return decode(ac, ab); });
  }

  // ---------------------------------------------------------------- one deck's sound
  /**
   * Plays an AudioBuffer into `out`: start anywhere, change speed, loop, and scratch
   * (a short reversed copy around the needle plays when the record goes backwards).
   */
  function Voice(ac, out) { this.ac = ac; this.out = out; this.buf = null; this.src = null; this.g = null; this.rate = 1; this.off = 0; this.at = 0; this.lp = null; this.sc = null; this.rev = null; }
  Voice.prototype.setBuffer = function (b) { this.stop(); this.scrubStop(); this.buf = b; this.rev = null; this.off = 0; };
  Voice.prototype.dur = function () { return this.buf ? this.buf.duration : 0; };
  Voice.prototype.playing = function () { return !!this.src; };
  Voice.prototype._fadeOut = function (src, g, t) { try { g.gain.cancelScheduledValues(t); g.gain.setValueAtTime(g.gain.value, t); g.gain.linearRampToValueAtTime(0, t + 0.012); src.stop(t + 0.02); } catch (e) { /* already stopped */ } };
  Voice.prototype.play = function (sec, rate) {
    if (!this.buf) return;
    var ac = this.ac, t = ac.currentTime, s = ac.createBufferSource(), g = ac.createGain();
    if (this.src) this._fadeOut(this.src, this.g, t);
    s.buffer = this.buf; s.playbackRate.value = Math.max(0.001, rate);
    if (this.lp) { s.loop = true; s.loopStart = this.lp.s; s.loopEnd = this.lp.e; }
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(1, t + 0.01);
    s.connect(g); g.connect(this.out);
    sec = Math.max(0, Math.min(this.buf.duration - 0.01, sec));
    s.start(t, sec);
    var self = this; s.onended = function () { if (self.src === s) { self.off = self.pos(); self.src = null; } };
    this.src = s; this.g = g; this.off = sec; this.at = t; this.rate = rate;
  };
  Voice.prototype.stop = function () { if (!this.src) return; this.off = this.pos(); this._fadeOut(this.src, this.g, this.ac.currentTime); this.src = null; };
  /** Where the needle is, in seconds of the track. */
  Voice.prototype.pos = function () {
    if (!this.src) return this.off;
    var p = this.off + (this.ac.currentTime - this.at) * this.rate;
    if (this.lp && p >= this.lp.e) p = this.lp.s + ((p - this.lp.s) % (this.lp.e - this.lp.s));
    return Math.min(p, this.dur());
  };
  Voice.prototype.setRate = function (r) {
    r = Math.max(0.001, r);
    if (!this.src) { this.rate = r; return; }
    if (Math.abs(r - this.rate) < 1e-5) return;
    this.off = this.pos(); this.at = this.ac.currentTime; this.rate = r;
    this.src.playbackRate.setValueAtTime(r, this.at);
  };
  Voice.prototype.setLoop = function (s, e) {
    if (s == null || !(e > s)) { if (this.lp && this.src) { this.off = this.pos(); this.at = this.ac.currentTime; this.src.loop = false; } this.lp = null; return; }
    this.lp = { s: s, e: e };
    if (this.src) { this.src.loopStart = s; this.src.loopEnd = e; this.src.loop = true; }
  };
  Voice.prototype._revAround = function (sec) {
    var R = this.rev;
    if (R && sec > R.ws + 0.05 && sec <= R.we) return R;
    var b = this.buf, sr = b.sampleRate, ws = Math.max(0, sec - 12), we = Math.min(b.duration, sec + 3), n = Math.max(1, Math.floor((we - ws) * sr));
    var rb = this.ac.createBuffer(b.numberOfChannels, n, sr), i0 = Math.floor(ws * sr);
    for (var c = 0; c < b.numberOfChannels; c++) { var src = b.getChannelData(c), dst = rb.getChannelData(c); for (var i = 0; i < n; i++) dst[i] = src[i0 + n - 1 - i] || 0; }
    return (this.rev = { buf: rb, ws: ws, we: we });
  };
  /** Hand on the record: `rate` is the speed against normal play, negative is backwards. */
  Voice.prototype.scrub = function (rate, sec) {
    if (!this.buf) return;
    var ac = this.ac, t = ac.currentTime, dir = rate >= 0 ? 1 : -1, sp = Math.min(3.5, Math.abs(rate)), loud = sp < 0.04 ? 0 : Math.min(1, 0.3 + sp * 0.7);
    if (!this.sc || (this.sc.dir !== dir && sp >= 0.04)) {
      if (this.sc) this._fadeOut(this.sc.src, this.sc.g, t);
      var s = ac.createBufferSource(), g = ac.createGain(), off;
      if (dir > 0) { s.buffer = this.buf; off = Math.max(0, Math.min(this.buf.duration - 0.01, sec)); }
      else { var R = this._revAround(sec); s.buffer = R.buf; off = Math.max(0, R.we - sec); }
      s.playbackRate.value = Math.max(0.001, sp); g.gain.value = 0; s.connect(g); g.connect(this.out); s.start(t, off);
      this.sc = { src: s, g: g, dir: dir };
    }
    this.sc.src.playbackRate.setTargetAtTime(Math.max(0.001, sp), t, 0.012);
    this.sc.g.gain.setTargetAtTime(loud, t, 0.006);
  };
  Voice.prototype.scrubStop = function () { if (!this.sc) return; this._fadeOut(this.sc.src, this.sc.g, this.ac.currentTime); this.sc = null; };
  /** One move of a scratch pattern, scheduled at time t: `dur` seconds at `rate` from `sec`. */
  Voice.prototype.blip = function (t, dur, rate, sec, gain) {
    if (!this.buf || !rate || !gain) return;
    var ac = this.ac, s = ac.createBufferSource(), g = ac.createGain(), sp = Math.min(3.5, Math.abs(rate)), off;
    if (rate > 0) { s.buffer = this.buf; off = Math.max(0, Math.min(this.buf.duration - 0.01, sec)); }
    else { var R = this._revAround(sec); s.buffer = R.buf; off = Math.max(0, R.we - sec); }
    s.playbackRate.value = sp;
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(gain, t + 0.005); g.gain.setValueAtTime(gain, Math.max(t + 0.005, t + dur - 0.006)); g.gain.linearRampToValueAtTime(0, t + dur);
    s.connect(g); g.connect(this.out); s.start(t, off); s.stop(t + dur + 0.01);
  };

  var API = { analyse: analyse, analyseBuffer: analyseBuffer, guessFeel: guessFeel, family: family, decode: decode, pack: pack, unpack: unpack, Voice: Voice, NOTES: NOTES, _tempo: tempo, _onsets: onsets, _key: key, _toMono: toMono };
  if (typeof module === 'object' && module && module.exports) module.exports = API;
  root.JBDJ = API;
})(typeof window !== 'undefined' ? window : globalThis);
