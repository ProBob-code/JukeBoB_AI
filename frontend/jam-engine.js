/* =====================================================================
   JAM engine: real in-browser music analysis and backing-loop synth.
   analyze(AudioBuffer) -> tempo, key, chords, groove and a ranked genre fit.
   BeatEngine plays a drums/bass/keys loop that follows the chords, with a
   volume bus per layer. Nothing is uploaded: it all runs with Web Audio.
   (Moved from the earlier JAM studio, frontend_legacy/jam.js.)
   ===================================================================== */
(function () {
    'use strict';

    // ================= Music theory =================
    const NOTE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
    const QUALITIES = {
        maj: { iv: [0, 4, 7], suffix: '', minor: false, w: 1.0 },
        min: { iv: [0, 3, 7], suffix: 'm', minor: true, w: 1.0 },
        dom7: { iv: [0, 4, 7, 10], suffix: '7', minor: false, w: 0.975 },
        min7: { iv: [0, 3, 7, 10], suffix: 'm7', minor: true, w: 0.975 },
        maj7: { iv: [0, 4, 7, 11], suffix: 'maj7', minor: false, w: 0.975 },
    };
    const SEVENTHS = new Set(['dom7', 'min7', 'maj7']);
    const chordName = c => NOTE_NAMES[c.root] + QUALITIES[c.quality].suffix;
    const chordKey = c => `${c.root}:${c.quality}`;
    const parseKey = k => { const [r, q] = k.split(':'); return { root: +r, quality: q }; };
    const mtof = m => 440 * Math.pow(2, (m - 69) / 12);

    function normalize(v) {
        let s = 0;
        for (let i = 0; i < v.length; i++) s += v[i] * v[i];
        s = Math.sqrt(s) || 1;
        const out = new Float32Array(v.length);
        for (let i = 0; i < v.length; i++) out[i] = v[i] / s;
        return out;
    }
    const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
    const addInto = (a, b, w = 1) => { for (let i = 0; i < a.length; i++) a[i] += b[i] * w; };
    const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
    const gauss = (x, mu, sigma) => Math.exp(-0.5 * Math.pow((x - mu) / sigma, 2));

    // Chord templates include a little energy at each tone's 3rd and 5th harmonics,
    // which is what real instruments put into a chromagram.
    const TEMPLATES = [];
    for (let r = 0; r < 12; r++) {
        for (const q of Object.keys(QUALITIES)) {
            const t = new Float32Array(12);
            for (const iv of QUALITIES[q].iv) {
                const n = (r + iv) % 12;
                t[n] += 1;
                t[(n + 7) % 12] += 0.2;
                t[(n + 4) % 12] += 0.1;
            }
            TEMPLATES.push({ root: r, quality: q, t: normalize(t) });
        }
    }
    const templateFor = c => TEMPLATES.find(T => T.root === c.root && T.quality === c.quality).t;

    // ================= DSP =================
    const fftCache = new Map();
    function fft(re, im) {
        const n = re.length;
        let c = fftCache.get(n);
        if (!c) {
            const bits = Math.log2(n);
            const rev = new Uint32Array(n);
            for (let i = 0; i < n; i++) {
                let r = 0, x = i;
                for (let b = 0; b < bits; b++) { r = (r << 1) | (x & 1); x >>= 1; }
                rev[i] = r;
            }
            const cos = new Float32Array(n / 2), sin = new Float32Array(n / 2);
            for (let i = 0; i < n / 2; i++) {
                cos[i] = Math.cos(2 * Math.PI * i / n);
                sin[i] = -Math.sin(2 * Math.PI * i / n);
            }
            c = { rev, cos, sin };
            fftCache.set(n, c);
        }
        const { rev, cos, sin } = c;
        for (let i = 0; i < n; i++) {
            const j = rev[i];
            if (j > i) {
                let t = re[i]; re[i] = re[j]; re[j] = t;
                t = im[i]; im[i] = im[j]; im[j] = t;
            }
        }
        for (let size = 2; size <= n; size <<= 1) {
            const half = size >> 1, step = n / size;
            for (let i = 0; i < n; i += size) {
                for (let j = 0, k = 0; j < half; j++, k += step) {
                    const a = i + j, b = a + half;
                    const tr = re[b] * cos[k] - im[b] * sin[k];
                    const ti = re[b] * sin[k] + im[b] * cos[k];
                    re[b] = re[a] - tr; im[b] = im[a] - ti;
                    re[a] += tr; im[a] += ti;
                }
            }
        }
    }

    function stft(x, N, hop, onFrame) {
        const win = new Float32Array(N);
        for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1));
        const re = new Float32Array(N), im = new Float32Array(N), mag = new Float32Array(N / 2);
        const frames = Math.max(1, Math.floor((x.length - N) / hop) + 1);
        for (let f = 0; f < frames; f++) {
            const off = f * hop;
            for (let i = 0; i < N; i++) { re[i] = (x[off + i] || 0) * win[i]; im[i] = 0; }
            fft(re, im);
            for (let k = 0; k < N / 2; k++) mag[k] = Math.hypot(re[k], im[k]);
            onFrame(f, mag);
        }
        return frames;
    }

    function prepareSignal(buffer) {
        const n = buffer.length, chs = buffer.numberOfChannels;
        const mono = new Float32Array(n);
        for (let c = 0; c < chs; c++) {
            const d = buffer.getChannelData(c);
            for (let i = 0; i < n; i++) mono[i] += d[i] / chs;
        }
        // Downsample to ~22 kHz: plenty for chords and rhythm, 2x faster
        const factor = Math.max(1, Math.floor(buffer.sampleRate / 20000));
        const len = Math.floor(n / factor);
        const x = new Float32Array(len);
        let peak = 0;
        for (let i = 0; i < len; i++) {
            let s = 0;
            for (let j = 0; j < factor; j++) s += mono[i * factor + j];
            x[i] = s / factor;
            peak = Math.max(peak, Math.abs(x[i]));
        }
        if (peak > 0) for (let i = 0; i < len; i++) x[i] /= peak;
        return { x, sr: buffer.sampleRate / factor, peak };
    }

    // Spectral-flux onset envelope (where strums / hits happen)
    function onsetEnvelope(x, sr) {
        const N = 1024, hop = 256;
        const lowBins = Math.max(2, Math.round(350 / (sr / N)));
        // Pass 1: magnitudes, so we can estimate each bin's noise floor (mic hiss, room tone)
        const mags = [];
        stft(x, N, hop, (f, mag) => { mags.push(Float32Array.from(mag)); });
        const bins = mags[0].length, floor = new Float32Array(bins);
        const col = new Float32Array(mags.length);
        for (let k = 0; k < bins; k++) {
            for (let f = 0; f < mags.length; f++) col[f] = mags[f][k];
            col.sort();
            floor[k] = col[Math.floor(mags.length * 0.2)] * 4; // ~12 dB above the hiss so noise never "rises"
        }
        // Pass 2: spectral flux above the noise floor
        const raw = [], rawLow = [];
        let prev = null;
        for (const mag of mags) {
            const cur = new Float32Array(bins);
            let flux = 0, fluxLow = 0, rising = 0;
            for (let k = 1; k < bins; k++) {
                cur[k] = Math.log1p(100 * Math.max(0, mag[k] - floor[k]));
                if (prev) {
                    const d = cur[k] - prev[k];
                    if (d > 0.3) { flux += d; rising++; if (k < lowBins) fluxLow += d; }
                }
            }
            // Strums and hits are broadband (dozens of bins jump at once); harmonics beating
            // against each other only move a few bins, so ignore frames with narrow changes
            const broad = rising >= 16;
            raw.push(broad ? flux : 0);
            rawLow.push(broad ? fluxLow : 0);
            prev = cur;
        }
        const detrend = arr => {
            const n = arr.length, out = new Float32Array(n), W = 8;
            for (let i = 0; i < n; i++) {
                let s = 0, c = 0;
                for (let j = Math.max(0, i - W); j <= Math.min(n - 1, i + W); j++) { s += arr[j]; c++; }
                out[i] = Math.max(0, arr[i] - s / c);
            }
            return out;
        };
        const env = detrend(raw), low = detrend(rawLow);
        // Beat-phase envelope: downbeats carry the low strings / bass, upstrokes usually don't
        let m1 = 0, m2 = 0;
        for (let i = 0; i < env.length; i++) { m1 = Math.max(m1, env[i]); m2 = Math.max(m2, low[i]); }
        const phaseEnv = new Float32Array(env.length);
        for (let i = 0; i < env.length; i++) phaseEnv[i] = env[i] / (m1 || 1) + 1.5 * low[i] / (m2 || 1);
        return { env, phaseEnv, fps: sr / hop };
    }

    function estimateTempo(env, fps) {
        const n = env.length;
        let mean = 0;
        for (let i = 0; i < n; i++) mean += env[i];
        mean /= n;
        const o = new Float32Array(n);
        for (let i = 0; i < n; i++) o[i] = env[i] - mean;

        const minLag = Math.floor(fps * 60 / 190);
        const maxLag = Math.min(Math.ceil(fps * 60 / 55), Math.floor(n / 2) - 1);
        const acf = new Float32Array(4 * maxLag + 3);
        let acf0 = 0;
        for (let t = 0; t < n; t++) acf0 += o[t] * o[t];
        acf0 /= n;
        for (let L = 1; L < acf.length && L < n; L++) {
            let s = 0;
            for (let t = 0; t + L < n; t++) s += o[t] * o[t + L];
            acf[L] = s / (n - L);
        }
        // Periodicity score with a gentle prior toward common tempos (~110 BPM).
        // The 4-beat (bar) term matters: strum patterns like 1 . 2 & . & 4 & repeat
        // every 1.5 beats almost as strongly as every beat, but only the true beat
        // lines up with the bar, so it stops a 3:2 slip (96 BPM read as 64).
        // L is a whole number of frames, so k*L can sit up to k/2 frames off the
        // true multiple; onsets are only a frame or two wide, so take the local
        // peak inside that rounding error instead of the exact index.
        const peakNear = (c, w) => {
            let m = -Infinity;
            for (let i = Math.max(1, Math.round(c - w)); i <= Math.round(c + w) && i < acf.length; i++) m = Math.max(m, acf[i]);
            return m === -Infinity ? 0 : m;
        };
        const score = L => {
            const bpm = 60 * fps / L;
            const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 110) / 0.9, 2));
            return prior * (acf[L] + 0.5 * peakNear(2 * L, 1) + 0.75 * peakNear(4 * L, 2));
        };
        let best = minLag, bestScore = -Infinity;
        for (let L = minLag; L <= maxLag; L++) {
            const s = score(L);
            if (s > bestScore) { bestScore = s; best = L; }
        }
        let lag = best;
        const a = acf[best - 1], b = acf[best], c = acf[best + 1];
        const den = a - 2 * b + c;
        if (den < 0) lag = best + clamp(0.5 * (a - c) / den, -0.5, 0.5);
        const bpm = 60 * fps / lag;
        return { bpm, periodFrames: lag, confidence: clamp(acf0 > 0 ? acf[best] / acf0 : 0, 0, 1) };
    }

    function trackBeats(env, phaseEnv, fps, P) {
        const n = env.length;
        const peakIn = arr => i => {
            i = Math.round(i);
            let m = 0;
            for (let j = i - 2; j <= i + 2; j++) if (j >= 0 && j < n && arr[j] > m) m = arr[j];
            return m;
        };
        const pk = peakIn(env), pkPhase = peakIn(phaseEnv);
        let bestPhi = 0, bestS = -1;
        for (let phi = 0; phi < P; phi += 1) {
            let s = 0;
            for (let t = phi; t < n; t += P) s += pkPhase(t);
            if (s > bestS) { bestS = s; bestPhi = phi; }
        }
        const beats = [];
        for (let t = bestPhi; t < n; t += P) beats.push(t / fps);
        return { beats, pk };
    }

    function chromaFrames(x, sr) {
        const N = 8192, hop = 2048, binHz = sr / N;
        const frames = [];
        stft(x, N, hop, (f, mag) => {
            const chroma = new Float32Array(12), bass = new Float32Array(12);
            let fmax = 0;
            for (let k = 1; k < mag.length; k++) if (mag[k] > fmax) fmax = mag[k];
            const thr = fmax * 0.02;
            const kMin = Math.max(1, Math.floor(40 / binHz));
            const kMax = Math.min(mag.length - 2, Math.ceil(2100 / binHz));
            for (let k = kMin; k <= kMax; k++) {
                const m = mag[k];
                if (m < thr || m < mag[k - 1] || m < mag[k + 1]) continue; // spectral peaks only
                const a = Math.log(mag[k - 1] + 1e-9), b = Math.log(m + 1e-9), c = Math.log(mag[k + 1] + 1e-9);
                const den = a - 2 * b + c;
                const freq = (k + (den < 0 ? 0.5 * (a - c) / den : 0)) * binHz;
                const midi = 69 + 12 * Math.log2(freq / 440);
                const r = Math.round(midi), dev = Math.abs(midi - r);
                if (dev > 0.4) continue;
                const pc = ((r % 12) + 12) % 12;
                const w = Math.sqrt(m) * (1 - dev * 1.5);
                if (freq >= 60) chroma[pc] += w;
                if (freq <= 260) bass[pc] += w;
            }
            let energy = 0, cnum = 0, cden = 0;
            for (let k = 1; k < mag.length; k++) {
                energy += mag[k] * mag[k];
                cnum += k * binHz * mag[k];
                cden += mag[k];
            }
            frames.push({ t: (f * hop + N / 2) / sr, chroma, bass, energy, centroid: cden ? cnum / cden : 0 });
        });
        return frames;
    }

    function bestChord(chroma, bass) {
        const cn = normalize(chroma);
        let bmax = 0;
        for (let i = 0; i < 12; i++) bmax = Math.max(bmax, bass[i]);
        let best = null, bestScore = -Infinity;
        for (const T of TEMPLATES) {
            let s = dot(cn, T.t) * QUALITIES[T.quality].w;
            if (bmax > 0) s += 0.12 * bass[T.root] / bmax; // the bass note usually names the chord
            if (s > bestScore) { bestScore = s; best = T; }
        }
        return { root: best.root, quality: best.quality, score: bestScore };
    }

    function beatSync(frames, beats, duration) {
        const out = [];
        const fallback = beats.length > 1 ? beats[1] - beats[0] : 0.5;
        for (let i = 0; i < beats.length; i++) {
            const t0 = beats[i];
            const t1 = i + 1 < beats.length ? beats[i + 1] : Math.min(duration, t0 + fallback);
            const c = new Float32Array(12), b = new Float32Array(12);
            let e = 0, cnt = 0;
            for (const fr of frames) {
                if (fr.t >= t0 && fr.t < t1) { addInto(c, fr.chroma); addInto(b, fr.bass); e += fr.energy; cnt++; }
            }
            out.push({ c, b, e: cnt ? e / cnt : 0, cnt });
        }
        return out;
    }

    // Group beats into 2- or 4-beat blocks (chords usually change on those boundaries)
    function segment(bc) {
        const energies = bc.filter(x => x.cnt).map(x => x.e).sort((a, b) => a - b);
        const median = energies.length ? energies[Math.floor(energies.length / 2)] : 0;
        const valid = bc.map(x => x.cnt > 0 && x.e > median * 0.08);
        let best = null;
        for (const B of [4, 2]) {
            for (let off = 0; off < B; off++) {
                const blocks = [];
                for (let i = off; i + B <= bc.length; i += B) {
                    const c = new Float32Array(12), b = new Float32Array(12);
                    let ok = 0;
                    for (let j = i; j < i + B; j++) {
                        if (!valid[j]) continue;
                        addInto(c, normalize(bc[j].c));
                        addInto(b, bc[j].b);
                        ok++;
                    }
                    blocks.push({ start: i, chord: ok >= Math.ceil(B / 2) ? bestChord(c, b) : null });
                }
                let fit = 0, n = 0;
                for (const bl of blocks) {
                    if (!bl.chord) continue;
                    const T = templateFor(bl.chord);
                    for (let j = bl.start; j < bl.start + B; j++) {
                        if (valid[j]) { fit += dot(normalize(bc[j].c), T); n++; }
                    }
                }
                fit = n ? fit / n : 0;
                const adj = fit - (B === 2 ? 0.03 : 0); // prefer whole-bar chords unless 2-beat fits clearly better
                if (!best || adj > best.adj) best = { B, off, blocks, adj };
            }
        }
        return best;
    }

    // Find the repeating progression and take a consensus across repetitions
    function findLoop(blocks, B) {
        let s = 0, e = blocks.length;
        while (s < e && !blocks[s].chord) s++;
        while (e > s && !blocks[e - 1].chord) e--;
        const seq = blocks.slice(s, e).map(b => b.chord ? chordKey(b.chord) : null);
        const M = seq.length;
        if (!M) return null;

        const blocksPerBar = 4 / B;
        const maxP = Math.min(Math.floor(M / 2), 12 * blocksPerBar);
        let period = null;
        for (let p = 2; p <= maxP; p++) {
            if ((p * B) % 4) continue;
            let agree = 0, tot = 0;
            for (let i = 0; i + p < M; i++) {
                if (seq[i] && seq[i + p]) { tot++; if (seq[i] === seq[i + p]) agree++; }
            }
            const distinct = new Set(seq.slice(0, p).filter(Boolean)).size;
            if (tot >= p && agree / tot >= 0.78 && distinct >= 2) { period = p; break; }
        }
        let repeats = 1;
        if (period) {
            repeats = M / period;
        } else {
            period = Math.min(M, 4 * blocksPerBar);
            while ((period * B) % 4) period++;
        }

        const loop = [];
        for (let i = 0; i < period; i++) {
            const votes = {};
            for (let j = i; j < M; j += period) if (seq[j]) votes[seq[j]] = (votes[seq[j]] || 0) + 1;
            const top = Object.entries(votes).sort((a, b) => b[1] - a[1])[0];
            loop.push(top ? top[0] : (loop[loop.length - 1] || seq.find(Boolean)));
        }
        const runs = [];
        for (const k of loop) {
            const last = runs[runs.length - 1];
            if (last && last.key === k) last.beats += B;
            else runs.push({ key: k, beats: B, ...parseKey(k) });
        }
        return { runs, repeats };
    }

    const KS_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
    const KS_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
    function pearson(a, b) {
        const n = a.length;
        let ma = 0, mb = 0;
        for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
        ma /= n; mb /= n;
        let num = 0, da = 0, db = 0;
        for (let i = 0; i < n; i++) { num += (a[i] - ma) * (b[i] - mb); da += (a[i] - ma) ** 2; db += (b[i] - mb) ** 2; }
        return num / (Math.sqrt(da * db) || 1);
    }

    function detectKey(total, runs) {
        const chordC = new Float32Array(12);
        for (const r of runs) for (const iv of QUALITIES[r.quality].iv) chordC[(r.root + iv) % 12] += r.beats;
        const v = normalize(total);
        addInto(v, normalize(chordC));
        const results = [];
        for (let t = 0; t < 12; t++) {
            for (const mode of ['major', 'minor']) {
                const prof = mode === 'major' ? KS_MAJOR : KS_MINOR;
                const rot = Array.from({ length: 12 }, (_, i) => prof[(i - t + 12) % 12]);
                let s = pearson(v, rot);
                const first = runs[0], last = runs[runs.length - 1];
                const isTonic = c => c && c.root === t && QUALITIES[c.quality].minor === (mode === 'minor');
                if (isTonic(first)) s += 0.08; // progressions usually start (or resolve) on the tonic
                if (isTonic(last)) s += 0.03;
                results.push({ tonic: t, mode, score: s });
            }
        }
        results.sort((a, b) => b.score - a.score);
        const k = results[0];
        return { ...k, name: `${NOTE_NAMES[k.tonic]} ${k.mode}`, confidence: clamp((k.score - results[1].score) * 4 + 0.5, 0.3, 0.99) };
    }

    const MAJOR_NUMERALS = ['I', 'bII', 'II', 'bIII', 'III', 'IV', '#IV', 'V', 'bVI', 'VI', 'bVII', 'VII'];
    const MINOR_NUMERALS = ['I', 'bII', 'II', 'III', '#III', 'IV', '#IV', 'V', 'VI', '#VI', 'VII', '#VII'];
    function romanNumeral(chord, key) {
        const iv = (chord.root - key.tonic + 12) % 12;
        let r = (key.mode === 'minor' ? MINOR_NUMERALS : MAJOR_NUMERALS)[iv];
        if (QUALITIES[chord.quality].minor) r = r.replace(/[IV]+/, m => m.toLowerCase());
        return r + ({ dom7: '7', min7: '7', maj7: 'maj7' }[chord.quality] || '');
    }

    function grooveFeatures(env, fps, beats, pk) {
        if (beats.length < 3) return { swing: 0.4, swingAmt: 0, offbeat: 0.5, sixteenth: 0.3, density: 1 };
        const P = (beats[1] - beats[0]) * fps;
        let s0 = 0, s50 = 0, s67 = 0, s25 = 0;
        for (const b of beats) {
            const t = b * fps;
            if (t + P >= env.length) break;
            s0 += pk(t); s50 += pk(t + 0.5 * P); s67 += pk(t + 0.667 * P);
            s25 += (pk(t + 0.25 * P) + pk(t + 0.75 * P)) / 2;
        }
        const weak = (s50 + s67) < 0.06 * s0;
        const swing = weak ? 0.4 : (s67 + 1e-9) / (s50 + s67 + 2e-9);

        // Hits per beat, measured on the beat grid: 16th positions plus the swung-8th position
        const vals = [];
        for (const b of beats) {
            const t = b * fps;
            if (t + P >= env.length) break;
            vals.push([pk(t), pk(t + 0.25 * P), Math.max(pk(t + 0.5 * P), pk(t + 0.667 * P)), pk(t + 0.75 * P)]);
        }
        const flat = vals.flat().sort((a, b) => a - b);
        const ref = flat[Math.floor(flat.length * 0.9)] || 0;
        let hits = 0;
        for (const v of vals) for (const x of v) if (x > 0.25 * ref) hits++;
        const density = vals.length ? hits / vals.length : 1;
        return {
            swing,
            swingAmt: clamp((swing - 0.45) / 0.25, 0, 1),
            offbeat: s0 ? s50 / s0 : 0,
            sixteenth: s0 ? s25 / s0 : 0,
            density,
        };
    }

    // ================= Rhythm and harmony cues for the genre =================
    // A finer onset curve than the beat tracker's: every rise counts, so soft upstrokes,
    // off-beat chops and 16th scratches all show. Folded over the beat it tells straight
    // from swung, on-beat from off-beat, and how long each note rings before the next.
    function rhythmCurve(x, sr) {
        const N = 1024, hop = 128, fps = sr / hop, kmax = Math.min(N / 2, Math.round(8000 / (sr / N)));
        const frames = Math.max(0, Math.floor((x.length - N) / hop) + 1), env = new Float32Array(frames), rms = new Float32Array(frames);
        const prev = new Float32Array(kmax), kg = Math.round(3000 / (sr / N));
        let hiE = 0, allE = 0;
        stft(x, N, hop, (fi, mag) => {
            let flux = 0;
            for (let k = 1; k < kmax; k++) { const m = Math.log1p(100 * mag[k]), d = m - prev[k]; if (d > 0) flux += d; prev[k] = m; const p = mag[k] * mag[k]; allE += p; if (k >= kg) hiE += p; }
            env[fi] = flux;
            let e = 0; const o = fi * hop; for (let i = 0; i < N; i += 4) e += (x[o + i] || 0) * (x[o + i] || 0);
            rms[fi] = Math.sqrt(e / (N / 4));
        });
        const R = Math.round(fps * 0.12), out = new Float32Array(frames);
        let acc = 0, lo = 0, hi = -1;
        for (let i = 0; i < frames; i++) {
            while (hi < Math.min(frames - 1, i + R)) acc += env[++hi];
            while (lo < i - R) acc -= env[lo++];
            out[i] = Math.max(0, env[i] - acc / (hi - lo + 1));
        }
        // the hits: peaks that stand out from what's around them (within half a second), 60 ms apart
        const W = Math.round(fps * 1.5), gap = Math.round(fps * 0.06), hits = [], mx = new Float32Array(frames), dq = [];
        for (let i = 0, j = 0; i < frames; i++) { // sliding maximum over i-W..i+W
            for (; j < Math.min(frames, i + W + 1); j++) { while (dq.length && out[dq[dq.length - 1]] <= out[j]) dq.pop(); dq.push(j); }
            while (dq[0] < i - W) dq.shift();
            mx[i] = out[dq[0]];
        }
        const sorted = Float32Array.from(out).sort(), floor = (sorted[Math.floor(sorted.length * 0.995)] || 0) * 0.15;
        for (let i = 1; i < frames - 1; i++) {
            if (out[i] < 0.3 * mx[i] || out[i] < floor || out[i] < out[i - 1] || out[i] < out[i + 1]) continue;
            if (hits.length && i - hits[hits.length - 1] < gap) { if (out[i] > out[hits[hits.length - 1]]) hits[hits.length - 1] = i; continue; }
            hits.push(i);
        }
        // how much of each note still sounds 180 ms on (or just before a quicker next hit):
        // near 0 for chops and stabs, about half for a strum that rings, more for held chords
        const rings = [];
        for (let h = 0; h + 1 < hits.length; h++) {
            const a = hits[h], b = hits[h + 1];
            let pk = 0; for (let i = a; i < Math.min(b, a + Math.round(fps * 0.05)); i++) pk = Math.max(pk, rms[i]);
            const at = a + Math.min(Math.round(fps * 0.18), Math.round((b - a) * 0.7));
            if (pk > 0) rings.push(Math.min(1.5, rms[at] / pk));
        }
        rings.sort((p, q) => p - q);
        return { env: out, fps, hits, sustain: rings.length ? rings[Math.floor(rings.length / 2)] : 0.5, grit: allE ? hiE / allE : 0, dur: x.length / sr };
    }
    // the same curve read at one tempo: where in the beat the hits fall
    function grooveAt(rc, bpm) {
        const P = rc.fps * 60 / bpm, B = 48, H = new Float64Array(B);
        let tot = 0;
        for (let t = 0; t < rc.env.length; t++) { const v = rc.env[t]; if (!v) continue; const ph = t / P; H[Math.floor((ph - Math.floor(ph)) * B) % B] += v; tot += v; }
        // Where the beat itself falls can't be trusted (a strong upstroke or an off-beat chop
        // can look like beat one), so compare the hits with each other instead: hits half a
        // beat apart are straight eighths, a third / two thirds apart are swung, a quarter are 16ths.
        const S = new Float64Array(B); for (let i = 0; i < B; i++) S[i] = 0.25 * H[(i + B - 1) % B] + 0.5 * H[i] + 0.25 * H[(i + 1) % B];
        const A = d => { let a = 0; for (let i = 0; i < B; i++) a += S[i] * S[(i + d) % B]; return a; };
        const a0 = A(0) || 1, e8 = A(24) / a0, sw = (A(16) + A(32)) / 2 / a0, s16 = (A(12) + A(36)) / 2 / a0;
        const weak = e8 + sw < 0.15, swing = weak ? 0.5 : sw / (e8 + sw);
        let b0 = 0, bv = -1; for (let i = 0; i < B; i++) if (S[i] > bv) { bv = S[i]; b0 = i; }
        return {
            bpm, swing: 0.5 + 0.17 * clamp((swing - 0.45) / 0.4, 0, 1),
            swingAmt: weak ? 0 : clamp((swing - 0.45) / 0.35, 0, 1),
            offbeat: e8, sixteenth: s16,
            density: rc.hits.length / Math.max(1, rc.dur * bpm / 60),
        };
    }
    // Power chords (root and fifth, no third) mean rock; full triads and 7ths mean the rest
    function thirdless(bc) {
        let num = 0, den = 0;
        for (const b of bc) {
            if (!b.cnt) continue;
            const c = normalize(b.c), ch = bestChord(b.c, b.b), r = ch.root;
            const third = Math.max(c[(r + 3) % 12], c[(r + 4) % 12]), fifth = c[(r + 7) % 12];
            if (fifth <= 0) continue;
            num += b.e * clamp(1 - third / fifth, 0, 1); den += b.e;
        }
        return den ? num / den : 0;
    }
    const lg = (x, mu, sd) => -0.5 * Math.pow((x - mu) / sd, 2);

    // ================= Genres: classifier + beat patterns =================
    // Drum voices: k kick, s snare, c clap, r rim, h closed hat, o open hat, y ride, z shaker
    // Pattern chars: X accent, x normal, g ghost, . rest  (16 steps = one bar of 16th notes)
    // Bass chars: x root, f fifth, o octave, t third, 6 sixth   ·   'walk' = walking bass
    const GENRES = {
        pop: {
            name: 'Pop', emoji: '✨', swing: 0.5, swingMode: 16,
            drums: { k: 'x.....x.x.......', s: '....x.......x...', h: 'x.x.x.x.x.x.x.x.' },
            alt: { k: 'x.....x...x.x...', h: 'x.xgx.xgx.xgx.xg' },
            bass: 'x.....x.x...x...', keys: { mode: 'pad', vol: 0.45, tone: 'triangle' },
            fit: f => lg(f.bpm, 108, 16) - 1.6 * f.sev - 0.8 * f.power - 1.5 * f.swingAmt + 0.8 * f.popPattern + lg(f.sustain, 0.45, 0.3) + lg(f.density, 1.6, 1),
        },
        rock: {
            name: 'Rock', emoji: '🎸', swing: 0.5, swingMode: 16,
            drums: { k: 'x.......x.x.....', s: '....X.......X...', h: 'x.x.x.x.x.x.x.x.' },
            alt: { k: 'x.x.....x.x...x.', o: '..............x.', h: 'x.x.x.x.x.x.x...' },
            bass: 'x.x.x.x.x.x.x.x.', keys: { mode: 'pad', vol: 0.3, tone: 'sawtooth', voicing: 'power' },
            fit: f => lg(f.bpm, 128, 20) + 1.2 * f.power + 0.6 * f.bright + lg(f.density, 2, 0.9) + lg(f.sustain, 0.55, 0.3) - 1.5 * f.swingAmt - f.sev * (1 - f.power),
        },
        lofi: {
            name: 'Lo-fi Hip-hop', emoji: '🌙', swing: 0.6, swingMode: 16, colour: true,
            drums: { k: 'x......x..x.....', s: '....x.......x..g', h: 'x.xgx.x.x.xgx.x.' },
            alt: { k: 'x.......x.x....x', h: 'x.x.x.x.x.x.x.xg', z: '..g...g...g...g.' },
            bass: 'x......x..x.....', keys: { mode: 'pad', vol: 0.5, tone: 'sine' },
            fit: f => lg(f.bpm, 82, 9) + 1.8 * (f.sev - f.dom) + 0.8 * f.swingAmt + lg(f.sustain, 0.5, 0.3) - 0.6 * f.bright + lg(f.density, 1, 0.7) - f.power,
        },
        house: {
            name: 'House', emoji: '🪩', swing: 0.5, swingMode: 16, colour: true,
            drums: { k: 'x...x...x...x...', c: '....x.......x...', o: '..x...x...x...x.', z: 'gggggggggggggggg' },
            alt: { k: 'x...x...x...x...', c: '....x.......x...', o: '..x...x...x...x.', h: 'x.x.x.x.x.x.x.x.' },
            bass: '..x...x...x...x.', keys: { mode: 'stab', pat: '...x..x....x..x.', len: 0.12, vol: 0.4, tone: 'sawtooth' },
            fit: f => lg(f.bpm, 124, 7) + lg(f.sustain, 0.12, 0.18) + 0.5 * f.minor + 0.6 * f.sev - 1.5 * f.swingAmt + lg(f.density, 1.2, 0.7) - f.power,
        },
        funk: {
            name: 'Funk', emoji: '🕺', swing: 0.54, swingMode: 16,
            drums: { k: 'x..x..x...x..x..', s: '....X..g.g..X..g', h: 'XxXxXxXxXxXxXxXx' },
            alt: { k: 'x.x...x..x.x....', s: '....X..g.g.gX..g', h: 'XxXxXxXxXxXxXxXo' },
            bass: 'x..o..x.f.xo..x.', keys: { mode: 'stab', pat: '....x..x......x.', len: 0.08, vol: 0.4, tone: 'sawtooth' },
            fit: f => lg(f.bpm, 104, 10) + lg(f.density, 3.4, 1.1) + 1.2 * f.dom + 0.6 * f.sev + lg(f.sustain, 0.25, 0.3) + (f.changeRate < 0.6 ? 0.5 : 0) - f.swingAmt - f.power,
        },
        reggae: {
            name: 'Reggae', emoji: '🌴', swing: 0.55, swingMode: 16,
            drums: { k: '........x.......', r: '........x.......', h: 'x.x.x.x.x.x.x.x.' },
            alt: { k: '........x.......', r: '....g...x.......', h: 'x.xxx.x.x.xxx.x.' },
            bass: 'x..x....x.f.x...', keys: { mode: 'stab', pat: '..x...x...x...x.', len: 0.1, vol: 0.45, tone: 'square' },
            fit: f => lg(f.bpm, 78, 10) + lg(f.sustain, 0.08, 0.14) + lg(f.density, 0.8, 0.55) - 0.4 * f.sev - 0.5 * f.swingAmt - f.power,
        },
        blues: {
            name: 'Blues Shuffle', emoji: '🎷', swing: 0.67, swingMode: 8,
            drums: { k: 'x.......x.......', s: '....x.......x...', y: 'x.x.x.x.x.x.x.x.' },
            alt: { k: 'x.....x.x.......', s: '....x.......x.g.', y: 'x.x.x.x.x.x.x.x.' },
            bass: 'x.t.f.6.o.6.f.t.', keys: { mode: 'stab', pat: '....x.......x...', len: 0.3, vol: 0.35, tone: 'triangle' },
            fit: f => lg(f.bpm, 100, 18) + 2.2 * f.dom - (1 - f.dom) + f.bluesPattern + 1.2 * f.swingAmt - 1.5 * (1 - f.swingAmt) - 0.6 * f.power + lg(f.sustain, 0.5, 0.3) + lg(f.density, 1.8, 0.8),
        },
        jazz: {
            name: 'Jazz', emoji: '🎺', swing: 0.67, swingMode: 8, colour: true,
            drums: { y: 'x...x.x.x...x.x.', h: '....g.......g...', k: 'g...g...g...g...' },
            alt: { y: 'x...x.x.x...x.x.', h: '....g.......g...', k: 'g...g...g...g...', s: '......g.......g.' },
            bass: 'walk', keys: { mode: 'stab', pat: 'x.....x.........', len: 0.35, vol: 0.35, tone: 'triangle' },
            fit: f => lg(f.bpm, 138, 28) + 2 * (f.sev - f.dom) + 0.8 * f.dom + 1.2 * f.iiV + 1.2 * f.swingAmt - 1.5 * (1 - f.swingAmt) - f.power + lg(f.density, 1, 0.8) + lg(f.sustain, 0.4, 0.3),
        },
        ballad: {
            name: 'Ballad', emoji: '🕯️', swing: 0.5, swingMode: 16,
            drums: { k: 'x.......x.......', r: '....x.......x...', h: 'g...g...g...g...' },
            alt: { k: 'x.......x.x.....', r: '....x.......x...', h: 'g.g.g.g.g.g.g.g.' },
            bass: 'x.......x.......', keys: { mode: 'pad', vol: 0.55, tone: 'sine' },
            fit: f => lg(f.bpm, 68, 8) + lg(f.sustain, 0.6, 0.28) + lg(f.density, 0.6, 0.5) - 0.6 * f.sev - 0.6 * f.power - f.swingAmt,
        },
    };

    // Each genre adds up its reasons (tempo, swing, how notes ring, chord colours...) at the
    // tempo it suits best: a riff felt at half or double time still fits its genre, and the
    // beat is built at that tempo. Scores become shares with a softmax.
    function classify(variants) {
        const scores = Object.entries(GENRES).map(([id, g]) => {
            let best = null;
            for (const v of variants) { const s = g.fit(v) - (v.alt || 0); if (!best || s > best.s) best = { s, bpm: v.bpm }; }
            return { id, name: g.name, emoji: g.emoji, raw: best.s, bpm: Math.round(best.bpm) };
        });
        const top = Math.max(...scores.map(x => x.raw)), total = scores.reduce((t, x) => t + Math.exp(x.raw - top), 0);
        scores.forEach(x => { x.pct = Math.exp(x.raw - top) / total; });
        return scores.sort((a, b) => b.pct - a.pct);
    }

    function describeStyle(f, key) {
        const tags = [];
        tags.push(f.bpm < 80 ? '🐢 Slow' : f.bpm < 108 ? '🚶 Mid-tempo' : f.bpm < 135 ? '🏃 Upbeat' : '⚡ Fast');
        tags.push(f.swingAmt > 0.5 ? '〰️ Swung feel' : '📏 Straight feel');
        tags.push(f.density < 1.1 ? '🌊 Laid-back' : f.density < 2.4 ? '🎵 Groovy' : '🔥 Driving');
        if (f.sev > 0.5) tags.push('🎨 Jazzy 7th chords');
        else tags.push(key.mode === 'minor' ? '🌧️ Moody minor' : '☀️ Bright major');
        if (f.offbeat > 1.1) tags.push('↗️ Off-beat accents');
        else if (f.sixteenth > 0.55) tags.push('🥁 16th-note strumming');
        else if (f.density < 0.8) tags.push('🫧 Sustained chords');
        return tags;
    }

    // ================= Full analysis =================
    function analyze(buffer) {
        const { x, sr, peak } = prepareSignal(buffer);
        const duration = x.length / sr;
        if (duration < 3) throw new Error('Recording is too short — play for at least 4 seconds.');
        if (peak < 0.01) throw new Error("We couldn't hear anything — check your mic and play a bit louder.");

        const { env, phaseEnv, fps } = onsetEnvelope(x, sr);
        const tempo = estimateTempo(env, fps);
        const { beats, pk } = trackBeats(env, phaseEnv, fps, tempo.periodFrames);
        const frames = chromaFrames(x, sr);
        const bc = beatSync(frames, beats, duration);
        const seg = segment(bc);
        const loop = seg && findLoop(seg.blocks, seg.B);
        if (!loop || !loop.runs.length) throw new Error("We couldn't make out any chords — try strumming a little louder and longer.");

        const total = new Float32Array(12);
        for (const b of bc) if (b.cnt) addInto(total, normalize(b.c), 1);
        const key = detectKey(total, loop.runs);
        loop.runs.forEach(r => { r.name = chordName(r); r.roman = romanNumeral(r, key); });

        const loopBeats = loop.runs.reduce((s, r) => s + r.beats, 0);
        const rc = rhythmCurve(x, sr), groove = grooveAt(rc, tempo.bpm), power = thirdless(bc);
        const numerals = loop.runs.map(r => r.roman.replace(/7|maj7/g, ''));
        const sevenBeats = loop.runs.filter(r => SEVENTHS.has(r.quality)).reduce((s, r) => s + r.beats, 0);
        const domBeats = loop.runs.filter(r => r.quality === 'dom7').reduce((s, r) => s + r.beats, 0);
        const numSet = new Set(numerals);
        let centroid = 0;
        frames.forEach(f => { centroid += f.centroid; });
        centroid /= frames.length || 1;

        const features = {
            bpm: tempo.bpm,
            ...groove,
            sustain: rc.sustain,
            grit: rc.grit,
            power,
            minor: key.mode === 'minor' ? 1 : 0,
            // a power chord's overtones can look like a 7th: don't count those
            sev: sevenBeats / loopBeats * (1 - power),
            dom: domBeats / loopBeats * (1 - power),
            changeRate: loop.runs.length / (loopBeats / 4),
            bright: clamp((centroid - 600) / 2000, 0, 1),
            popPattern: ['I', 'IV', 'V', 'vi'].filter(n => numSet.has(n)).length >= 3 && numSet.has('vi') ? 1 : 0,
            bluesPattern: [...numSet].every(n => ['I', 'IV', 'V'].includes(n)) && domBeats / loopBeats >= 0.5 ? 1 : 0,
            iiV: loop.runs.some((r, i) => r.roman.startsWith('ii') && (loop.runs[(i + 1) % loop.runs.length].roman.startsWith('V'))) ? 1 : 0,
        };
        const variants = [features];
        for (const m of [2, 0.5, 4 / 3, 3 / 4]) { const b = tempo.bpm * m; if (b >= 50 && b <= 200) variants.push({ ...features, ...grooveAt(rc, b), alt: m === 2 || m === 0.5 ? 0.6 : 1.5 }); }
        const genres = classify(variants);

        return {
            duration,
            bpm: Math.round(tempo.bpm),
            bpmExact: tempo.bpm,
            tempoConfidence: tempo.confidence,
            beatsDetected: beats.length,
            key,
            progression: loop.runs,
            repeats: loop.repeats,
            chordBlock: seg.B,
            features,
            genres,
            style: describeStyle(features, key),
        };
    }

    // ================= Synth voices =================
    const NOISE = new WeakMap();
    function noiseBuffer(ctx) {
        let b = NOISE.get(ctx);
        if (!b) {
            b = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
            const d = b.getChannelData(0);
            for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
            NOISE.set(ctx, b);
        }
        return b;
    }
    function noiseSrc(ctx, t, dur) {
        const s = ctx.createBufferSource();
        s.buffer = noiseBuffer(ctx);
        s.start(t, Math.random() * 0.4);
        s.stop(t + dur + 0.05);
        return s;
    }
    function envGain(ctx, t, peak, attack, decay) {
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + attack);
        g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
        return g;
    }
    function filt(ctx, type, freq, Q = 0.7) {
        const f = ctx.createBiquadFilter();
        f.type = type; f.frequency.value = freq; f.Q.value = Q;
        return f;
    }
    function chain(...nodes) { for (let i = 0; i < nodes.length - 1; i++) nodes[i].connect(nodes[i + 1]); return nodes[0]; }

    const DRUMS = {
        k(ctx, out, t, v) {
            const o = ctx.createOscillator();
            o.type = 'sine';
            o.frequency.setValueAtTime(150, t);
            o.frequency.exponentialRampToValueAtTime(45, t + 0.12);
            chain(o, envGain(ctx, t, 1.0 * v, 0.002, 0.38), out);
            o.start(t); o.stop(t + 0.5);
        },
        s(ctx, out, t, v) {
            chain(noiseSrc(ctx, t, 0.2), filt(ctx, 'highpass', 1200), envGain(ctx, t, 0.55 * v, 0.001, 0.18), out);
            const o = ctx.createOscillator();
            o.type = 'triangle'; o.frequency.value = 190;
            chain(o, envGain(ctx, t, 0.35 * v, 0.001, 0.09), out);
            o.start(t); o.stop(t + 0.15);
        },
        c(ctx, out, t, v) {
            const g = ctx.createGain();
            g.gain.setValueAtTime(0.0001, t);
            for (let i = 0; i < 3; i++) {
                g.gain.setValueAtTime(0.7 * v, t + i * 0.011);
                g.gain.exponentialRampToValueAtTime(0.05, t + i * 0.011 + 0.009);
            }
            g.gain.setValueAtTime(0.6 * v, t + 0.034);
            g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
            chain(noiseSrc(ctx, t, 0.25), filt(ctx, 'bandpass', 1400, 0.8), g, out);
        },
        r(ctx, out, t, v) {
            const o = ctx.createOscillator();
            o.type = 'square'; o.frequency.value = 1700;
            chain(o, filt(ctx, 'bandpass', 1700, 2), envGain(ctx, t, 0.35 * v, 0.001, 0.035), out);
            o.start(t); o.stop(t + 0.06);
        },
        h(ctx, out, t, v) {
            chain(noiseSrc(ctx, t, 0.06), filt(ctx, 'highpass', 7000), envGain(ctx, t, 0.32 * v, 0.001, 0.045), out);
        },
        o(ctx, out, t, v) {
            chain(noiseSrc(ctx, t, 0.35), filt(ctx, 'highpass', 6500), envGain(ctx, t, 0.28 * v, 0.002, 0.28), out);
        },
        y(ctx, out, t, v) {
            chain(noiseSrc(ctx, t, 0.5), filt(ctx, 'bandpass', 8500, 0.6), envGain(ctx, t, 0.3 * v, 0.001, 0.45), out);
        },
        z(ctx, out, t, v) {
            chain(noiseSrc(ctx, t, 0.06), filt(ctx, 'highpass', 5000), envGain(ctx, t, 0.18 * v, 0.006, 0.04), out);
        },
    };
    const VEL = { X: 1.0, x: 0.8, g: 0.35 };

    // ================= Bass and keys voices =================

    // Real instruments, modelled: each note of a plucked or struck tone is rendered once into
    // a buffer (cached per note) the way the instrument makes it, then played. Held tones
    // (organ, pad, synth) run live. Every tone is pick-able; 'auto' uses the genre's own.
    const TONES = {
        bass: [
            { id: 'electric', name: 'Electric bass' }, { id: 'upright', name: 'Upright bass' },
            { id: 'sub', name: '808 sub' }, { id: 'synth', name: 'Synth bass' },
        ],
        keys: [
            { id: 'piano', name: 'Grand piano' }, { id: 'epiano', name: 'Electric piano' }, { id: 'organ', name: 'Organ' },
            { id: 'guitar', name: 'Clean guitar' }, { id: 'crunch', name: 'Crunch guitar' }, { id: 'pad', name: 'Warm pad' }, { id: 'synth', name: 'Synth stab' },
        ],
    };
    const DEFAULT_TONES = {
        pop: ['electric', 'piano'], rock: ['electric', 'crunch'], lofi: ['electric', 'epiano'], house: ['synth', 'piano'], funk: ['electric', 'guitar'],
        reggae: ['sub', 'organ'], blues: ['electric', 'organ'], jazz: ['upright', 'piano'], ballad: ['electric', 'piano'],
    };
    function toneOf(track, part) {
        const t = part === 'bass' ? track.bassTone : track.keysTone, ids = TONES[part].map(x => x.id);
        if (t && ids.includes(t)) return t;
        return (DEFAULT_TONES[track.genre] || DEFAULT_TONES.pop)[part === 'bass' ? 0 : 1];
    }

    // ---- note renderers: (sampleRate, frequency, midi) -> Float32Array, peak about 0.6
    // phasor bank: sin(k * w * t) for many partials without calling Math.sin per sample
    function Phasor(w) { this.c = Math.cos(w); this.s = Math.sin(w); this.x = 1; this.y = 0; }
    Phasor.prototype.step = function () { const x = this.x * this.c - this.y * this.s; this.y = this.x * this.s + this.y * this.c; this.x = x; return this.y; };
    function finish(out, sr, attack, peakTo) {
        const A = Math.max(1, Math.round(attack * sr)), R = Math.min(out.length, Math.round(0.02 * sr));
        for (let i = 0; i < A && i < out.length; i++) out[i] *= i / A;
        for (let i = 0; i < R; i++) out[out.length - 1 - i] *= i / R;
        let pk = 0; for (let i = 0; i < out.length; i++) pk = Math.max(pk, Math.abs(out[i]));
        if (pk > 0) { const g = peakTo / pk; for (let i = 0; i < out.length; i++) out[i] *= g; }
        return out;
    }
    let seedN = 12345;
    const rnd = () => { seedN = (seedN * 1103515245 + 12345) & 0x7fffffff; return seedN / 0x7fffffff * 2 - 1; };
    const RENDER = {
        // grand piano: stretched (slightly sharp) partials, two strings a hair apart that beat,
        // a fast then slow decay, high partials dying first, and the felt hammer's thump
        piano(sr, f, midi) {
            const secs = clamp(3.6 - (midi - 36) * 0.04, 1.4, 3.6), n = Math.round(secs * sr), out = new Float32Array(n);
            const B = 0.00012 * Math.pow(2, (midi - 48) / 18), bright = 2200 + (midi - 36) * 45;
            for (let k = 1; k <= 20; k++) {
                const fk = f * k * Math.sqrt(1 + B * k * k);
                if (fk > Math.min(9000, sr / 2.2)) break;
                const a = Math.exp(-(k - 1) * f / bright) / Math.pow(k, 0.8);
                const t1 = 0.18 / (1 + 0.2 * k), t2 = secs * 0.5 / (1 + 0.1 * k);
                for (const [det, w] of [[1, 0.55], [1.0006 + 0.0002 * (k % 3), 0.45]]) {
                    const P = new Phasor(2 * Math.PI * fk * det / sr), r1 = Math.exp(-1 / (t1 * sr)), r2 = Math.exp(-1 / (t2 * sr));
                    let e1 = 0.6 * a * w, e2 = 0.4 * a * w;
                    for (let i = 0; i < n; i++) { out[i] += P.step() * (e1 + e2); e1 *= r1; e2 *= r2; }
                }
            }
            let lp = 0; const H = Math.round(0.008 * sr);
            for (let i = 0; i < H; i++) { lp += 0.2 * (rnd() - lp); out[i] += lp * 0.25 * (1 - i / H); }
            return finish(out, sr, 0.0015, 0.6);
        },
        // electric piano: two-operator FM, a bright bark that settles into a bell-like sine, plus the tine ping
        epiano(sr, f, midi) {
            const secs = clamp(3 - (midi - 48) * 0.03, 1.3, 3), n = Math.round(secs * sr), out = new Float32Array(n);
            const w = 2 * Math.PI * f / sr, wt = 2 * Math.PI * Math.min(f * 14, sr / 2.5) / sr, tau = 1.5 * clamp(1 - (midi - 48) / 70, 0.4, 1.3);
            for (let i = 0; i < n; i++) {
                const t = i / sr, I = 1.5 * Math.exp(-t / 0.16) + 0.3;
                out[i] = (Math.sin(w * i + I * Math.sin(w * i)) + 0.12 * Math.exp(-t / 0.04) * Math.sin(wt * i)) * Math.exp(-t / tau);
            }
            return finish(out, sr, 0.001, 0.55);
        },
        // plucked string (Karplus-Strong): a burst of noise shaped by where the pick hits,
        // circulating in a tuned delay line that loses its highs each time round, plus a body
        guitar(sr, f, midi) {
            const secs = 2.4, n = Math.round(secs * sr), out = new Float32Array(n);
            const L = sr / f - 0.5, N = Math.max(2, Math.floor(L)), frac = L - N, buf = new Float32Array(N), pick = Math.max(1, Math.round(N * 0.18));
            for (let i = 0; i < N; i++) buf[i] = rnd();
            for (let i = N - 1; i >= pick; i--) buf[i] -= 0.9 * buf[i - pick]; // where the pick hits the string
            let lp = 0, mean = 0;
            for (let i = 0; i < N; i++) { lp += 0.6 * (buf[i] - lp); buf[i] = lp; mean += lp / N; }
            for (let i = 0; i < N; i++) buf[i] -= mean;
            const t60 = clamp(4.5 - (midi - 40) * 0.07, 1.2, 4.5), rho = Math.pow(10, -3 / (t60 * f)), g = (1 - frac) / (1 + frac);
            // the guitar body: two gentle resonances near 100 and 200 Hz
            const res = [100, 205].map(hz => ({ c: 2 * 0.996 * Math.cos(2 * Math.PI * hz / sr), r2: 0.996 * 0.996, y1: 0, y2: 0 }));
            let p = 0, ax = 0, ay = 0;
            for (let i = 0; i < n; i++) {
                const a = buf[p], b = buf[(p + 1) % N], avg = rho * 0.5 * (a + b);
                const y = g * avg + ax - g * ay; ax = avg; ay = y; // allpass: tunes the fractional part of the period
                buf[p] = y; p = (p + 1) % N;
                let body = 0;
                for (const R of res) { const v = a + R.c * R.y1 - R.r2 * R.y2; R.y2 = R.y1; R.y1 = v; body += v; }
                out[i] = a + 0.004 * body;
            }
            return finish(out, sr, 0.0008, 0.6);
        },
        // finger-picked electric bass: a bright pluck that mellows quickly, long round sustain,
        // and a touch of drive so the notes still come through phone speakers
        electric(sr, f, midi) {
            return pluckedBass(sr, f, { secs: 2.2, fc0: 420, fcAdd: 2600, fcT: 0.07, decay: 1.3, attack: 0.003, drive: 1.6, thump: 0.08, bend: 0 });
        },
        // upright: woodier, shorter, a little slide into pitch and the slap of the string on the board
        upright(sr, f, midi) {
            return pluckedBass(sr, f, { secs: 1.6, fc0: 260, fcAdd: 1500, fcT: 0.035, decay: 0.65, attack: 0.007, drive: 1.2, thump: 0.22, bend: 0.015 });
        },
        // 808: a sine that drops into pitch and rings long, driven for harmonics a phone can play
        sub(sr, f, midi) {
            const secs = 2.2, n = Math.round(secs * sr), out = new Float32Array(n);
            let ph = 0;
            for (let i = 0; i < n; i++) {
                const t = i / sr, fi = f * (1 + 0.7 * Math.exp(-t / 0.03));
                ph += 2 * Math.PI * fi / sr;
                out[i] = Math.tanh(2.4 * (Math.sin(ph) + 0.15 * Math.sin(2 * ph)) * Math.exp(-t / 1.1)) * (t < 0.003 ? 1.4 : 1);
            }
            return finish(out, sr, 0.0015, 0.7);
        },
    };
    RENDER.crunch = RENDER.guitar; // same strings, driven live through an amp (see playKeys)
    function pluckedBass(sr, f, o) {
        const n = Math.round(o.secs * sr), out = new Float32Array(n), K = Math.max(1, Math.min(20, Math.floor(4500 / f)));
        // each partial is a point turning round a circle: one small rotation per sample, re-aimed every block
        const X = new Float64Array(K + 1).fill(1), Y = new Float64Array(K + 1), BLK = 64;
        for (let i0 = 0; i0 < n; i0 += BLK) {
            const t = i0 / sr, fc = o.fc0 + o.fcAdd * Math.exp(-t / o.fcT), env = 0.75 * Math.exp(-t / o.decay) + 0.25 * Math.exp(-t / 0.12);
            const fi = f * (1 - o.bend * Math.exp(-t / 0.03)), i1 = Math.min(n, i0 + BLK);
            for (let k = 1; k <= K; k++) {
                const a = Math.exp(-k * f / fc) / k * env, w = 2 * Math.PI * k * fi / sr, c = Math.cos(w), sn = Math.sin(w);
                let x = X[k], y = Y[k];
                for (let i = i0; i < i1; i++) { const nx = x * c - y * sn; y = x * sn + y * c; x = nx; out[i] += a * y; }
                const r = 1 / Math.hypot(x, y); X[k] = x * r; Y[k] = y * r; // keep it on the circle
            }
        }
        let lp = 0; const T = Math.round(0.012 * sr);
        for (let i = 0; i < T; i++) { lp += 0.08 * (rnd() - lp); out[i] += lp * o.thump * 4 * (1 - i / T); }
        let pk = 0; for (let i = 0; i < n; i++) pk = Math.max(pk, Math.abs(out[i]));
        const d = o.drive, nd = Math.tanh(d);
        for (let i = 0; i < n; i++) out[i] = Math.tanh(d * out[i] / (pk || 1)) / nd;
        return finish(out, sr, o.attack, 0.7);
    }
    const NOTE_BUF = new Map();
    function noteBuf(ctx, tone, midi) {
        const sr = ctx.sampleRate, key = tone + ':' + midi + ':' + sr;
        let b = NOTE_BUF.get(key);
        if (b) { NOTE_BUF.delete(key); NOTE_BUF.set(key, b); return b; }
        const data = RENDER[tone](sr, mtof(midi), midi);
        b = ctx.createBuffer(1, data.length, sr); b.getChannelData(0).set(data);
        NOTE_BUF.set(key, b);
        if (NOTE_BUF.size > 140) NOTE_BUF.delete(NOTE_BUF.keys().next().value);
        return b;
    }
    // one rendered note: start at t, hold for dur, then let go like a hand lifting off
    function playBuf(ctx, out, t, buf, dur, v, release) {
        const s = ctx.createBufferSource(), g = ctx.createGain(), end = t + Math.max(0.05, dur);
        s.buffer = buf; g.gain.setValueAtTime(v, t);
        if (end < t + buf.duration) { g.gain.setValueAtTime(v, end); g.gain.setTargetAtTime(0, end, release / 3); }
        s.connect(g); g.connect(out); s.start(t); s.stop(Math.min(t + buf.duration, end + release * 2) + 0.02);
    }
    function organWave(ctx) {
        let w = ORGAN.get(ctx);
        if (!w) { // drawbars 16' 8' 5 1/3' 4' 2 2/3' 2' on a fundamental an octave down
            const re = new Float32Array(9), im = new Float32Array(9);
            [[1, 0.45], [2, 1], [3, 0.5], [4, 0.6], [6, 0.28], [8, 0.32]].forEach(([k, a]) => { im[k] = a; });
            w = ctx.createPeriodicWave(re, im); ORGAN.set(ctx, w);
        }
        return w;
    }
    const ORGAN = new WeakMap();
    const CURVES = new Map();
    function driveCurve(k) {
        let c = CURVES.get(k);
        if (!c) { c = new Float32Array(1024); for (let i = 0; i < 1024; i++) { const x = i / 511.5 - 1; c[i] = Math.tanh(k * x) / Math.tanh(k); } CURVES.set(k, c); }
        return c;
    }

    // levels that put every tone at about the same loudness in the mix
    const BASS_GAIN = { electric: 0.5, upright: 0.62, sub: 0.42, synth: 0.5 };
    const KEYS_GAIN = { piano: 2.7, epiano: 1.25, organ: 2.4, guitar: 2.3, crunch: 1.1, pad: 1.1, synth: 1.4 };
    function bassNote(ctx, out, t, midi, dur, v, tone) {
        tone = BASS_GAIN[tone] ? tone : 'electric'; v *= BASS_GAIN[tone];
        if (tone === 'synth') { // two detuned saws and a sub square through a squelchy resonant filter
            const f = mtof(midi), end = t + Math.max(0.08, dur);
            const lp = filt(ctx, 'lowpass', 2400, 7), g = ctx.createGain(), sh = ctx.createWaveShaper();
            sh.curve = driveCurve(1.5);
            lp.frequency.setValueAtTime(2600, t); lp.frequency.exponentialRampToValueAtTime(320, t + Math.min(0.18, dur));
            g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.5 * v, t + 0.004);
            g.gain.setValueAtTime(0.5 * v, end - 0.02); g.gain.exponentialRampToValueAtTime(0.0001, end + 0.03);
            for (const [type, mul, det, lvl] of [['sawtooth', 1, -8, 0.5], ['sawtooth', 1, 8, 0.5], ['square', 0.5, 0, 0.35]]) {
                const o = ctx.createOscillator(), og = ctx.createGain(); o.type = type; o.frequency.value = f * mul; o.detune.value = det; og.gain.value = lvl;
                o.connect(og); og.connect(lp); o.start(t); o.stop(end + 0.06);
            }
            lp.connect(sh); sh.connect(g); g.connect(out);
            return;
        }
        playBuf(ctx, out, t, noteBuf(ctx, tone, midi), dur, 0.85 * v, tone === 'sub' ? 0.12 : 0.06);
    }

    function playKeys(ctx, out, t, notes, dur, v, tone, step) {
        if (!KEYS_GAIN[tone]) tone = 'piano';
        const n = notes.length, level = v * KEYS_GAIN[tone] / Math.sqrt(n);
        if (tone === 'organ') {
            const end = t + Math.max(0.06, dur), g = ctx.createGain(), w = organWave(ctx), sh = ctx.createWaveShaper();
            // the wobble of a spinning speaker: a slow vibrato, its own for each chord so nothing is left running
            const lfo = ctx.createOscillator(), vib = ctx.createGain(); lfo.frequency.value = 6.2; vib.gain.value = 7; lfo.connect(vib); lfo.start(t); lfo.stop(end + 0.08);
            sh.curve = driveCurve(1.3);
            g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.32 * level, t + 0.006);
            g.gain.setValueAtTime(0.32 * level, end); g.gain.exponentialRampToValueAtTime(0.0001, end + 0.05);
            for (const m of notes) { const o = ctx.createOscillator(); o.setPeriodicWave(w); o.frequency.value = mtof(m) / 2; vib.connect(o.detune); o.connect(sh); o.start(t); o.stop(end + 0.08); }
            // key click
            const c = noiseSrc(ctx, t, 0.01), cg = envGain(ctx, t, 0.05 * level, 0.0005, 0.006);
            chain(c, filt(ctx, 'bandpass', 2500, 1), cg, out);
            sh.connect(g); g.connect(out);
            return;
        }
        if (tone === 'pad' || tone === 'synth') {
            const pad = tone === 'pad', end = t + Math.max(0.05, dur), lp = filt(ctx, 'lowpass', pad ? 1400 : 3800, pad ? 0.7 : 2.5), g = ctx.createGain();
            const atk = pad ? 0.28 : 0.004, rel = pad ? 0.6 : 0.08, lvl = (pad ? 0.2 : 0.28) * level;
            if (!pad) { lp.frequency.setValueAtTime(4200, t); lp.frequency.exponentialRampToValueAtTime(700, t + 0.16); }
            g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(lvl, t + atk);
            g.gain.setValueAtTime(lvl, Math.max(t + atk, end)); g.gain.exponentialRampToValueAtTime(0.0001, Math.max(t + atk, end) + rel);
            for (const m of notes) for (const det of pad ? [-9, 0, 9] : [-12, 12]) {
                const o = ctx.createOscillator(); o.type = 'sawtooth'; o.frequency.value = mtof(m); o.detune.value = det;
                o.connect(lp); o.start(t); o.stop(Math.max(t + atk, end) + rel + 0.1);
            }
            lp.connect(g); g.connect(out);
            return;
        }
        // rendered tones: piano, electric piano, guitar (strummed: down on the beat, up between)
        const gtr = tone === 'guitar' || tone === 'crunch', up = gtr && step % 4 === 2;
        let dest = out;
        if (tone === 'crunch') { // a small amp: drive, then a speaker cabinet's top-end roll-off
            const sh = ctx.createWaveShaper(), cab = filt(ctx, 'lowpass', 3800, 0.9), g = ctx.createGain();
            sh.curve = driveCurve(5); sh.oversample = '2x'; g.gain.value = 0.55;
            sh.connect(cab); cab.connect(g); g.connect(out); dest = sh;
            // a live context keeps a connected amp alive: unplug it once the chord has rung out
            if (typeof OfflineAudioContext === 'undefined' || !(ctx instanceof OfflineAudioContext)) setTimeout(() => { try { g.disconnect(); } catch (e) { /* gone */ } }, (t - ctx.currentTime + dur + 1.5) * 1000);
        }
        const order = up ? notes.slice().reverse() : notes;
        order.forEach((m, i) => playBuf(ctx, dest, t + (gtr ? i * 0.011 : (i % 2) * 0.003), noteBuf(ctx, tone === 'crunch' ? 'guitar' : tone, m), dur, level * (gtr && up ? 0.8 : 1), tone === 'piano' ? 0.12 : 0.07));
    }

    function voiceChord(chord, g, tone) {
        const q = QUALITIES[chord.quality];
        if (tone === 'guitar' || tone === 'crunch') {
            // an open-position guitar shape: root low, fifth, octave, third, top fifth
            let r = 40 + chord.root; if (r < 43) r += 12;
            if (g.keys.voicing === 'power') return [r, r + 7, r + 12];
            const top = q.iv.length > 3 ? r + q.iv[3] + 12 : r + 19;
            return [r, r + 7, r + 12, r + q.iv[1] + 12, top];
        }
        let ivs = q.iv.slice();
        if (g.keys.voicing === 'power') ivs = [0, 7, 12];
        else if (g.colour && ivs.length === 3) ivs.push(q.minor ? 10 : 11); // lush 7th colours
        let base = 48 + chord.root;
        if (base < 52) base += 12;
        const notes = ivs.map(i => base + i);
        if (tone === 'piano' || tone === 'epiano') notes.unshift(base - 12 + (ivs.length > 3 ? 7 : 0)); // left hand: a low root or fifth under the chord
        return notes;
    }

    /** A quick taste of one tone: a little bass line, or one chord, played straight away. */
    function audition(ctx, out, part, tone, genre) {
        const t = ctx.currentTime + 0.04, g = GENRES[genre] || GENRES.pop;
        if (part === 'bass') [36, 43, 48, 46, 43].forEach((m, i) => bassNote(ctx, out, t + i * 0.24, m, 0.22, 0.85, tone));
        else {
            playKeys(ctx, out, t, voiceChord({ root: 0, quality: 'maj' }, g, tone), 0.9, 0.5, tone, 0);
            playKeys(ctx, out, t + 0.96, voiceChord({ root: 9, quality: 'min' }, g, tone), 1.1, 0.5, tone, 0);
        }
    }

    /** Render the notes a track will use ahead of time, a few at a time, so the first bars don't stutter. */
    function prepare(ctx, track) {
        const g = GENRES[track.genre], bt = toneOf(track, 'bass'), kt = toneOf(track, 'keys'), jobs = [];
        for (const c of track.progression) {
            if (RENDER[bt]) for (const off of [0, 7, 12, 3, 4, 9, 10, -1, 1, 5]) jobs.push([bt, 36 + c.root + off]);
            if (RENDER[kt] && g.keys) for (const m of voiceChord(c, g, kt)) jobs.push([kt === 'crunch' ? 'guitar' : kt, m]);
        }
        const seen = new Set(), todo = jobs.filter(([t, m]) => { const k = t + m; if (seen.has(k)) return false; seen.add(k); return true; });
        return new Promise(res => {
            const next = () => { const t0 = Date.now(); while (todo.length && Date.now() - t0 < 12) { const [t, m] = todo.shift(); noteBuf(ctx, t, m); } if (todo.length) setTimeout(next, 0); else res(); };
            next();
        });
    }

    function buildMaster(ctx, dest, volume) {
        // Bus trim -> glue compressor -> output gain (leaves headroom so loops never clip)
        const trim = ctx.createGain();
        trim.gain.value = 0.55;
        const comp = ctx.createDynamicsCompressor();
        comp.threshold.value = -18; comp.knee.value = 6; comp.ratio.value = 8; comp.attack.value = 0.003; comp.release.value = 0.12;
        const gain = ctx.createGain();
        gain.gain.value = volume;
        trim.connect(comp); comp.connect(gain); gain.connect(dest);
        return { input: trim, gain };
    }

    function swingOffset(track, step, stepDur) {
        const r = track.swing;
        if (r <= 0.5) return 0;
        if (GENRES[track.genre].swingMode === 8) return step % 4 === 2 ? (r - 0.5) * 4 * stepDur : 0;
        return step % 2 === 1 ? (r - 0.5) * 2 * stepDur : 0;
    }

    function drumPatterns(track, lastBar) {
        const g = GENRES[track.genre];
        const pats = { ...g.drums, ...(track.variation % 2 === 1 && g.alt ? g.alt : {}) }; // variations layer over the base kit
        if (track.variation >= 2 && lastBar) {
            // Fill into the top of the loop
            pats.s = (pats.s || '................').slice(0, 12) + 'gxXX';
            if (pats.k) pats.k = pats.k.slice(0, 12) + 'x...';
        }
        return pats;
    }

    function chordAt(track, step) {
        let acc = 0;
        const runs = track.progression;
        for (let i = 0; i < runs.length; i++) {
            const len = runs[i].beats * 4;
            if (step < acc + len) return { chord: runs[i], index: i, stepInChord: step - acc, chordSteps: len, next: runs[(i + 1) % runs.length] };
            acc += len;
        }
        return { chord: runs[0], index: 0, stepInChord: 0, chordSteps: runs[0].beats * 4, next: runs[1 % runs.length] };
    }

    // out is one node, or { drums, bass, keys } nodes for per-layer volume
    const bus = (out, l) => (out && out[l]) || out;
    function scheduleStep(ctx, out, track, layers, step, t) {
        const g = GENRES[track.genre];
        const stepDur = 60 / track.bpm / 4;
        const bar16 = step % 16;
        const lastBar = Math.floor(step / 16) === track.totalSteps / 16 - 1;
        const { chord, stepInChord, chordSteps, next } = chordAt(track, step);

        if (layers.drums) {
            for (const [voice, pat] of Object.entries(drumPatterns(track, lastBar))) {
                const ch = pat[bar16];
                if (ch && ch !== '.') DRUMS[voice](ctx, bus(out, 'drums'), t, VEL[ch] || 0.8);
            }
        }

        if (layers.bass) {
            const root = 36 + chord.root, bt = toneOf(track, 'bass');
            const third = QUALITIES[chord.quality].iv[1];
            if (g.bass === 'walk') {
                if (bar16 % 4 === 0) {
                    const beatIn = stepInChord / 4, beatsIn = chordSteps / 4;
                    let midi;
                    if (beatIn === 0) midi = root;
                    else if (beatIn === beatsIn - 1 && next) midi = 36 + next.root + (next.root % 2 ? -1 : 1); // chromatic approach
                    else midi = root + [third, 7, 12, 7][beatIn % 4];
                    bassNote(ctx, bus(out, 'bass'), t, midi, stepDur * 3.6, 0.85, bt);
                }
            } else {
                const ch = g.bass[bar16];
                if (ch && ch !== '.') {
                    let len = 1;
                    while (bar16 + len < 16 && g.bass[bar16 + len] === '.' && stepInChord + len < chordSteps) len++;
                    const off = { x: 0, f: 7, o: 12, t: third, 6: 9 }[ch] || 0;
                    bassNote(ctx, bus(out, 'bass'), t, root + off, len * stepDur * 0.9, 0.85, bt);
                }
            }
        }

        if (layers.keys && g.keys) {
            const kt = toneOf(track, 'keys'), notes = voiceChord(chord, g, kt), gtr = kt === 'guitar' || kt === 'crunch';
            if (g.keys.mode === 'pad' || kt === 'pad') {
                // held chords; a guitar strums them again half way through a long chord
                const half = gtr && chordSteps >= 16 && stepInChord === 8;
                if (stepInChord === 0 || half) playKeys(ctx, bus(out, 'keys'), t, notes, (half || gtr && chordSteps >= 16 ? 8 : chordSteps) * stepDur, g.keys.vol, kt, half ? 2 : 0);
            } else {
                const ch = g.keys.pat[bar16];
                if (ch && ch !== '.') playKeys(ctx, bus(out, 'keys'), t, notes, Math.max(g.keys.len, { piano: 0.18, epiano: 0.18, organ: 0.15, synth: 0.13 }[kt] || 0), g.keys.vol * (VEL[ch] || 0.8), kt, bar16);
            }
        }
    }

    // ================= Beat engine (real-time scheduler) =================
    class BeatEngine {
        constructor() {
            this.ctx = null;
            this.playing = false;
            this.track = null;
            this.layers = { drums: true, bass: true, keys: true };
            this.volume = 0.8;
            this.onStep = null;
        }
        ensureCtx() {
            if (!this.ctx) {
                this.ctx = new (window.AudioContext || window.webkitAudioContext)();
                this.master = buildMaster(this.ctx, this.ctx.destination, this.volume);
                this.bus = {};
                for (const l of ['drums', 'bass', 'keys']) {
                    const g = this.ctx.createGain();
                    g.gain.value = this.mix ? this.mix[l] : 1;
                    g.connect(this.master.input);
                    this.bus[l] = g;
                }
            }
            return this.ctx;
        }
        setMix(layer, v) {
            this.mix = this.mix || { drums: 1, bass: 1, keys: 1 };
            this.mix[layer] = v;
            if (this.bus && this.bus[layer]) this.bus[layer].gain.setTargetAtTime(v, this.ctx.currentTime, 0.04);
        }
        setVolume(v) {
            this.volume = v;
            if (this.master) this.master.gain.gain.setTargetAtTime(v, this.ctx.currentTime, 0.05);
        }
        start() {
            const ctx = this.ensureCtx();
            ctx.resume();
            this.playing = true;
            this.step = 0;
            this.nextTime = ctx.currentTime + 0.08;
            clearInterval(this.timer);
            this.timer = setInterval(() => this.tick(), 25);
            this.tick();
        }
        stop() {
            this.playing = false;
            clearInterval(this.timer);
            this.timer = null;
        }
        tick() {
            if (!this.playing || !this.track) return;
            const ctx = this.ctx;
            while (this.nextTime < ctx.currentTime + 0.12) {
                const stepDur = 60 / this.track.bpm / 4;
                const step = this.step % this.track.totalSteps;
                const t = this.nextTime + swingOffset(this.track, step, stepDur);
                scheduleStep(ctx, this.bus || this.master.input, this.track, this.layers, step, t);
                const delay = Math.max(0, (t - ctx.currentTime) * 1000);
                setTimeout(() => { if (this.playing && this.onStep) this.onStep(step); }, delay);
                this.nextTime += stepDur;
                this.step = (step + 1) % this.track.totalSteps;
            }
        }
    }

    async function renderLoopWav(track, layers, volume) {
        const stepDur = 60 / track.bpm / 4;
        const loopDur = track.totalSteps * stepDur;
        const loops = Math.max(2, Math.ceil(16 / loopDur));
        const sr = 44100;
        const ctx = new OfflineAudioContext(2, Math.ceil((loops * loopDur + 1) * sr), sr);
        const master = buildMaster(ctx, ctx.destination, volume);
        for (let i = 0; i < track.totalSteps * loops; i++) {
            const step = i % track.totalSteps;
            scheduleStep(ctx, master.input, track, layers, step, 0.02 + i * stepDur + swingOffset(track, step, stepDur));
        }
        return encodeWav(await ctx.startRendering());
    }

    function encodeWav(buf) {
        const chs = buf.numberOfChannels, len = buf.length, sr = buf.sampleRate;
        const data = new DataView(new ArrayBuffer(44 + len * chs * 2));
        const w = (o, s) => { for (let i = 0; i < s.length; i++) data.setUint8(o + i, s.charCodeAt(i)); };
        w(0, 'RIFF'); data.setUint32(4, 36 + len * chs * 2, true); w(8, 'WAVE');
        w(12, 'fmt '); data.setUint32(16, 16, true); data.setUint16(20, 1, true); data.setUint16(22, chs, true);
        data.setUint32(24, sr, true); data.setUint32(28, sr * chs * 2, true); data.setUint16(32, chs * 2, true); data.setUint16(34, 16, true);
        w(36, 'data'); data.setUint32(40, len * chs * 2, true);
        const chans = Array.from({ length: chs }, (_, c) => buf.getChannelData(c));
        let o = 44;
        for (let i = 0; i < len; i++) {
            for (let c = 0; c < chs; c++) {
                const s = clamp(chans[c][i], -1, 1);
                data.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
                o += 2;
            }
        }
        return new Blob([data], { type: 'audio/wav' });
    }

    window.JamEngine = { analyze, BeatEngine, GENRES, NOTE_NAMES, renderLoopWav, chordName, scheduleStep, swingOffset, buildMaster, TONES, DEFAULT_TONES, toneOf, prepare, audition };
})();
