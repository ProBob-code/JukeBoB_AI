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
    // chords a beat can play but detection doesn't look for: the scale's diminished chords
    const QUAL = Object.assign({}, QUALITIES, {
        dim: { iv: [0, 3, 6], suffix: 'dim', minor: true },
        m7b5: { iv: [0, 3, 6, 10], suffix: 'm7b5', minor: true },
    });
    const chordName = c => NOTE_NAMES[c.root] + QUAL[c.quality].suffix;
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
    const middle = a => { const s = a.slice().sort((x, y) => x - y), h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };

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
        // the loop's first chord starts at block s: the beat it lands on lets a live beat join in the right place
        return { runs, repeats, start: blocks[s] ? blocks[s].start : 0 };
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
        if (QUAL[chord.quality].minor) r = r.replace(/[IV]+/, m => m.toLowerCase());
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
        // grooves you can ask for by name; the riff detector doesn't pick these (they have no fit)
        hiphop: {
            name: 'Hip-hop', emoji: '🎤', swing: 0.56, swingMode: 16, colour: true,
            drums: { k: 'x......x..x.....', s: '....x.......x...', h: 'x.x.x.x.x.x.x.x.' },
            alt: { k: 'x.x....x..x..x..', s: '....x.......x..g', h: 'x.x.x.x.x.x.x...', o: '..............x.' },
            bass: 'x......x..x.....', keys: { mode: 'stab', pat: 'x.....x.....x...', len: 0.5, vol: 0.4, tone: 'triangle' },
        },
        trap: {
            name: 'Trap', emoji: '💎', swing: 0.5, swingMode: 16,
            drums: { k: 'x......x.x......', s: '........x.......', h: 'x.x.x.x.x.x.xxxx' },
            alt: { k: 'x......x.x....x.', c: '........x.......', h: 'xxx.x.x.x.xxx.x.', o: '......x.........' },
            bass: 'x......x.x......', keys: { mode: 'pad', vol: 0.35, tone: 'sine' },
        },
        rnb: {
            name: 'R&B / Neo-soul', emoji: '🌹', swing: 0.58, swingMode: 16, colour: true,
            drums: { k: 'x.......x.x.....', s: '....x.......x...', h: 'x.xgx.xgx.xgx.xg' },
            alt: { k: 'x......xx.x.....', s: '....x..g....x...', h: 'x.xgx.xgx.xgx.xo' },
            bass: 'x.....x...x..x..', keys: { mode: 'pad', vol: 0.5, tone: 'sine' },
        },
    };
    const GENRE_BPM = { pop: 108, rock: 124, lofi: 82, house: 124, funk: 104, reggae: 78, blues: 96, jazz: 132, ballad: 68, hiphop: 92, trap: 140, rnb: 84 };

    // Each genre adds up its reasons (tempo, swing, how notes ring, chord colours...) at the
    // tempo it suits best: a riff felt at half or double time still fits its genre, and the
    // beat is built at that tempo. Scores become shares with a softmax.
    function classify(variants) {
        const scores = Object.entries(GENRES).filter(([, g]) => g.fit).map(([id, g]) => {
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
            beats,                       // seconds into the recording of every beat heard
            loopStart: loop.start || 0,  // the beat the chord loop starts on
            loopBeats,
        };
    }

    /**
     * Where the player is about to be, from analyze() of what the mic heard up to its end:
     * their next beat comes `in` seconds after the end of the recording, and it is beat `beat`
     * of their chord loop (0 = the loop's first chord). `ahead` leaves time to schedule it.
     */
    function nextBeat(a, ahead = 0.15) {
        const bs = a.beats;
        if (!bs || !bs.length || !(a.bpmExact > 0)) return null;
        const P = 60 / a.bpmExact, last = bs.length - 1;
        const k = Math.max(1, Math.ceil((a.duration + ahead - bs[last]) / P));
        const lb = a.loopBeats || 4, idx = last + k;
        // analyze() times a beat by the start of the analysis window it shows in; the strum itself comes
        // about 40 ms into it (measured on plucked riffs from 78 to 135 BPM)
        return { in: bs[last] + k * P + 0.04 - a.duration, beat: ((idx - (a.loopStart || 0)) % lb + lb) % lb, period: P };
    }

    // ================= Follow a player live =================
    // While someone plays with the beat, the mic hears them and also the beat coming back out of
    // the speakers. Follower gets both: the mic, and the beat as it was sent out (ref). It learns
    // how loud and how late the beat comes back into the mic, takes that away, and reads the
    // player's own tempo and timing from what is left. step() turns those into a gentle change of
    // tempo and a small nudge of the beat's timing, so the beat follows a player who slows down
    // or pushes on, without chasing every wobble.
    function combFit(env, from, to, fps, bpm) {
        const P = fps * 60 / bpm, B = 48, h = new Float64Array(B);
        let tot = 0;
        for (let t = from; t < to; t++) {
            const v = env[t];
            if (!v) continue;
            const ph = (t - from) / P;
            h[Math.floor((ph - Math.floor(ph)) * B) % B] += v; tot += v;
        }
        let best = 0, bi = 0;
        for (let i = 0; i < B; i++) { const s = h[(i + B - 1) % B] * 0.5 + h[i] + h[(i + 1) % B] * 0.5; if (s > best) { best = s; bi = i; } }
        const a = h[(bi + B - 1) % B], b = h[bi], c = h[(bi + 1) % B], den = a + b + c, frac = den ? (c - a) / den : 0;
        // how strong the off-beat (half a beat away) is against the beat: near 1, they can't be told apart
        const hi = (bi + B / 2) % B, half = best ? (h[(hi + B - 1) % B] * 0.5 + h[hi] + h[(hi + 1) % B] * 0.5) / best : 0;
        return { score: tot ? best / tot : 0, phase: ((bi + 0.5 + frac) / B) % 1, P, half };
    }
    // the frame of the last beat on a grid fitted over [from, to)
    const top0 = (x, a, b) => { let m = 0; for (let t = a; t < b; t++) m = Math.max(m, x[t]); return m; };
    const lastOnGrid = (g, from, to) => { let t = from + g.phase * g.P; while (t + g.P <= to - 1) t += g.P; return t; };
    function detrendTail(env, R) {
        const n = env.length, out = new Float32Array(n);
        let acc = 0, lo = 0, hi = -1;
        for (let i = 0; i < n; i++) {
            while (hi < Math.min(n - 1, i + R)) acc += env[++hi];
            while (lo < i - R) acc -= env[lo++];
            out[i] = Math.max(0, env[i] - acc / (hi - lo + 1));
        }
        return out;
    }
    // sound is read in six bands; an onset is a band getting louder from one frame to the next
    const BAND_HZ = [150, 300, 600, 1200, 2400, 5000];
    const pct = (arr, q) => { const a = Array.from(arr).sort((x, y) => x - y); return a.length ? a[Math.min(a.length - 1, Math.floor(a.length * q))] : 0; };
    // how the Follower reads and steers (tuned on worker/test/jam-follow.test.mjs)
    const FOLLOW = { gccKeep: 0.6, gccZ: 14, win: 3.5, fast: 2, sub: 1.4, half: 0.7, rate: 0.06, gain: 0.7, odd: 0.12, agree: 0.1, kfSame: 0.06, kf: 0.03, limFast: 0.05, lim: 0.015, kp: 0.45, hold: 0.012 };
    class Follower {
        /** bpm: the tempo the beat starts at. lagHint: seconds from sending a sound to hearing it back in the mic. */
        constructor(sampleRate, o = {}) {
            this.f = Math.max(1, Math.round(sampleRate / 11025));
            this.sr = sampleRate / this.f;
            this.N = 512; this.hop = 128; this.fps = this.sr / this.hop;
            const hz = this.sr / this.N;
            this.edges = BAND_HZ.map(h => Math.min(this.N / 2, Math.round(h / hz)));
            this.win = new Float32Array(this.N);
            for (let i = 0; i < this.N; i++) this.win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (this.N - 1));
            this.re = new Float32Array(this.N); this.im = new Float32Array(this.N);
            // per channel (0 mic, 1 the beat as sent): samples waiting, and band rises per frame
            this.ch = [0, 1].map(() => ({ x: new Float32Array(this.N), fill: 0, acc: 0, cnt: 0, prev: new Float32Array(BAND_HZ.length), rise: [], frames: 0, ri: 0 }));
            // the last ~3 seconds of the sound waves themselves, to time the beat's echo exactly (measureLag)
            this.RAW = 32768; this.raw = [new Float32Array(this.RAW), new Float32Array(this.RAW)];
            this.lagSec = null; this.lagEst = []; this.lagAt = -9; this.lagNew = false; this.gains = 0; this.hist = [];
            this.gcc = null;
            // where each of our beats was sent, in frames (from marks: a silent pulse on every beat)
            this.marks = []; this.markBase = 0; this.at = 0; this.markHi = false;
            // the player's strum next to each of our beats, as they go by: { id: which beat of ours, p: when the mic heard it, in frames }
            this.strums = []; this.strumId = -1;
            this.keep = Math.round(this.fps * 9);
            this.lagHint = o.lagHint == null ? 0.05 : o.lagHint;
            this.bpm = o.bpm || 100;
            this.lo = this.bpm * 0.65; this.hi = this.bpm * 1.45;
            this.est = []; this.lags = []; this.lag = -1; this.gain = null;
            this.since = 0; this.quiet = 0; this.pred = null; this.odd = null;
            this.T = Object.assign({}, FOLLOW, o.tune);
        }
        /**
         * Feed the mic and the beat as sent out (same length; ref may be null before the beat starts).
         * marks, if given, is a silent channel that pulses on each of our beats: it says exactly where our
         * beats are, so an off-beat hat is never taken for one.
         */
        push(mic, ref, marks) {
            const f = this.f, N = this.N, hop = this.hop;
            if (marks) for (let i = 0; i < marks.length; i++) {
                const hi = marks[i] > 0.5;
                if (hi && !this.markHi) this.marks.push((this.at + i) / f / hop);
                this.markHi = hi;
            }
            this.at += mic.length;
            while (this.marks.length && this.marks[0] < this.ch[1].frames - this.keep - 8) { this.marks.shift(); this.markBase++; }
            const M = this.ch[0], R = this.ch[1], n = mic.length;
            for (let i = 0; i < n; i++) {
                M.acc += mic[i]; R.acc += ref ? ref[i] : 0;
                if (++M.cnt < f) continue;
                const a = M.acc / f, b = R.acc / f;
                M.acc = 0; R.acc = 0; M.cnt = 0;
                this.raw[0][M.ri++ & (this.RAW - 1)] = a; this.raw[1][R.ri++ & (this.RAW - 1)] = b;
                this.frameIn(M, a); this.frameIn(R, b);
            }
        }
        frameIn(C, v) {
            C.x[C.fill++] = v;
            if (C.fill === this.N) { this.frame(C); C.x.copyWithin(0, this.hop); C.fill = this.N - this.hop; }
        }
        frame(C) {
            const { re, im, win, N, edges } = this;
            for (let i = 0; i < N; i++) { re[i] = C.x[i] * win[i]; im[i] = 0; }
            fft(re, im);
            const rise = new Float32Array(edges.length);
            let k = 1;
            for (let b = 0; b < edges.length; b++) {
                let s = 0;
                for (; k < edges[b]; k++) s += Math.hypot(re[k], im[k]);
                rise[b] = Math.max(0, s - C.prev[b]); C.prev[b] = s;
            }
            C.rise.push(rise); C.frames++;
            if (C.rise.length > this.keep) C.rise.shift();
        }
        /**
         * How late the beat comes back into the mic, in seconds, read from the sound waves themselves
         * (GCC-PHAT: the two spectra multiplied, whitened, and turned back into a correlation). A guitar's
         * waves never look like a drum's, so a player strumming right on the beat can't be taken for the
         * echo, and the phone's own idea of its delay (often 100-250 ms out) doesn't matter. null: no echo.
         */
        measureLag() {
            const W = this.RAW, N = W * 2, sr = this.sr, M = this.ch[0], R = this.ch[1];
            if (Math.min(M.ri, R.ri) < W) return null;
            const re1 = new Float32Array(N), im1 = new Float32Array(N), re2 = new Float32Array(N), im2 = new Float32Array(N);
            let e1 = 0, e2 = 0;
            for (let i = 0; i < W; i++) {
                const a = this.raw[0][(M.ri - W + i) & (W - 1)], b = this.raw[1][(R.ri - W + i) & (W - 1)];
                re1[i] = a; re2[i] = b; e1 += a * a; e2 += b * b;
            }
            if (e2 < 1e-7 * W || e1 < 1e-9 * W) return null;
            fft(re1, im1); fft(re2, im2);
            // only what a phone speaker plays: below 250 Hz is mostly the room and the player's low strings.
            // Each reading is whitened, then added to the last ones: the echo adds up, the player averages out
            const k0 = Math.round(250 * N / sr), k1 = Math.round(Math.min(4500, sr * 0.45) * N / sr);
            const G = this.gcc || (this.gcc = { r: new Float32Array(N), i: new Float32Array(N) });
            for (let k = 0; k < N; k++) {
                const kk = k <= N / 2 ? k : N - k;
                if (kk < k0 || kk > k1) { re1[k] = 0; im1[k] = 0; continue; }
                const xr = re1[k] * re2[k] + im1[k] * im2[k], xi = im1[k] * re2[k] - re1[k] * im2[k], m = Math.hypot(xr, xi) || 1;
                G.r[k] = this.T.gccKeep * G.r[k] + xr / m; G.i[k] = this.T.gccKeep * G.i[k] + xi / m;
                re1[k] = G.r[k]; im1[k] = -G.i[k]; // conjugated, so a forward transform gives the inverse
            }
            fft(re1, im1);
            const maxL = Math.min(W - 1, Math.round(0.6 * sr)), near = Math.round(0.004 * sr);
            let best = -Infinity, bi = -1, s1 = 0, s2 = 0;
            for (let L = 0; L <= maxL; L++) { const v = re1[L]; s1 += v; s2 += v * v; if (v > best) { best = v; bi = L; } }
            let second = 0;
            for (let L = 0; L <= maxL; L++) if (Math.abs(L - bi) > near && re1[L] > second) second = re1[L];
            // how far the peak stands above the rest, in standard deviations: two unrelated sounds rarely pass 6
            const mean = s1 / (maxL + 1), sd = Math.sqrt(Math.max(1e-30, s2 / (maxL + 1) - mean * mean));
            this.lagZ = (best - mean) / sd;
            if (this.lagZ < this.T.gccZ || best < 1.3 * second) return null;
            const a = bi > 0 ? re1[bi - 1] : best, c = re1[bi + 1], den = a - 2 * best + c, frac = den ? 0.5 * (a - c) / den : 0;
            return Math.max(0, (bi + Math.max(-0.5, Math.min(0.5, frac))) / sr);
        }
        /** Over the last few seconds: is the band with the player? drift: their tempo against ours; phase: how far apart the beats land. */
        together() {
            const H = this.hist.slice(-8), ok = H.filter(h => h.ok), es = H.filter(h => h.e != null).slice(-4).map(h => Math.abs(h.e));
            if (H.length < 8 || ok.length < 6 || es.length < 3 || (this.lagSec == null && this.since < 9)) return { ok: false, drift: null, phase: es.length ? middle(es) : null };
            const drift = middle(ok.map(h => h.b)) / this.bpm - 1, phase = middle(es), bands = H.map(h => h.band);
            // and settled: the band's own tempo hasn't moved over those seconds (a player still slowing down isn't done)
            const steady = Math.max(...bands) / Math.min(...bands) - 1 < 0.015;
            return { ok: Math.abs(drift) < 0.012 && phase < 0.025 && steady && this.realign == null, drift, phase, steady };
        }
        /** Note the player's strum next to each of our beats whose surroundings are all in now (e: the mic, the beat's echo taken out). */
        collect(e, n, base, sync) {
            const P = 60 * this.fps / this.bpm, w = Math.round(P / 5);
            this.sync = sync;
            let top = 0;
            for (let t = 0; t < n; t++) top = Math.max(top, e[t]);
            this.marks.forEach((m, k) => {
                const id = this.markBase + k, at = m - base + sync;
                if (id <= this.strumId || at + w + 1 >= n) return;
                this.strumId = id;
                if (at - w < 1) return;
                let bi = -1;
                for (let t = Math.round(at - w); t <= Math.round(at + w); t++) if (bi < 0 || e[t] > e[bi]) bi = t;
                if (bi <= 0 || bi >= n - 1 || e[bi] < top * 0.15) return;
                const a = e[bi - 1], b = e[bi], c = e[bi + 1], den = a - 2 * b + c;
                this.strums.push({ id, p: base + bi + (den ? clamp(0.5 * (a - c) / den, -0.5, 0.5) : 0) });
                if (this.strums.length > 40) this.strums.shift();
            });
        }
        /**
         * When you're together and it's about to stop listening: the player's tempo as exactly as it can be told,
         * so the band doesn't drift once nobody is steering it. A straight line through the player's strums next to
         * our last 12 seconds of beats is their tempo; where it says their next beat falls, against ours, is the
         * timing still to close (nudge).
         */
        settle() {
            const fps = this.fps, last = this.markBase + this.marks.length - 1, span = Math.round(12 * this.bpm / 60);
            const pts = this.strums.filter(q => q.id > last - span);
            const fit = Q => {
                const mi = Q.reduce((s, q) => s + q.id, 0) / Q.length, mp = Q.reduce((s, q) => s + q.p, 0) / Q.length;
                let sxy = 0, sxx = 0;
                for (const q of Q) { sxy += (q.id - mi) * (q.p - mp); sxx += (q.id - mi) * (q.id - mi); }
                const k = sxx ? sxy / sxx : 0;
                return { k, at: i => mp + k * (i - mi) };
            };
            if (pts.length < 7) return { bpm: this.bpm, nudge: 0 };
            // first a line a few strums taken from the wrong place (an upstroke, the beat's own echo) can't pull
            // (the middle of the slopes between every two), then drop those and fit the rest
            const ks = [];
            for (let a = 0; a < pts.length; a++) for (let b = a + 1; b < pts.length; b++) ks.push((pts[b].p - pts[a].p) / (pts[b].id - pts[a].id));
            const k0 = middle(ks), c0 = middle(pts.map(q => q.p - k0 * q.id));
            const good = pts.filter(q => Math.abs(q.p - (c0 + k0 * q.id)) < 0.025 * fps);
            if (good.length < 7) return { bpm: this.bpm, nudge: 0 };
            let f;
            f = fit(good);
            const bpm = 60 * fps / f.k;
            if (!(Math.abs(bpm / this.bpm - 1) < 0.03)) return { bpm: this.bpm, nudge: 0 };
            this.bpm = bpm;
            // where the player's line puts their beat with our last one, against where ours is heard
            const d = this.marks.length ? (f.at(last) - this.marks[this.marks.length - 1] - (this.sync || 0)) / fps : 0;
            return { bpm, nudge: clamp(d, -0.03, 0.03), n: good.length };
        }
        /** What the mic says about the player right now. */
        read() {
            const fps = this.fps, B = BAND_HZ.length, M = this.ch[0].rise, R = this.ch[1].rise, n = Math.min(M.length, R.length);
            if (n < fps * 2.5) return { ok: false };
            // each band on a common scale, so a loud kick doesn't drown out a strum
            const scale = rows => { const s = []; for (let b = 0; b < B; b++) s.push(pct(rows.map(r => r[b]), 0.97)); const top = Math.max(...s, 1e-9); return s.map(v => Math.max(v, top * 0.02)); };
            const sm = scale(M.slice(0, n)), sr = R.some(r => r.some(v => v > 0)) ? scale(R.slice(0, n)) : null;
            const sum = (rows, s) => { const o = new Float32Array(n); if (!s) return o; for (let t = 0; t < n; t++) { let v = 0; for (let b = 0; b < B; b++) v += rows[t][b] / s[b]; o[t] = v; } return o; };
            const m = sum(M, sm), r = sum(R, sr);
            // our own beat's timing: its loudest hits (the kick, mostly), not every hat
            const rRaw = new Float32Array(n);
            if (sr) for (let t = 0; t < n; t++) { let v = 0; for (let b = 0; b < B; b++) v += R[t][b]; rRaw[t] = v; }
            // 1. the beat in the mic: how late, from the waves (every second until sure, then now and then in
            // case the speakers change), and how loud per band
            if (sr && this.since - this.lagAt >= (this.lagEst.length < 4 ? 1 : 6)) {
                this.lagAt = this.since;
                const l = this.measureLag();
                if (l != null) {
                    this.lagEst.push(l); if (this.lagEst.length > 5) this.lagEst.shift();
                    const md = middle(this.lagEst), agree = this.lagEst.filter(x => Math.abs(x - md) < 0.006).length;
                    if (agree >= 2 && (this.lagSec == null || Math.abs(md - this.lagSec) > 0.012)) {
                        const was = this.lagSec != null ? this.lagSec : this.lagHint;
                        this.realign = Math.abs(md - was) > 0.04 ? this.since : null;
                        this.lagSec = md; this.lagNew = true; this.gains = 0; this.lag = -1;
                    }
                }
            }
            if (sr && (this.lagSec != null || this.lags.length < 6)) {
                let best = -1, bl = 0;
                if (this.lagSec != null) { bl = Math.min(n - 1, Math.round(this.lagSec * fps)); best = 1; }
                else {
                    // no clean measure yet: look only near the delay the device reports. A player strumming in our
                    // rhythm a little off the beat also lines up with it, and must not be taken for the echo
                    const Lmin = Math.max(0, Math.round((this.lagHint - 0.045) * fps)), Lmax = Math.min(n - 1, Math.round((this.lagHint + 0.045) * fps));
                    for (let L = Lmin; L <= Lmax; L++) {
                        let s = 0, mm = 0, rr = 0;
                        for (let t = L; t < n; t++) { const a = m[t], b = r[t - L]; s += a * b; mm += a * a; rr += b * b; }
                        const c = s / (Math.sqrt(mm * rr) || 1);
                        if (c > best) { best = c; bl = L; }
                    }
                }
                // the player only adds to the mic, so in each band the beat's own level is the low end of mic/beat where the beat hits
                const g = [];
                let share = 0, tot = 0;
                for (let b = 0; b < B; b++) {
                    const top = pct(R.map(x => x[b]), 0.97), ratios = [];
                    for (let t = bl + 1; t < n - 1; t++) { const rv = R[t - bl][b]; if (rv > top * 0.3 && rv > 0) ratios.push(Math.max(M[t - 1][b], M[t][b], M[t + 1][b]) / rv); }
                    g.push(ratios.length >= 6 ? pct(ratios, 0.25) : 0);
                }
                for (let t = bl; t < n; t++) for (let b = 0; b < B; b++) { const mv = M[t][b] / sm[b]; tot += mv; share += Math.min(mv, g[b] * R[t - bl][b] / sm[b]); }
                // a real echo of the beat shows at every one of its hits; a player in time only at some
                if (best > 0.2 && share > 0.08 * tot) {
                    if (this.lagSec == null) this.lags.push(bl);
                    this.gains++;
                    this.gain = this.gain && this.gains > 1 ? this.gain.map((v, b) => 0.7 * v + 0.3 * g[b]) : g;
                }
                // use the first reading at once (until then the player can't be heard apart from the beat), then the middle one
                if (this.lagSec != null) { if (this.lag < 0) this.echoAt = this.since; this.lag = bl; }
                else if (this.lags.length) { if (this.lag < 0) this.echoAt = this.since; this.lag = this.lags.slice().sort((a, b) => a - b)[this.lags.length >> 1]; }
            }
            // 2. take the beat away: what is left is the player
            const L = this.lag, e = new Float32Array(n);
            for (let t = 0; t < n; t++) {
                let v = 0;
                for (let b = 0; b < B; b++) {
                    let rv = 0;
                    if (L >= 0 && this.gain) for (let d = -1; d <= 1; d++) { const j = t - L + d; if (j >= 0 && j < n && R[j][b] > rv) rv = R[j][b]; }
                    v += Math.max(0, M[t][b] - (L >= 0 && this.gain ? this.T.sub * this.gain[b] * rv : 0)) / sm[b];
                }
                e[t] = v;
            }
            this.collect(e, n, this.ch[1].frames - n, this.lagSec != null ? this.lagSec * fps : L >= 0 ? L : this.lagHint * fps);
            const W = Math.min(n, Math.round(fps * this.T.win)), from = n - W;
            let et = 0, mt = 0;
            for (let t = from; t < n; t++) { et += e[t]; mt += m[t]; }
            if (!(et > 0) || et < 0.1 * mt) return { ok: false, quiet: true };
            // only the clear rises count: a ringing chord's small wobbles are not beats
            const th = pct(e.subarray(from), 0.8) * 0.5;
            for (let t = 0; t < n; t++) e[t] = Math.max(0, e[t] - th);
            // 3. the player's tempo near the one we have (never double or half), and their last beat
            const cur = this.bpm;
            let bb = cur, bs = -1, bg = null;
            const tryB = b => { const g = combFit(e, from, n, fps, b), s = g.score * gauss(Math.log2(b / cur), 0, 0.22); if (s > bs) { bs = s; bb = b; bg = g; } };
            for (let b = cur * 0.84; b <= cur * 1.19; b += 0.25) tryB(b);
            for (let b = bb - 0.25; b <= bb + 0.25; b += 0.03) tryB(b);
            if (bg.score < 0.25) return { ok: false, conf: bg.score };
            // the last few seconds alone answer faster while the player is changing tempo
            const f3 = n - Math.min(n, Math.round(fps * this.T.fast));
            let b3 = bb, s3 = -1;
            for (let b = bb * 0.92; b <= bb * 1.08; b += 0.1) { const g = combFit(e, f3, n, fps, b), sc = g.score * gauss(Math.log2(b / bb), 0, 0.1); if (sc > s3) { s3 = sc; b3 = b; } }
            if (combFit(e, f3, n, fps, b3).score > 0.32 && Math.abs(b3 / bb - 1) > 0.025) bb = b3;
            // 4. timing: the player's last beat against ours, as the mic hears ours. Our own beat is a clean
            // signal, so its last strong hit is simply the latest loud peak of what we sent out
            const W2 = Math.min(n, Math.round(fps * 2.5)), f2 = n - W2, gm = combFit(e, f2, n, fps, bb);
            let ours = -1;
            if (sr && this.marks.length) {
                // the beat's own sound nearest our last mark: the frames whose window holds the mark
                const base = this.ch[1].frames - n;
                for (let i = this.marks.length - 1; i >= 0 && ours < 0; i--) {
                    const m = this.marks[i] - base;
                    if (m > n - 1 || m < f2) continue;
                    let best = -1;
                    for (let t = Math.max(f2, Math.floor(m - this.N / this.hop)); t <= Math.min(n - 1, Math.ceil(m) + 1); t++) if (best < 0 || rRaw[t] > rRaw[best]) best = t;
                    if (best >= 0 && rRaw[best] > 0) ours = best;
                }
            } else if (sr) {
                let top = 0;
                for (let t = f2; t < n; t++) top = Math.max(top, rRaw[t]);
                for (let t = n - 2; t > f2 && ours < 0; t--) if (rRaw[t] > top * 0.5 && rRaw[t] >= rRaw[t - 1] && rRaw[t] > rRaw[t + 1]) ours = t;
            }
            let err = null;
            if (ours >= 0 && top0(rRaw, f2, n) > 0 && gm.score > 0.22) {
                const sync = this.lagSec != null ? this.lagSec * fps : L >= 0 ? L : this.lagHint * fps, P = 60 * fps / cur;
                let d = lastOnGrid(gm, f2, n) - ours - sync;
                d = ((d % P) + P * 1.5) % P - P / 2;
                // the player's in-between strums can be taken for the beat. When their off-beat is nearly as
                // strong as the beat, the half that carries on from the last reading wins
                const H = P / 2, want = this.pred != null ? this.pred * fps : 0;
                if (gm.half > this.T.half) {
                    const alt = d > 0 ? d - H : d + H;
                    if (Math.abs(alt - want) < Math.abs(d - want)) d = alt;
                }
                err = d / fps;
            }
            return { ok: true, bpm: bb, conf: bg.score, err };
        }
        /** Call about twice a second with the seconds since the last call. */
        step(dt) {
            this.since += dt;
            const a = this.read();
            let nudge = 0, heard = null;
            const lagNew = this.lagNew;
            // the beat's real delay was just measured: earlier timings were against the phone's guess. Start
            // over, and let the next readings pull the band onto the player quickly
            if (lagNew) { this.lagNew = false; if (this.realign != null) { this.pred = null; this.odd = null; this.echoAt = this.since; this.hist = []; this.strums = []; } }
            if (a.ok) {
                this.quiet = 0;
                this.est.push(a.bpm);
                if (this.est.length > 5) this.est.shift();
                // a player who really changed tempo reads off to the same side three times running: follow
                // them quickly (the last two readings). Otherwise they're steady: aim for the middle of the
                // last few readings, and hold still while that is within a beat or so of where we are
                const E3 = this.est.slice(-3), dz = this.bpm * this.T.hold;
                const moved = E3.length === 3 && (E3.every(b => b > this.bpm + dz) || E3.every(b => b < this.bpm - dz));
                let tgt = moved ? (E3[1] + E3[2]) / 2 : middle(this.est);
                if (!moved && Math.abs(tgt - this.bpm) < dz) tgt = this.bpm;
                const max = this.bpm * this.T.rate * dt;
                let next = this.bpm + clamp((tgt - this.bpm) * this.T.gain, -max, max);
                let err = a.err;
                if (err != null && this.pred != null) {
                    // one reading far from the last is more likely a misread than the player jumping: wait for a second
                    // two odd readings in a row on the same side are believed: the player really moved
                    const far = Math.abs(err - this.pred) > this.T.odd;
                    if (far && !(this.odd != null && Math.sign(this.odd - this.pred) === Math.sign(err - this.pred) && Math.abs(err - this.odd) < this.T.agree)) { this.odd = err; err = null; }
                    else this.odd = null;
                }
                if (err != null) {
                    // a player who keeps landing late is slowing down (early: speeding up), before the tempo shows it
                    const P = 60 / this.bpm, same = this.pred != null && Math.sign(this.pred) === Math.sign(err) && Math.abs(err) > 0.03;
                    next *= 1 - clamp(err / P, -0.15, 0.15) * (same ? this.T.kfSame : this.T.kf);
                    // pull in fast in the first seconds or while it keeps drifting one way, otherwise only small nudges.
                    // Clearly apart (more than 60 ms, twice believed): close most of the gap now, not over many seconds
                    const lim = this.since < 5 || this.since - (this.echoAt || 0) < 5 || same ? this.T.limFast : this.T.lim;
                    if (this.realign != null && (this.since - this.realign > 6 || Math.abs(err) < 0.04)) this.realign = null;
                    nudge = this.realign != null && Math.abs(err) > 0.06 && (same || this.pred == null) ? clamp(err * 0.8, -0.09, 0.09) : clamp(err * this.T.kp, -lim, lim);
                    this.pred = err - nudge;
                    heard = err;
                }
                this.bpm = clamp(next, this.lo, this.hi);
            } else if (a.quiet) { this.quiet += dt; if (this.quiet > 2) this.pred = null; }
            this.hist.push({ t: this.since, ok: !!a.ok, b: a.ok ? a.bpm : null, e: heard, band: this.bpm });
            if (this.hist.length > 16) this.hist.shift();
            const tg = this.together();
            return { bpm: this.bpm, nudge, following: !!a.ok, quiet: this.quiet, echo: this.lag >= 0, conf: a.conf || 0,
                lag: this.lagSec, lagNew, together: tg.ok, drift: tg.drift, phase: tg.phase };
        }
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


    // ================= Drum kits: every hit rendered once, the way that drum makes its sound =================
    // RBJ biquad, one sample at a time: what the drum, string and reverb models filter with
    function biquad(type, f, q, sr) {
        const w = 2 * Math.PI * Math.min(f, sr * 0.45) / sr, cw = Math.cos(w), al = Math.sin(w) / (2 * q);
        let b0, b1, b2;
        if (type === 'lp') { b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = b0; }
        else if (type === 'hp') { b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = b0; }
        else { b0 = al; b1 = 0; b2 = -al; }
        const a0 = 1 + al, a1 = -2 * cw / a0, a2 = (1 - al) / a0;
        b0 /= a0; b1 /= a0; b2 /= a0;
        let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
        return x => { const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = x; y2 = y1; y1 = y; return y; };
    }
    const DRUM_RENDER = {
        // a drum head: a sine that drops fast into its pitch, the beater's click on top, a little drive
        kick(sr, o) {
            const n = Math.round(o.len * sr), out = new Float32Array(n), bp = biquad('bp', o.clickF, 0.9, sr), d = Math.tanh(o.drive);
            let ph = 0;
            for (let i = 0; i < n; i++) {
                const t = i / sr, f = o.f1 + (o.f0 - o.f1) * Math.exp(-t / o.pt);
                ph += 2 * Math.PI * f / sr;
                const body = Math.sin(ph) * (0.8 * Math.exp(-t / o.decay) + 0.2 * Math.exp(-t / (o.decay * 0.25)));
                const click = t < 0.015 ? bp(rnd()) * Math.exp(-t / 0.002) * o.click * 3 : 0;
                out[i] = Math.tanh(o.drive * (body + click)) / d;
            }
            return out;
        },
        // the shell rings at two pitches; the wires under the head buzz as filtered noise, with a crack first
        snare(sr, o) {
            const n = Math.round(o.len * sr), out = new Float32Array(n), bp = biquad('bp', o.nf, 0.6, sr), hp = biquad('hp', o.hp, 0.7, sr);
            let p1 = 0, p2 = 0;
            for (let i = 0; i < n; i++) {
                const t = i / sr;
                p1 += 2 * Math.PI * o.f1 * (1 + 0.4 * Math.exp(-t / 0.008)) / sr; p2 += 2 * Math.PI * o.f2 / sr;
                const tone = (0.75 * Math.sin(p1) + 0.35 * Math.sin(p2)) * Math.exp(-t / o.td);
                const wires = hp(bp(rnd())) * 2.2 * (Math.exp(-t / o.nd) + 0.8 * Math.exp(-t / 0.012));
                out[i] = Math.tanh(1.6 * (tone * o.tone + wires * o.noise));
            }
            return out;
        },
        // a few hands a hair apart, then the room
        clap(sr, o) {
            const n = Math.round(o.len * sr), out = new Float32Array(n), bp = biquad('bp', o.bp, 0.9, sr), hp = biquad('hp', 600, 0.7, sr);
            for (let i = 0; i < n; i++) {
                const t = i / sr; let e = 0;
                for (const b of [0, 0.009, 0.019, 0.031]) if (t >= b) e = Math.max(e, Math.exp(-(t - b) / 0.0045));
                if (t >= 0.031) e = Math.max(e, 0.7 * Math.exp(-(t - 0.031) / o.tail));
                out[i] = hp(bp(rnd())) * e * 2;
            }
            return out;
        },
        rim(sr, o) {
            const n = Math.round(o.len * sr), out = new Float32Array(n), bp = biquad('bp', 2500, 1, sr);
            for (let i = 0; i < n; i++) {
                const t = i / sr;
                out[i] = (0.6 * Math.sin(2 * Math.PI * o.f1 * t) + 0.4 * Math.sin(2 * Math.PI * o.f2 * t)) * Math.exp(-t / 0.018) + bp(rnd()) * Math.exp(-t / 0.004) * 0.6;
            }
            return out;
        },
        // cymbals: six square waves at clashing ratios (how drum machines make metal), plus hiss, filtered high
        metal(sr, o) {
            const n = Math.round(o.len * sr), out = new Float32Array(n), R = [2, 3, 4.16, 5.43, 6.79, 8.21], ph = new Float64Array(6);
            const bp = biquad('bp', o.bp, o.q, sr), h1 = biquad('hp', o.hp, 0.7, sr), h2 = biquad('hp', o.hp, 0.7, sr);
            for (let i = 0; i < n; i++) {
                const t = i / sr; let x = 0;
                for (let k = 0; k < 6; k++) { ph[k] += o.base * R[k] / sr; if (ph[k] >= 1) ph[k] -= 1; x += ph[k] < 0.5 ? 1 : -1; }
                x = x / 6 + rnd() * o.noise;
                let y = h2(h1(bp(x))) * 1.5 * Math.exp(-t / o.decay);
                if (o.bell) y += o.bell * (Math.sin(2 * Math.PI * 760 * t) + 0.7 * Math.sin(2 * Math.PI * 1180 * t)) * Math.exp(-t / 0.6) * 0.3;
                out[i] = y;
            }
            return out;
        },
        shaker(sr, o) {
            const n = Math.round(o.len * sr), out = new Float32Array(n), h1 = biquad('hp', o.hp, 0.7, sr), h2 = biquad('hp', o.hp, 0.7, sr);
            for (let i = 0; i < n; i++) { const t = i / sr; out[i] = h2(h1(rnd())) * (1 - Math.exp(-t / 0.012)) * Math.exp(-t / 0.035); }
            return out;
        },
    };
    const KIT_BASE = {
        k: { kind: 'kick', f0: 125, f1: 52, pt: 0.03, decay: 0.3, click: 0.7, clickF: 3800, drive: 1.5, len: 0.7 },
        s: { kind: 'snare', f1: 185, f2: 335, td: 0.085, nd: 0.19, nf: 4200, hp: 900, tone: 0.5, noise: 1, len: 0.5 },
        c: { kind: 'clap', bp: 1300, tail: 0.14, len: 0.45 },
        r: { kind: 'rim', f1: 840, f2: 1650, len: 0.12 },
        h: { kind: 'metal', base: 46, decay: 0.035, bp: 10500, q: 0.9, hp: 7500, noise: 0.35, len: 0.2 },
        o: { kind: 'metal', base: 46, decay: 0.32, bp: 9500, q: 0.8, hp: 6500, noise: 0.35, len: 0.9 },
        y: { kind: 'metal', base: 58, decay: 0.95, bp: 7800, q: 0.5, hp: 3800, noise: 0.2, bell: 0.3, len: 1.8 },
        z: { kind: 'shaker', hp: 6000, len: 0.12 },
    };
    const KIT_DIFF = {
        acoustic: {},
        // sampled off old records: rounder kick, fat snare, everything a little dull
        dusty: { lp: 6500, k: { f0: 100, f1: 47, pt: 0.05, decay: 0.42, click: 0.35, clickF: 1800, drive: 2.6 }, s: { f1: 205, f2: 270, td: 0.12, nd: 0.21, nf: 2600, hp: 550, tone: 0.75, noise: 0.8 }, h: { decay: 0.045, bp: 8000, hp: 6000 } },
        // the drum machine: a long booming kick, a thin snare, tiny hats
        '808': { k: { f0: 150, f1: 46, pt: 0.05, decay: 0.85, click: 0.12, clickF: 1200, drive: 1.9, len: 1.5 }, s: { f1: 180, f2: 330, td: 0.07, nd: 0.16, nf: 6500, hp: 1800, tone: 0.45, noise: 1 }, c: { bp: 1100, tail: 0.2 }, h: { base: 40, decay: 0.028 }, o: { base: 40, decay: 0.26 } },
        // its cousin for house: a punchy kick with a clicky top, a bright snare, longer open hats
        electronic: { k: { f0: 230, f1: 50, pt: 0.018, decay: 0.36, click: 0.9, clickF: 5200, drive: 2.2 }, s: { f1: 195, f2: 350, td: 0.06, nd: 0.21, nf: 7200, hp: 2200, tone: 0.4, noise: 1.1 }, o: { decay: 0.45 } },
    };
    const DRUM_PEAK = { k: 0.95, s: 0.72, c: 0.6, r: 0.42, h: 0.3, o: 0.28, y: 0.26, z: 0.18 };
    const DRUM_BUF = new Map();
    function drumBuf(ctx, kit, v) {
        const sr = ctx.sampleRate, key = kit + ':' + v + ':' + sr;
        let b = DRUM_BUF.get(key);
        if (b) return b;
        const D = KIT_DIFF[kit], o = Object.assign({}, KIT_BASE[v], D[v] || {});
        seedN = 777 + v.charCodeAt(0) * 31; // the same hit every time it's rendered
        const data = DRUM_RENDER[o.kind](sr, o);
        if (D.lp) { const f = biquad('lp', D.lp, 0.7, sr); for (let i = 0; i < data.length; i++) data[i] = f(data[i]); }
        finish(data, sr, 0.0004, DRUM_PEAK[v]);
        b = ctx.createBuffer(1, data.length, sr); b.getChannelData(0).set(data);
        DRUM_BUF.set(key, b);
        return b;
    }
    // hats sit a little right, the ride a little left, as on a real kit seen from the front
    const DRUM_PAN = { h: 0.22, o: 0.22, y: -0.28, z: 0.35, r: -0.1 };
    const PANS = new WeakMap(), CHOKE = new WeakMap();
    function panTo(ctx, out, p) {
        let m = PANS.get(out); if (!m) { m = {}; PANS.set(out, m); }
        if (!m[p]) { const n = ctx.createStereoPanner(); n.pan.value = p; n.connect(out); m[p] = n; }
        return m[p];
    }
    function drumHit(ctx, out, kit, v, t, vel) {
        const S = SAMPLED.kit[kit] && sampled(ctx, 'kit', SAMPLED.kit[kit]);
        if (S && hitSample(ctx, out, S, SAMPLED.kit[kit], v, t, vel)) return;
        if (!KIT_DIFF[kit] || !KIT_BASE[v]) { DRUMS[v](ctx, out, t, vel); return; }
        const src = ctx.createBufferSource(), g = ctx.createGain(), p = DRUM_PAN[v];
        src.buffer = drumBuf(ctx, kit, v);
        src.playbackRate.value = 1 + rnd() * 0.008; // no two hits quite the same
        g.gain.value = Math.pow(vel, 1.4);
        src.connect(g); g.connect(p && ctx.createStereoPanner ? panTo(ctx, out, p) : out);
        src.start(t);
        // a closed hat stops the open one ringing, like the foot closing the pedal
        if (v === 'o') CHOKE.set(out, { g, t });
        if (v === 'h') { const c = CHOKE.get(out); if (c && c.t < t) { c.g.gain.setTargetAtTime(0, t, 0.012); CHOKE.delete(out); } }
    }

    // ================= Pads: held chords that sit behind the band =================
    const PADS_GAIN = { warm: 1, strings: 0.85, choir: 1.2, glass: 0.75 };
    function playPad(ctx, out, t, chord, dur, v, tone) {
        if (!PADS_GAIN[tone]) return;
        const q = QUAL[chord.quality];
        let base = 60 + chord.root; if (base > 65) base -= 12;
        const notes = q.iv.map(i => base + i); if (notes.length === 3) notes.push(base + 12);
        const atk = { warm: 0.5, strings: 0.35, choir: 0.45, glass: 0.03 }[tone], rel = { warm: 1.2, strings: 0.9, choir: 1, glass: 1.4 }[tone];
        const end = t + Math.max(atk + 0.05, dur), stopAt = end + rel * 1.8, lvl = v * PADS_GAIN[tone] * 0.14 / Math.sqrt(notes.length);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(lvl, t + atk);
        if (tone === 'glass') g.gain.setTargetAtTime(lvl * 0.55, t + atk, 0.4);
        g.gain.setTargetAtTime(0.0001, end, rel / 3);
        g.connect(out);
        // a real string section or choir, when its recordings are in: each part comes in a moment after the last
        const S = SAMPLED.pads[tone] && sampled(ctx, 'tonal', SAMPLED.pads[tone]);
        if (S) {
            g.gain.cancelScheduledValues(t); g.gain.setValueAtTime(1, t); g.gain.setTargetAtTime(0.0001, end, rel / 3);
            notes.forEach((m, i) => playSample(ctx, g, t + i * 0.018, S, SAMPLED.pads[tone], m, end - t, lvl, rel, { atk: atk * 0.8 }));
            return;
        }
        const lfo = (hz, depth, to, delay) => { // a slow wobble; vibrato fades in like a player's
            const o = ctx.createOscillator(), d = ctx.createGain(); o.frequency.value = hz;
            if (delay) { d.gain.setValueAtTime(0, t); d.gain.linearRampToValueAtTime(depth, t + delay); } else d.gain.value = depth;
            o.connect(d); to.forEach(x => d.connect(x)); o.start(t); o.stop(stopAt); return o;
        };
        const oscs = [];
        const osc = (type, hz, det, dest, lv) => { const o = ctx.createOscillator(), og = ctx.createGain(); o.type = type; o.frequency.value = hz; o.detune.value = det; og.gain.value = lv; o.connect(og); og.connect(dest); o.start(t); o.stop(stopAt); oscs.push(o); return o; };
        if (tone === 'warm') {
            const lp = filt(ctx, 'lowpass', 1100, 0.9); lp.connect(g);
            for (const m of notes) for (const det of [-10, 0, 10]) osc('sawtooth', mtof(m), det, lp, 0.6);
            lfo(0.18, 380, [lp.frequency]);
        } else if (tone === 'strings') {
            const lp = filt(ctx, 'lowpass', 3400, 0.6), hp = filt(ctx, 'highpass', 220, 0.7); lp.connect(hp); hp.connect(g);
            for (const m of notes) for (const det of [-7, 7]) osc('sawtooth', mtof(m), det, lp, 0.6);
            lfo(5.2, 7, oscs.map(o => o.detune), 0.6);
        } else if (tone === 'choir') {
            // a voice singing "ah": its two strongest formants
            const f1 = filt(ctx, 'bandpass', 760, 5), f2 = filt(ctx, 'bandpass', 1150, 6), lp = filt(ctx, 'lowpass', 3000, 0.7), mix = ctx.createGain();
            mix.gain.value = 3.2; mix.connect(f1); mix.connect(f2); f1.connect(lp); f2.connect(lp); lp.connect(g);
            for (const m of notes) { osc('sawtooth', mtof(m), -5, mix, 0.5); osc('sawtooth', mtof(m), 6, mix, 0.5); osc('sine', mtof(m), 0, g, 0.5); }
            lfo(4.8, 9, oscs.map(o => o.detune), 0.5);
        } else {
            const lp = filt(ctx, 'lowpass', 5200, 0.7); lp.connect(g);
            for (const m of notes) { osc('sine', mtof(m), 0, lp, 0.8); osc('triangle', mtof(m) * 2, 4, lp, 0.35); }
        }
    }

    // ================= Meters =================
    const METERS = { '4/4': { beats: 4, steps: 16 }, '3/4': { beats: 3, steps: 12 }, '6/8': { beats: 3, steps: 12 } };
    const meterOf = track => (METERS[track.meter] ? track.meter : '4/4');
    const barSteps = track => METERS[meterOf(track)].steps;
    // grooves for the other meters, shared by every genre (with its ride or clap when it uses one)
    const METER_PATS = {
        '3/4': { drums: { k: 'x...........', s: '....x...x...', h: 'x.x.x.x.x.x.' }, alt: { k: 'x.......x...', s: '....x...x..g', h: 'x.xgx.xgx.xg' }, bass: 'x.......f...', stab: '....x...x...' },
        '6/8': { drums: { k: 'x.........x.', s: '......x.....', h: 'x.x.x.x.x.x.' }, alt: { k: 'x.....x...x.', s: '......x....g', h: 'x.x.x.x.x.xx' }, bass: 'x.....f.....', stab: '..x.x...x.x.' },
    };
    const bassPat = (track, g) => (meterOf(track) === '4/4' || g.bass === 'walk' ? g.bass : METER_PATS[meterOf(track)].bass);
    const stabPat = (track, g) => (meterOf(track) === '4/4' ? g.keys.pat : METER_PATS[meterOf(track)].stab);

    // ================= Bass and keys voices =================

    // Real instruments, modelled: each note of a plucked or struck tone is rendered once into
    // a buffer (cached per note) the way the instrument makes it, then played. Held tones
    // (organ, pad, synth) run live. Every tone is pick-able; 'auto' uses the genre's own.
    const TONES = {
        bass: [
            { id: 'electric', name: 'Finger bass' }, { id: 'slap', name: 'Slap bass' }, { id: 'upright', name: 'Upright bass' },
            { id: 'sub', name: '808 sub' }, { id: 'synth', name: 'Synth bass' },
        ],
        keys: [
            { id: 'piano', name: 'Grand piano' }, { id: 'epiano', name: 'Rhodes' }, { id: 'clav', name: 'Clavinet' }, { id: 'organ', name: 'Organ' },
            { id: 'guitar', name: 'Clean guitar' }, { id: 'crunch', name: 'Crunch guitar' }, { id: 'pad', name: 'Synth pad' }, { id: 'synth', name: 'Synth stab' },
        ],
        pads: [
            { id: 'none', name: 'No pads' }, { id: 'warm', name: 'Warm pad' }, { id: 'strings', name: 'Strings' },
            { id: 'choir', name: 'Choir' }, { id: 'glass', name: 'Glass pad' },
        ],
        kit: [
            { id: 'acoustic', name: 'Studio kit' }, { id: 'dusty', name: 'Dusty boom-bap' }, { id: '808', name: '808' },
            { id: 'electronic', name: '909 electronic' }, { id: 'classic', name: 'Simple synth' },
        ],
    };
    const DEFAULT_TONES = {
        pop: ['electric', 'piano'], rock: ['electric', 'crunch'], lofi: ['electric', 'epiano'], house: ['synth', 'piano'], funk: ['slap', 'clav'],
        reggae: ['sub', 'organ'], blues: ['electric', 'organ'], jazz: ['upright', 'piano'], ballad: ['electric', 'piano'],
        hiphop: ['electric', 'epiano'], trap: ['sub', 'piano'], rnb: ['electric', 'epiano'],
    };
    const DEFAULT_KIT = { pop: 'acoustic', rock: 'acoustic', lofi: 'dusty', house: 'electronic', funk: 'acoustic', reggae: 'acoustic', blues: 'acoustic', jazz: 'acoustic', ballad: 'acoustic', hiphop: 'dusty', trap: '808', rnb: 'dusty' };
    const DEFAULT_PADS = { lofi: 'warm', rnb: 'warm', ballad: 'strings', trap: 'choir' };
    function toneOf(track, part) {
        const t = { bass: track.bassTone, keys: track.keysTone, pads: track.padsTone, kit: track.kit }[part], ids = TONES[part].map(x => x.id);
        if (t && ids.includes(t)) return t;
        if (part === 'kit') return DEFAULT_KIT[track.genre] || 'acoustic';
        if (part === 'pads') return DEFAULT_PADS[track.genre] || 'none';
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
        // Rhodes: a tine struck by a hammer, read by a pickup. Hit hard, the tine swings past the
        // pickup unevenly and barks (the even harmonic), then it settles into a bell-like sine
        epiano(sr, f, midi) {
            const secs = clamp(3 - (midi - 48) * 0.03, 1.3, 3), n = Math.round(secs * sr), out = new Float32Array(n);
            const w = 2 * Math.PI * f / sr, w2 = 2 * Math.PI * f * 1.0012 / sr, wt = 2 * Math.PI * Math.min(f * 14, sr / 2.5) / sr, tau = 1.5 * clamp(1 - (midi - 48) / 70, 0.4, 1.3);
            const barkAmt = 0.55 * clamp(1 - (midi - 52) / 40, 0.3, 1);
            for (let i = 0; i < n; i++) {
                const t = i / sr, I = 1.8 * Math.exp(-t / 0.12) + 0.25;
                let y = Math.sin(w * i + I * Math.sin(w * i)) + 0.22 * Math.exp(-t / 0.6) * Math.sin(w2 * i);
                const bark = barkAmt * Math.exp(-t / 0.22);
                y += bark * (y * y - 0.55);
                out[i] = (y + 0.1 * Math.exp(-t / 0.03) * Math.sin(wt * i)) * Math.exp(-t / tau);
            }
            return finish(out, sr, 0.001, 0.55);
        },
        // plucked string (Karplus-Strong): a burst of noise shaped by where the pick hits,
        // circulating in a tuned delay line that loses its highs each time round, plus a body
        guitar(sr, f, midi) {
            return pluckedString(sr, f, midi, { secs: 2.4, pick: 0.18, tone: 0.6, t60: clamp(4.5 - (midi - 40) * 0.07, 1.2, 4.5), body: 0.004, hp: 0 });
        },
        // clavinet: a short string hit by a rubber tip right by the bridge, so it's bright and
        // thin, read by a pickup that cuts the lows, and damped by yarn so it doesn't ring
        clav(sr, f, midi) {
            return pluckedString(sr, f, midi, { secs: 1.3, pick: 0.07, tone: 0.92, t60: clamp(1.1 - (midi - 48) * 0.012, 0.45, 1.1), body: 0, hp: 320 });
        },
    };
    function pluckedString(sr, f, midi, o) {
        {
            const secs = o.secs, n = Math.round(secs * sr), out = new Float32Array(n);
            const L = sr / f - 0.5, N = Math.max(2, Math.floor(L)), frac = L - N, buf = new Float32Array(N), pick = Math.max(1, Math.round(N * o.pick));
            for (let i = 0; i < N; i++) buf[i] = rnd();
            for (let i = N - 1; i >= pick; i--) buf[i] -= 0.9 * buf[i - pick]; // where the pick hits the string
            let lp = 0, mean = 0;
            for (let i = 0; i < N; i++) { lp += o.tone * (buf[i] - lp); buf[i] = lp; mean += lp / N; }
            for (let i = 0; i < N; i++) buf[i] -= mean;
            const t60 = o.t60, rho = Math.pow(10, -3 / (t60 * f)), g = (1 - frac) / (1 + frac);
            // the guitar body: two gentle resonances near 100 and 200 Hz
            const res = [100, 205].map(hz => ({ c: 2 * 0.996 * Math.cos(2 * Math.PI * hz / sr), r2: 0.996 * 0.996, y1: 0, y2: 0 }));
            let p = 0, ax = 0, ay = 0;
            for (let i = 0; i < n; i++) {
                const a = buf[p], b = buf[(p + 1) % N], avg = rho * 0.5 * (a + b);
                const y = g * avg + ax - g * ay; ax = avg; ay = y; // allpass: tunes the fractional part of the period
                buf[p] = y; p = (p + 1) % N;
                let body = 0;
                for (const R of res) { const v = a + R.c * R.y1 - R.r2 * R.y2; R.y2 = R.y1; R.y1 = v; body += v; }
                out[i] = a + o.body * body;
            }
            if (o.hp) { const h = biquad('hp', o.hp, 0.8, sr); for (let i = 0; i < n; i++) out[i] = h(out[i]); }
            return finish(out, sr, 0.0008, 0.6);
        }
    }
    Object.assign(RENDER, {
        // finger-picked electric bass: a bright pluck that mellows quickly, long round sustain,
        // and a touch of drive so the notes still come through phone speakers
        electric(sr, f, midi) {
            return pluckedBass(sr, f, { secs: 2.2, fc0: 420, fcAdd: 2600, fcT: 0.07, decay: 1.3, attack: 0.003, drive: 1.6, thump: 0.08, bend: 0 });
        },
        // upright: woodier, shorter, a little slide into pitch and the slap of the string on the board
        upright(sr, f, midi) {
            return pluckedBass(sr, f, { secs: 1.6, fc0: 260, fcAdd: 1500, fcT: 0.035, decay: 0.65, attack: 0.007, drive: 1.2, thump: 0.22, bend: 0.015 });
        },
        // slap: the thumb bounces off the string and it smacks the frets, so the first moment is
        // a bright snap full of high harmonics, and the note dies sooner than a finger-picked one
        slap(sr, f, midi) {
            return pluckedBass(sr, f, { secs: 1.5, fc0: 650, fcAdd: 7000, fcT: 0.022, decay: 0.5, attack: 0.0008, drive: 2.3, thump: 0.3, bend: 0, snap: 0.6 });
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
    });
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
        if (o.snap) { // the string hitting the frets
            const h = biquad('hp', 2200, 0.7, sr), S = Math.round(0.03 * sr);
            for (let i = 0; i < S; i++) out[i] += h(rnd()) * o.snap * Math.exp(-i / sr / 0.005);
        }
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

    // ================= Recorded instruments =================
    // Real instruments, recorded note by note and hit by hit: frontend/samples, built by tools/build-samples.mjs
    // from free libraries (who made them and their licences: samples/index.json, and the About page). A tone's
    // recordings load the first time it's wanted; until they're in, its modelled voice above plays instead.
    const SAMPLED = {
        bass: { electric: 'electric', slap: 'slap', upright: 'upright' },
        keys: { piano: 'piano', epiano: 'epiano', clav: 'clav', organ: 'organ', guitar: 'guitar', crunch: 'guitar' },
        pads: { strings: 'strings', choir: 'choir' },
        kit: { acoustic: 'acoustic', dusty: 'dusty' },
    };
    // levels that put each recording where its modelled voice sat in the mix (both rendered through the studio and measured)
    const SAMPLE_GAIN = { piano: 0.58, epiano: 0.62, guitar: 0.74, electric: 2.2, upright: 2.1, slap: 2.4, clav: 0.26, organ: 0.53, strings: 1.8, choir: 2.6 };
    const HIT_GAIN = {
        acoustic: { k: 2, s: 2, c: 2, r: 0.8, h: 1.07, o: 1.5, y: 1.9, z: 0.35 },
        dusty: { k: 2.1, s: 2.1, c: 2, r: 0.56, h: 0.24, o: 0.37, y: 0.37, z: 0.3 },
    };
    const SAMP = { base: null, idx: null, sets: new Map(), rr: {} };
    try { const src = typeof document !== 'undefined' && document.currentScript && document.currentScript.src; if (src) SAMP.base = new URL('samples/', src).href; } catch (e) { /* no page: modelled voices only */ }
    function sampleIndex() {
        if (!SAMP.idx) SAMP.idx = fetch(SAMP.base + 'index.json').then(r => (r.ok ? r.json() : null)).catch(() => null);
        return SAMP.idx;
    }
    // one file, decoded, and where its sound really starts (AAC puts a little silence in front of it)
    function decodeFile(ctx, f) {
        return fetch(SAMP.base + f).then(r => { if (!r.ok) throw new Error(f); return r.arrayBuffer(); })
            .then(ab => new Promise((res, rej) => { const q = ctx.decodeAudioData(ab, res, rej); if (q && q.then) q.then(res, rej); }))
            .then(buf => {
                const x = buf.getChannelData(0);
                let pk = 0; for (let i = 0; i < x.length; i++) pk = Math.max(pk, Math.abs(x[i]));
                let i = 0; while (i < x.length && Math.abs(x[i]) < pk * 0.02) i++;
                return { buf, off: Math.max(0, i / buf.sampleRate - 0.002) };
            });
    }
    /** Load a tone's recordings (kind 'tonal' or 'kit'). Resolves to them, or null when they can't be had. */
    function loadSet(ctx, kind, id) {
        if (!SAMP.base || SAMP.off || typeof fetch === 'undefined') return Promise.resolve(null);
        const key = kind + ':' + id;
        let S = SAMP.sets.get(key);
        if (S && !(S.failed && Date.now() - S.failed > 30000)) return S.p;
        S = { ready: false };
        SAMP.sets.set(key, S);
        S.p = sampleIndex().then(ix => {
            const d = ix && (kind === 'kit' ? ix.kits : ix.tonal)[id];
            if (!d) throw new Error('no ' + key);
            if (kind === 'kit') {
                const voices = {};
                return Promise.all(Object.entries(d.voices).map(([v, layers]) => Promise.all(layers.map(row => Promise.all(row.map(f => decodeFile(ctx, f))))).then(L => { voices[v] = L; })))
                    .then(() => { S.voices = voices; S.ready = true; return S; });
            }
            return Promise.all(d.notes.map(n => Promise.all(n.files.map(f => decodeFile(ctx, f.f).then(x => Object.assign(x, { loop: f.loop })))).then(files => ({ m: n.m, cents: n.cents || 0, files }))))
                .then(notes => { S.notes = notes; S.layers = d.layers; S.ready = true; return S; });
        }).catch(() => { S.failed = Date.now(); return null; });
        return S.p;
    }
    /** A tone's recordings if they're in (and start loading them if not). */
    function sampled(ctx, kind, id) {
        if (!id || !SAMP.base || SAMP.off) return null;
        const S = SAMP.sets.get(kind + ':' + id);
        if (S && S.ready) return S;
        loadSet(ctx, kind, id);
        return null;
    }
    /** The recordings a track plays, for prepare() and offline renders. */
    function setsFor(track) {
        const out = [], b = SAMPLED.bass[toneOf(track, 'bass')], k = SAMPLED.keys[toneOf(track, 'keys')], p = SAMPLED.pads[toneOf(track, 'pads')], d = SAMPLED.kit[toneOf(track, 'kit')];
        if (d) out.push(['kit', d]);
        if (b) out.push(['tonal', b]);
        if (k) out.push(['tonal', k]);
        if (p) out.push(['tonal', p]);
        return out;
    }
    /**
     * One recorded note: the nearest one recorded, retuned to `midi` (and by how far off it was recorded).
     * hard: the harder-played take. atk: fade in over this long (pads). mod: a node wobbling the pitch, in cents.
     */
    function playSample(ctx, out, t, S, set, midi, dur, v, release, o = {}) {
        let n = S.notes[0];
        for (const x of S.notes) if (Math.abs(x.m - midi) < Math.abs(n.m - midi)) n = x;
        const f = n.files[Math.min(n.files.length - 1, o.hard ? 1 : 0)], rate = Math.pow(2, (midi - n.m) / 12 - n.cents / 1200);
        const src = ctx.createBufferSource(), g = ctx.createGain(), end = t + Math.max(0.05, dur), lvl = v * (SAMPLE_GAIN[set] || 1), len = (f.buf.duration - f.off) / rate;
        src.buffer = f.buf; src.playbackRate.value = rate;
        if (f.loop) { src.loop = true; src.loopStart = f.off + f.loop[0]; src.loopEnd = f.off + f.loop[1]; }
        if (o.mod && src.detune) o.mod.connect(src.detune);
        if (o.atk) { g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(lvl, t + o.atk); } else g.gain.setValueAtTime(lvl, t);
        if (f.loop || end < t + len) { g.gain.setValueAtTime(lvl, Math.max(end, t + (o.atk || 0))); g.gain.setTargetAtTime(0, Math.max(end, t + (o.atk || 0)), release / 3); }
        src.connect(g); g.connect(out); src.start(t, f.off);
        src.stop((f.loop ? end + (o.atk || 0) + release * 2.5 : Math.min(t + len, end + release * 2.5)) + 0.02);
    }
    /** One recorded drum hit: the take for how hard it's hit, a different one of those each time. */
    function hitSample(ctx, out, S, kit, v, t, vel) {
        const L = S.voices[v];
        if (!L || !L.length) return false;
        const li = L.length === 1 ? 0 : L.length === 2 ? (vel < 0.7 ? 0 : 1) : vel < 0.5 ? 0 : vel < 0.9 ? 1 : 2, row = L[li];
        const k = SAMP.rr[kit + v] = ((SAMP.rr[kit + v] || 0) + 1) % row.length, f = row[k];
        const src = ctx.createBufferSource(), g = ctx.createGain();
        src.buffer = f.buf; src.playbackRate.value = 1 + rnd() * 0.004;
        g.gain.value = Math.pow(clamp(vel, 0.05, 1.2), 1.2) * ((HIT_GAIN[kit] || {})[v] || 1);
        src.connect(g); g.connect(out); src.start(t, f.off);
        if (v === 'o') CHOKE.set(out, { g, t });
        if (v === 'h') { const c = CHOKE.get(out); if (c && c.t < t) { c.g.gain.setTargetAtTime(0, t, 0.012); CHOKE.delete(out); } }
        return true;
    }

    // levels that put every tone at about the same loudness in the mix
    const BASS_GAIN = { electric: 0.5, slap: 0.46, upright: 0.62, sub: 0.42, synth: 0.5 };
    const KEYS_GAIN = { piano: 2.7, epiano: 1.25, clav: 1.9, organ: 2.4, guitar: 2.3, crunch: 1.1, pad: 1.1, synth: 1.4 };
    function bassNote(ctx, out, t, midi, dur, v, tone) {
        tone = BASS_GAIN[tone] ? tone : 'electric';
        const S = SAMPLED.bass[tone] && sampled(ctx, 'tonal', SAMPLED.bass[tone]);
        if (S) { playSample(ctx, out, t, S, SAMPLED.bass[tone], midi, dur, 0.85 * v * BASS_GAIN[tone], 0.06, { hard: v > 0.84 }); return; }
        v *= BASS_GAIN[tone];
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
        const S = SAMPLED.keys[tone] && sampled(ctx, 'tonal', SAMPLED.keys[tone]);
        if (tone === 'organ' && S) {
            // the recorded organ, through the wobble of a spinning speaker, with its key click
            const end = t + Math.max(0.06, dur), lfo = ctx.createOscillator(), vib = ctx.createGain();
            lfo.frequency.value = 6.2; vib.gain.value = 7; lfo.connect(vib); lfo.start(t); lfo.stop(end + 0.3);
            notes.forEach(m => playSample(ctx, out, t, S, 'organ', m, dur, level, 0.05, { mod: vib }));
            const c = noiseSrc(ctx, t, 0.01), cg = envGain(ctx, t, 0.05 * level, 0.0005, 0.006);
            chain(c, filt(ctx, 'bandpass', 2500, 1), cg, out);
            return;
        }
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
        if (tone === 'epiano' && ctx.createStereoPanner) { // the suitcase amp's tremolo pans the chord side to side
            const pn = ctx.createStereoPanner(), lfo = ctx.createOscillator(), d = ctx.createGain(), stopAt = t + dur + 1.2;
            lfo.frequency.value = 4.2; d.gain.value = 0.4; lfo.connect(d); d.connect(pn.pan); lfo.start(t); lfo.stop(stopAt);
            pn.connect(out); dest = pn;
        }
        if (tone === 'crunch') { // a small amp: tighten the lows, drive, the amp's mid bark, then a speaker cabinet's top-end roll-off
            const pre = filt(ctx, 'highpass', 110, 0.7), sh = ctx.createWaveShaper(), mid = ctx.createBiquadFilter(), cab = filt(ctx, 'lowpass', 4200, 0.8), g = ctx.createGain();
            mid.type = 'peaking'; mid.frequency.value = 1600; mid.Q.value = 0.9; mid.gain.value = 4;
            sh.curve = driveCurve(5); sh.oversample = '4x'; g.gain.value = 0.55;
            pre.connect(sh); sh.connect(mid); mid.connect(cab); cab.connect(g); g.connect(out); dest = pre;
            // a live context keeps a connected amp alive: unplug it once the chord has rung out
            if (typeof OfflineAudioContext === 'undefined' || !(ctx instanceof OfflineAudioContext)) setTimeout(() => { try { g.disconnect(); } catch (e) { /* gone */ } }, (t - ctx.currentTime + dur + 1.5) * 1000);
        }
        const order = up ? notes.slice().reverse() : notes, rel = tone === 'piano' ? 0.12 : tone === 'clav' ? 0.03 : 0.07;
        // a hand: a strum's strings a little unevenly apart, a chord's notes not quite together, the top one a touch louder
        const at = i => t + (gtr ? i * 0.011 * (1 + 0.3 * rnd()) : (i % 2) * 0.003 + Math.abs(rnd()) * 0.004);
        if (S) { order.forEach((m, i) => playSample(ctx, dest, at(i), S, SAMPLED.keys[tone], m, dur, level * (gtr && up ? 0.8 : 1) * (i === order.length - 1 && !gtr ? 1.12 : 1), rel, { hard: v > 0.4 && !(gtr && up) })); return; }
        order.forEach((m, i) => playBuf(ctx, dest, at(i), noteBuf(ctx, tone === 'crunch' ? 'guitar' : tone, m), dur, level * (gtr && up ? 0.8 : 1), rel));
    }

    function voiceChord(chord, g, tone) {
        const q = QUAL[chord.quality];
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
        const want = SAMPLED[part] && SAMPLED[part][tone], kind = part === 'kit' ? 'kit' : 'tonal';
        if (want && SAMP.base && !sampled(ctx, kind, want)) {
            Promise.race([loadSet(ctx, kind, want), new Promise(r => setTimeout(r, 2500))]).then(() => play(ctx, out, part, tone, genre));
            return;
        }
        play(ctx, out, part, tone, genre);
    }
    function play(ctx, out, part, tone, genre) {
        const t = ctx.currentTime + 0.04, g = GENRES[genre] || GENRES.pop;
        if (part === 'kit') { ['k', 'h', 's', 'h', 'k', 'k', 's', 'o'].forEach((v, i) => drumHit(ctx, out, tone, v, t + i * 0.16, i % 2 ? 0.7 : 0.95)); return; }
        if (part === 'pads') { if (tone !== 'none') { playPad(ctx, out, t, { root: 0, quality: 'maj7' }, 1.2, 0.9, tone); playPad(ctx, out, t + 1.4, { root: 9, quality: 'min7' }, 1.2, 0.9, tone); } return; }
        if (part === 'bass') [36, 43, 48, 46, 43].forEach((m, i) => bassNote(ctx, out, t + i * 0.24, m, 0.22, 0.85, tone));
        else {
            playKeys(ctx, out, t, voiceChord({ root: 0, quality: 'maj' }, g, tone), 0.9, 0.5, tone, 0);
            playKeys(ctx, out, t + 0.96, voiceChord({ root: 9, quality: 'min' }, g, tone), 1.1, 0.5, tone, 0);
        }
    }

    /** Render the notes a track will use ahead of time, a few at a time, so the first bars don't stutter. */
    function prepare(ctx, track) {
        const g = GENRES[track.genre] || GENRES.pop, bt = toneOf(track, 'bass'), kt = toneOf(track, 'keys'), jobs = [];
        for (const c of track.progression) {
            if (RENDER[bt]) for (const off of [0, 7, 12, 3, 4, 9, 10, -1, 1, 5]) jobs.push([bt, 36 + c.root + off]);
            if (RENDER[kt] && g.keys) for (const m of voiceChord(c, g, kt)) jobs.push([kt === 'crunch' ? 'guitar' : kt, m]);
        }
        const kit = toneOf(track, 'kit');
        if (KIT_DIFF[kit]) for (const v of Object.keys(KIT_BASE)) jobs.unshift(['drum:' + kit, v]);
        const seen = new Set(), todo = jobs.filter(([t, m]) => { const k = t + m; if (seen.has(k)) return false; seen.add(k); return true; });
        const rec = setsFor(track).map(([kind, id]) => loadSet(ctx, kind, id));
        return Promise.all(rec.concat([new Promise(res => {
            const next = () => { const t0 = Date.now(); while (todo.length && Date.now() - t0 < 12) { const [t, m] = todo.shift(); if (t.startsWith('drum:')) drumBuf(ctx, t.slice(5), m); else noteBuf(ctx, t, m); } if (todo.length) setTimeout(next, 0); else res(); };
            next();
        })]));
    }


    // ================= Effects: every layer through a small studio =================
    // layer -> level -> sidechain duck -> chorus (keys, pads) -> dry, plus sends to reverb and delay
    // all of it -> drive -> lo-fi -> filter -> glue compressor -> limiter -> volume
    const LAYERS = ['drums', 'bass', 'keys', 'pads'];
    const FX_DEFAULT = { reverb: 22, space: 'room', delay: 0, delayTime: '1/8d', feedback: 35, chorus: 0, drive: 8, filter: 0, lofi: 0, pump: 0, bpm: 100 };
    const DELAY_NOTES = { '1/16': 0.25, '1/8': 0.5, '1/8d': 0.75, '1/4': 1, '1/4d': 1.5 };
    const SPACES = { room: { secs: 0.8, pre: 0.008, damp: 6500 }, plate: { secs: 1.8, pre: 0.003, damp: 9500 }, hall: { secs: 3.2, pre: 0.024, damp: 4200 } };
    // how much of each layer goes to the reverb and the delay (bass stays dry, as in a real mix)
    const SEND = { rev: { drums: 0.35, bass: 0.04, keys: 1, pads: 1 }, dly: { drums: 0.12, bass: 0, keys: 1, pads: 0.6 } };
    const DUCK = { bass: 0.8, keys: 0.55, pads: 1 };
    const IRS = new Map();
    // a reverb's impulse: noise that dies away over the room's decay, its highs dying first,
    // the two ears hearing different reflections, after a short gap before the first one
    function impulse(ctx, space) {
        const S = SPACES[space] || SPACES.room, sr = ctx.sampleRate, key = space + ':' + sr;
        let b = IRS.get(key);
        if (b) return b;
        const pre = Math.round(S.pre * sr), n = Math.round((S.secs + S.pre) * sr);
        b = ctx.createBuffer(2, n, sr);
        seedN = 4242;
        for (let c = 0; c < 2; c++) {
            const d = b.getChannelData(c);
            let lp = 0;
            for (let i = pre; i < n; i++) {
                const t = (i - pre) / sr, fc = S.damp * (0.25 + 0.75 * Math.exp(-t / (S.secs * 0.35))), a = 1 - Math.exp(-2 * Math.PI * fc / sr);
                lp += a * (rnd() - lp);
                d[i] = lp * Math.exp(-6.9 * t / S.secs);
            }
            // a few early reflections off the walls
            if (space === 'room') [0.007, 0.013, 0.019, 0.029].forEach((e, k) => { const j = pre + Math.round((e + c * 0.0017) * sr); if (j < n) d[j] += 0.5 / (k + 1); });
        }
        IRS.set(key, b);
        return b;
    }
    function crackleBuf(ctx) {
        const sr = ctx.sampleRate, n = sr * 3, b = ctx.createBuffer(1, n, sr), d = b.getChannelData(0);
        seedN = 99;
        for (let i = 0; i < n; i++) {
            d[i] += rnd() * 0.01; // surface hiss
            if (rnd() > 0.9988) { const a = rnd() * 0.7; for (let j = 0; j < 40 && i + j < n; j++) d[i + j] += a * Math.exp(-j / 6) * (j % 2 ? -1 : 1); }
        }
        return b;
    }
    function chorusUnit(ctx) {
        const inp = ctx.createGain(), dry = ctx.createGain(), wet = ctx.createGain(), out = ctx.createGain();
        inp.connect(dry); dry.connect(out); wet.connect(out); wet.gain.value = 0;
        [[0.014, 0.6, 0.0035, -0.6], [0.02, 0.83, 0.004, 0.6]].forEach(([base, hz, depth, pan]) => {
            const dl = ctx.createDelay(0.05), lfo = ctx.createOscillator(), lg = ctx.createGain();
            dl.delayTime.value = base; lfo.frequency.value = hz; lg.gain.value = depth;
            lfo.connect(lg); lg.connect(dl.delayTime); lfo.start();
            inp.connect(dl);
            if (ctx.createStereoPanner) { const pn = ctx.createStereoPanner(); pn.pan.value = pan; dl.connect(pn); pn.connect(wet); } else dl.connect(wet);
        });
        return { inp, out, set(a, now) { const w = a / 100; now(wet.gain, w * 0.75); now(dry.gain, 1 - w * 0.25); } };
    }
    function buildGraph(ctx, dest, volume, fx0) {
        const fx = Object.assign({}, FX_DEFAULT, fx0 || {});
        const sum = ctx.createGain();
        // master chain
        const trim = ctx.createGain(); trim.gain.value = 0.55;
        const drive = ctx.createWaveShaper(), make = ctx.createGain();
        const lofiLp = filt(ctx, 'lowpass', 20000, 0.7), lp = filt(ctx, 'lowpass', 20000, 0.9), hp = filt(ctx, 'highpass', 20, 0.9);
        const comp = ctx.createDynamicsCompressor();
        comp.threshold.value = -18; comp.knee.value = 6; comp.ratio.value = 8; comp.attack.value = 0.003; comp.release.value = 0.12;
        const lim = ctx.createDynamicsCompressor();
        lim.threshold.value = -2; lim.knee.value = 0; lim.ratio.value = 20; lim.attack.value = 0.001; lim.release.value = 0.08;
        const gain = ctx.createGain(); gain.gain.value = volume;
        sum.connect(trim); trim.connect(drive); drive.connect(make); make.connect(lofiLp); lofiLp.connect(lp); lp.connect(hp); hp.connect(comp); comp.connect(lim); lim.connect(gain); gain.connect(dest);
        // reverb and delay returns
        const revIn = ctx.createGain(), conv = ctx.createConvolver(), revHp = filt(ctx, 'highpass', 180, 0.7), revOut = ctx.createGain();
        revIn.connect(conv); conv.connect(revHp); revHp.connect(revOut); revOut.connect(sum); revOut.gain.value = 0.9;
        const dlyIn = ctx.createGain(), dl = ctx.createDelay(2), fb = ctx.createGain(), dlLp = filt(ctx, 'lowpass', 3600, 0.7), dlHp = filt(ctx, 'highpass', 280, 0.7), dlyOut = ctx.createGain();
        dlyIn.connect(dl); dl.connect(dlLp); dlLp.connect(dlHp); dlHp.connect(fb); fb.connect(dl); dlHp.connect(dlyOut); dlyOut.connect(sum); dlyOut.gain.value = 0.7;
        // vinyl crackle: the loop runs all the time but is only heard while notes are playing (see bus.alive)
        const crk = ctx.createBufferSource(), crkG = ctx.createGain(); crk.buffer = crackleBuf(ctx); crk.loop = true; crkG.gain.value = 0; crk.connect(crkG); crkG.connect(sum); crk.start();
        // the layers
        const bus = {}, duck = {}, sends = { rev: {}, dly: {} }, cho = {};
        LAYERS.forEach(l => {
            const g = ctx.createGain(); bus[l] = g;
            let tail = g;
            if (DUCK[l]) { const d = ctx.createGain(); g.connect(d); duck[l] = d; tail = d; }
            if (l === 'keys' || l === 'pads') { const c = chorusUnit(ctx); tail.connect(c.inp); cho[l] = c; tail = c.out; }
            tail.connect(sum);
            ['rev', 'dly'].forEach(k => { const sg = ctx.createGain(); sg.gain.value = 0; tail.connect(sg); sg.connect(k === 'rev' ? revIn : dlyIn); sends[k][l] = sg; });
        });
        let first = true, space = null;
        const now = (prm, v) => { if (first) prm.value = v; else prm.setTargetAtTime(v, ctx.currentTime, 0.03); };
        function set(p) {
            Object.assign(fx, p || {});
            LAYERS.forEach(l => { now(sends.rev[l].gain, fx.reverb / 100 * SEND.rev[l]); now(sends.dly[l].gain, fx.delay / 100 * SEND.dly[l]); });
            if (fx.space !== space) { space = fx.space; conv.buffer = impulse(ctx, space); }
            now(dl.delayTime, Math.min(1.9, (DELAY_NOTES[fx.delayTime] || 0.75) * 60 / (fx.bpm || 100)));
            now(fb.gain, clamp(fx.feedback, 0, 90) / 100 * 0.85);
            cho.keys.set(fx.chorus, now); cho.pads.set(fx.chorus, now);
            const k = 1 + fx.drive / 100 * 6;
            drive.curve = fx.drive > 0 ? driveCurve(Math.round(k * 10) / 10) : null;
            now(make.gain, 1 - fx.drive / 100 * 0.3);
            const f = clamp(fx.filter, -100, 100);
            now(lp.frequency, f < 0 ? 20000 * Math.pow(250 / 20000, -f / 100) : 20000);
            now(hp.frequency, f > 0 ? 20 * Math.pow(3000 / 20, f / 100) : 20);
            now(lp.Q, f < 0 ? 0.9 + -f / 100 * 2.5 : 0.7); now(hp.Q, f > 0 ? 0.9 + f / 100 * 2.5 : 0.7);
            now(lofiLp.frequency, 20000 * Math.pow(3800 / 20000, fx.lofi / 100));
            first = false;
        }
        set();
        // sidechain: the other layers dip under each kick and swell back, the "pumping" of dance music
        bus.duck = t => {
            const d = fx.pump / 100; if (d <= 0) return;
            const rel = Math.min(0.3, 60 / (fx.bpm || 100) * 0.45);
            Object.keys(duck).forEach(l => { const prm = duck[l].gain; prm.cancelScheduledValues(t); prm.setTargetAtTime(1 - d * 0.8 * DUCK[l], t, 0.004); prm.setTargetAtTime(1, t + 0.03, rel / 3); });
        };
        // called on every step that plays: keeps the crackle up while the beat runs, lets it fade once it stops
        bus.alive = t => {
            const prm = crkG.gain, v = fx.lofi / 100 * 0.6;
            prm.cancelScheduledValues(t);
            if (v <= 0) { prm.setTargetAtTime(0, t, 0.05); return; }
            prm.setTargetAtTime(v, t, 0.05); prm.setTargetAtTime(0, t + 0.45, 0.15);
        };
        return { sum, input: sum, gain, bus, fx, set };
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
        if ((GENRES[track.genre] || GENRES.pop).swingMode === 8) return step % 4 === 2 ? (r - 0.5) * 4 * stepDur : 0;
        return step % 2 === 1 ? (r - 0.5) * 2 * stepDur : 0;
    }

    function drumPatterns(track, lastBar) {
        const g = GENRES[track.genre] || GENRES.pop, m = meterOf(track), n = barSteps(track);
        let base = g.drums, alt = g.alt;
        if (m !== '4/4') {
            const swap = pats => { const o = { ...pats }; if (g.drums.y && !g.drums.h) { o.y = o.h; delete o.h; } if (g.drums.c && !g.drums.s) { o.c = o.s; delete o.s; } return o; };
            base = swap(METER_PATS[m].drums); alt = swap(METER_PATS[m].alt);
        }
        const pats = { ...base, ...(track.variation % 2 === 1 && alt ? alt : {}) }; // variations layer over the base kit
        if (track.variation >= 2 && lastBar) {
            // Fill into the top of the loop
            pats.s = (pats.s || '.'.repeat(n)).slice(0, n - 4) + 'gxXX';
            if (pats.k) pats.k = pats.k.slice(0, n - 4) + 'x...';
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
    const bus = (out, l) => (out && (out[l] || (l === 'pads' && out.keys))) || out;
    function scheduleStep(ctx, out, track, layers, step, t) {
        const g = GENRES[track.genre] || GENRES.pop;
        const stepDur = 60 / track.bpm / 4;
        const n = barSteps(track), bar16 = step % n;
        const lastBar = Math.floor(step / n) === track.totalSteps / n - 1;
        const { chord, stepInChord, chordSteps, next } = chordAt(track, step);
        const human = track.human == null ? 0 : track.human;
        if (out && out.alive) out.alive(t);

        if (layers.drums) {
            const kit = toneOf(track, 'kit');
            for (const [voice, pat] of Object.entries(drumPatterns(track, lastBar))) {
                const ch = pat[bar16];
                if (!ch || ch === '.') continue;
                // a drummer's hands: the kick sits on the grid, everything else drifts a few ms and hits a little harder or softer
                const vel = clamp((VEL[ch] || 0.8) * (1 + human * 0.12 * rnd()), 0.05, 1.1), dt = voice === 'k' ? 0 : human * 0.006 * rnd();
                drumHit(ctx, bus(out, 'drums'), kit, voice, Math.max(ctx.currentTime, t + dt), vel);
                if (voice === 'k' && out && out.duck) out.duck(t);
            }
        }

        if (layers.bass) {
            const root = 36 + chord.root, bt = toneOf(track, 'bass');
            const third = QUAL[chord.quality].iv[1];
            if (g.bass === 'walk') {
                if (bar16 % 4 === 0) {
                    const beatIn = stepInChord / 4, beatsIn = chordSteps / 4;
                    let midi;
                    if (beatIn === 0) midi = root;
                    else if (beatIn === beatsIn - 1 && next) midi = 36 + next.root + (next.root % 2 ? -1 : 1); // chromatic approach
                    else midi = root + [third, 7, 12, 7][beatIn % 4];
                    bassNote(ctx, bus(out, 'bass'), Math.max(ctx.currentTime, t + human * 0.005 * rnd()), midi, stepDur * 3.6, 0.85 * (1 + human * 0.1 * rnd()), bt);
                }
            } else {
                const bp = bassPat(track, g), ch = bp[bar16];
                if (ch && ch !== '.') {
                    let len = 1;
                    while (bar16 + len < n && bp[bar16 + len] === '.' && stepInChord + len < chordSteps) len++;
                    const off = { x: 0, f: 7, o: 12, t: third, 6: 9 }[ch] || 0;
                    // a bass player's fingers: a few ms either side of the beat, some notes dug in harder
                    bassNote(ctx, bus(out, 'bass'), Math.max(ctx.currentTime, t + human * 0.005 * rnd()), root + off, len * stepDur * 0.9, 0.85 * (1 + human * 0.1 * rnd()), bt);
                }
            }
        }

        if (layers.keys && g.keys) {
            const kt = toneOf(track, 'keys'), notes = voiceChord(chord, g, kt), gtr = kt === 'guitar' || kt === 'crunch';
            const kv = 1 + human * 0.1 * rnd(), kAt = Math.max(ctx.currentTime, t + human * 0.006 * rnd());
            if (g.keys.mode === 'pad' || kt === 'pad') {
                // held chords; a guitar strums them again half way through a long chord
                const half = gtr && chordSteps >= n && stepInChord === n / 2;
                if (stepInChord === 0 || half) playKeys(ctx, bus(out, 'keys'), kAt, notes, (half || gtr && chordSteps >= n ? n / 2 : chordSteps) * stepDur, g.keys.vol * kv, kt, half ? 2 : 0);
            } else {
                const ch = stabPat(track, g)[bar16];
                if (ch && ch !== '.') playKeys(ctx, bus(out, 'keys'), kAt, notes, Math.max(g.keys.len, { piano: 0.18, epiano: 0.18, clav: 0.1, organ: 0.15, synth: 0.13 }[kt] || 0), g.keys.vol * (VEL[ch] || 0.8) * kv, kt, bar16);
            }
        }

        if (layers.pads !== false && stepInChord === 0) {
            const pt = toneOf(track, 'pads');
            if (pt !== 'none') playPad(ctx, bus(out, 'pads'), t, chord, chordSteps * stepDur, 0.8, pt);
        }
    }

    // ================= Beat engine (real-time scheduler) =================
    class BeatEngine {
        constructor() {
            this.ctx = null;
            this.playing = false;
            this.track = null;
            this.layers = { drums: true, bass: true, keys: true, pads: true };
            this.volume = 0.8;
            this.fx = Object.assign({}, FX_DEFAULT);
            this.onStep = null;
        }
        ensureCtx() {
            if (!this.ctx) {
                this.ctx = new (window.AudioContext || window.webkitAudioContext)();
                this.graph = buildGraph(this.ctx, this.ctx.destination, this.volume, this.fx);
                this.master = { input: this.graph.sum, gain: this.graph.gain };
                this.bus = this.graph.bus;
                for (const l of LAYERS) this.bus[l].gain.value = this.mix && this.mix[l] != null ? this.mix[l] : 1;
            }
            return this.ctx;
        }
        setMix(layer, v) {
            this.mix = this.mix || { drums: 1, bass: 1, keys: 1, pads: 1 };
            this.mix[layer] = v;
            if (this.bus && this.bus[layer]) this.bus[layer].gain.setTargetAtTime(v, this.ctx.currentTime, 0.04);
        }
        setFx(p) {
            Object.assign(this.fx, p);
            if (this.graph) this.graph.set(p);
        }
        setVolume(v) {
            this.volume = v;
            if (this.master) this.master.gain.gain.setTargetAtTime(v, this.ctx.currentTime, 0.05);
        }
        /** at: when the first step sounds (context time, default now); step: which step of the loop it is. */
        start(at, step) {
            const ctx = this.ensureCtx();
            ctx.resume();
            this.playing = true;
            this.step = step && this.track ? step % this.track.totalSteps : 0;
            this.nextTime = at > ctx.currentTime ? at : ctx.currentTime + 0.08;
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
            if (this.graph && this.graph.fx.bpm !== this.track.bpm) this.graph.set({ bpm: this.track.bpm });
            while (this.nextTime < ctx.currentTime + 0.12) {
                const stepDur = 60 / this.track.bpm / 4;
                const step = this.step % this.track.totalSteps;
                const t = this.nextTime + swingOffset(this.track, step, stepDur);
                scheduleStep(ctx, this.bus, this.track, this.layers, step, t);
                if (this.onBeat && step % 4 === 0) this.onBeat(this.nextTime, step);
                const delay = Math.max(0, (t - ctx.currentTime) * 1000);
                setTimeout(() => { if (this.playing && this.onStep) this.onStep(step); }, delay);
                this.nextTime += stepDur;
                this.step = (step + 1) % this.track.totalSteps;
            }
        }
    }

    async function renderLoopWav(track, layers, volume, fx, mix) {
        const stepDur = 60 / track.bpm / 4;
        const loopDur = track.totalSteps * stepDur;
        const loops = Math.max(2, Math.ceil(16 / loopDur));
        const sr = 44100;
        const ctx = new OfflineAudioContext(2, Math.ceil((loops * loopDur + 1) * sr), sr);
        await Promise.all(setsFor(track).map(([kind, id]) => loadSet(ctx, kind, id)));
        const graph = buildGraph(ctx, ctx.destination, volume, Object.assign({}, fx || {}, { bpm: track.bpm }));
        for (const l of LAYERS) graph.bus[l].gain.value = mix && mix[l] != null ? mix[l] : 1;
        for (let i = 0; i < track.totalSteps * loops; i++) {
            const step = i % track.totalSteps;
            scheduleStep(ctx, graph.bus, track, layers, step, 0.02 + i * stepDur + swingOffset(track, step, stepDur));
        }
        return encodeWav(await ctx.startRendering());
    }


    // ================= Say it: "4/4 hip-hop groove, Rhodes and slap bass, C major, 100 BPM" =================
    const SCALES = { major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10] };
    const TRIADS = { major: ['maj', 'min', 'min', 'maj', 'maj', 'min', 'dim'], minor: ['min', 'dim', 'maj', 'min', 'min', 'maj', 'maj'] };
    const SEVENS = { major: ['maj7', 'min7', 'min7', 'maj7', 'dom7', 'min7', 'm7b5'], minor: ['min7', 'm7b5', 'maj7', 'min7', 'min7', 'maj7', 'dom7'] };
    const ROMAN = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII'];
    function degreeRoman(d, q) { let r = ROMAN[d]; if (QUAL[q].minor) r = r.toLowerCase(); return r + ({ dim: '°', m7b5: 'ø7', dom7: '7', min7: '7', maj7: 'maj7' }[q] || ''); }
    // the chord on a step of the key's scale: a triad, or with its 7th
    function degreeChord(key, deg, seventh) {
        const d = ((deg % 7) + 7) % 7, quality = (seventh ? SEVENS : TRIADS)[key.mode][d];
        const c = { root: (key.tonic + SCALES[key.mode][d]) % 12, quality, deg: d };
        c.name = chordName(c); c.roman = degreeRoman(d, quality);
        return c;
    }
    /** Every chord that stays in the key: each step of the scale as a triad and with its 7th. */
    function diatonicChords(key) {
        const out = [];
        for (let d = 0; d < 7; d++) out.push(degreeChord(key, d, false), degreeChord(key, d, true));
        return out;
    }
    // where a chord sits in a key (its scale step), if it belongs to the key
    function degreeIn(key, c) {
        for (let d = 0; d < 7; d++) {
            const r = (key.tonic + SCALES[key.mode][d]) % 12;
            if (r === c.root && (TRIADS[key.mode][d] === c.quality || SEVENS[key.mode][d] === c.quality)) return d;
        }
        return -1;
    }
    // each genre's usual progression in a major or minor key (scale steps; s = with 7ths; dom = all dominant 7ths)
    const PROGS = {
        major: { pop: { d: [0, 4, 5, 3] }, rock: { d: [0, 3, 4, 3] }, lofi: { d: [1, 4, 0, 5], s: 1 }, house: { d: [5, 3, 0, 4] }, funk: { d: [1, 1, 4, 4], s: 1 },
            reggae: { d: [0, 3, 4, 3] }, blues: { d: [0, 3, 0, 4], dom: 1 }, jazz: { d: [1, 4, 0, 5], s: 1 }, ballad: { d: [0, 5, 3, 4] },
            hiphop: { d: [0, 5, 1, 4], s: 1 }, trap: { d: [5, 3, 0, 4] }, rnb: { d: [3, 2, 1, 0], s: 1 } },
        minor: { pop: { d: [0, 5, 2, 6] }, rock: { d: [0, 6, 5, 6] }, lofi: { d: [0, 3, 6, 2], s: 1 }, house: { d: [0, 5, 2, 6] }, funk: { d: [0, 0, 3, 3], s: 1 },
            reggae: { d: [0, 3, 0, 4] }, blues: { d: [0, 3, 0, 4], s: 1 }, jazz: { d: [1, 4, 0, 0], s: 1 }, ballad: { d: [0, 5, 2, 6] },
            hiphop: { d: [0, 3, 4, 0], s: 1 }, trap: { d: [0, 5, 2, 6] }, rnb: { d: [0, 3, 6, 5], s: 1 } },
    };
    function progFor(genre, key) {
        const P = PROGS[key.mode][genre] || PROGS[key.mode].pop;
        return P.d.map(d => {
            const c = degreeChord(key, d, !!P.s);
            if (P.dom) { c.quality = 'dom7'; c.name = chordName(c); c.roman = ROMAN[d] + '7'; }
            return c;
        });
    }
    const totalOf = prog => prog.reduce((t, r) => t + r.beats * 4, 0);
    /** A playable track from settings (anything left out gets the genre's usual). */
    function makeTrack(o) {
        o = o || {};
        const genre = GENRES[o.genre] ? o.genre : 'pop', g = GENRES[genre], meter = METERS[o.meter] ? o.meter : '4/4', M = METERS[meter];
        const key = { tonic: o.key ? ((o.key.tonic % 12) + 12) % 12 : 0, mode: o.key && o.key.mode === 'minor' ? 'minor' : 'major' };
        const chords = o.chords && o.chords.length ? o.chords : progFor(genre, key);
        // three chords make an odd 3-bar loop: the last one rings for two bars ("ii V I" -> ii V I I)
        if (chords.length === 3 && !chords[2].bars) chords[2] = Object.assign({}, chords[2], { bars: 2 });
        const progression = chords.map(c => ({ root: c.root, quality: c.quality, beats: M.beats * (c.bars || 1), name: chordName(c), roman: c.roman || romanNumeral(c, key), deg: c.deg }));
        return {
            genre, bpm: clamp(Math.round(o.bpm || GENRE_BPM[genre] || 100), 50, 200), meter, key,
            swing: o.swing != null ? o.swing : g.swing, human: o.human != null ? o.human : 0.5, variation: o.variation || 0,
            progression, totalSteps: totalOf(progression),
            kit: o.kit || 'auto', bassTone: o.bassTone || 'auto', keysTone: o.keysTone || 'auto', padsTone: o.padsTone || 'auto',
        };
    }
    /** Move a track to another key: chords in the old key keep their place in the new one, the rest move with the key. */
    function setKey(track, key) {
        const old = track.key || { tonic: 0, mode: 'major' };
        track.progression = track.progression.map(c => {
            const d = degreeIn(old, c);
            if (d >= 0) { const n = degreeChord(key, d, SEVENTHS.has(c.quality) || c.quality === 'm7b5'); return Object.assign(n, { beats: c.beats }); }
            const x = { root: (c.root + key.tonic - old.tonic + 12) % 12, quality: c.quality, beats: c.beats };
            x.name = chordName(x); x.roman = romanNumeral(x, key);
            return x;
        });
        track.key = { tonic: key.tonic, mode: key.mode };
        return track;
    }
    /** Change the time signature: each chord keeps its number of bars. */
    function setMeter(track, meter) {
        if (!METERS[meter]) return track;
        const ob = METERS[meterOf(track)].beats, nb = METERS[meter].beats;
        track.progression = track.progression.map(c => Object.assign({}, c, { beats: Math.max(1, Math.round(c.beats / ob)) * nb }));
        track.meter = meter; track.totalSteps = totalOf(track.progression);
        return track;
    }
    function setChords(track, chords) {
        const nb = METERS[meterOf(track)].beats, key = track.key || { tonic: 0, mode: 'major' };
        track.progression = chords.map(c => ({ root: c.root, quality: c.quality, beats: c.beats || nb, name: chordName(c), roman: c.roman || romanNumeral(c, key), deg: c.deg }));
        track.totalSteps = totalOf(track.progression);
        return track;
    }

    // ---- reading what someone said
    const LETTER = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };
    const UNITS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
    const TEENS = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
    const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
    // "a hundred and twenty" -> "120", "ninety five" -> "95". Lone small numbers stay words,
    // so "four four" and "one five six four" still read as a meter and a progression.
    function wordsToNumbers(t) {
        const w = t.replace(/([a-z])-([a-z])/g, '$1 $2').split(/\s+/), out = [];
        for (let i = 0; i < w.length;) {
            let j = i, val = 0, ok = false;
            if ((w[j] === 'a' || UNITS[w[j]] || TEENS[w[j]]) && w[j + 1] === 'hundred') { val = (w[j] === 'a' ? 1 : UNITS[w[j]] || TEENS[w[j]]) * 100; j += 2; ok = true; }
            else if (w[j] === 'hundred') { val = 100; j++; ok = true; }
            if (ok && w[j] === 'and' && (TENS[w[j + 1]] || UNITS[w[j + 1]] || TEENS[w[j + 1]])) j++;
            if (TENS[w[j]]) { val += TENS[w[j]]; j++; ok = true; if (UNITS[w[j]]) { val += UNITS[w[j]]; j++; } }
            else if (ok && (UNITS[w[j]] || TEENS[w[j]])) { val += UNITS[w[j]] || TEENS[w[j]]; j++; }
            if (ok) { out.push(String(val)); i = j; } else { out.push(w[i]); i++; }
        }
        return out.join(' ');
    }
    const has = (t, re) => re.test(t);
    function noteOf(letter, acc) {
        let n = LETTER[letter.toLowerCase()];
        if (acc) { if (/sharp|#|♯/.test(acc)) n += 1; else if (/flat|b|♭/.test(acc)) n -= 1; }
        return (n + 12) % 12;
    }
    const GENRE_WORDS = [
        ['lofi', /\blo[\s-]?fi\b|\bchill[\s-]?hop\b|study beat/, 1.2],
        ['hiphop', /\bhip[\s-]?hop\b|\bboom[\s-]?bap\b|\brap\b/, 1],
        ['trap', /\btrap\b|\bdrill\b/, 1.1],
        ['rnb', /\br\s*(?:&|and|n)\s*b\b|\brnb\b|neo[\s-]?soul|\bsoul\b/, 1],
        ['house', /\bhouse\b|\bedm\b|\bdance\b|\btechno\b|\bdisco\b|four on the floor/, 1],
        ['funk', /\bfunk\b/, 1], ['funk', /\bfunky\b/, 0.45],
        ['rock', /\brock\b/, 1], ['pop', /\bpop\b/, 0.9],
        ['reggae', /\breggae\b|\bdancehall\b|\bska\b|\bdub\b/, 1],
        ['blues', /\bblues\b/, 1], ['blues', /\bshuffle\b/, 0.4],
        ['jazz', /\bjazz\b|\bbebop\b|\bbossa\b/, 1], ['jazz', /\bjazzy\b/, 0.45],
        ['ballad', /\bballad\b|\blove song\b/, 1], ['lofi', /\bchill\b/, 0.4],
    ];
    const BASS_WORDS = [['slap', /\bslap/], ['upright', /\bupright\b|double bass|acoustic bass|stand[\s-]?up bass|\bjazz bass\b/], ['sub', /808\s*(?:bass|sub)|\b808s\b|\bsub[\s-]?bass\b|\bsub\b/], ['synth', /synth(?:esizer)?[\s-]?bass|\bmoog\b|acid bass|\breese\b/], ['electric', /finger(?:ed|style)?[\s-]?bass|electric bass|bass guitar|fender bass/]];
    const KEYS_WORDS = [['epiano', /\brhodes\b|\brode\b|\broads\b|\bwurli(?:tzer)?\b|electric piano|\be[\s-]?piano\b/], ['clav', /\bclav(?:inet)?\b/], ['organ', /\borgan\b|\bhammond\b/], ['crunch', /distort(?:ed|ion)? guitar|crunch|overdriven guitar|rock guitar|electric guitar/], ['guitar', /\bguitar\b|\bstrum/], ['synth', /synth(?:esizer)? (?:stab|chord|lead)s?|\bstabs?\b/], ['piano', /\bpiano\b|\bgrand\b/]];
    const PAD_WORDS = [['none', /\bno pads?\b|without pads?/], ['strings', /\bstrings?\b|string section|orchestra|violins?|cellos?/], ['choir', /\bchoir\b|vocal pad|\bvoices\b|\baahs?\b|\bvox\b/], ['glass', /glass pad|bell pad|\bshimmer|crystal/], ['warm', /\bpads?\b|\bambient\b|atmospher/]];
    const KIT_WORDS = [['acoustic', /acoustic drums?|live drums?|real drums?|studio kit|drum kit/], ['dusty', /dusty|vinyl drums?|sampled drums?|lo[\s-]?fi drums?/], ['808', /\b808\b(?!\s*(?:bass|sub|s\b))/], ['electronic', /\b909\b|electronic drums?|drum machine|house drums?/]];
    const pickWord = (t, list) => { for (const [id, re] of list) if (re.test(t)) return id; return null; };
    const nameOf = (part, id) => { const x = TONES[part].filter(y => y.id === id)[0]; return x ? x.name : id; };
    const QWORDS = [['maj7', /^(?:maj7|major ?7|major ?seven|M7)$/], ['min7', /^(?:m7|min7|minor ?7|minor ?seven)$/], ['dom7', /^(?:7|seven|dom7|dominant(?: ?7| ?seven)?)$/], ['dim', /^(?:dim|diminished)$/], ['min', /^(?:m|min|minor)$/], ['maj', /^(?:maj|major)?$/]];
    // chord names after "chords"/"progression", or a run of three or more written like "C Am F G"
    function chordsFrom(raw, key, sevenths) {
        const out = [], text = raw.replace(/[,;]/g, ' , ');
        const kw = text.search(/\b(?:chords?|progression|changes)\b/i);
        // numerals: "one five six four", "1-5-6-4", "I V vi IV"
        const numRe = /\b((?:[1-7]|one|two|three|four|five|six|seven|i{1,3}|iv|vi{0,2}|v)(?:\s*(?:[-–,]|then|to|and)?\s*(?:[1-7]|one|two|three|four|five|six|seven|i{1,3}|iv|vi{0,2}|v)\b){2,7})/i;
        const after = kw >= 0 ? text.slice(kw) : '';
        // without a keyword: "1-5-6-4", or Roman numerals with at least one that can't be a word ("play ii V I")
        const roman = text.match(/\b((?:i{1,3}|iv|vi{0,2}|v)(?:\s*[-–]?\s*(?:i{1,3}|iv|vi{0,2}|v)\b){2,7})/i);
        const nm = (after && after.match(numRe)) || text.match(/\b([1-7](?:\s*[-–]\s*[1-7]){2,7})\b/) || (roman && /\b(?:ii|iii|iv|vi|vii)\b/i.test(roman[1]) ? roman : null);
        if (nm) {
            const W = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7 }, R = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7 };
            nm[1].split(/\s*(?:[-–,\s]|then|to|and)\s*/i).filter(Boolean).forEach(tok => {
                const l = tok.toLowerCase(), d = /^[1-7]$/.test(l) ? +l : W[l] || R[l];
                if (d) out.push(degreeChord(key, d - 1, sevenths));
            });
            if (out.length >= 2) return out;
            out.length = 0;
        }
        // names: "C, A minor, F and G" (after the keyword), or "C Am F G" anywhere
        const scan = (str, strict) => {
            const toks = str.split(/\s+/).filter(x => x && x !== ',' && !/^(?:and|then|to|chords?|progression|changes|the|of|is|are|with|use|play)$/i.test(x));
            const res = [];
            for (let i = 0; i < toks.length; i++) {
                const m = toks[i].match(strict ? /^([A-G])(#|b|♯|♭)?(maj7|M7|m7|m|7|dim)?$/ : /^([A-Ga-g])(#|b|♯|♭)?(maj7|M7|m7|m|7|dim)?$/);
                if (!m) { if (res.length) break; continue; }
                let acc = m[2], q = m[3] || '';
                // "A minor", "F sharp", "B flat major 7"
                if (!acc && /^(sharp|flat)$/i.test(toks[i + 1] || '')) { acc = toks[++i]; }
                if (!q && /^(major|minor|maj|min|dim|diminished|dominant|seven|7)$/i.test(toks[i + 1] || '')) {
                    q = toks[++i]; if (/^(7|seven)$/i.test(toks[i + 1] || '')) q += ' 7', i++;
                }
                const ql = q === 'M7' ? 'maj7' : q.toLowerCase().trim();
                const qq = (QWORDS.filter(([, re]) => re.test(ql))[0] || ['maj'])[0];
                const c = { root: noteOf(m[1], acc), quality: qq }; c.name = chordName(c); res.push(c);
            }
            return res;
        };
        let cs = after ? scan(after.replace(/^\S+/, ''), false) : [];
        if (cs.length < 2) cs = scan(text, true).length >= 3 ? scan(text, true) : [];
        return cs.length >= 2 ? cs.slice(0, 8) : [];
    }
    /** Read a spoken or typed request. Returns the settings it heard, what it filled in, and notes. */
    function parsePrompt(input) {
        const raw = String(input || '').trim(), heard = [], guessed = [], notes = [], spec = {}, fx = {};
        let t = ' ' + wordsToNumbers(raw.toLowerCase().replace(/[“”"]/g, ' ')) + ' ';
        // meter
        let mm = t.match(/\b(\d{1,2})\s*(?:\/|over|by)\s*(\d{1,2})\b/) || t.match(/(?<!(?:one|two|three|four|five|six|seven)[\s-]+)\b(two four|three four|four four|five four|six eight|seven eight|nine eight|twelve eight)\b(?![\s-]+(?:one|two|three|four|five|six|seven)\b)/) || t.match(/\b([2-9])\s+(4|8)\s+(?:beat|time|meter|feel|groove|signature)/);
        if (mm) {
            const W = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, nine: 9, twelve: 12, eight: 8 };
            const pr = mm[2] ? [mm[1], mm[2]] : mm[1].split(' '), a = W[pr[0]] || +pr[0], b = W[pr[1]] || +pr[1], m = a + '/' + b;
            if (METERS[m]) spec.meter = m;
            else if (m === '12/8') { spec.meter = '4/4'; spec.swing = 0.67; notes.push('12/8 plays as a swung 4/4, which is how it feels'); }
            else if (m === '2/4') spec.meter = '4/4';
            else notes.push(m + ' isn\'t supported yet, so it\'s in 4/4');
            t = t.replace(mm[0], ' ');
        } else if (has(t, /\bwaltz\b/)) spec.meter = '3/4';
        // tempo
        const bm = t.match(/(\d{2,3})\s*(?:bpm|b\.?\s?p\.?\s?m\.?|beats? (?:per|a) minute)/) || t.match(/\b(?:tempo|temp|speed|at|around)\s*(?:of|is|=|to|around|about)?\s*(\d{2,3})\b/);
        if (bm) { const b = +bm[1]; if (b >= 40 && b <= 220) spec.bpm = clamp(b, 50, 200); t = t.replace(bm[0], ' '); }
        else { // a lone number that can only be a tempo: "trap beat 140"
            const lone = t.match(/(?:^|\s)(\d{2,3})(?=\s|,|\.|$)(?!\s*(?:bars?|%|percent|s\b))/);
            if (lone && +lone[1] >= 50 && +lone[1] <= 200) { spec.bpm = +lone[1]; t = t.replace(lone[0], ' '); }
        }
        // genre: the strongest words win; "funky Rhodes" says less than "hip-hop groove"
        const sc = {};
        GENRE_WORDS.forEach(([id, re, w]) => { const m = t.match(re); if (m) { const v = w - m.index / 10000; if (!sc[id] || v > sc[id]) sc[id] = v; } });
        if (sc.lofi && sc.hiphop) delete sc.hiphop; // "lo-fi hip-hop" is the lo-fi style
        const top = Object.keys(sc).sort((a, b) => sc[b] - sc[a])[0];
        if (top) spec.genre = top;
        // key or scale
        const km = t.match(/\b(?:key of |in |to )?([a-g]|see|sea)(?:\s*(sharp|flat)|(#|♯|♭|b(?=\s*(?:major|minor|maj|min)\b)))?\s*(major|minor|maj|min)\b/) || t.match(/\bkey of ([a-g])(?:\s*(sharp|flat)|(#|♯|♭))?\b/);
        let km2 = null;
        if (km) {
            const letter = /see|sea/.test(km[1]) ? 'c' : km[1], acc = km[2] || km[3] || '';
            spec.key = { tonic: noteOf(letter, acc), mode: /^min/.test(km[4] || '') ? 'minor' : 'major' };
        } else if ((km2 = raw.match(/\bin ([A-G])(?:\s*(sharp|flat)|(#|♯|♭|b))?(?=\s*(?:[,.;!]|$|(?:with|at|and|using|over|for|please)\b))/))) {
            spec.key = { tonic: noteOf(km2[1].toLowerCase(), km2[2] || km2[3] || ''), mode: 'major' }; // "blues in E": a bare letter means its major key
        } else if (has(t, /\b(?:minor|sad|dark|moody)\b/)) { spec.key = { tonic: 9, mode: 'minor' }; guessed.push({ k: 'Key', v: 'A minor (you said minor or moody)' }); }
        // swing and feel
        if (has(t, /\bswing|\bswung|\bshuffle/)) spec.swing = 0.62;
        else if (has(t, /\bstraight\b/)) spec.swing = 0.5;
        if (has(t, /laid[\s-]?back|lazy|drunk|loose/)) { spec.human = 0.85; if (spec.swing == null) spec.swing = 0.58; }
        if (has(t, /\btight\b|quantized|robotic|on the grid/)) spec.human = 0.1;
        if (!spec.bpm) { if (has(t, /\bslow\b|\bchill\b|\bmellow\b/)) spec.bpm = 76; else if (has(t, /\bfast\b|\bupbeat\b|\benergetic\b|\bhype\b/)) spec.bpm = 128; }
        // instruments
        const bass = pickWord(t, BASS_WORDS), keys = pickWord(t, KEYS_WORDS), pads = pickWord(t, PAD_WORDS), kit = pickWord(t, KIT_WORDS);
        if (bass) spec.bassTone = bass;
        if (keys) spec.keysTone = keys;
        if (pads) spec.padsTone = pads;
        if (kit) spec.kit = kit;
        if (has(t, /\b808\b/) && !bass && !kit) { spec.kit = '808'; spec.bassTone = 'sub'; }
        // effects
        if (has(t, /\breverb|spacious|roomy|\bhall\b|cathedral|\bplate\b|\bwet\b/)) fx.reverb = 45;
        if (has(t, /\bhall\b|cathedral|huge space|big room/)) fx.space = 'hall'; else if (has(t, /\bplate\b/)) fx.space = 'plate';
        if (has(t, /\bdry\b/)) fx.reverb = 4;
        if (has(t, /\bdelay|\becho/)) fx.delay = 30;
        if (has(t, /\bchorus|shimmer|wide\b/)) fx.chorus = 45;
        if (has(t, /lo[\s-]?fi|vinyl|crackle|record noise|\btape\b/)) fx.lofi = 40;
        if (has(t, /distort|gritty|dirty|saturat|crunchy|overdrive/)) fx.drive = 40;
        if (has(t, /pump|sidechain|side[\s-]chain|ducking/)) fx.pump = 55;
        if (has(t, /\bmuffled\b|underwater|filtered/)) fx.filter = -45;
        if (has(t, /telephone|\bradio\b|\bthin\b/)) fx.filter = 45;
        // chords, after the key is known
        const key = spec.key || { tonic: 0, mode: 'major' }, g = spec.genre || 'pop';
        const sev = !!(PROGS[key.mode][g] || {}).s;
        const cs = chordsFrom(raw, key, sev);
        if (cs.length) {
            spec.chords = cs;
            if (!spec.key && cs[0].deg != null) spec.key = { tonic: 0, mode: 'major', filled: true };
            else if (!spec.key) { spec.key = { tonic: cs[0].root, mode: QUAL[cs[0].quality].minor ? 'minor' : 'major' }; guessed.push({ k: 'Key', v: NOTE_NAMES[spec.key.tonic] + ' ' + spec.key.mode + ' (from your first chord)' }); }
        }
        // what we heard, in the order people say it
        if (spec.meter) heard.push({ k: 'Time', v: spec.meter });
        if (spec.genre) heard.push({ k: 'Groove', v: GENRES[spec.genre].name });
        if (spec.bpm) heard.push({ k: 'Tempo', v: spec.bpm + ' BPM' });
        if (spec.key && !spec.key.filled && !guessed.some(x => x.k === 'Key')) heard.push({ k: 'Key', v: NOTE_NAMES[spec.key.tonic] + ' ' + spec.key.mode });
        if (spec.chords) heard.push({ k: 'Chords', v: spec.chords.map(c => c.name).join(' – ') });
        if (spec.kit) heard.push({ k: 'Drums', v: nameOf('kit', spec.kit) });
        if (spec.bassTone) heard.push({ k: 'Bass', v: nameOf('bass', spec.bassTone) });
        if (spec.keysTone) heard.push({ k: 'Keys', v: nameOf('keys', spec.keysTone) });
        if (spec.padsTone) heard.push({ k: 'Pads', v: nameOf('pads', spec.padsTone) });
        if (spec.swing != null) heard.push({ k: 'Feel', v: spec.swing > 0.52 ? 'Swung' : 'Straight' });
        const fxNames = { reverb: fx.reverb > 10 ? 'Reverb' : 'Dry', delay: 'Delay', chorus: 'Chorus', lofi: 'Lo-fi vinyl', drive: 'Drive', pump: 'Pump', filter: fx.filter < 0 ? 'Dark filter' : 'Thin filter' };
        const fxList = Object.keys(fx).filter(k => fxNames[k]).map(k => fxNames[k]);
        if (fx.space) fxList.push(fx.space[0].toUpperCase() + fx.space.slice(1) + ' reverb');
        if (fxList.length) heard.push({ k: 'Effects', v: fxList.join(', ') });
        // what we filled in
        const gid = spec.genre || 'pop';
        if (!spec.meter) guessed.push({ k: 'Time', v: '4/4' });
        if (!spec.genre) guessed.push({ k: 'Groove', v: 'Pop' });
        if (!spec.bpm) guessed.push({ k: 'Tempo', v: GENRE_BPM[gid] + ' BPM' });
        if (!spec.key || spec.key.filled) guessed.push({ k: 'Key', v: 'C major' });
        if (!spec.kit) guessed.push({ k: 'Drums', v: nameOf('kit', DEFAULT_KIT[gid]) });
        if (!spec.bassTone) guessed.push({ k: 'Bass', v: nameOf('bass', DEFAULT_TONES[gid][0]) });
        if (!spec.keysTone) guessed.push({ k: 'Keys', v: nameOf('keys', DEFAULT_TONES[gid][1]) });
        return { spec, fx, heard, guessed, notes, understood: heard.length > 0 };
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

    window.JamEngine = {
        analyze, nextBeat, Follower, BeatEngine, loadSamples: (ctx, track) => Promise.all(setsFor(track).map(([kind, id]) => loadSet(ctx, kind, id))), sampleCredits: () => (SAMP.base ? sampleIndex().then(ix => (ix ? ix.credits : [])) : Promise.resolve([])), GENRES, NOTE_NAMES, renderLoopWav, chordName, scheduleStep, swingOffset, buildMaster, TONES, DEFAULT_TONES, toneOf, prepare, audition,
        buildGraph, FX_DEFAULT, METERS, GENRE_BPM, parsePrompt, makeTrack, setKey, setMeter, setChords, diatonicChords, degreeIn,
        // for tests: the modelled voices only (false), or the recordings when they're in (true)
        _samples: on => { SAMP.off = !on; },
        // for tests: render one drum hit or note without Web Audio
        _render: { drum: (kit, v, sr) => { const o = Object.assign({}, KIT_BASE[v], (KIT_DIFF[kit] || {})[v] || {}); return DRUM_RENDER[o.kind](sr, o); }, note: (tone, midi, sr) => RENDER[tone](sr, mtof(midi), midi) },
    };
})();
