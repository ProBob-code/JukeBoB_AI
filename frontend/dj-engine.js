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

  /**
   * How much is going on in each bar (loudness and hits together, 0-100 within the song), and where
   * bar 1 falls: of the four beats a bar could start on, the one that hits hardest. Songs are built in
   * phrases of 8 bars, so the set planner cuts and mixes on those.
   */
  function barEnergy(x, sr, on, bpm, b0, dur) {
    var beat = 60 / bpm, best = 0, off = 0, k, i;
    if (!(bpm > 0)) return null;
    var flux = function (t) { var f = Math.round((t - on.lag) * on.fps); var m = 0; for (var j = f - 2; j <= f + 2; j++) if (j >= 0 && j < on.env.length && on.env[j] > m) m = on.env[j]; return m; };
    for (k = 0; k < 4; k++) { var s = 0; for (var t = b0 + k * beat; t < dur; t += 4 * beat) s += flux(t); if (s > best) { best = s; off = k; } }
    var bar0 = b0 + off * beat, barSec = 4 * beat, n = Math.floor((dur - bar0) / barSec), rms = [], hit = [];
    for (i = 0; i < n; i++) {
      var a = Math.floor((bar0 + i * barSec) * sr), e = Math.min(x.length, Math.floor((bar0 + (i + 1) * barSec) * sr)), q = 0;
      for (var p = a; p < e; p += 4) q += x[p] * x[p];
      rms.push(Math.sqrt(q / Math.max(1, (e - a) / 4)));
      var fa = Math.max(0, Math.round((bar0 + i * barSec) * on.fps)), fe = Math.min(on.env.length, Math.round((bar0 + (i + 1) * barSec) * on.fps)), fs = 0;
      for (var g = fa; g < fe; g++) fs += on.env[g];
      hit.push(fs / Math.max(1, fe - fa));
    }
    return { bar0: Math.round(bar0 * 1000) / 1000, energy: mixScale([rms, hit], [0.6, 0.4]) };
  }
  /** Several per-bar measures, each spread over 0-1 between its quiet and busy ends, mixed and put on 0-100. */
  function mixScale(rows, w) {
    var n = rows[0].length, out = [];
    var spread = rows.map(function (r) { var s = r.slice().sort(function (a, b) { return a - b; }), lo = s[Math.floor(n * 0.05)] || 0, hi = s[Math.min(n - 1, Math.floor(n * 0.95))] || 1; return function (v) { return hi > lo ? Math.max(0, Math.min(1, (v - lo) / (hi - lo))) : 0.5; }; });
    for (var i = 0; i < n; i++) { var v = 0; for (var r = 0; r < rows.length; r++) v += w[r] * spread[r](rows[r][i]); out.push(Math.round(v * 100)); }
    return out;
  }

  /** Tempo, beat grid, key and waveform of a whole track. chans: one Float32Array per channel. */
  function analyse(chans, sr) {
    var m = toMono(chans, sr), dur = chans[0].length / sr;
    if (dur < 10) throw new Error('That song is too short for the decks: it needs at least 10 seconds.');
    if (m.peak < 0.001) throw new Error('That file is silent.');
    var on = onsets(m.x, m.sr), tp = tempo(on.env, on.fps), k = key(m.x, m.sr), beat = tp.bpm ? 60 / tp.bpm : 0;
    var b0 = beat ? ((tp.phase + on.lag) % beat + beat) % beat : 0, be = barEnergy(m.x, m.sr, on, tp.bpm, b0, dur);
    return { dur: Math.round(dur * 100) / 100, bpm: tp.bpm, beat0: Math.round(b0 * 1000) / 1000, bpmOk: tp.ok, key: k.name, keyConf: k.conf, peaks: peaks(m.x, 256), f: colour(m.x, m.sr, on, tp, k),
      bar0: be ? be.bar0 : b0, energy: be ? be.energy : null };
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
  /** Play from `sec` of the track at `rate`; `when` (context time) starts it later, on a beat. */
  Voice.prototype.play = function (sec, rate, when) {
    if (!this.buf) return;
    var ac = this.ac, now = ac.currentTime, t = when > now ? when : now, s = ac.createBufferSource(), g = ac.createGain();
    if (this.src) this._fadeOut(this.src, this.g, now);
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
  /** Stop at context time t, on a beat (a short fade so it doesn't click). */
  Voice.prototype.stopAt = function (t) {
    if (!this.src) return;
    var g = this.g.gain, now = this.ac.currentTime;
    try { g.setValueAtTime(1, Math.max(now, t - 0.012)); g.linearRampToValueAtTime(0, Math.max(now, t)); this.src.stop(Math.max(now, t) + 0.01); } catch (e) { /* already stopped */ }
  };
  /** Where the needle is, in seconds of the track. */
  Voice.prototype.pos = function () {
    if (!this.src) return this.off;
    var p = this.off + Math.max(0, this.ac.currentTime - this.at) * this.rate;
    if (this.lp && p >= this.lp.e) p = this.lp.s + ((p - this.lp.s) % (this.lp.e - this.lp.s));
    return Math.min(p, this.dur());
  };
  Voice.prototype.setRate = function (r) {
    r = Math.max(0.001, r);
    if (!this.src) { this.rate = r; return; }
    if (Math.abs(r - this.rate) < 1e-5) return;
    if (this.ac.currentTime < this.at) { this.rate = r; this.src.playbackRate.value = r; return; } // not started yet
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

  // ---------------------------------------------------------------- the AI DJ's set
  /** A key on the Camelot wheel: [1-12, 'A' minor or 'B' major], or null. */
  function camelotOf(key) {
    var m = /^([A-G])(#| sharp|b| flat)?\s*(major|minor)?/i.exec(String(key || '').trim()); if (!m) return null;
    var acc = m[2] || '', pc = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[m[1].toUpperCase()] + (/#|sharp/.test(acc) ? 1 : /b|flat/.test(acc) ? -1 : 0);
    var minor = /minor/i.test(m[3] || ''), maj = ((minor ? pc + 3 : pc) % 12 + 12) % 12;
    return [((maj * 7) % 12 + 7) % 12 + 1, minor ? 'A' : 'B'];
  }
  // a semitone up is seven steps round the wheel
  function camShift(c, semis) { return c ? [((c[0] - 1 + 7 * semis) % 12 + 12) % 12 + 1, c[1]] : null; }
  function keyRel(a, b) {
    if (!a || !b) return null;
    if (a[0] === b[0]) return a[1] === b[1] ? 'same key' : (b[1] === 'A' ? 'relative minor' : 'relative major');
    var d = Math.abs(a[0] - b[0]);
    return a[1] === b[1] && (d === 1 || d === 11) ? 'next door on the wheel' : null;
  }
  /** A song's bars: from its own analysis (energy per bar), or for a library song from its loudness outline. */
  function barsOf(T) {
    var bpm = T.bpm > 0 ? T.bpm : 120, barSec = 240 / bpm, bar0 = T.bar0 != null ? T.bar0 : (T.beat0 || 0), E = T.energy;
    if (!E || !E.length) {
      var P = T.peaks || [], n = Math.max(0, Math.floor((T.d - bar0) / barSec)), raw = [];
      for (var i = 0; i < n; i++) {
        var a = Math.floor((bar0 + i * barSec) / T.d * P.length), e = Math.max(a + 1, Math.floor((bar0 + (i + 1) * barSec) / T.d * P.length)), s = 0, c = 0;
        for (var j = a; j < e && j < P.length; j++) { s += P[j]; c++; }
        raw.push(c ? s / c : 0);
      }
      E = raw.length ? mixScale([raw], [1]) : [];
    }
    return { bpm: bpm, barSec: barSec, bar0: bar0, E: E };
  }
  /**
   * The part of a song to play: whole 8-bar phrases, the busiest stretch of about `len` seconds,
   * starting where a calmer phrase leads into it (that is where the mix in goes). len 'full': the
   * whole song, from the first phrase with something going on to the end of the last one.
   * len 'auto': no set length. The song plays for as long as it stays strong: the run of phrases
   * above its own bar (the louder of its middle phrase and 62% of its peak), at least about 90
   * seconds, with a calmer phrase before it to mix in on. A song that stays strong plays nearly whole.
   */
  function highlight(T, len) {
    var B = barsOf(T), E = B.E, PH = 8, phSec = PH * B.barSec, nP = Math.floor(E.length / PH), ph = [], p, s;
    var end = function (q) { return Math.min(T.d - 0.05, B.bar0 + q * phSec); };
    if (nP < 3) return { in: Math.max(0, B.bar0), out: end(nP || 1), phSec: phSec, peak: 50 };
    for (p = 0; p < nP; p++) { var m = 0; for (var i = p * PH; i < (p + 1) * PH; i++) m += E[i]; ph.push(m / PH); }
    if (len === 'auto') {
      var srt = ph.slice().sort(function (x, y) { return x - y; }), thr = Math.min(Math.max(srt[Math.floor(nP / 2)], 0.62 * srt[nP - 1]), 0.85 * srt[nP - 1]); // a song loud nearly all through still counts as strong
      var ba = 0, bb = 1, bsum = -Infinity, run = 0, ra = 0;
      for (p = 0; p < nP; p++) {
        if (run <= 0) { run = 0; ra = p; }
        run += ph[p] - thr;
        if (run > bsum) { bsum = run; ba = ra; bb = p + 1; }
      }
      var minP = Math.min(nP, Math.max(3, Math.ceil(90 / phSec)));
      while (bb - ba < minP) { if (ba > 0 && (bb >= nP || ph[ba - 1] >= ph[bb])) ba--; else bb++; }
      if (ba > 0 && ph[ba - 1] < ph[ba]) ba--; // the calmer phrase before it: the mix comes in there
      // at most about 4 minutes in a set: the strongest stretch of a song that stays strong for longer
      var maxP = Math.max(minP, Math.floor(240 / phSec));
      if (bb - ba > maxP) { var bw = ba, bv = -Infinity; for (s = ba; s + maxP <= bb; s++) { var w = 0; for (p = s; p < s + maxP; p++) w += ph[p]; if (w > bv + 0.5) { bv = w; bw = s; } } ba = bw; bb = bw + maxP; }
      var pk = 0; for (p = ba; p < bb; p++) pk = Math.max(pk, ph[p]);
      return { in: B.bar0 + ba * phSec, out: end(bb), phSec: phSec, peak: Math.round(pk), auto: true };
    }
    if (len === 'full') {
      var a = 0, b = nP;
      while (a < nP - 3 && ph[a] < 12) a++;
      while (b > a + 3 && ph[b - 1] < 12) b--;
      return { in: B.bar0 + a * phSec, out: end(b), phSec: phSec, peak: Math.round(Math.max.apply(null, ph)) };
    }
    var L = Math.max(3, Math.min(nP, Math.round(len / phSec))), best = -1, bs = 0;
    for (s = 0; s + L <= nP; s++) {
      var sum = 0; for (p = s; p < s + L; p++) sum += ph[p];
      var sc = sum / L + 0.15 * Math.max(0, ph[s + 1] - ph[s]);
      if (sc > best + 0.5) { best = sc; bs = s; }
    }
    return { in: B.bar0 + bs * phSec, out: end(bs + L), phSec: phSec, peak: Math.round(best) };
  }
  /**
   * How much energy each song brings, 0-1 against the others: hits a second, how hard the beat
   * pulses, tempo, bass and brightness (the colour() numbers). Ranked, so 0.9 means busier than
   * 90% of the songs in play.
   */
  function energies(pool) {
    var W = [0.9, 0.6, 0.5, 0.3, 0.2], X = pool.map(function (T) { var f = T.f || []; return [f[7] || 0, f[9] || 0, T.bpm || 120, f[1] || 0, f[5] || 0]; });
    var raw = X.map(function () { return 0; });
    for (var d = 0; d < W.length; d++) {
      var mu = 0, sd = 0, i;
      for (i = 0; i < X.length; i++) mu += X[i][d]; mu /= X.length || 1;
      for (i = 0; i < X.length; i++) sd += (X[i][d] - mu) * (X[i][d] - mu); sd = Math.sqrt(sd / (X.length || 1)) || 1;
      for (i = 0; i < X.length; i++) raw[i] += W[d] * (X[i][d] - mu) / sd;
    }
    var idx = raw.map(function (v, i) { return i; }).sort(function (a, b) { return raw[a] - raw[b]; }), out = {};
    idx.forEach(function (i, r) { out[pool[i].id] = pool.length > 1 ? r / (pool.length - 1) : 0.5; });
    return out;
  }
  function moodOf(e, key) {
    var minor = /minor/i.test(key || '');
    return e >= 0.85 ? 'Peak time' : e >= 0.6 ? (minor ? 'Driving' : 'Uplifting') : e >= 0.35 ? (minor ? 'Dark groove' : 'Feel-good groove') : (minor ? 'Moody' : 'Chill');
  }
  /** How well b follows a: b is pitched to a's tempo (which moves its key too) when they are close enough. */
  // Within 8%, b is pitched to a's tempo. Further apart (up to about 16%), a also rides its tempo over its
  // last 8 bars, the way a DJ does, and the two meet halfway: each moves at most 8%. F.rate: b's speed in
  // the mix; F.ride: how far a moves (0 when it doesn't). Both keys move with their speed.
  function fit(a, b) {
    var gap = a.bpm / b.bpm, direct = Math.abs(gap - 1) <= 0.08, rate = gap, ride = 0;
    if (!direct) { var meet = Math.sqrt(a.bpm * b.bpm); ride = meet / a.bpm - 1; rate = meet / b.bpm; }
    var match = direct || (Math.abs(ride) <= 0.08 && Math.abs(rate - 1) <= 0.08);
    if (!match) { rate = gap; ride = 0; }
    var shift = match ? 12 * Math.log2(rate) : 0, shA = match ? 12 * Math.log2(1 + ride) : 0;
    var ca0 = camelotOf(a.key), ca = Math.abs(shA) >= 0.5 ? camShift(ca0, Math.round(shA)) : ca0, cb = camelotOf(b.key), sb = Math.abs(shift) >= 0.5 ? camShift(cb, Math.round(shift)) : cb, rel = keyRel(ca, sb), de = (b.e || 0) - (a.e || 0);
    // a join that can't be beatmatched costs the most: the order and the fillers go round it
    var cost = (direct ? 40 * Math.abs(gap - 1) : match ? 2 + 30 * (Math.abs(ride) + Math.abs(rate - 1)) : 10 + 30 * Math.abs(Math.log2(gap))) + (rel ? 0 : ca && sb ? 2.5 : 1)
      + (family(a.genre) === family(b.genre) ? 0 : 0.8) + 3 * Math.max(0, Math.abs(de) - 0.25);
    var cs = function (c) { return c ? c[0] + c[1] : ''; };
    // ka, kb: the keys on the two badges; kan, kn: the keys they are in during the mix (moved by the speed change)
    return { cost: cost, match: match, rate: rate, ride: ride, rel: rel, de: de, ka: cs(ca0), kb: cs(cb), kan: cs(ca), kn: cs(sb) };
  }
  /**
   * What the keys do in a mix from a into b, in the badges' own terms: the key each one moves to when
   * its speed change moves it, then how the two keys in the mix sit together on the wheel.
   */
  function keyWhy(a, b, F) {
    if (!F.ka || !F.kb) return '';
    var mb = F.kn !== F.kb, ma = F.kan !== F.ka, pc = function (x) { return (Math.abs(x) * 100).toFixed(1) + '% ' + (x > 0 ? 'faster' : 'slower'); };
    var at = (ma ? 'This one rides ' + pc(F.ride) + ' on its way out, which moves it from ' + F.ka + ' to ' + F.kan + '. ' : '')
      + (mb ? (b.t || 'The next song') + ' plays ' + pc(F.rate - 1) + ' to match, which moves it from ' + F.kb + ' to ' + F.kn + '. ' : '');
    var how = F.rel === 'same key' ? (ma || mb ? 'That puts both in ' + F.kn + ', the same key' : 'Both are in ' + F.ka + ', the same key')
      : F.rel === 'next door on the wheel' ? F.kan + ' and ' + F.kn + ' are next door on the wheel'
      : F.rel ? F.kan + ' and ' + F.kn + ' are the ' + F.rel + ' of each other'
      : F.kan + ' and ' + F.kn + ' clash';
    return at + how;
  }
  /** The mix from a into b, and why. beats: how long the two play together. */
  function mixFor(a, b, F) {
    var gap = Math.round(Math.abs(a.bpm - b.bpm));
    if (!F.match) return { type: 'echo', beats: 8, label: 'Echo out', why: gap + ' BPM apart is too far to beatmatch, so the AI echoes this one out and drops the next one in clean.' };
    if (F.de < -0.3) return { type: 'filter', beats: 16, label: 'Filter out', why: 'Taking the energy down: this one fades out under a filter while the next one comes in.' };
    if (F.de > 0.3) return { type: 'drop', beats: 8, label: 'Drop', why: 'Lifting the energy: the next song lands on the one.' };
    var kw = keyWhy(a, b, F), moved = F.kn !== F.kb || F.kan !== F.ka;
    if (!F.rel) return { type: 'swap', beats: 8, label: 'Quick swap', why: (kw ? kw + ', so the AI' : 'Their keys clash, so the AI') + ' keeps the overlap short and swaps the bass on the beat.' };
    var pct = Math.abs(a.bpm / b.bpm - 1) * 100;
    return { type: 'blend', beats: pct > 4 ? 16 : 32, label: 'Long blend', why: (moved || !kw ? '' : (pct < 0.5 ? 'Same tempo' : pct.toFixed(1) + '% tempo apart') + '. ') + (kw ? kw + ', so the keys fit' : 'The keys fit') + ': a long blend with a bass swap halfway.' };
  }
  /** Where the energy should be at each point of the night (t from 0 to 1). */
  function arc(t, vibe) {
    if (vibe === 'chill') return 0.22 + 0.25 * Math.sin(Math.PI * t);
    if (vibe === 'peak') return 0.7 + 0.22 * Math.min(1, t / 0.3);
    // a slow start (dinner, people arriving), then a big finish
    if (vibe === 'late') return t < 0.6 ? 0.18 + 0.22 * (t / 0.6) : 0.4 + 0.55 * ((t - 0.6) / 0.4);
    // waves: up, a breather, up again, and it ends on a high
    if (vibe === 'waves') return 0.5 - 0.34 * Math.cos(3 * Math.PI * t);
    // straight in at the top, then down to calm (the end of the night, an after-party)
    if (vibe === 'down') return 0.88 - 0.64 * t;
    // a steady climb from start to finish
    if (vibe === 'climb') return 0.2 + 0.72 * t;
    return t < 0.7 ? 0.32 + 0.58 * (t / 0.7) : 0.9 - 0.25 * ((t - 0.7) / 0.3);
  }
  /**
   * The shape of the night for a given set of songs: where each one sits from calmest (0) to busiest (1)
   * among the songs in the set. You bring the songs, so the shape is in their order:
   * party builds up to the busiest about three quarters in, then comes down a little (with four
   * songs or fewer there's no room to come down: it builds to the end);
   * chill opens on the calmest and winds down at the end, the busiest one in the middle;
   * peak opens and closes on the busiest, the calmer ones in the middle as a breather;
   * the others follow their arc, stretched from calmest to busiest.
   */
  var ARC_SPAN = {};
  function shapeAt(t, vibe, n) {
    if (vibe === 'chill') return 0.9 * Math.sin(Math.PI * t) + 0.25 * t;
    if (vibe === 'peak') return 1 - 0.85 * Math.sin(Math.PI * t);
    if (vibe === 'party' || !vibe) return n <= 4 ? t : t <= 0.75 ? t / 0.75 : 1 - 1.6 * (t - 0.75);
    var sp = ARC_SPAN[vibe];
    if (!sp) { sp = [Infinity, -Infinity]; for (var k = 0; k <= 100; k++) { var v = arc(k / 100, vibe); sp[0] = Math.min(sp[0], v); sp[1] = Math.max(sp[1], v); } ARC_SPAN[vibe] = sp; }
    return sp[1] > sp[0] ? (arc(t, vibe) - sp[0]) / (sp[1] - sp[0]) : 0.5;
  }
  var SHAPE_W = 30, SHUFFLE_J = 6; // how much the shape counts against smooth joins; how far a reshuffle may stray from the best order
  function setCost(o, vibe, rank, jit) {
    var c = 0, n = o.length;
    for (var i = 0; i < n; i++) { if (i) c += fit(o[i - 1], o[i]).cost + (jit ? jit(o[i - 1], o[i]) : 0); var d = rank[o[i].id] - shapeAt(n > 1 ? i / (n - 1) : 0.5, vibe, n); c += SHAPE_W * d * d; }
    return c;
  }
  /**
   * Best order: start from energy matched to the arc, then keep swapping and flipping while it helps.
   * opt.rand: start from a random order instead (a reshuffle lands on another good order);
   * opt.first: the first song stays first (it's playing).
   */
  function orderSet(list, vibe, opt) {
    opt = opt || {};
    var n = list.length, f0 = opt.first ? 1 : 0;
    if (n - f0 < 2) return list.slice();
    var byE = list.slice().sort(function (a, b) { return a.e - b.e; }), rank = {};
    byE.forEach(function (T, r) { rank[T.id] = n > 1 ? r / (n - 1) : 0.5; });
    if (n < 3 && !opt.rand && !f0) return shapeAt(0, vibe, n) > shapeAt(1, vibe, n) ? byE.reverse() : byE;
    var o, i;
    if (opt.rand || f0) {
      o = list.slice(f0);
      if (opt.rand) for (i = o.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)), t0 = o[i]; o[i] = o[j]; o[j] = t0; }
      else o.sort(function (a, b) { return a.e - b.e; });
      if (f0) o.unshift(list[0]);
    } else {
      var pos = []; for (i = 0; i < n; i++) pos.push(i);
      var at = pos.map(function (i) { return shapeAt(i / (n - 1), vibe, n); }), byArc = pos.slice().sort(function (a, b) { return at[a] - at[b]; });
      o = new Array(n); byArc.forEach(function (p, r) { o[p] = byE[r]; });
    }
    // a reshuffle: each pair of neighbours gets a small random extra cost, new on every press, so it
    // settles on another good order instead of the same best one
    var J = {}, jit = opt.rand ? function (a, b) { var k = a.id + '>' + b.id; if (!(k in J)) J[k] = SHUFFLE_J * Math.random(); return J[k]; } : null;
    var best = setCost(o, vibe, rank, jit), better = true, guard = 0;
    while (better && guard++ < 40) {
      better = false;
      for (var a = f0; a < n; a++) for (var b = a + 1; b < n; b++) {
        var t = o.slice(), x = t[a]; t[a] = t[b]; t[b] = x;
        var c = setCost(t, vibe, rank, jit); if (c < best - 1e-9) { o = t; best = c; better = true; }
        var r = o.slice(0, a).concat(o.slice(a, b + 1).reverse(), o.slice(b + 1)), cr = setCost(r, vibe, rank, jit);
        if (cr < best - 1e-9) { o = r; best = cr; better = true; }
      }
    }
    return o;
  }
  /**
   * The AI DJ's set. o.mine: your songs (all of them play, each once); o.lib: royalty-free songs it may
   * use as fillers; o.vibe: 'party' (warm up, peak, come down a little), 'chill' or 'peak';
   * o.len: seconds of each song to play (its best part) or 'full'; o.fillers: may add library songs where
   * two of yours don't fit, or open with a calmer one; o.keep: keep your order; o.count: songs in a set
   * made only from the library. Each song: { id, t, a, bpm, key, genre, d, f, peaks|energy, bar0, beat0 }.
   */
  function planSet(o) {
    var mine = (o.mine || []).filter(function (T) { return T && T.d > 20 && T.bpm > 0; }), lib = (o.lib || []).filter(function (T) { return T && T.d > 20 && T.bpm > 0 && !mine.some(function (m) { return m.id === T.id; }); });
    var vibe = o.vibe || 'party', len = o.len || 150, E = energies(mine.concat(lib));
    var mk = function (T, filler) { var e = E[T.id] || 0.5; return Object.assign({}, T, { e: e, mood: moodOf(e, T.key), mine: !filler && mine.indexOf(T) >= 0, filler: !!filler }); };
    var set;
    if (mine.length) {
      set = mine.map(function (T) { return mk(T, false); });
      if (!o.keep) set = orderSet(set, vibe, o.shuffle ? { rand: true } : null);
      if (o.fillers !== false && lib.length) {
        // a filler fits the night: never a peak-time track in a chill set, never a calm one in a peak set
        var suits = function (f) { return vibe === 'chill' ? f.e <= 0.6 : vibe === 'peak' ? f.e >= 0.45 : true; };
        var pool = lib.map(function (T) { return mk(T, true); }).filter(suits), used = {}, room = Math.max(1, Math.ceil(set.length / 3));
        var added = bridge(set, pool, used, room);
        // and where a join still can't be beatmatched, more fillers, never more than your songs
        added += bridge(set, pool, used, Math.max(room, mine.length) - added, true);
        // open calmer than your first song, the way a DJ warms a room up
        if (vibe !== 'peak' && vibe !== 'down' && set[0].e > 0.55 && added < room) {
          var op = null, oc = Infinity;
          pool.forEach(function (f) { if (used[f.id] || f.e > set[0].e - 0.15) return; var c = fit(f, set[0]).cost; if (c < oc) { oc = c; op = f; } });
          if (op && oc < 4) { used[op.id] = 1; set.unshift(op); }
        }
      }
    } else {
      // no songs of your own: a set from the library, picked along the arc
      var n = Math.min(o.count || 10, lib.length), all = lib.map(function (T) { return mk(T, true); }), took = {};
      set = [];
      for (var k = 0; k < n; k++) {
        var want = arc(n > 1 ? k / (n - 1) : 0.5, vibe), prev = set[set.length - 1], pick = null, pc = Infinity;
        all.forEach(function (T) { if (took[T.id]) return; var c = 6 * Math.abs(T.e - want) + (prev ? 0.5 * fit(prev, T).cost : 0) + (o.shuffle ? 1.5 * Math.random() : 0); if (c < pc) { pc = c; pick = T; } });
        took[pick.id] = 1; set.push(pick);
      }
      set = orderSet(set, vibe, o.shuffle ? { rand: true } : null);
      set.forEach(function (T) { T.filler = false; });
    }
    return itemsOf(set, len, vibe, null, o.style);
  }
  /**
   * The mixing style: 'smooth' lets the two songs ride together longer, 'punchy' keeps every change
   * short and lifts the energy with drops more often; anything else leaves the mix as picked.
   */
  function styled(m, F, style) {
    if (!m || !F.match) return m;
    if (style === 'smooth') {
      if (m.type === 'blend' || m.type === 'filter') m.beats = 32;
      if (m.type === 'drop' && F.rel) { m.type = 'blend'; m.beats = 16; m.label = 'Long blend'; m.why = 'Lifting the energy gently: a 16-beat blend, the bass swapped halfway.'; }
    } else if (style === 'punchy') {
      if (m.type === 'blend') { m.beats = 8; m.label = 'Quick blend'; m.why = 'A quick 8-beat blend on the beat, the bass swapped halfway.'; }
      if (m.type === 'filter') m.beats = 8;
      if (m.type === 'blend' && F.de > 0.12) { m.type = 'drop'; m.beats = 8; m.label = 'Drop'; m.why = 'Keeping it punchy: a short build, then the next song lands on the one.'; }
    }
    return m;
  }
  /** How the two move in a mix: pitch, the next song's speed change in %; ride, this song's (0: it stays). */
  function tempoOf(F, type) { var on = F.match && type !== 'echo'; return { pitch: on ? Math.round((F.rate - 1) * 1000) / 10 : 0, ride: on ? Math.round(F.ride * 1000) / 10 : 0 }; }
  /** The setlist from songs in order: the part of each one to play, and the mix into the next. */
  function itemsOf(set, len, vibe, lens, style) {
    var items = set.map(function (T, i) {
      var L = (lens && lens[i]) || len, h = highlight(T, L), next = set[i + 1], F = next ? fit(T, next) : null, cm = camelotOf(T.key);
      // a filler is a bridge: when the AI decides, at most about 2 minutes of it
      if (T.filler && L === 'auto' && h.out - h.in > 125) h = highlight(T, 120);
      return { id: T.id, t: T.t, a: T.a, bpm: T.bpm, key: T.key || '', cam: cm ? cm[0] + cm[1] : '', e: Math.round(T.e * 100) / 100, mood: T.mood, genre: T.genre || '',
        mine: !!T.mine, filler: !!T.filler, in: Math.round(h.in * 1000) / 1000, out: Math.round(h.out * 1000) / 1000, phSec: h.phSec, mix: next ? styled(Object.assign(mixFor(T, next, F), tempoOf(F)), F, style) : null };
    });
    return { items: items, total: totalOf(items), fillers: items.filter(function (x) { return x.filler; }).length, vibe: vibe, shape: shapeLine(items, vibe) };
  }
  /** What the set it built does, in a line, for the three shapes on screen ('' for the others). */
  function shapeLine(items, vibe) {
    var n = items.length; if (!n || ['party', 'chill', 'peak'].indexOf(vibe) < 0) return '';
    if (n === 1) return 'one song';
    var e = items.map(function (x) { return x.e; }), sorted = e.slice().sort(function (x, y) { return x - y; }), half = sorted[(n - 1) >> 1];
    var top = e.indexOf(sorted[n - 1]), low = e.indexOf(sorted[0]), first = items[0], last = items[n - 1], mid = function (i) { return i > 0 && i < n - 1; };
    if (vibe === 'chill') {
      if (!(e[0] <= half)) return 'keeps it as calm as these songs allow';
      return 'starts calm with ' + first.t + (e[n - 1] <= half ? ', winds down with ' + last.t : '') + (mid(top) ? ', and ' + items[top].t + ' is the high point in the middle' : '');
    }
    if (vibe === 'peak') {
      var big0 = e[0] >= half, big1 = e[n - 1] >= half;
      if (!big0 && !big1) return 'stays as high as these songs allow';
      return (big0 ? 'opens big with ' + first.t : 'builds quickly') + (big1 ? ', ends big with ' + last.t : '') + (mid(low) ? ', and takes a breather with ' + items[low].t + ' in the middle' : '');
    }
    return top === n - 1 ? 'builds up all the way to ' + last.t : 'builds up to ' + items[top].t + ', then comes down a little to finish on ' + last.t;
  }
  /** How long a setlist plays: each song's part, less the overlap with the next one. */
  function totalOf(items) {
    var t = 0;
    items.forEach(function (it) { t += it.out - it.in - (it.mix ? it.mix.beats * 60 / it.bpm : 0); });
    return Math.round(t);
  }
  var MIX_LABEL = { blend: 'Long blend', swap: 'Quick swap', filter: 'Filter out', drop: 'Drop', echo: 'Echo out' };
  var MIX_WHY = {
    blend: 'Both play in time, and the bass swaps halfway.',
    swap: 'A short overlap, with the bass swapped on the beat.',
    filter: 'This one fades out under a filter while the next one comes in.',
    drop: 'A rising build, then the next song lands on the one.',
    echo: 'This one echoes out and the next one drops in clean.'
  };
  var MIX_BEATS = { blend: [8, 16, 32], swap: [4, 8], filter: [8, 16, 32], drop: [4, 8, 16], echo: [4, 8, 16] };
  /**
   * The mix from a into b of a given type (picked by you or by your AI). A beatmatched mix needs
   * the tempos within 8% of each other: past that it becomes an echo out (forced: true).
   */
  function mixAs(a, b, type, beats, why) {
    var F = fit(a, b);
    if (!MIX_LABEL[type]) return mixOf(a, b);
    if (type !== 'echo' && !F.match) return Object.assign(mixFor(a, b, F), { pitch: 0, ride: 0, forced: true });
    var ok = MIX_BEATS[type], bt = ok.indexOf(beats) >= 0 ? beats : (type === 'blend' ? 16 : type === 'filter' ? 16 : 8);
    return Object.assign({ type: type, beats: bt, label: MIX_LABEL[type], why: why || MIX_WHY[type] }, tempoOf(F, type));
  }
  /**
   * Tidy an order from outside: where two neighbours can't be beatmatched, move a song a place or two
   * if that makes the joins clearly smoother. Small moves only (at most a third of the songs), so the
   * shape of the night stays as planned. Returns { set, moved }.
   */
  function polish(set, maxMoves) {
    var o = set.slice(), n = o.length, moved = 0, lim = maxMoves == null ? Math.ceil(n / 3) : maxMoves;
    var cost = function (l) { var c = 0; for (var i = 1; i < l.length; i++) c += fit(l[i - 1], l[i]).cost; return c; };
    var cur = cost(o);
    while (moved < lim) {
      var best = null, bc = cur - 2.5;
      for (var i = 0; i < n; i++) for (var d = -2; d <= 2; d++) {
        var j = i + d; if (!d || j < 0 || j >= n) continue;
        var t = o.slice(), x = t.splice(i, 1)[0]; t.splice(j, 0, x);
        var c = cost(t); if (c < bc) { bc = c; best = t; }
      }
      if (!best) break;
      o = best; cur = bc; moved++;
    }
    return { set: o, moved: moved };
  }
  /**
   * Your AI's sections (warm-up, build, peak...) kept in its order; inside each one the device picks
   * the order that joins best by tempo and key, starting from the last song of the section before.
   * Songs the AI left out go in where they join best. Returns { set, moved } (songs not where it put them).
   */
  function sectionSort(set, secs, missing) {
    var joins = function (prev, l) { var c = 0, a = prev; l.forEach(function (x) { if (a) c += fit(a, x).cost; a = x; }); return c; };
    var runs = [];
    set.forEach(function (T, i) { var k = secs[i] || ''; if (!runs.length || runs[runs.length - 1].k !== k) runs.push({ k: k, l: [] }); runs[runs.length - 1].l.push(T); });
    // the songs it forgot: each into the section and place where it joins best
    (missing || []).forEach(function (T) {
      var best = null, bc = Infinity;
      runs.forEach(function (r, ri) { for (var j = 0; j <= r.l.length; j++) { var l = r.l.slice(); l.splice(j, 0, T); var prev = ri ? runs[ri - 1].l[runs[ri - 1].l.length - 1] : null, c = joins(prev, l) - joins(prev, r.l); if (c < bc) { bc = c; best = { r: r, j: j }; } } });
      if (best) best.r.l.splice(best.j, 0, T); else runs.push({ k: '', l: [T] });
    });
    var out = [], prev = null;
    var perms = function (l) { if (l.length <= 1) return [l]; var r = []; l.forEach(function (x, i) { perms(l.slice(0, i).concat(l.slice(i + 1))).forEach(function (q) { r.push([x].concat(q)); }); }); return r; };
    runs.forEach(function (r) {
      var l = r.l, best = l, bc = joins(prev, l);
      if (l.length <= 6) perms(l).forEach(function (q) { var c = joins(prev, q); if (c < bc - 1e-9) { bc = c; best = q; } });
      else {
        var better = true, g = 0;
        while (better && g++ < 30) { better = false; for (var a = 0; a < best.length; a++) for (var b = a + 1; b < best.length; b++) { var t = best.slice(), x = t[a]; t[a] = t[b]; t[b] = x; var c = joins(prev, t); if (c < bc - 1e-9) { bc = c; best = t; better = true; } } }
      }
      out = out.concat(best); prev = best[best.length - 1];
    });
    var moved = 0, orig = set.map(function (T) { return T.id; }); out.forEach(function (T, i) { if (orig[i] !== T.id) moved++; });
    return { set: out, moved: moved };
  }
  /** For each song, the ones it beatmatches into well (close tempo, keys that fit), smoothest first. */
  function smoothNext(list, k) {
    var out = {};
    list.forEach(function (a) {
      out[a.id] = list.filter(function (b) { return b !== a; }).map(function (b) { return { id: b.id, F: fit(a, b) }; })
        .filter(function (x) { return x.F.match && x.F.rel; }).sort(function (x, y) { return x.F.cost - y.F.cost; }).slice(0, k || 4).map(function (x) { return x.id; });
    });
    return out;
  }
  /**
   * A set in an order given from outside (your AI's plan). o.order: [{ id, mix, beats, why, genre }],
   * the mix being the one into the next song; o.mine / o.lib as for planSet, which songs count as yours.
   */
  /**
   * Fillers from `pool` where two songs in `set` don't fit. A join that can't be beatmatched gets the
   * shortest chain of fillers (up to 4) that steps the tempo over, every step beatmatched; a rough join
   * that can be (a key clash, a jump in energy) gets one filler that fits both sides. The joins that
   * can't be beatmatched go first, then the roughest. At most `room` fillers; with `hardOnly`, only
   * joins that can't be beatmatched. Changes `set`, marks the fillers it took in `used`, returns how many.
   */
  function bridge(set, pool, used, room, hardOnly) {
    var free = function () { return pool.filter(function (f) { return !used[f.id]; }); };
    var one = function (a, b) {
      var best = null, bc = Infinity, top = Infinity;
      free().forEach(function (f) { var x = fit(a, f), y = fit(f, b); if (!x.match || !y.match) return; var c = Math.max(x.cost, y.cost) + 0.1 * (x.cost + y.cost); if (c < bc) { bc = c; best = f; top = Math.max(x.cost, y.cost); } });
      return best ? { fs: [best], top: top } : null;
    };
    // the fewest fillers from a to b with every step beatmatched, then the smoothest hardest step
    var chain = function (a, b, max) {
      var P = free(), lvl = [{ at: a, path: [], top: 0 }];
      for (var k = 1; k <= max; k++) {
        var done = null, next = [], seen = {};
        lvl.forEach(function (n) {
          P.forEach(function (f) {
            if (n.path.indexOf(f) >= 0) return;
            var x = fit(n.at, f); if (!x.match) return;
            var t = Math.max(n.top, x.cost), y = fit(f, b);
            if (y.match) { var tt = Math.max(t, y.cost); if (!done || tt < done.top) done = { fs: n.path.concat([f]), top: tt }; }
            if (!seen[f.id] || seen[f.id].top > t) { seen[f.id] = { at: f, path: n.path.concat([f]), top: t }; }
          });
        });
        if (done) return done;
        for (var id in seen) next.push(seen[id]);
        if (!next.length) return null;
        lvl = next;
      }
      return null;
    };
    var gaps = [], add = [], took = 0;
    for (var i = 0; i + 1 < set.length; i++) { var F0 = fit(set[i], set[i + 1]); if (!F0.match || (!hardOnly && F0.cost > 4)) gaps.push({ i: i, c: F0.cost, m: F0.match }); }
    gaps.sort(function (x, y) { return (x.m ? 1 : 0) - (y.m ? 1 : 0) || y.c - x.c; });
    gaps.forEach(function (g) {
      var left = room - took; if (left <= 0) return;
      var a = set[g.i], b = set[g.i + 1], p = g.m ? one(a, b) : chain(a, b, Math.min(4, left));
      if (p && (!g.m || p.top + 1 < g.c)) { p.fs.forEach(function (f) { used[f.id] = 1; }); took += p.fs.length; add.push({ after: g.i, fs: p.fs }); }
    });
    add.sort(function (x, y) { return y.after - x.after; }).forEach(function (x) { Array.prototype.splice.apply(set, [x.after + 1, 0].concat(x.fs)); });
    return took;
  }
  /**
   * The AI's sections are kept unless a join between them can't be beatmatched: then a song may move to
   * the section next door, where that makes the joins work. A song out of its section's order costs `w`, 4
   * by default (a join that can't be beatmatched costs more than 16). Songs without a section can go anywhere.
   * Returns { set, crossed: how many songs ended up outside their section }.
   */
  function sectionFix(set, secs, w) {
    w = w || 4;
    var rank = {}, r = 0, R = {};
    secs.forEach(function (x) { if (x && !(x in rank)) rank[x] = r++; });
    set.forEach(function (T, i) { R[T.id] = secs[i] ? rank[secs[i]] : -1; });
    var cost = function (l) {
      var c = 0, i, j;
      for (i = 1; i < l.length; i++) c += fit(l[i - 1], l[i]).cost;
      for (i = 0; i < l.length; i++) { if (R[l[i].id] < 0) continue; for (j = i + 1; j < l.length; j++) if (R[l[j].id] >= 0 && R[l[i].id] > R[l[j].id]) c += w; }
      return c;
    };
    var o = set.slice(), n = o.length, best = cost(o), better = true, guard = 0;
    while (better && guard++ < 30) {
      better = false;
      for (var a = 0; a < n; a++) for (var b = a + 1; b < n; b++) {
        var t = o.slice(), x = t[a]; t[a] = t[b]; t[b] = x;
        var c = cost(t); if (c < best - 1e-9) { o = t; best = c; better = true; continue; }
        var m = o.slice(); m.splice(b, 0, m.splice(a, 1)[0]); c = cost(m); if (c < best - 1e-9) { o = m; best = c; better = true; continue; }
        m = o.slice(); m.splice(a, 0, m.splice(b, 1)[0]); c = cost(m); if (c < best - 1e-9) { o = m; best = c; better = true; }
      }
    }
    var crossed = 0, hi = -1;
    o.forEach(function (T) { var k = R[T.id]; if (k < 0) return; if (k < hi) crossed++; else hi = k; });
    return { set: o, crossed: crossed };
  }
  function planFrom(o) {
    var mine = (o.mine || []).filter(function (T) { return T && T.d > 20 && T.bpm > 0; }), lib = (o.lib || []).filter(function (T) { return T && T.d > 20 && T.bpm > 0 && !mine.some(function (m) { return m.id === T.id; }); });
    var E = energies(mine.concat(lib)), by = {};
    mine.forEach(function (T) { by[T.id] = { T: T, mine: true }; }); lib.forEach(function (T) { by[T.id] = { T: T, mine: false }; });
    var order = (o.order || []).filter(function (x) { return x && by[x.id]; }), info = {}, aiNext = {};
    var mk = function (x) { var b = by[x.id], e = E[x.id] || 0.5; return Object.assign({}, b.T, { e: e, mood: moodOf(e, b.T.key), mine: b.mine, filler: !b.mine && mine.length > 0 }); };
    var placed = order.filter(function (x) { return !x.missing; }), lost = order.filter(function (x) { return x.missing; });
    placed.forEach(function (x, i) { info[x.id] = x; aiNext[x.id] = placed[i + 1] ? placed[i + 1].id : null; });
    lost.forEach(function (x) { info[x.id] = x; });
    var set = placed.map(mk), moved = 0;
    var crossed = 0;
    if (o.polish && !o.keep) {
      var pz = sectionSort(set, placed.map(function (x) { return x.section || ''; }), lost.map(mk)); set = pz.set; moved = pz.moved;
      var sx = sectionFix(set, set.map(function (T) { return (info[T.id] || {}).section || ''; }), o.sectionWeight); set = sx.set; crossed = sx.crossed;
    }
    else set = set.concat(lost.map(mk));
    // the AI's fillers count against the room; a join it left that can't be beatmatched gets one from the device
    var bridged = 0;
    if (o.fillers && mine.length && lib.length) {
      var used = {}; set.forEach(function (T) { used[T.id] = 1; });
      var room = Math.max(1, Math.ceil(mine.length / 3)) - set.filter(function (T) { return T.filler; }).length;
      var pool = lib.filter(function (T) { return !used[T.id]; }).map(function (T) { return mk({ id: T.id }); }), had = set.length - placed.length - lost.length;
      if (room > 0) bridged = bridge(set, pool, used, room);
      bridged += bridge(set, pool, used, Math.max(1, mine.length) - had - bridged, true);
      set.forEach(function (T) { if (!info[T.id]) info[T.id] = { id: T.id, bridge: true }; });
    }
    var LEN = { short: 95, best: 150, long: 210, full: 'full', auto: 'auto' };
    var P = itemsOf(set, o.len || 'auto', o.vibe || 'party', set.map(function (T) { return LEN[info[T.id].play] || null; }), o.style);
    P.items.forEach(function (it, i) {
      var x = info[it.id], nx = P.items[i + 1];
      if (x.genre) it.aiGenre = String(x.genre).slice(0, 40);
      if (LEN[x.play]) it.play = x.play;
      // the AI's mix, where the song after this one is still the one it planned
      // (an echo out only where the two can't be beatmatched: where they can, the device mixes them in time)
      if (nx && x.mix && aiNext[it.id] === nx.id && !(x.mix === 'echo' && fit(it, nx).match)) { it.mix = mixAs(it, nx, x.mix, x.beats, x.why ? String(x.why).slice(0, 200) : ''); it.mixBy = it.mix.forced ? 'auto' : 'ai'; }
    });
    P.total = totalOf(P.items); P.moved = moved; P.crossed = crossed; P.bridged = bridged;
    return P;
  }

  /** The mix from set item a into b (for a song added to a running set). */
  function mixOf(a, b) { var F = fit(a, b); return Object.assign(mixFor(a, b, F), tempoOf(F)); }

  var VIBES = ['party', 'late', 'waves', 'peak', 'climb', 'chill', 'down'];
  var API = { sectionFix: sectionFix, sectionSort: sectionSort, polish: polish, smoothNext: smoothNext, VIBES: VIBES, arc: arc, analyse: analyse, planSet: planSet, planFrom: planFrom, mixOf: mixOf, mixAs: mixAs, orderSet: orderSet, totalOf: totalOf, MIX_LABEL: MIX_LABEL, MIX_BEATS: MIX_BEATS, moodOf: moodOf, highlight: highlight, energies: energies, camelotOf: camelotOf, fit: fit, analyseBuffer: analyseBuffer, guessFeel: guessFeel, family: family, decode: decode, pack: pack, unpack: unpack, Voice: Voice, NOTES: NOTES, _tempo: tempo, _onsets: onsets, _key: key, _toMono: toMono };
  if (typeof module === 'object' && module && module.exports) module.exports = API;
  root.JBDJ = API;
})(typeof window !== 'undefined' ? window : globalThis);
