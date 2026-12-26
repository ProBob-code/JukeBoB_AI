// Builds JAM's recorded instruments in frontend/samples/ from free, open sample libraries.
//
//   node tools/build-samples.mjs <cache folder> [path to ffmpeg]
//
// Every source is CC0, CC BY or MIT, so the files can be served with the app (frontend/samples/index.json
// lists the credits, and the About page shows them). The originals are downloaded once into the cache
// folder. For each note or drum hit:
//   1. the microphones of a drum hit are mixed the way an engineer would (close mic, overheads, room)
//   2. it is cut where the sound starts, kept as long as JAM needs it and faded out at the end
//   3. held tones (organ, strings, choir) get a seamless loop, so they can hold for as long as a chord
//   4. its pitch is measured, so a sample a few cents off is played back in tune
//   5. AAC in .m4a (it plays on every phone and browser, iPhone included): mono for notes, stereo for drums
// A note JAM has no recording for is played from the nearest recorded one, a little faster or slower.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [CACHE, ffmpeg = 'ffmpeg'] = process.argv.slice(2);
if (!CACHE) { console.error('usage: node tools/build-samples.mjs <cache folder> [ffmpeg]'); process.exit(1); }
fs.mkdirSync(CACHE, { recursive: true });
const OUT = path.join(ROOT, 'frontend/samples');
const SR = 44100;
const ff = (args, opts) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', ...args], { maxBuffer: 1 << 30, ...opts });

// ---- where the sounds come from
const VCSL = 'https://raw.githubusercontent.com/sgossner/VCSL/master/';
const SFZ = (repo) => `https://raw.githubusercontent.com/sfzinstruments/${repo}/HEAD/`;
const FLUID = 'https://gleitz.github.io/midi-js-soundfonts/FluidR3_GM/';
const CREDITS = [
  { what: 'Grand piano, hand claps', name: 'Versilian Community Sample Library (Steinway B, claps)', by: 'Versilian Studios', license: 'CC0 1.0', url: 'https://github.com/sgossner/VCSL' },
  { what: 'Studio and dusty drum kits, shaker', name: 'Virtuosity Drums', by: 'Versilian Studios and Karoryfer Samples', license: 'CC0 1.0', url: 'https://github.com/sfzinstruments/virtuosity_drums' },
  { what: 'Rhodes', name: 'jRhodes3d', by: 'Jeff Learman', license: 'CC BY 4.0', url: 'https://github.com/sfzinstruments/jlearman.jRhodes3d' },
  { what: 'Finger bass', name: 'Black And Blue Basses', by: 'Karoryfer Samples', license: 'CC0 1.0', url: 'https://github.com/sfzinstruments/karoryfer.black-and-blue-basses' },
  { what: 'Clean and crunch guitar', name: 'Black And Green Guitars', by: 'Karoryfer Samples (recorded by Brian Wood)', license: 'CC0 1.0', url: 'https://github.com/sfzinstruments/karoryfer.black-and-green-guitars' },
  { what: 'Upright bass', name: 'Double bass (pizzicato)', by: 'D. Smolken', license: 'CC0 1.0', url: 'https://github.com/sfzinstruments/dsmolken.double-bass' },
  { what: 'Slap bass, clavinet, organ, strings, choir', name: 'Fluid R3 GM, rendered by MIDI.js Soundfonts', by: 'Frank Wen (Fluid R3, MIT); Benjamin Gleitzman (renders, CC BY 3.0)', license: 'MIT / CC BY 3.0', url: 'https://github.com/gleitz/midi-js-soundfonts' },
];

// ---- note names, as each library writes them
const SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const sci = (m, names) => names[m % 12] + (Math.floor(m / 12) - 1);
const karo = (m) => FLAT[m % 12].toLowerCase() + Math.floor(m / 12); // Karoryfer counts octaves one higher: their e3 is a guitar's low E
const range = (a, b, step) => { const o = []; for (let m = a; m <= b; m += step) o.push(m); return o; };
const enc = (p) => p.split('/').map(encodeURIComponent).join('/');

// ---- the tonal instruments: which notes, which recordings for soft and hard playing
const TONAL = [
  { id: 'piano', notes: range(40, 82, 2), len: 3.4, fade: 0.8, layers: ['vl2', 'vl4'],
    src: (m, l) => VCSL + enc(`Chordophones/Zithers/Grand Piano, Steinway B/NoSus/JHPiano_NoSus_Close_${sci(m, SHARP)}_${l}_rr1.wav`) },
  { id: 'epiano', notes: [40, 45, 50, 55, 59, 62, 65, 71, 76, 81], len: 3.4, fade: 0.8, layers: ['2', '4'],
    src: (m, l) => SFZ('jlearman.jRhodes3d') + `jRhodes3d-mono/A_${String(m).padStart(3, '0')}__${sci(m, SHARP).replace('#', 's')}_${l}.flac` },
  { id: 'guitar', notes: range(40, 82, 3), len: 2.8, fade: 0.7, layers: ['mf', 'f'],
    src: (m, l) => SFZ('karoryfer.black-and-green-guitars') + `Samples/green/ord/twang_${karo(m)}_${l}_rr1.wav` },
  { id: 'electric', notes: range(28, 61, 3), len: 2.4, fade: 0.6, layers: ['mf', 'f'],
    src: (m, l) => SFZ('karoryfer.black-and-blue-basses') + `Samples/darkblack/reg/darkblack_${karo(m)}_${l}_rr1.wav` },
  { id: 'upright', notes: [24, 27, 31, 34, 38, 41, 45, 48, 52, 55, 57], len: 2.2, fade: 0.7, layers: ['m', 'f'],
    src: (m, l) => SFZ('dsmolken.double-bass') + `pizz/pizz_${sci(m, FLAT).toLowerCase()}_${l}a.wav` },
  { id: 'slap', notes: range(28, 61, 3), len: 1.8, fade: 0.5, layers: ['gm'], src: (m) => FLUID + `slap_bass_1-mp3/${sci(m, FLAT)}.mp3` },
  { id: 'clav', notes: range(40, 82, 3), len: 1.8, fade: 0.5, layers: ['gm'], src: (m) => FLUID + `clavinet-mp3/${sci(m, FLAT)}.mp3` },
  { id: 'organ', tuned: true, notes: range(40, 82, 3), loop: true, layers: ['gm'], src: (m) => FLUID + `drawbar_organ-mp3/${sci(m, FLAT)}.mp3` },
  { id: 'strings', tuned: true, notes: range(51, 81, 3), loop: true, layers: ['gm'], src: (m) => FLUID + `string_ensemble_1-mp3/${sci(m, FLAT)}.mp3` },
  { id: 'choir', tuned: true, notes: range(51, 81, 3), loop: true, layers: ['gm'], src: (m) => FLUID + `choir_aahs-mp3/${sci(m, FLAT)}.mp3` },
];

// ---- the kits: each hit is a list of microphones and how loud each goes into the mix
const VD = SFZ('virtuosity_drums') + 'Samples/';
const mics = (piece, file, set) => set.map(([mic, gain]) => ({ url: `${VD}${mic}/${piece}/${mic}_${file}.flac`, gain }));
const KICK = [['kickmic', 1], ['oh', 0.45], ['room', 0.4]], SNARE = [['snaremic', 0.9], ['oh', 0.55], ['room', 0.4]], CYM = [['oh', 0.9], ['room', 0.35]];
const takes = (piece, base, set, vls, rrs) => vls.map((v) => rrs.map((r) => mics(piece, `${base}_vl${v}` + (r ? `_rr${r}` : ''), set)));
const CLAP = [1, 2, 3].map((r) => [{ url: VCSL + enc(`Idiophones/Struck Idiophones/Claps/Clap_rr${r}.wav`), gain: 1 }]);
const SHAKE = [1, 2, 3].map((r) => [{ url: `${VD}perc/mid/shaker/LShaker_Shake1D_rr${r}_Mid.wav`, gain: 1 }]);
// snare and cross-stick hits were recorded as many single strokes: pick soft, medium and hard ones by how loud they are
const KITS = [
  { id: 'acoustic', voices: {
    k: { len: 0.9, layers: takes('kick', 'kick_snoff', KICK, [1, 3, 4], [1, 2]) },
    s: { len: 0.8, pick: { piece: 'snare', base: 'snare_center', n: 36, set: SNARE, at: [[0.2, 0.26], [0.55, 0.61], [0.9, 0.96]] } },
    r: { len: 0.4, pick: { piece: 'snare', base: 'snare_crossstick', n: 16, set: SNARE, at: [[0.3, 0.4], [0.8, 0.9]] } },
    h: { len: 0.35, layers: takes('hh', 'hh_closed', CYM, [1, 3, 4], [1, 2]) },
    o: { len: 1.5, layers: takes('hh', 'hh_open', CYM, [2, 4], [1, 2]) },
    y: { len: 2.4, layers: takes('ride', 'ride_ride', CYM, [1, 3], [1, 2]) },
    c: { len: 0.6, layers: [CLAP] },
    z: { len: 0.4, layers: [SHAKE] },
  } },
  // the same drummer through the session's lo-fi microphone: rounder, duller, a little crushed
  { id: 'dusty', voices: {
    k: { len: 0.9, layers: takes('kick', 'kick_snoff', [['lofi', 1], ['kickmic', 0.3]], [1, 3, 4], [1, 2]) },
    s: { len: 0.8, pick: { piece: 'snare', base: 'snare_center', n: 36, set: [['lofi', 1], ['snaremic', 0.25]], at: [[0.2, 0.26], [0.55, 0.61], [0.9, 0.96]] } },
    r: { len: 0.4, pick: { piece: 'snare', base: 'snare_crossstick', n: 16, set: [['lofi', 1]], at: [[0.3, 0.4], [0.8, 0.9]] } },
    h: { len: 0.35, layers: takes('hh', 'hh_closed', [['lofi', 1]], [1, 3, 4], [1, 2]) },
    o: { len: 1.5, layers: takes('hh', 'hh_open', [['lofi', 1]], [2, 4], [1, 2]) },
    y: { len: 2.4, layers: takes('ride', 'ride_ride', [['lofi', 1]], [1, 3], [1, 2]) },
    c: { len: 0.6, layers: [CLAP], lp: 6000 },
    z: { len: 0.4, layers: [SHAKE], lp: 6000 },
  } },
];

// ---- download, decode
async function fetchTo(url) {
  const file = path.join(CACHE, url.replace(/^https:\/\//, '').replace(/[^\w.-]+/g, '_'));
  if (fs.existsSync(file) && fs.statSync(file).size > 0) return file;
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(url);
      if (r.status === 404) throw Object.assign(new Error('404 ' + url), { missing: true });
      if (!r.ok) throw new Error(r.status + ' ' + url);
      fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
      return file;
    } catch (e) { if (e.missing || i === 3) throw e; await new Promise((res) => setTimeout(res, 1500)); }
  }
}
function decode(file, ch, lp) {
  const af = lp ? ['-af', `lowpass=f=${lp}`] : [];
  const b = ff(['-i', file, ...af, '-f', 'f32le', '-ac', String(ch), '-ar', String(SR), 'pipe:1']);
  return new Float32Array(b.buffer, b.byteOffset, b.length / 4).slice();
}
async function mix(parts, ch, lp) {
  let out = null;
  for (const p of parts) {
    const x = decode(await fetchTo(p.url), ch, lp);
    if (!out || x.length > out.length) { const o = new Float32Array(x.length); if (out) o.set(out); out = o; }
    for (let i = 0; i < x.length; i++) out[i] += x[i] * p.gain;
  }
  return out;
}

// ---- shaping
const peakOf = (x) => { let p = 0; for (let i = 0; i < x.length; i++) p = Math.max(p, Math.abs(x[i])); return p; };
/** Cut where the sound starts (2 ms before), keep `len` seconds, fade the end, peak at -1 dB. */
function shape(x, ch, { len, fade, thr = 0.02 }) {
  const pk = peakOf(x), frames = x.length / ch;
  let on = 0;
  while (on < frames && Math.max(...Array.from({ length: ch }, (_, c) => Math.abs(x[on * ch + c]))) < pk * thr) on++;
  const st = Math.max(0, on - Math.round(0.002 * SR)), n = Math.min(frames - st, Math.round(len * SR)), y = x.slice(st * ch, (st + n) * ch);
  const F = Math.min(n, Math.round(fade * SR)), I = Math.round(0.0005 * SR);
  for (let i = 0; i < n; i++) {
    let g = 1;
    if (i < I) g = i / I;
    if (i >= n - F) { const u = (n - i) / F; g *= Math.sin(u * Math.PI / 2) ** 2; }
    for (let c = 0; c < ch; c++) y[i * ch + c] *= g;
  }
  const k = 0.89 / (peakOf(y) || 1);
  for (let i = 0; i < y.length; i++) y[i] *= k;
  return y;
}
/** A held note: find where it is steady, then fold the end of that stretch into its start so it loops without a seam. */
function loopify(x) {
  const B = 4096, rms = []; // ~93 ms: long enough that an organ's rotating-speaker wobble doesn't read as the note ending
  for (let i = 0; i + B <= x.length; i += B) { let s = 0; for (let j = i; j < i + B; j++) s += x[j] * x[j]; rms.push(Math.sqrt(s / B)); }
  const from = Math.round(0.35 * SR / B), plateau = rms.slice(from, Math.round(1.6 * SR / B)).sort((a, b) => a - b), mid = plateau[plateau.length >> 1];
  // a section of strings or a choir swells and dips: judge each window with its neighbours
  const sm = rms.map((v, i) => [rms[i - 1] ?? v, v, rms[i + 1] ?? v].sort((p, q) => p - q)[1]);
  let end = from; while (end + 1 < sm.length && sm[end + 1] > mid * 0.5) end++;
  const a = Math.round(0.5 * SR), b = Math.min(end * B, x.length - Math.round(0.05 * SR)), X = Math.round(0.15 * SR);
  if (b - a < 0.6 * SR) throw new Error('no steady stretch to loop');
  const y = x.slice(0, b);
  for (let i = 0; i < X; i++) { const w = i / X; y[b - X + i] = y[b - X + i] * Math.cos(w * Math.PI / 2) + x[a - X + i] * Math.sin(w * Math.PI / 2); }
  const k = 0.89 / (peakOf(y) || 1);
  for (let i = 0; i < y.length; i++) y[i] *= k;
  return { y, loop: [+(a / SR).toFixed(4), +(b / SR).toFixed(4)] };
}
/** The note's pitch, from a steady stretch after the attack (YIN), in MIDI numbers. */
function pitchOf(x, want) {
  // only near the note it's labelled as (a bass's third harmonic can be louder than its fundamental)
  const f0 = 440 * 2 ** ((want - 69) / 12), lo = Math.floor(SR / (f0 * 1.33)), hi = Math.ceil(SR / (f0 / 1.33));
  const W = Math.max(2048, hi * 3), at = Math.round(0.15 * SR);
  if (at + W + hi >= x.length) return null;
  const d = new Float64Array(hi + 2);
  for (let tau = 1; tau <= hi + 1; tau++) { let s = 0; for (let i = at; i < at + W; i++) { const e = x[i] - x[i + tau]; s += e * e; } d[tau] = s; }
  let run = 0; const cm = new Float64Array(hi + 2); cm[0] = 1;
  for (let tau = 1; tau <= hi + 1; tau++) { run += d[tau]; cm[tau] = d[tau] * tau / (run || 1); }
  let best = -1, m = Infinity;
  for (let tau = lo; tau <= hi; tau++) if (cm[tau] < m) { m = cm[tau]; best = tau; }
  const a = cm[best - 1], b = cm[best], c = cm[best + 1], den = a - 2 * b + c, frac = den ? 0.5 * (a - c) / den : 0;
  const f = SR / (best + frac);
  return 69 + 12 * Math.log2(f / 440);
}
function encode(y, ch, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  ff(['-y', '-f', 'f32le', '-ar', String(SR), '-ac', String(ch), '-i', 'pipe:0', '-c:a', 'aac', '-b:a', ch === 1 ? '80k' : '128k', '-movflags', '+faststart', file],
    { input: Buffer.from(y.buffer, y.byteOffset, y.byteLength) });
}

// ---- build
const index = { v: 1, credits: CREDITS, tonal: {}, kits: {} };
const only = process.env.ONLY ? process.env.ONLY.split(',') : null;
const prev = fs.existsSync(path.join(OUT, 'index.json')) ? JSON.parse(fs.readFileSync(path.join(OUT, 'index.json'), 'utf8')) : null;
for (const T of TONAL) {
  if (only && !only.includes(T.id)) { if (prev && prev.tonal[T.id]) index.tonal[T.id] = prev.tonal[T.id]; continue; }
  const notes = [];
  for (const m of T.notes) {
    const files = [];
    let cents = 0, measured = null;
    for (let li = 0; li < T.layers.length; li++) {
      const x = decode(await fetchTo(T.src(m, T.layers[li])), 1);
      // stacked tones (an organ's drawbars, a string section, a choir) can't be read as one pitch; their soundfont tunes them
      if (li === 0 && !T.tuned) {
        measured = pitchOf(x.slice(Math.max(0, x.findIndex((v) => Math.abs(v) > 0.02 * peakOf(x)))), m);
        if (measured == null || Math.abs(measured - m) > 0.6) throw new Error(`${T.id} ${m}: heard ${measured && measured.toFixed(2)} instead`);
        cents = Math.round((measured - m) * 100);
      }
      const rel = `${T.id}/${m}-${li}.m4a`;
      if (T.loop) { const sh = shape(x, 1, { len: 3.2, fade: 0, thr: 0.02 }), L = loopify(sh); encode(L.y, 1, path.join(OUT, rel)); files.push({ f: rel, loop: L.loop }); }
      else { encode(shape(x, 1, T), 1, path.join(OUT, rel)); files.push({ f: rel }); }
    }
    notes.push({ m, cents, files });
    process.stdout.write(`${T.id} ${m} (${cents >= 0 ? '+' : ''}${cents} c)  `);
  }
  index.tonal[T.id] = { layers: T.layers.length, notes };
  console.log();
}
for (const K of KITS) {
  if (only && !only.includes('kit-' + K.id)) { if (prev && prev.kits[K.id]) index.kits[K.id] = prev.kits[K.id]; continue; }
  const voices = {};
  for (const [v, V] of Object.entries(K.voices)) {
    let layers = V.layers;
    if (V.pick) {
      // listen to every stroke on the first microphone, then take the ones at the wanted loudness
      const P = V.pick, all = [];
      for (let i = 1; i <= P.n; i++) { const file = mics(P.piece, `${P.base}_vl${i}`, P.set.slice(0, 1))[0]; all.push({ i, pk: peakOf(decode(await fetchTo(file.url), 1)) }); }
      all.sort((a, b) => a.pk - b.pk);
      layers = P.at.map((qs) => qs.map((q) => mics(P.piece, `${P.base}_vl${all[Math.min(all.length - 1, Math.floor(q * all.length))].i}`, P.set)));
    }
    voices[v] = [];
    for (let li = 0; li < layers.length; li++) {
      const row = [];
      for (let ri = 0; ri < layers[li].length; ri++) {
        const y = shape(await mix(layers[li][ri], 2, V.lp), 2, { len: V.len, fade: V.len * 0.35, thr: 0.05 }), rel = `kit-${K.id}/${v}-${li}-${ri}.m4a`;
        encode(y, 2, path.join(OUT, rel)); row.push(rel);
      }
      voices[v].push(row);
    }
    process.stdout.write(`kit-${K.id} ${v}  `);
  }
  index.kits[K.id] = { voices };
  console.log();
}
fs.writeFileSync(path.join(OUT, 'index.json'), JSON.stringify(index, null, 1) + '\n');
let bytes = 0; const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else bytes += fs.statSync(p).size; });
walk(OUT);
console.log(`frontend/samples: ${(bytes / 1e6).toFixed(1)} MB`);
