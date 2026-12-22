// Builds the AI DJ library in frontend/music/ from tools/music-sources.json.
//
//   node tools/build-music.mjs <folder of originals> [path to ffmpeg]
//
// The folder holds each original from Wikimedia Commons named by its number: 01.ogg, 02.oga ...
// (download them from the `file` links in music-sources.json). For each track:
//   1. loudness evened out to -14 LUFS, so the decks mix without jumps in level
//   2. AAC at 96 kbps, stereo, 44.1 kHz, in .m4a: a 3-minute track is about 2 MB and it
//      plays on every phone and browser, iPhone included
//   3. tempo, beat grid, key, waveform and sound colour read from the encoded file (frontend/dj-engine.js);
//      the sound colour lets the AI DJ guess the feel of songs people add
// and frontend/music/library.json lists them all with their credits and licences.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DJ = createRequire(import.meta.url)(path.join(ROOT, 'frontend/dj-engine.js'));
const [src, ffmpeg = 'ffmpeg'] = process.argv.slice(2);
if (!src) { console.error('usage: node tools/build-music.mjs <folder of originals> [ffmpeg]'); process.exit(1); }

const list = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/music-sources.json'), 'utf8'));
const OUT = path.join(ROOT, 'frontend/music');
fs.mkdirSync(OUT, { recursive: true });
const COLS = ['#FF2E88', '#2EE6FF', '#7A3CFF', '#FF6A1A', '#FFDE59', '#2563FF', '#A3E635'];
const slug = (s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const ff = (args, opts) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', ...args], { maxBuffer: 1 << 30, ...opts });

const lib = [];
for (const s of list) {
  const nn = String(s.n).padStart(2, '0');
  const orig = fs.readdirSync(src).find((f) => f.startsWith(nn + '.'));
  if (!orig) { console.error('missing original for', nn, s.title); process.exit(1); }
  const file = `${nn}-${slug(s.title)}.m4a`, out = path.join(OUT, file);
  // a track already encoded from this original is kept (delete it to encode again)
  const fresh = fs.existsSync(out) && fs.statSync(out).size > 0 && fs.statSync(out).mtimeMs > fs.statSync(path.join(src, orig)).mtimeMs;
  if (!fresh) ff(['-y', '-i', path.join(src, orig), '-vn', '-map_metadata', '-1', '-af', 'loudnorm=I=-14:TP=-1.5:LRA=11', '-ar', '44100', '-ac', '2',
    '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', '-metadata', `title=${s.title}`, '-metadata', `artist=${s.artist}`,
    '-metadata', `comment=${s.licence} · ${s.page}`, out]);
  const raw = ff(['-i', out, '-ac', '1', '-ar', '11025', '-f', 'f32le', '-']);
  const x = new Float32Array(raw.buffer, raw.byteOffset, raw.length / 4);
  const a = DJ.analyse([x], 11025);
  const bytes = fs.statSync(out).size;
  lib.push({
    id: 'lib:' + nn, file: 'music/' + file, t: s.title, a: s.artist, genre: s.genre, c: COLS[s.n % COLS.length],
    d: a.dur, bpm: a.bpm, beat0: a.beat0, bpmOk: a.bpmOk, key: a.key, peaks: a.peaks, f: a.f, bytes,
    lic: s.licence, licUrl: s.licence_url, page: s.page,
  });
  console.log(nn, s.title.padEnd(26), String(Math.round(a.dur)).padStart(4) + ' s', String(a.bpm).padStart(7) + ' BPM', a.bpmOk ? '   ' : '(?)', (a.key || '').padEnd(9), (bytes / 1e6).toFixed(2) + ' MB');
}
fs.writeFileSync(path.join(OUT, 'library.json'), JSON.stringify({ v: 1, tracks: lib }));
console.log(lib.length, 'tracks,', (lib.reduce((s, x) => s + x.bytes, 0) / 1e6).toFixed(1), 'MB');
