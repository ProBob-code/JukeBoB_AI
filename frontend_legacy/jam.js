/* =====================================================================
   JAM STUDIO
   Record (or upload) a chord progression → detect tempo, key, chords,
   genre and feel → generate a backing loop (drums, bass, keys) to jam on.
   Everything runs in the browser with the Web Audio API; no audio is
   uploaded anywhere.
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
        const acf = new Float32Array(2 * maxLag + 3);
        let acf0 = 0;
        for (let t = 0; t < n; t++) acf0 += o[t] * o[t];
        acf0 /= n;
        for (let L = 1; L < acf.length && L < n; L++) {
            let s = 0;
            for (let t = 0; t + L < n; t++) s += o[t] * o[t + L];
            acf[L] = s / (n - L);
        }
        // Periodicity score with a gentle prior toward common tempos (~110 BPM)
        const score = L => {
            const bpm = 60 * fps / L;
            const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 110) / 0.9, 2));
            return prior * (acf[L] + 0.5 * (acf[2 * L] || 0));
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
            score: f => gauss(f.bpm, 108, 22) * (1 - 0.7 * f.sev) * (0.7 + 0.6 * f.popPattern) * (1 - 0.4 * f.swingAmt) * (f.minor ? 0.8 : 1.1),
        },
        rock: {
            name: 'Rock', emoji: '🎸', swing: 0.5, swingMode: 16,
            drums: { k: 'x.......x.x.....', s: '....X.......X...', h: 'x.x.x.x.x.x.x.x.' },
            alt: { k: 'x.x.....x.x...x.', o: '..............x.', h: 'x.x.x.x.x.x.x...' },
            bass: 'x.x.x.x.x.x.x.x.', keys: { mode: 'pad', vol: 0.3, tone: 'sawtooth', voicing: 'power' },
            score: f => gauss(f.bpm, 132, 24) * (1 - 0.8 * f.sev) * (0.4 + clamp(f.density / 3, 0, 0.8)) * (0.7 + 0.4 * f.bright) * (1 - 0.5 * f.swingAmt),
        },
        lofi: {
            name: 'Lo-fi Hip-hop', emoji: '🌙', swing: 0.6, swingMode: 16, colour: true,
            drums: { k: 'x......x..x.....', s: '....x.......x..g', h: 'x.xgx.x.x.xgx.x.' },
            alt: { k: 'x.......x.x....x', h: 'x.x.x.x.x.x.x.xg', z: '..g...g...g...g.' },
            bass: 'x......x..x.....', keys: { mode: 'pad', vol: 0.5, tone: 'sine' },
            score: f => gauss(f.bpm, 82, 12) * (0.35 + 0.9 * f.sev) * (0.6 + 0.5 * f.swingAmt) * (1.1 - 0.3 * f.bright),
        },
        house: {
            name: 'House', emoji: '🪩', swing: 0.5, swingMode: 16, colour: true,
            drums: { k: 'x...x...x...x...', c: '....x.......x...', o: '..x...x...x...x.', z: 'gggggggggggggggg' },
            alt: { k: 'x...x...x...x...', c: '....x.......x...', o: '..x...x...x...x.', h: 'x.x.x.x.x.x.x.x.' },
            bass: '..x...x...x...x.', keys: { mode: 'stab', pat: '...x..x....x..x.', len: 0.12, vol: 0.4, tone: 'sawtooth' },
            score: f => 1.6 * gauss(f.bpm, 124, 6) * (0.8 + 0.3 * (f.minor ? 1 : 0)) * (0.85 + 0.3 * clamp(f.offbeat, 0, 1)) * (1 - 0.6 * f.swingAmt) * (1 - 0.4 * f.sev),
        },
        funk: {
            name: 'Funk', emoji: '🕺', swing: 0.54, swingMode: 16,
            drums: { k: 'x..x..x...x..x..', s: '....X..g.g..X..g', h: 'XxXxXxXxXxXxXxXx' },
            alt: { k: 'x.x...x..x.x....', s: '....X..g.g.gX..g', h: 'XxXxXxXxXxXxXxXo' },
            bass: 'x..o..x.f.xo..x.', keys: { mode: 'stab', pat: '....x..x......x.', len: 0.08, vol: 0.4, tone: 'sawtooth' },
            score: f => gauss(f.bpm, 104, 12) * (0.35 + f.dom + 0.5 * f.sev) * (0.5 + clamp(f.density / 3, 0, 0.8)) * (f.changeRate < 0.6 ? 1.2 : 0.8) * (1 - 0.5 * f.swingAmt),
        },
        reggae: {
            name: 'Reggae', emoji: '🌴', swing: 0.55, swingMode: 16,
            drums: { k: '........x.......', r: '........x.......', h: 'x.x.x.x.x.x.x.x.' },
            alt: { k: '........x.......', r: '....g...x.......', h: 'x.xxx.x.x.xxx.x.' },
            bass: 'x..x....x.f.x...', keys: { mode: 'stab', pat: '..x...x...x...x.', len: 0.1, vol: 0.45, tone: 'square' },
            score: f => gauss(f.bpm, 78, 12) * (0.3 + clamp((f.offbeat - 0.6) / 0.8, 0, 1)) * (1 - 0.3 * f.sev),
        },
        blues: {
            name: 'Blues Shuffle', emoji: '🎷', swing: 0.67, swingMode: 8,
            drums: { k: 'x.......x.......', s: '....x.......x...', y: 'x.x.x.x.x.x.x.x.' },
            alt: { k: 'x.....x.x.......', s: '....x.......x.g.', y: 'x.x.x.x.x.x.x.x.' },
            bass: 'x.t.f.6.o.6.f.t.', keys: { mode: 'stab', pat: '....x.......x...', len: 0.3, vol: 0.35, tone: 'triangle' },
            score: f => gauss(f.bpm, 105, 30) * (0.15 + 1.4 * f.dom) * (0.5 + 0.6 * f.swingAmt) * (0.6 + 0.6 * f.bluesPattern),
        },
        jazz: {
            name: 'Jazz', emoji: '🎺', swing: 0.67, swingMode: 8, colour: true,
            drums: { y: 'x...x.x.x...x.x.', h: '....g.......g...', k: 'g...g...g...g...' },
            alt: { y: 'x...x.x.x...x.x.', h: '....g.......g...', k: 'g...g...g...g...', s: '......g.......g.' },
            bass: 'walk', keys: { mode: 'stab', pat: 'x.....x.........', len: 0.35, vol: 0.35, tone: 'triangle' },
            score: f => gauss(f.bpm, 130, 45) * (0.15 + 1.3 * f.sev) * (0.4 + 0.6 * f.swingAmt) * (0.7 + 0.6 * f.iiV),
        },
        ballad: {
            name: 'Ballad', emoji: '🕯️', swing: 0.5, swingMode: 16,
            drums: { k: 'x.......x.......', r: '....x.......x...', h: 'g...g...g...g...' },
            alt: { k: 'x.......x.x.....', r: '....x.......x...', h: 'g.g.g.g.g.g.g.g.' },
            bass: 'x.......x.......', keys: { mode: 'pad', vol: 0.55, tone: 'sine' },
            score: f => gauss(f.bpm, 68, 10) * (1 - 0.5 * f.sev) * (1.3 - clamp(f.density / 4, 0, 0.8)),
        },
    };

    function classify(features) {
        const scores = Object.entries(GENRES).map(([id, g]) => ({ id, name: g.name, emoji: g.emoji, raw: Math.max(1e-4, g.score(features)) }));
        const total = scores.reduce((s, x) => s + x.raw, 0);
        scores.forEach(s => { s.pct = s.raw / total; });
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
        const groove = grooveFeatures(env, fps, beats, pk);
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
            minor: key.mode === 'minor',
            sev: sevenBeats / loopBeats,
            dom: domBeats / loopBeats,
            changeRate: loop.runs.length / (loopBeats / 4),
            bright: clamp((centroid - 600) / 2000, 0, 1),
            popPattern: ['I', 'IV', 'V', 'vi'].filter(n => numSet.has(n)).length >= 3 && numSet.has('vi') ? 1 : 0,
            bluesPattern: [...numSet].every(n => ['I', 'IV', 'V'].includes(n)) && domBeats / loopBeats >= 0.5 ? 1 : 0,
            iiV: loop.runs.some((r, i) => r.roman.startsWith('ii') && (loop.runs[(i + 1) % loop.runs.length].roman.startsWith('V'))) ? 1 : 0,
        };
        const genres = classify(features);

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

    function bassNote(ctx, out, t, midi, dur, v) {
        const f = mtof(midi);
        const o1 = ctx.createOscillator(), o2 = ctx.createOscillator();
        o1.type = 'sawtooth'; o1.frequency.value = f;
        o2.type = 'sine'; o2.frequency.value = f;
        const lp = filt(ctx, 'lowpass', 900, 3);
        lp.frequency.setValueAtTime(900, t);
        lp.frequency.exponentialRampToValueAtTime(260, t + Math.min(0.25, dur));
        const g = ctx.createGain();
        const end = t + Math.max(0.08, dur);
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.42 * v, t + 0.01);
        g.gain.setValueAtTime(0.42 * v, end - 0.04);
        g.gain.exponentialRampToValueAtTime(0.0001, end);
        o1.connect(lp); o2.connect(lp); lp.connect(g); g.connect(out);
        o1.start(t); o2.start(t); o1.stop(end + 0.02); o2.stop(end + 0.02);
    }

    function playChord(ctx, out, t, notes, dur, v, tone, attack) {
        const lp = filt(ctx, 'lowpass', tone === 'sawtooth' ? 2600 : 1800);
        const g = ctx.createGain();
        const level = (0.5 * v) / Math.sqrt(notes.length);
        const end = t + Math.max(attack + 0.02, dur);
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(level, t + attack);
        g.gain.setValueAtTime(level, Math.max(t + attack, end - 0.06));
        g.gain.exponentialRampToValueAtTime(0.0001, end + 0.25);
        lp.connect(g); g.connect(out);
        for (const n of notes) {
            for (const detune of [-6, 6]) {
                const o = ctx.createOscillator();
                o.type = tone; o.frequency.value = mtof(n); o.detune.value = detune;
                o.connect(lp);
                o.start(t); o.stop(end + 0.3);
            }
        }
    }

    function voiceChord(chord, g) {
        let ivs = QUALITIES[chord.quality].iv.slice();
        if (g.keys.voicing === 'power') ivs = [0, 7, 12];
        else if (g.colour && ivs.length === 3) ivs.push(QUALITIES[chord.quality].minor ? 10 : 11); // lush 7th colours
        let base = 48 + chord.root;
        if (base < 52) base += 12;
        return ivs.map(i => base + i);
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

    function scheduleStep(ctx, out, track, layers, step, t) {
        const g = GENRES[track.genre];
        const stepDur = 60 / track.bpm / 4;
        const bar16 = step % 16;
        const lastBar = Math.floor(step / 16) === track.totalSteps / 16 - 1;
        const { chord, stepInChord, chordSteps, next } = chordAt(track, step);

        if (layers.drums) {
            for (const [voice, pat] of Object.entries(drumPatterns(track, lastBar))) {
                const ch = pat[bar16];
                if (ch && ch !== '.') DRUMS[voice](ctx, out, t, VEL[ch] || 0.8);
            }
        }

        if (layers.bass) {
            const root = 36 + chord.root;
            const third = QUALITIES[chord.quality].iv[1];
            if (g.bass === 'walk') {
                if (bar16 % 4 === 0) {
                    const beatIn = stepInChord / 4, beatsIn = chordSteps / 4;
                    let midi;
                    if (beatIn === 0) midi = root;
                    else if (beatIn === beatsIn - 1 && next) midi = 36 + next.root + (next.root % 2 ? -1 : 1); // chromatic approach
                    else midi = root + [third, 7, 12, 7][beatIn % 4];
                    bassNote(ctx, out, t, midi, stepDur * 3.6, 0.85);
                }
            } else {
                const ch = g.bass[bar16];
                if (ch && ch !== '.') {
                    let len = 1;
                    while (bar16 + len < 16 && g.bass[bar16 + len] === '.' && stepInChord + len < chordSteps) len++;
                    const off = { x: 0, f: 7, o: 12, t: third, 6: 9 }[ch] || 0;
                    bassNote(ctx, out, t, root + off, len * stepDur * 0.9, 0.85);
                }
            }
        }

        if (layers.keys && g.keys) {
            const notes = voiceChord(chord, g);
            if (g.keys.mode === 'pad') {
                if (stepInChord === 0) playChord(ctx, out, t, notes, chordSteps * stepDur, g.keys.vol, g.keys.tone, 0.08);
            } else {
                const ch = g.keys.pat[bar16];
                if (ch && ch !== '.') playChord(ctx, out, t, notes, g.keys.len, g.keys.vol * (VEL[ch] || 0.8), g.keys.tone, 0.005);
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
            }
            return this.ctx;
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
                scheduleStep(ctx, this.master.input, this.track, this.layers, step, t);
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

    // ================= Demo riffs (for trying JAM without an instrument) =================
    const C = (n, q = 'maj') => ({ root: NOTE_NAMES.indexOf(n), quality: q });
    const DEMOS = [
        { name: 'Pop strum · C–G–Am–F', bpm: 96, bars: [C('C'), C('G'), C('A', 'min'), C('F')], loops: 3, strum: [0, 1, 1.5, 2.5, 3, 3.5], swing: 0 },
        { name: 'Lo-fi keys · Dm7–G7–Cmaj7–Am7', bpm: 80, bars: [C('D', 'min7'), C('G', 'dom7'), C('C', 'maj7'), C('A', 'min7')], loops: 3, strum: [0, 1, 1.67, 2, 3, 3.67], swing: 0, soft: true },
        { name: 'Blues shuffle · A7–D7–E7', bpm: 112, bars: [C('A', 'dom7'), C('A', 'dom7'), C('A', 'dom7'), C('A', 'dom7'), C('D', 'dom7'), C('D', 'dom7'), C('A', 'dom7'), C('A', 'dom7'), C('E', 'dom7'), C('D', 'dom7'), C('A', 'dom7'), C('E', 'dom7')], loops: 2, strum: [0, 0.67, 1, 1.67, 2, 2.67, 3, 3.67] },
        { name: 'House stabs · Am–F–C–G', bpm: 124, bars: [C('A', 'min'), C('F'), C('C'), C('G')], loops: 4, strum: [0, 0.5, 1.5, 2.5, 3.5] },
    ];
    let demoIndex = 0;

    async function renderDemo(demo) {
        const sr = 44100, beat = 60 / demo.bpm;
        const bars = [];
        for (let l = 0; l < demo.loops; l++) bars.push(...demo.bars);
        const dur = bars.length * 4 * beat + 2;
        const ctx = new OfflineAudioContext(1, Math.ceil(dur * sr), sr);
        const out = ctx.createGain();
        out.gain.value = 0.5;
        out.connect(ctx.destination);
        bars.forEach((chord, bi) => {
            const r2 = 40 + ((chord.root - 4 + 12) % 12); // lowest string: E2 and up
            const ivs = QUALITIES[chord.quality].iv;
            const notes = [r2, r2 + 7, r2 + 12, r2 + 12 + ivs[1], r2 + 12 + (ivs[3] ?? 7), r2 + 24];
            demo.strum.forEach((pos, si) => {
                const t = 0.1 + (bi * 4 + pos) * beat;
                const down = si % 2 === 0 || Number.isInteger(pos);
                const order = down ? notes : notes.slice(2).reverse();
                const accent = Number.isInteger(pos) ? 1 : 0.6;
                order.forEach((n, i) => {
                    const st = t + i * (demo.soft ? 0.025 : 0.012);
                    const o = ctx.createOscillator();
                    o.type = 'sawtooth'; o.frequency.value = mtof(n);
                    const lp = ctx.createBiquadFilter();
                    lp.type = 'lowpass';
                    lp.frequency.setValueAtTime(demo.soft ? 1400 : 3200, st);
                    lp.frequency.exponentialRampToValueAtTime(500, st + 0.6);
                    const g = ctx.createGain();
                    const len = Math.min(1.6, beat * 1.8);
                    g.gain.setValueAtTime(0.0001, st);
                    g.gain.exponentialRampToValueAtTime(0.12 * accent, st + 0.004);
                    g.gain.exponentialRampToValueAtTime(0.0001, st + len);
                    o.connect(lp); lp.connect(g); g.connect(out);
                    o.start(st); o.stop(st + len + 0.05);
                });
            });
        });
        return ctx.startRendering();
    }

    // ================= UI controller =================
    const $ = id => document.getElementById(id);
    const engine = new BeatEngine();
    const state = { recording: false, recorder: null, stream: null, chunks: [], startedAt: 0, raf: 0, timer: 0, source: null, analysis: null, recordedBuffer: null, track: null, takeSource: null };
    const MAX_SECONDS = 30;

    const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const notify = (msg, type) => (typeof toast === 'function' ? toast(msg, type) : alert(msg));

    function show(id) {
        ['jam-capture', 'jam-analyzing', 'jam-results'].forEach(x => { $(x).hidden = x !== id; });
    }

    async function toggleRecording() {
        if (state.recording) return stopRecording();
        if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
            notify('Microphone needs HTTPS (or localhost). You can upload a recording instead.', 'error');
            return;
        }
        try {
            state.stream = await navigator.mediaDevices.getUserMedia({
                audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
            });
        } catch (err) {
            notify('Microphone access was blocked — allow it in your browser, or upload a recording.', 'error');
            return;
        }
        stopBeat();
        stopTake();
        const ctx = engine.ensureCtx();
        await ctx.resume();
        state.source = ctx.createMediaStreamSource(state.stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 2048;
        state.source.connect(analyser);

        state.chunks = [];
        state.recorder = new MediaRecorder(state.stream);
        state.recorder.ondataavailable = e => { if (e.data.size) state.chunks.push(e.data); };
        state.recorder.onstop = onRecordingStopped;
        state.recorder.start();
        state.recording = true;
        state.startedAt = performance.now();

        $('jam-rec-btn').classList.add('recording');
        $('jam-rec-title').textContent = 'Recording… play your progression';
        $('jam-rec-sub').textContent = 'Loop it 2–4 times, then tap to stop';
        drawScope(analyser);
        state.timer = setInterval(() => {
            const s = (performance.now() - state.startedAt) / 1000;
            $('jam-rec-timer').textContent = `0:${String(Math.floor(s)).padStart(2, '0')}`;
            $('jam-rec-progress').style.width = `${Math.min(100, (s / MAX_SECONDS) * 100)}%`;
            if (s >= MAX_SECONDS) stopRecording();
        }, 200);
    }

    function stopRecording() {
        if (!state.recording) return;
        state.recording = false;
        clearInterval(state.timer);
        cancelAnimationFrame(state.raf);
        state.recorder.stop();
        state.stream.getTracks().forEach(t => t.stop());
        state.source && state.source.disconnect();
        $('jam-rec-btn').classList.remove('recording');
        $('jam-rec-title').textContent = 'Tap to record';
        $('jam-rec-sub').textContent = 'Play your progression 2–4 times · 10–30 s works best';
        $('jam-rec-progress').style.width = '0%';
    }

    async function onRecordingStopped() {
        const blob = new Blob(state.chunks, { type: state.recorder.mimeType || 'audio/webm' });
        try {
            const buffer = await engine.ensureCtx().decodeAudioData(await blob.arrayBuffer());
            await runAnalysis(buffer, 'your recording');
        } catch (err) {
            notify("Couldn't read that recording: " + err.message, 'error');
            show('jam-capture');
        }
    }

    function drawScope(analyser) {
        const canvas = $('jam-scope');
        const g = canvas.getContext('2d');
        const data = new Float32Array(analyser.fftSize);
        const grad = g.createLinearGradient(0, 0, canvas.width, 0);
        grad.addColorStop(0, '#ff3d8b'); grad.addColorStop(0.5, '#8b5cf6'); grad.addColorStop(1, '#ffb020');
        const loop = () => {
            analyser.getFloatTimeDomainData(data);
            let rms = 0;
            for (const v of data) rms += v * v;
            rms = Math.sqrt(rms / data.length);
            $('jam-level').style.transform = `scale(${1 + Math.min(0.6, rms * 6)})`;
            g.clearRect(0, 0, canvas.width, canvas.height);
            g.lineWidth = 3; g.strokeStyle = grad; g.beginPath();
            for (let i = 0; i < data.length; i += 4) {
                const x = (i / data.length) * canvas.width;
                const y = canvas.height / 2 + data[i] * canvas.height * 1.6;
                i ? g.lineTo(x, y) : g.moveTo(x, y);
            }
            g.stroke();
            state.raf = requestAnimationFrame(loop);
        };
        loop();
    }

    async function loadFile(input) {
        const file = input.files && input.files[0];
        input.value = '';
        if (!file) return;
        try {
            const buffer = await engine.ensureCtx().decodeAudioData(await file.arrayBuffer());
            await runAnalysis(buffer, file.name);
        } catch (err) {
            notify("Couldn't open that file: " + err.message, 'error');
            show('jam-capture');
        }
    }

    async function tryDemo() {
        const demo = DEMOS[demoIndex % DEMOS.length];
        demoIndex++;
        engine.ensureCtx().resume();
        show('jam-analyzing');
        $('jam-analyzing-title').textContent = `Playing in a demo riff: ${demo.name}`;
        const buffer = await renderDemo(demo);
        await runAnalysis(buffer, `demo: ${demo.name}`);
    }

    const tick = ms => new Promise(r => setTimeout(r, ms));

    async function runAnalysis(buffer, label) {
        stopBeat();
        state.recordedBuffer = buffer;
        show('jam-analyzing');
        $('jam-analyzing-title').textContent = `Listening to ${label}…`;
        const steps = [...document.querySelectorAll('#jam-steps li')];
        steps.forEach(s => s.className = '');
        for (let i = 0; i < steps.length; i++) {
            steps[i].className = 'active';
            await tick(380);
            if (i === 1) {
                try {
                    state.analysis = analyze(buffer);
                } catch (err) {
                    notify(err.message, 'error');
                    show('jam-capture');
                    return;
                }
            }
            steps[i].className = 'done';
        }
        buildTrack(state.analysis.genres[0].id);
        renderResults();
        show('jam-results');
    }

    function buildTrack(genre) {
        const a = state.analysis;
        const g = GENRES[genre];
        const prev = state.track;
        let progression = a.progression.map(r => ({ root: r.root, quality: r.quality, beats: r.beats, name: r.name, roman: r.roman }));
        let totalSteps = progression.reduce((s, r) => s + r.beats, 0) * 4;
        // Keep loops a whole number of bars
        if (totalSteps % 16) { progression[progression.length - 1].beats += (16 - (totalSteps % 16)) / 4; totalSteps = progression.reduce((s, r) => s + r.beats, 0) * 4; }
        // Respect a detected swing feel on genres that can swing
        let swing = g.swing;
        if (a.features.swingAmt > 0.6 && g.swing < 0.6 && genre !== 'house' && genre !== 'rock') swing = 0.6;
        state.track = {
            genre,
            bpm: prev ? prev.bpm : a.bpm,
            swing: prev && prev.genre === genre ? prev.swing : swing,
            variation: prev ? prev.variation : 0,
            progression,
            totalSteps,
        };
        engine.track = state.track;
    }

    function renderResults() {
        const a = state.analysis, t = state.track;
        const topGenres = a.genres.slice(0, 3);
        $('jam-results').innerHTML = `
            <div class="jam-summary">
                <div class="jam-card jam-stat">
                    <span class="np-label">Tempo</span>
                    <div class="jam-big"><span id="jam-bpm-readout">${t.bpm}</span><small>BPM</small></div>
                    <p class="muted">${a.beatsDetected} beats tracked · ${a.tempoConfidence > 0.35 ? 'steady groove' : 'loose timing — tweak below if needed'}</p>
                </div>
                <div class="jam-card jam-stat">
                    <span class="np-label">Key</span>
                    <div class="jam-big">${esc(a.key.name.split(' ')[0])}<small>${esc(a.key.mode)}</small></div>
                    <p class="muted">${Math.round(a.key.confidence * 100)}% confident</p>
                </div>
                <div class="jam-card jam-genre">
                    <span class="np-label">Sounds like</span>
                    ${topGenres.map((gn, i) => `
                        <div class="genre-row ${i === 0 ? 'top' : ''}">
                            <span>${gn.emoji} ${esc(gn.name)}</span>
                            <div class="genre-bar"><i style="width:${Math.round(gn.pct * 100)}%"></i></div>
                            <b>${Math.round(gn.pct * 100)}%</b>
                        </div>`).join('')}
                </div>
            </div>

            <div class="jam-card">
                <div class="jam-card-head">
                    <h3>Your progression</h3>
                    <div class="jam-head-actions">
                        <button class="btn btn-tertiary btn-sm" id="jam-take-btn" onclick="Jam.toggleTake()">▶ Hear your take</button>
                        <button class="btn btn-tertiary btn-sm" onclick="Jam.reset()">🎙️ Record again</button>
                    </div>
                </div>
                <div class="chord-timeline" id="jam-chords">
                    ${t.progression.map((c, i) => `
                        <div class="chord-chip" data-i="${i}" style="flex:${c.beats}">
                            <strong>${esc(c.name)}</strong><span>${esc(c.roman)}</span><small>${c.beats / 4 >= 1 ? `${c.beats / 4} bar${c.beats > 4 ? 's' : ''}` : `${c.beats} beats`}</small>
                        </div>`).join('')}
                </div>
                <div class="style-tags">${a.style.map(s => `<span class="style-tag">${esc(s)}</span>`).join('')}</div>
            </div>

            <div class="jam-card beat-studio">
                <div class="jam-card-head">
                    <h3>🥁 Your beat</h3>
                    <span class="muted" id="jam-loop-meta"></span>
                </div>
                <div class="studio-top">
                    <button class="jam-play" id="jam-play" onclick="Jam.togglePlay()" aria-label="Play loop">▶</button>
                    <div class="step-grid" id="jam-grid"></div>
                </div>

                <div class="studio-controls">
                    <div class="ctl ctl-wide">
                        <label>Style</label>
                        <div class="chip-row" id="jam-genres">
                            ${Object.entries(GENRES).map(([id, g]) => `<button class="chip ${id === t.genre ? 'active' : ''}" data-genre="${id}" onclick="Jam.setGenre('${id}')">${g.emoji} ${esc(g.name)}${id === a.genres[0].id ? ' <em>detected</em>' : ''}</button>`).join('')}
                        </div>
                    </div>
                    <div class="ctl">
                        <label>Tempo <b id="jam-bpm-val">${t.bpm}</b> BPM</label>
                        <div class="ctl-inline">
                            <button class="chip" onclick="Jam.scaleTempo(0.5)" title="Half time">½×</button>
                            <input type="range" id="jam-bpm" min="55" max="190" value="${t.bpm}" oninput="Jam.setBpm(this.value)">
                            <button class="chip" onclick="Jam.scaleTempo(2)" title="Double time">2×</button>
                        </div>
                    </div>
                    <div class="ctl">
                        <label>Swing <b id="jam-swing-val">${Math.round(t.swing * 100)}%</b></label>
                        <input type="range" id="jam-swing" min="50" max="75" value="${Math.round(t.swing * 100)}" oninput="Jam.setSwing(this.value)">
                    </div>
                    <div class="ctl">
                        <label>Layers</label>
                        <div class="chip-row">
                            ${['drums', 'bass', 'keys'].map(l => `<button class="chip toggle ${engine.layers[l] ? 'active' : ''}" data-layer="${l}" onclick="Jam.toggleLayer('${l}')">${{ drums: '🥁 Drums', bass: '🎸 Bass', keys: '🎹 Keys' }[l]}</button>`).join('')}
                        </div>
                    </div>
                    <div class="ctl">
                        <label>Volume</label>
                        <input type="range" min="0" max="100" value="${Math.round(engine.volume * 100)}" oninput="Jam.setVolume(this.value)">
                    </div>
                    <div class="ctl ctl-actions">
                        <button class="btn btn-secondary btn-sm" onclick="Jam.newVariation()">🎲 New variation</button>
                        <button class="btn btn-primary btn-sm" id="jam-download" onclick="Jam.download()">⬇ Download loop (.wav)</button>
                    </div>
                </div>
            </div>`;
        renderGrid(0);
        updateLoopMeta();
    }

    function updateLoopMeta() {
        const t = state.track;
        const bars = t.totalSteps / 16;
        const secs = (t.totalSteps * 60 / t.bpm / 4).toFixed(1);
        $('jam-loop-meta').textContent = `${GENRES[t.genre].name} · ${bars} bar loop · ${secs}s · variation ${t.variation + 1}/4`;
    }

    function renderGrid(step) {
        const t = state.track;
        const g = GENRES[t.genre];
        const lastBar = Math.floor(step / 16) === t.totalSteps / 16 - 1;
        const pats = drumPatterns(t, lastBar);
        const merge = keys => Array.from({ length: 16 }, (_, i) => {
            let best = '.';
            for (const k of keys) { const ch = (pats[k] || '')[i]; if (ch && ch !== '.' && (best === '.' || ch === 'X' || (ch === 'x' && best === 'g'))) best = ch; }
            return best;
        }).join('');
        const keysPat = g.keys.mode === 'pad' ? 'x...............' : g.keys.pat;
        const bassPat = g.bass === 'walk' ? 'x...x...x...x...' : g.bass;
        const rows = [
            ['Kick', merge(['k'])],
            ['Snare', merge(['s', 'c', 'r'])],
            ['Hats', merge(['h', 'o', 'y', 'z'])],
            ['Bass', bassPat],
            ['Keys', keysPat],
        ];
        $('jam-grid').innerHTML = rows.map(([name, pat]) => `
            <div class="grid-row"><span>${name}</span>${[...pat].map((ch, i) => `<i class="cell ${ch !== '.' ? 'on ' + (ch === 'g' ? 'ghost' : ch === 'X' ? 'accent' : '') : ''} ${i % 4 === 0 ? 'beat' : ''}" data-col="${i}"></i>`).join('')}</div>`).join('');
    }

    engine.onStep = step => {
        if (!state.track) return;
        if (step % 16 === 0) renderGrid(step);
        const col = step % 16;
        document.querySelectorAll('#jam-grid .cell.playhead').forEach(c => c.classList.remove('playhead'));
        document.querySelectorAll(`#jam-grid .cell[data-col="${col}"]`).forEach(c => c.classList.add('playhead'));
        const { index } = chordAt(state.track, step);
        document.querySelectorAll('#jam-chords .chord-chip').forEach(c => c.classList.toggle('current', +c.dataset.i === index));
    };

    function togglePlay() {
        if (engine.playing) return stopBeat();
        stopTake();
        engine.track = state.track;
        engine.start();
        $('jam-play').classList.add('playing');
        $('jam-play').textContent = '■';
    }

    function stopBeat() {
        engine.stop();
        const b = $('jam-play');
        if (b) { b.classList.remove('playing'); b.textContent = '▶'; }
        document.querySelectorAll('#jam-grid .cell.playhead, #jam-chords .current').forEach(c => c.classList.remove('playhead', 'current'));
    }

    function toggleTake() {
        if (state.takeSource) return stopTake();
        if (!state.recordedBuffer) return;
        stopBeat();
        const ctx = engine.ensureCtx();
        ctx.resume();
        const src = ctx.createBufferSource();
        src.buffer = state.recordedBuffer;
        src.connect(ctx.destination);
        src.onended = () => { if (state.takeSource === src) stopTake(); };
        src.start();
        state.takeSource = src;
        $('jam-take-btn').textContent = '■ Stop your take';
    }

    function stopTake() {
        if (state.takeSource) {
            const s = state.takeSource;
            state.takeSource = null;
            try { s.stop(); } catch (_) { /* already stopped */ }
        }
        const b = $('jam-take-btn');
        if (b) b.textContent = '▶ Hear your take';
    }

    function setGenre(id) {
        buildTrack(id);
        document.querySelectorAll('#jam-genres .chip').forEach(c => c.classList.toggle('active', c.dataset.genre === id));
        $('jam-swing').value = Math.round(state.track.swing * 100);
        $('jam-swing-val').textContent = `${Math.round(state.track.swing * 100)}%`;
        renderGrid(0);
        updateLoopMeta();
    }

    function setBpm(v) {
        state.track.bpm = clamp(Math.round(+v), 55, 190);
        $('jam-bpm-val').textContent = state.track.bpm;
        $('jam-bpm-readout').textContent = state.track.bpm;
        $('jam-bpm').value = state.track.bpm;
        updateLoopMeta();
    }
    const scaleTempo = f => setBpm(state.track.bpm * f);

    function setSwing(v) {
        state.track.swing = clamp(+v, 50, 75) / 100;
        $('jam-swing-val').textContent = `${Math.round(state.track.swing * 100)}%`;
    }

    function toggleLayer(l) {
        engine.layers[l] = !engine.layers[l];
        document.querySelector(`[data-layer="${l}"]`).classList.toggle('active', engine.layers[l]);
    }

    const setVolume = v => engine.setVolume(clamp(+v, 0, 100) / 100);

    function newVariation() {
        state.track.variation = (state.track.variation + 1) % 4;
        renderGrid(0);
        updateLoopMeta();
    }

    async function download() {
        const btn = $('jam-download');
        btn.disabled = true;
        btn.textContent = 'Rendering…';
        try {
            const blob = await renderLoopWav(state.track, engine.layers, engine.volume);
            const a = document.createElement('a');
            const t = state.track;
            a.href = URL.createObjectURL(blob);
            a.download = `jukebob-jam-${t.genre}-${t.bpm}bpm-${t.progression.map(c => c.name).join('-').replace(/#/g, 's')}.wav`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(a.href), 5000);
        } catch (err) {
            notify('Could not render the loop: ' + err.message, 'error');
        } finally {
            btn.disabled = false;
            btn.textContent = '⬇ Download loop (.wav)';
        }
    }

    function reset() {
        stopAll();
        show('jam-capture');
    }

    function stopAll() {
        if (state.recording) stopRecording();
        stopBeat();
        stopTake();
    }

    // Stop audio when leaving the JAM screen
    if (typeof window.backToHome === 'function') {
        const originalBack = window.backToHome;
        window.backToHome = function () { stopAll(); return originalBack.apply(this, arguments); };
    }

    window.Jam = {
        toggleRecording, loadFile, tryDemo, togglePlay, toggleTake, setGenre, setBpm, scaleTempo,
        setSwing, toggleLayer, setVolume, newVariation, download, reset, stopAll,
        // exposed for testing / power users
        analyze, renderDemo, DEMOS, GENRES, engine, get state() { return state; },
        _internals: { prepareSignal, onsetEnvelope, estimateTempo, trackBeats, chromaFrames, beatSync, segment, findLoop, renderLoopWav },
    };
})();
