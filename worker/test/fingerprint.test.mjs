// Tests for JukeBoB's own fingerprint (frontend/fingerprint.js), on synthetic songs played in
// synthetic rooms (synth.mjs): echo, a cheap microphone, crowd chatter and noise louder than
// the song. Run: node --test worker/test/fingerprint.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as FP from '../../frontend/fingerprint.js';
import { room, slice, song } from './synth.mjs';

const K = 5;
const songs = Array.from({ length: K }, (_, i) => song(i + 1, 70));
// a host's recording: the room heard from..to seconds, timed by a host clock that is `skew` s off
const take = (s, seed, from, to, skew, snrDb) =>
  FP.shift(FP.codes(slice(room(songs[s], seed, { snrDb }), from, to)), Math.round((from + skew) * FP.FPS));

/** Feeds clips one by one like the party room does; returns when it confirmed (seconds) or null. */
function follow(codes, keys) {
  const hits = [];
  for (const c of FP.clips(codes)) {
    hits.push({ ...FP.match(c.pairs, keys), t0: c.t0, t1: c.t1 });
    const L = FP.lineUp(hits);
    if (FP.confirmed(L)) return { at: c.t1, L, hits };
  }
  return { at: null, L: FP.lineUp(hits), hits };
}

test('codes survive resampling from a 48 kHz microphone', () => {
  const hi = song(1, 20, 48000), lo = song(1, 20);
  const rs = new FP.Resampler(48000), p = new FP.Printer();
  for (let i = 0; i < hi.length; i += 4096) p.push(rs.push(hi.subarray(i, i + 4096)));
  p.flush();
  const r = FP.match(p.drain(), FP.index(FP.codes(lo)));
  assert.ok(r.score > 200, 'score ' + r.score);
  assert.ok(Math.abs(r.offset) <= 2, 'offset ' + r.offset);
});

test('codes travel as base64 unchanged', () => {
  const c = FP.codes(slice(songs[0], 0, 5));
  assert.deepEqual(FP.fromB64(FP.toB64(c)), c);
});

for (const snr of [3, -3]) {
  test(`two hosts' recordings teach a song, and a third party is confirmed in 30-40 s (song ${snr} dB over the noise)`, () => {
    for (let s = 0; s < K; s++) {
      const a = take(s, 100 + s, 0, 60, 0, snr), b = take(s, 200 + s, 15, 70, 1.4, snr);
      const g = FP.agree(a, b);
      assert.ok(g.same, `song ${s}: takes should agree ${JSON.stringify(g)}`);
      const ref = FP.index(FP.union(a, FP.shift(b, g.offset)));
      const f = follow(take(s, 300 + s, 20, 65, -0.8, snr), ref);
      assert.ok(f.at !== null && f.at - 20 <= 40, `song ${s}: confirmed after ${f.at} ${JSON.stringify(f.L)}`);
    }
  });
}

test('a wrong song is never confirmed, recognised or taken for the same song', () => {
  const refs = [];
  for (let s = 0; s < K; s++) {
    const a = take(s, 100 + s, 0, 60, 0, 0), b = take(s, 200 + s, 15, 70, 1.4, 0);
    refs.push(FP.index(FP.union(a, FP.shift(b, FP.agree(a, b).offset))));
  }
  for (let s = 0; s < K; s++) {
    const heard = take(s, 400 + s, 0, 60, 0, 0);
    for (let r = 0; r < K; r++) {
      if (r === s) continue;
      const hits = [];
      for (const c of FP.clips(heard)) {
        hits.push({ ...FP.match(c.pairs, refs[r]), t0: c.t0, t1: c.t1 });
        const L = FP.lineUp(hits);
        assert.ok(!FP.confirmed(L) && !FP.recognised(L), `song ${s} heard as ${r}: ${JSON.stringify(L)}`);
      }
      assert.ok(!FP.agree(take(r, 500 + r, 0, 60, 0, 0), heard).same, `takes of ${s} and ${r} agreed`);
    }
  }
});

test('ten seconds are not thirty: one or two clips never confirm', () => {
  const a = take(0, 100, 0, 60, 0, 6), b = take(0, 200, 0, 60, 0, 6);
  const ref = FP.index(FP.union(a, FP.shift(b, FP.agree(a, b).offset)));
  const hits = [];
  for (const c of FP.clips(take(0, 300, 20, 40, 0, 6)).filter((x) => x.t0 >= 20)) hits.push({ ...FP.match(c.pairs, ref), t0: c.t0, t1: c.t1 });
  assert.equal(hits.length, 2);
  const L = FP.lineUp(hits);
  assert.ok(FP.recognised(L), JSON.stringify(L));
  assert.ok(!FP.confirmed(L), JSON.stringify(L));
});

test('the "name that song" table keeps about 1 code in 8, spread across all codes', () => {
  const c = FP.codes(songs[0]);
  let kept = 0;
  for (let i = 0; i < c.length; i += 2) if (FP.indexed(c[i])) kept++;
  const share = kept / (c.length / 2);
  assert.ok(share > 0.09 && share < 0.16, 'kept ' + share.toFixed(3));
});
