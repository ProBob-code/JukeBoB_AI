// AI DJ track analysis (frontend/dj-engine.js): tempo, beat grid and key from made-up tracks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const DJ = createRequire(import.meta.url)('../../frontend/dj-engine.js');
const SR = 44100;

function track(secs, bpm, beat0, chords) {
  const n = secs * SR, x = new Float32Array(n), beat = 60 / bpm;
  for (let b = 0; beat0 + b * beat < secs; b++) {
    const t0 = beat0 + b * beat, i0 = Math.round(t0 * SR);
    // kick on every beat, hat on the off-beat
    for (let i = 0; i < SR * 0.25 && i0 + i < n; i++) { const t = i / SR; x[i0 + i] += 0.8 * Math.sin(2 * Math.PI * (50 + 100 * Math.exp(-t * 30)) * t) * Math.exp(-t * 14); }
    const h0 = Math.round((t0 + beat / 2) * SR);
    for (let i = 0; i < SR * 0.04 && h0 + i < n; i++) x[h0 + i] += 0.15 * (Math.sin(i * 1.7) * Math.sin(i * 2.9)) * Math.exp(-i / SR * 90);
    if (chords) {
      const ch = chords[Math.floor(b / 4) % chords.length];
      for (let i = 0; i < beat * SR && i0 + i < n; i++) { const t = i / SR; let v = 0; for (const m of ch) v += Math.sin(2 * Math.PI * 440 * Math.pow(2, (m - 69) / 12) * t); x[i0 + i] += 0.06 * v; }
    }
  }
  return x;
}

test('tempo and beat grid of a 128 BPM track', () => {
  const a = DJ.analyse([track(60, 128, 0.31)], SR);
  assert.ok(Math.abs(a.bpm - 128) < 0.1, 'bpm ' + a.bpm);
  assert.ok(a.bpmOk);
  const beat = 60 / 128, d = Math.abs(((a.beat0 - 0.31) % beat + beat * 1.5) % beat - beat / 2);
  assert.ok(d < 0.012, 'beat0 ' + a.beat0);
  assert.equal(a.peaks.length, 256);
});

test('slow and fast tempos', () => {
  // 174 BPM drum and bass reads as 87: every tempo is folded into 80-160, like most DJ software
  for (const [bpm, want] of [[92, 92], [105.5, 105.5], [140, 140], [174, 87]]) {
    const a = DJ.analyse([track(50, bpm, 0.1)], SR);
    assert.ok(Math.abs(a.bpm - want) < 0.15, bpm + ' read as ' + a.bpm);
  }
});

test('key of a minor and a major progression', () => {
  const Am = [57, 60, 64], Dm = [62, 65, 69], E = [64, 68, 71], D = [62, 66, 69], G = [55, 59, 62], A = [57, 61, 64];
  assert.equal(DJ.analyse([track(48, 120, 0, [Am, Dm, E, Am])], SR).key, 'A minor');
  assert.equal(DJ.analyse([track(48, 120, 0, [D, G, A, D])], SR).key, 'D major');
});

test('a silent or very short file is refused', () => {
  assert.throws(() => DJ.analyse([new Float32Array(SR * 5)], SR), /too short/);
  assert.throws(() => DJ.analyse([new Float32Array(SR * 20)], SR), /silent/);
});
