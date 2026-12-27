// Tests for the Cloudflare Worker API: accounts, the live party room, the coin rules, songs
// learning at parties and the song corpus with its admin review.
//
// Start the Worker locally with a fresh database and fake Google and YouTube endpoints, then run:
//   npx wrangler dev --port 8787 --local --persist-to <empty folder> \
//     --var GOOGLE_CLIENT_ID:test-client.apps.googleusercontent.com \
//     --var GOOGLE_TOKENINFO_URL:http://127.0.0.1:8798/tokeninfo --var ADMIN_EMAILS:staff@gmail.test \
//     --var YOUTUBE_API_KEY:test --var YOUTUBE_API_BASE:http://127.0.0.1:8798/youtube/v3 \
//     --var FP_HOST_SECONDS:1 --var FP_GRACE_MS:300 \
//     --var RAZORPAY_API_BASE:http://127.0.0.1:8798/razorpay --var RAZORPAY_TEST_KEY_ID:rzp_test_jb \
//     --var RAZORPAY_TEST_KEY_SECRET:test-secret --var RAZORPAY_TEST_WEBHOOK_SECRET:hook-secret
//   node --test --test-concurrency=1 worker/test/api.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import * as FP from '../../frontend/fingerprint.js';
import { room, slice, song } from './synth.mjs';

const BASE = process.env.JB_BASE || 'http://127.0.0.1:8787';
const CLIENT = 'test-client.apps.googleusercontent.com';
let google;
let ytSearches = 0; // searches that reached the fake YouTube

// fake YouTube: these videos exist; anything else doesn't
const VIDEOS = {
  AAAAAAAAAAA: { title: 'Sunset Drive (Official Audio)', channelTitle: 'Nova Lights - Topic', duration: 'PT1M10S' },
  BBBBBBBBBBB: { title: 'Paper Boats', channelTitle: 'Harbor Kids - Topic', duration: 'PT3M2S' },
  CCCCCCCCCCC: { title: 'Nova Lights - Sunset Drive (Live)', channelTitle: 'Fan Uploads', duration: 'PT5M1S' },
  DDDDDDDDDDD: { title: 'Night Market', channelTitle: 'Tide Radio - Topic', duration: 'PT1M10S' },
  EEEEEEEEEEE: { title: 'Quiet Lanes', channelTitle: 'Moss & Co - Topic', duration: 'PT1M10S' },
};
const video = (id) => ({ id, snippet: { title: VIDEOS[id].title, channelTitle: VIDEOS[id].channelTitle, thumbnails: {} }, contentDetails: { duration: VIDEOS[id].duration }, status: { embeddable: true } });

// fake Razorpay: orders, payments the test makes up, capture and refunds
const RZ = { orders: {}, payments: {}, refunds: {}, n: 0, refundFails: false };
const KEY_SECRET = 'test-secret', HOOK_SECRET = 'hook-secret';
const hmac = (secret, msg) => crypto.createHmac('sha256', secret).update(msg).digest('hex');
function fakeRazorpay(req, res, path) {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const b = raw ? JSON.parse(raw) : {}, send = (code, j) => { res.statusCode = code; res.end(JSON.stringify(j)); };
    if (req.headers.authorization !== 'Basic ' + Buffer.from('rzp_test_jb:' + KEY_SECRET).toString('base64')) return send(401, { error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed' } });
    let m;
    if (path === '/orders' && req.method === 'POST') { const id = 'order_' + ++RZ.n; RZ.orders[id] = { id, amount: b.amount, currency: b.currency, notes: b.notes, status: 'created' }; return send(200, RZ.orders[id]); }
    if ((m = /^\/payments\/([\w]+)$/.exec(path)) && req.method === 'GET') return RZ.payments[m[1]] ? send(200, RZ.payments[m[1]]) : send(400, { error: { description: 'The id provided does not exist' } });
    if ((m = /^\/payments\/([\w]+)\/capture$/.exec(path))) { const p = RZ.payments[m[1]]; p.status = 'captured'; return send(200, p); }
    if ((m = /^\/payments\/([\w]+)\/refund$/.exec(path))) {
      if (RZ.refundFails) return send(400, { error: { description: 'The refund could not be processed' } });
      const id = 'rfnd_' + ++RZ.n; RZ.refunds[id] = { id, payment_id: m[1], amount: b.amount, speed: b.speed, receipt: b.receipt, status: 'pending' }; return send(200, RZ.refunds[id]);
    }
    send(404, { error: { description: 'no such route' } });
  });
}
/** What the checkout hands the phone after someone pays an order. */
function pays(orderId, { status = 'captured', amount, method = 'upi' } = {}) {
  const id = 'pay_' + ++RZ.n;
  RZ.payments[id] = { id, order_id: orderId, amount: amount || RZ.orders[orderId].amount, currency: 'INR', status, method };
  return { razorpay_order_id: orderId, razorpay_payment_id: id, razorpay_signature: hmac(KEY_SECRET, orderId + '|' + id) };
}
async function hook(event, payload, secret = HOOK_SECRET) {
  const raw = JSON.stringify({ event, payload });
  const r = await fetch(BASE + '/api/v1/razorpay/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': hmac(secret, raw) }, body: raw });
  return r.status;
}

// fake Google tokeninfo: credential "who" -> sub g-who, email who@gmail.test
before(async () => {
  google = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    res.setHeader('Content-Type', 'application/json');
    if (u.pathname === '/youtube/v3/videos') {
      res.end(JSON.stringify({ items: (u.searchParams.get('id') || '').split(',').filter((id) => VIDEOS[id]).map(video) }));
      return;
    }
    if (u.pathname === '/youtube/v3/search') {
      ytSearches++;
      // a little slow, like the real one, so searches arriving together overlap
      setTimeout(() => res.end(JSON.stringify({ items: ['AAAAAAAAAAA', 'CCCCCCCCCCC'].map((id) => ({ id: { videoId: id } })) })), 250);
      return;
    }
    if (u.pathname.startsWith('/razorpay/')) { fakeRazorpay(req, res, u.pathname.slice(9)); return; }
    const cred = u.searchParams.get('id_token') || '';
    if (cred === 'bad') { res.statusCode = 400; res.end('{"error":"invalid_token"}'); return; }
    res.end(JSON.stringify({ aud: CLIENT, iss: 'https://accounts.google.com', sub: 'g-' + cred, email: cred + '@gmail.test', email_verified: 'true', given_name: cred, picture: '' }));
  });
  await new Promise((r) => google.listen(8798, '127.0.0.1', r));
});
after(() => google.close());

const uniq = () => Math.random().toString(36).slice(2, 8);

async function call(method, path, { token, body, headers } = {}) {
  const h = { ...(headers || {}) };
  if (token) h.Authorization = 'Bearer ' + token;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const r = await fetch(BASE + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  let j = null;
  try { j = await r.json(); } catch (e) { /* not JSON */ }
  return { status: r.status, j };
}

async function pass(name, color) {
  const r = await call('POST', '/api/v1/auth/pass', { body: { name, color } });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  return r.j;
}

const me = async (t) => (await call('GET', '/api/v1/me', { token: t })).j.user;

test('Party Pass: gift, key sign-in, new key, no email sign-up', async () => {
  const j = await pass('Asha', '#2EE6FF');
  const parts = j.key.split('-');
  assert.equal(parts.length, 5);
  assert.match(parts[4], /^\d{4}$/);
  const u = await me(j.token);
  assert.deepEqual(u.wallet, { free: 500, paid: 0, hold: 0 });
  assert.equal(u.name, 'Asha'); assert.equal(u.color, '#2EE6FF'); assert.equal(u.email, '');
  assert.ok(u.pass); assert.ok(!u.google);
  assert.deepEqual(u.ledger[0], { t: u.ledger[0].t, text: 'Welcome gift from JukeBoBs', amt: '+500 free', kind: 'free' });
  assert.equal((await call('POST', '/api/v1/auth/pass', { body: { name: '  ' } })).status, 400);

  // any case and spacing works
  const typed = '  ' + j.key.toUpperCase().replace(/-/g, ' ') + ' ';
  const r2 = await call('POST', '/api/v1/auth/key', { body: { key: typed } });
  assert.equal(r2.status, 200); assert.equal(r2.j.user.id, u.id);
  assert.equal((await call('POST', '/api/v1/auth/key', { body: { key: '' } })).status, 401);

  // a new key replaces the old one
  const k2 = (await call('POST', '/api/v1/me/key', { token: j.token })).j.key;
  assert.notEqual(k2, j.key);
  assert.equal((await call('POST', '/api/v1/auth/key', { body: { key: j.key } })).status, 401);
  assert.equal((await call('POST', '/api/v1/auth/key', { body: { key: k2 } })).status, 200);

  assert.equal((await call('POST', '/api/v1/auth/signup', { body: { name: 'A', email: 'a@test.dev', password: 'password123' } })).status, 404);
  assert.equal((await call('GET', '/api/v1/me')).status, 401);
  assert.equal((await call('POST', '/api/v1/auth/logout', { token: j.token })).status, 200);
  assert.equal((await call('GET', '/api/v1/me', { token: j.token })).status, 401);
});

test('wrong keys are limited to 10 tries per 10 minutes', async () => {
  const ip = '203.0.113.' + Math.floor(Math.random() * 200);
  const codes = [];
  for (let i = 0; i < 11; i++) codes.push((await call('POST', '/api/v1/auth/key', { headers: { 'CF-Connecting-IP': ip }, body: { key: 'wrong-wrong-wrong-wrong-' + i } })).status);
  assert.deepEqual(codes.slice(0, 10), Array(10).fill(401));
  assert.equal(codes[10], 429);
});

test('connect Google later, then sign in with it', async () => {
  const who = 'ravi' + uniq();
  const t = (await pass('Ravi')).token;
  const u = (await call('POST', '/api/v1/me/google', { token: t, body: { credential: who } })).j.user;
  assert.ok(u.google); assert.equal(u.email, who + '@gmail.test');
  const r = (await call('POST', '/api/v1/auth/google', { body: { credential: who } })).j;
  assert.equal(r.user.id, u.id); assert.equal(r.user.wallet.free, 500);
  const t2 = (await pass('Mira')).token;
  assert.equal((await call('POST', '/api/v1/me/google', { token: t2, body: { credential: who } })).status, 409);
  assert.equal((await call('POST', '/api/v1/auth/google', { body: { credential: 'bad' } })).status, 401);
  // a new Google account makes a new JukeBoBs account with the gift
  const fresh = (await call('POST', '/api/v1/auth/google', { body: { credential: 'new' + uniq() } })).j;
  assert.ok(fresh.new); assert.equal(fresh.user.wallet.free, 500); assert.ok(!fresh.user.pass);
});

test('profile, search through YouTube, admin is staff only', async () => {
  const t = (await pass('Kim')).token;
  const u = (await call('PATCH', '/api/v1/me', { token: t, body: { name: 'Kimmy', color: '#A3E635', city: 'Mumbai', tastes: ['Pop', 'EDM'], setup: true, color2: 'x' } })).j.user;
  assert.equal(u.name, 'Kimmy'); assert.equal(u.color, '#A3E635'); assert.equal(u.city, 'Mumbai'); assert.deepEqual(u.tastes, ['Pop', 'EDM']); assert.ok(u.setup);
  assert.equal((await call('PATCH', '/api/v1/me', { token: t, body: { color: 'red' } })).j.user.color, '#A3E635');
  const cfg = (await call('GET', '/api/v1/config')).j;
  assert.equal(cfg.youtube, true); assert.equal(cfg.spotify, false); assert.equal(cfg.recognition, 'jukebob'); assert.equal(cfg.payments, true); assert.equal(cfg.payments_mode, 'test');
  const found = (await call('GET', '/api/v1/music/search?q=sunset')).j;
  assert.equal(found.source, 'youtube');
  assert.deepEqual(found.items.map((i) => [i.id, i.a, i.d]), [['yt:AAAAAAAAAAA', 'Nova Lights', 70], ['yt:CCCCCCCCCCC', 'Fan Uploads', 301]]);
  assert.equal((await call('GET', '/api/v1/music/search?q=x&source=spotify')).status, 503);
  assert.deepEqual((await call('GET', '/api/v1/music/search?q=')).j, { items: [], source: null });
  assert.equal((await call('GET', '/api/v1/admin/overview', { token: t })).status, 403);
  const staff = (await call('POST', '/api/v1/auth/google', { body: { credential: 'staff' } })).j.token;
  const ov = await call('GET', '/api/v1/admin/overview', { token: staff });
  assert.equal(ov.status, 200); assert.ok(ov.j.users >= 1);
  assert.deepEqual((await call('GET', '/api/wtpt/approved-events')).j, { events: [] });
});

test('a search asked before costs no YouTube quota: same words, any case or spacing, or many at once', async () => {
  const q = 'cache check ' + uniq(), before = ytSearches;
  const first = (await call('GET', '/api/v1/music/search?q=' + encodeURIComponent(q))).j;
  assert.equal(ytSearches, before + 1);
  assert.equal(first.items.length, 2); assert.ok(!first.cached);
  const again = (await call('GET', '/api/v1/music/search?q=' + encodeURIComponent('  ' + q.toUpperCase().replace(' ', '   ') + ' '))).j;
  assert.equal(again.cached, true, JSON.stringify(again).slice(0, 300) + ' searches ' + ytSearches);
  assert.deepEqual(again.items, first.items);
  assert.equal(ytSearches, before + 1, 'answered from the copy');
  // a whole party searching the same new song at the same moment: one request to YouTube
  const q2 = 'crowd check ' + uniq();
  const all = await Promise.all(Array.from({ length: 12 }, () => call('GET', '/api/v1/music/search?q=' + encodeURIComponent(q2))));
  assert.ok(all.every((r) => r.status === 200 && r.j.items.length === 2));
  assert.equal(ytSearches, before + 2);
  // a different number of results is a different question
  await call('GET', '/api/v1/music/search?n=1&q=' + encodeURIComponent(q));
  assert.equal(ytSearches, before + 3);
});

test('each person has 60 new searches an hour, even all at once; searches asked before stay free', async () => {
  const t = (await pass('Lim')).token, tag = uniq(), before = ytSearches;
  const ask = (q, token) => call('GET', '/api/v1/music/search?q=' + encodeURIComponent(q), { token });
  // 65 different new searches at the same moment: exactly 60 go to YouTube
  const all = await Promise.all(Array.from({ length: 65 }, (_, i) => ask('limit ' + tag + ' ' + i, t)));
  const ok = all.filter((r) => r.status === 200), no = all.filter((r) => r.status === 429);
  assert.equal(ok.length, 60, all.map((r) => r.status).join(' '));
  assert.equal(no.length, 5);
  assert.equal(ytSearches, before + 60);
  assert.match(no[0].j.detail, /Try again in \d+ minutes?\. Songs people have searched for before still come up\./);
  // at the cap: a search someone made before still answers, and costs nothing
  const done = 'limit ' + tag + ' ' + all.findIndex((r) => r.status === 200);
  const again = await ask(done, t);
  assert.equal(again.status, 200); assert.equal(again.j.cached, true);
  assert.equal((await ask('limit ' + tag + ' more', t)).status, 429);
  assert.equal(ytSearches, before + 60);
  // the cap is per person: someone else at the same address still searches
  const other = await ask('limit ' + tag + ' other', (await pass('Ola')).token);
  assert.equal(other.status, 200); assert.equal(other.j.items.length, 2);
  assert.equal(ytSearches, before + 61);
});

// ---------------------------------------------------------------- live party
function socket(code, token) {
  const ws = new WebSocket(BASE.replace('http', 'ws') + '/ws/v1/party/' + code + '?token=' + encodeURIComponent(token));
  const queue = [], waiters = [];
  ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); const w = waiters.shift(); if (w) w(m); else queue.push(m); });
  ws.next = () => new Promise((res, rej) => {
    if (queue.length) return res(queue.shift());
    const timer = setTimeout(() => rej(new Error('no message within 5 s')), 5000);
    waiters.push((m) => { clearTimeout(timer); res(m); });
  });
  ws.put = (m) => ws.send(JSON.stringify(m));
  ws.until = async (t) => { for (;;) { const m = await ws.next(); if (m.t === t) return m; } };
  ws.opened = new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  return ws;
}

async function newParty(token, title) {
  const r = await call('POST', '/api/v1/parties', { token, body: { title } });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  return r.j.party.code;
}

test('party relay: who sent it, holds, refusals and verified charges', async () => {
  const ht = (await pass('Host')).token, gt = (await pass('Guest')).token, ot = (await pass('Other')).token;
  const code = await newParty(ht, 'Night');
  assert.equal((await call('GET', '/api/v1/parties/' + code)).j.party.live, false);
  const host = socket(code, ht);
  assert.equal((await host.next()).role, 'host');
  assert.equal((await call('GET', '/api/v1/parties/' + code)).j.party.live, true);
  const guest = socket(code, gt);
  const gh = await guest.next();
  assert.equal(gh.role, 'guest'); assert.equal(gh.me, 'Guest');
  const j = await host.next();
  assert.equal(j.t, 'join'); assert.equal(j.who, 'Guest'); assert.deepEqual(j.wallet, { free: 500, paid: 0, hold: 0 });

  // the server stamps who sent an action: a guest cannot act as someone else
  guest.put({ t: 'act', name: 'vote', a: { sid: 'yt:abc', who: 'Host' } });
  assert.equal((await host.next()).a.who, 'Guest');

  // a bid is held against the guest's balance before the host hears about it
  guest.put({ t: 'act', name: 'bid', a: { sid: 'yt:abc', amt: 40, round: 1 } });
  assert.deepEqual(await guest.next(), { t: 'wallet', wallet: { free: 500, paid: 0, hold: 40 } });
  assert.equal((await host.next()).name, 'bid');

  // more than the balance is refused
  guest.put({ t: 'act', name: 'bid', a: { sid: 'yt:abc', amt: 9999, round: 2 } });
  assert.equal((await guest.next()).t, 'error');

  // no charge for a song that never played, nor before it has played 30 s (1 s in these tests)
  host.put({ t: 'charge', who: 'Guest', amt: 40, song: 'Song', round: 1, sid: 'yt:abc' });
  assert.equal((await host.until('error')).msg, "JukeBoBs didn't see that song play, so the bid wasn't charged.");
  host.put({ t: 'state', s: { phase: 'live', now: { sid: 'yt:abc', started: 1 } } });
  await guest.next();
  assert.deepEqual(await host.until('song'), { t: 'song', play: '1', sid: 'yt:abc', known: false, checked: false });
  host.put({ t: 'charge', who: 'Guest', amt: 40, song: 'Song', round: 1, sid: 'yt:abc' });
  assert.match((await host.until('error')).msg, /hasn't played for 30 seconds/);
  await new Promise((r) => setTimeout(r, 1100));

  // a bid is only charged for the song it was made on
  guest.put({ t: 'act', name: 'bid', a: { sid: 'yt:xyz', amt: 10, round: 3 } });
  await guest.next(); await host.until('act');
  host.put({ t: 'charge', who: 'Guest', amt: 10, song: 'Song', round: 3, sid: 'yt:abc' });
  assert.equal((await host.until('error')).msg, 'That bid was for a different song, so it was not charged.');
  host.put({ t: 'release', who: 'Guest', amt: 10, round: 3 });
  assert.equal((await guest.next()).wallet.hold, 40);

  // the host can't charge more than was held, and can't charge someone who isn't in the party
  host.put({ t: 'charge', who: 'Guest', amt: 400, song: 'Song', round: 1, sid: 'yt:abc' });
  assert.deepEqual(await guest.next(), { t: 'wallet', wallet: { free: 460, paid: 0, hold: 0 } });
  host.put({ t: 'charge', who: 'Other', amt: 50, round: 1, sid: 'yt:abc' });

  // state from the host reaches guests, and is kept for anyone who joins later
  host.put({ t: 'state', s: { phase: 'live' } });
  assert.deepEqual(await guest.next(), { t: 'state', s: { phase: 'live' } });
  const late = socket(code, ot);
  const lh = await late.next();
  assert.equal(lh.me, 'Other'); assert.deepEqual(lh.state, { phase: 'live' });
  await host.next(); // join of Other

  host.close(); guest.close(); late.close();
  assert.equal((await me(ot)).wallet.free, 500);
  const h = await me(ht);
  assert.equal(h.cred_free, 40); assert.equal(h.earn_free, 40); assert.equal(h.earn_paid, 0);
  const g = await me(gt);
  assert.equal(g.stats.bids_won, 1);
  assert.equal(g.ledger[0].text, 'Played: Song · host marked it, 30 s'); assert.equal(g.ledger[0].amt, '−40 free'); assert.equal(g.ledger[0].kind, 'spent');
  assert.equal(g.parties[0].role, 'guest'); assert.equal(g.parties[0].host, 'Host');
});

test('release refunds, a guest cannot end the party, ending clears holds', async () => {
  const ht = (await pass('H2')).token, gt = (await pass('G2')).token;
  const code = await newParty(ht, 'N2');
  const host = socket(code, ht);
  await host.next();
  const guest = socket(code, gt);
  await guest.next(); await host.next();
  guest.put({ t: 'act', name: 'bid', a: { sid: 'yt:x', amt: 25, round: 1 } });
  await guest.next(); await host.next();
  guest.put({ t: 'act', name: 'bid', a: { sid: 'yt:y', amt: 30, round: 2 } });
  assert.equal((await guest.next()).wallet.hold, 55);
  await host.next();
  host.put({ t: 'release', who: 'G2', amt: 25, round: 1 });
  assert.deepEqual((await guest.next()).wallet, { free: 500, paid: 0, hold: 30 });

  // raising a bid in the same round replaces the hold; the total must still fit
  guest.put({ t: 'act', name: 'bid', a: { sid: 'yt:y', amt: 500, round: 2 } });
  assert.equal((await guest.next()).wallet.hold, 500);
  await host.next();
  guest.put({ t: 'act', name: 'bid', a: { sid: 'yt:z', amt: 1, round: 3 } });
  assert.equal((await guest.next()).t, 'error');

  assert.equal((await call('POST', '/api/v1/parties/' + code + '/end', { token: gt })).status, 403);
  assert.equal((await call('POST', '/api/v1/parties/' + code + '/end', { token: ht })).status, 200);
  assert.deepEqual(await guest.next(), { t: 'ended' });
  assert.deepEqual((await me(gt)).wallet, { free: 500, paid: 0, hold: 0 });
  assert.equal((await me(gt)).ledger[0].text, 'Party ended · hold released');
  assert.equal((await call('GET', '/api/v1/parties/' + code)).status, 404);
  host.close(); guest.close();
});

test('bids in two parties at once can never hold more than the balance', async () => {
  const gt = (await pass('Both')).token;
  const rooms = [];
  for (const n of ['A', 'B']) {
    const ht = (await pass('Host' + n)).token;
    const code = await newParty(ht, 'Room ' + n);
    const host = socket(code, ht); await host.next();
    const guest = socket(code, gt); await guest.next(); await host.next();
    rooms.push({ host, guest });
  }
  for (const r of rooms) r.guest.put({ t: 'act', name: 'bid', a: { amt: 300, round: 1 } });
  const got = await Promise.all(rooms.map((r) => r.guest.next()));
  assert.equal(got.filter((m) => m.t === 'wallet').length, 1, JSON.stringify(got));
  assert.equal(got.filter((m) => m.t === 'error').length, 1);
  assert.deepEqual((await me(gt)).wallet, { free: 500, paid: 0, hold: 300 });
  for (const r of rooms) { r.host.close(); r.guest.close(); }
});

test('online counts are written in groups, and the last change still lands', async () => {
  const ht = (await pass('H4')).token, gt = (await pass('G4')).token;
  const code = await newParty(ht, 'N4');
  const host = socket(code, ht);
  await host.next();
  assert.equal((await call('GET', '/api/v1/parties/' + code)).j.party.live, true, 'the first change is written straight away');
  // a guest comes and the host leaves inside the 2 s gap: written by the room's alarm
  const guest = socket(code, gt);
  await guest.next();
  host.close();
  await new Promise((r) => setTimeout(r, 400));
  await new Promise((r) => setTimeout(r, 2600));
  assert.equal((await call('GET', '/api/v1/parties/' + code)).j.party.live, false, 'host gone after the gap');
  guest.close();
});

test('guests with the same name joining at the same moment all get in, each with their own name', async () => {
  const ht = (await pass('H5')).token, code = await newParty(ht, 'N5');
  const host = socket(code, ht);
  await host.next();
  const toks = [];
  for (let i = 0; i < 8; i++) toks.push((await pass('Rahul')).token);
  const guests = toks.map((t) => socket(code, t));
  const hellos = await Promise.all(guests.map((g) => g.next()));
  assert.ok(hellos.every((h) => h.t === 'hello' && h.role === 'guest'), JSON.stringify(hellos.map((h) => h.t + ':' + (h.msg || h.me))));
  assert.deepEqual(hellos.map((h) => h.me).sort(), ['Rahul', 'Rahul 2', 'Rahul 3', 'Rahul 4', 'Rahul 5', 'Rahul 6', 'Rahul 7', 'Rahul 8']);
  for (const g of guests) g.close();
  host.close();
});

test('a guest offline host gets told; bad token and unknown party are refused', async () => {
  const ht = (await pass('H3')).token, gt = (await pass('G3')).token;
  const code = await newParty(ht, 'N3');
  const guest = socket(code, gt);
  await guest.next();
  guest.put({ t: 'act', name: 'vote', a: { sid: 'yt:q' } });
  assert.equal((await guest.next()).msg, 'The host is offline. Try again in a moment.');
  guest.close();
  const bad = socket(code, 'nope');
  assert.deepEqual(await bad.next(), { t: 'error', msg: 'Sign in again.' });
  const none = socket('ZZZZZZ', gt);
  assert.deepEqual(await none.next(), { t: 'error', msg: 'No live party with that code.' });
});

// ---------------------------------------------------------------- songs learn at parties
const staffToken = async () => (await call('POST', '/api/v1/auth/google', { body: { credential: 'staff' } })).j.token;

test('two hosts teach a song, an admin approves it, then only hearing it counts, and anyone can name it', async () => {
  const sid = 'yt:AAAAAAAAAAA', x = song(7, 70), y = song(8, 70);
  // a host's phone in a loud room: codes for from..to seconds of the song
  const rec = (seed, from, to, src = x) => FP.shift(FP.codes(slice(room(src, seed, { snrDb: 3 }), from, to)), Math.round(from * FP.FPS));
  const hearAll = async (host, play, codes, stop) => {
    let last = null;
    for (const c of FP.clips(codes)) {
      host.put({ t: 'hear', play, t0: c.t0, t1: c.t1, h: FP.toB64(c.pairs) });
      last = await host.until('heard');
      if (stop && stop(last)) break;
    }
    return last;
  };

  // two hosts at two parties play it with listening on
  for (const [name, seed, from, to] of [['Teach1', 11, 0, 60], ['Teach2', 22, 10, 70]]) {
    const ht = (await pass(name)).token, code = await newParty(ht, name);
    const host = socket(code, ht);
    await host.next();
    host.put({ t: 'state', s: { phase: 'live', now: { sid, started: 101 } } });
    assert.deepEqual(await host.until('song'), { t: 'song', play: '101', sid, known: false, checked: true });
    const h = await hearAll(host, '101', rec(seed, from, to));
    assert.equal(h.known, false); assert.equal(h.confirmed, false);
    assert.equal((await call('POST', '/api/v1/parties/' + code + '/end', { token: ht })).status, 200);
    host.close();
  }

  // the two takes agree, so the song waits in the admin queue marked good; it is not known yet
  const admin = await staffToken();
  const q = (await call('GET', '/api/v1/admin/submissions?kind=print', { token: admin })).j.items.find((i) => i.sid === sid);
  assert.ok(q, 'the print is in the queue');
  assert.equal(q.verdict, 'good', JSON.stringify(q.checks)); assert.equal(q.checks.hosts, 2); assert.equal(q.checks.sounds_like, null);
  assert.equal(q.song.title, 'Sunset Drive');
  assert.equal((await call('POST', '/api/v1/recognize', { token: admin, body: { h: FP.toB64(FP.codes(slice(room(x, 46, { snrDb: 3 }), 30, 48))) } })).j.match, null);
  const someone = (await pass('Someone')).token;
  assert.equal((await call('POST', '/api/v1/admin/submissions/' + q.id, { token: someone, body: { action: 'approve' } })).status, 403);
  const ok = await call('POST', '/api/v1/admin/submissions/' + q.id, { token: admin, body: { action: 'approve' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.j)); assert.equal(ok.j.hosts, 2);
  assert.equal((await call('POST', '/api/v1/admin/submissions/' + q.id, { token: admin, body: { action: 'approve' } })).status, 409);
  const info = (await call('GET', '/api/v1/admin/songs/' + sid, { token: admin })).j;
  assert.equal(info.song.status, 'registered'); assert.ok(info.song.known);
  assert.equal(info.print.hosts, 2); assert.equal(info.print.takes_waiting, 0);

  // a third party: JukeBoBs knows the song now, so the host marking it is not enough
  const ht = (await pass('Third')).token, gt = (await pass('Fan')).token, code = await newParty(ht, 'Third');
  const host = socket(code, ht);
  await host.next();
  const guest = socket(code, gt);
  await guest.next(); await host.until('join');
  guest.put({ t: 'act', name: 'bid', a: { sid, amt: 30, round: 1 } });
  await guest.until('wallet'); await host.until('act');
  host.put({ t: 'state', s: { phase: 'live', now: { sid, started: 202 } } });
  assert.equal((await host.until('song')).known, true);
  await new Promise((r) => setTimeout(r, 1100));
  host.put({ t: 'charge', who: 'Fan', amt: 30, round: 1, sid, song: 'Sunset Drive' });
  assert.match((await host.until('error')).msg, /hasn't heard 30 seconds/);

  // listening on: about 30 s of the room and it's confirmed, then the bid is charged
  let h = null, n = 0;
  await hearAll(host, '202', rec(33, 20, 65), (m) => { n += 1; if (m.confirmed && !h) h = { ...m, n }; return false; });
  assert.ok(h, 'confirmed'); assert.equal(h.match, sid); assert.ok(h.n <= 4, 'within 40 s');
  host.put({ t: 'charge', who: 'Fan', amt: 30, round: 1, sid, song: 'Sunset Drive' });
  assert.deepEqual((await guest.until('wallet')).wallet, { free: 470, paid: 0, hold: 0 });
  assert.equal((await me(gt)).ledger[0].text, 'Played: Sunset Drive · AI heard 30 s');

  // "name that song" from 18 s of a room, with JukeBoBs' own title, artist and link
  const named = await call('POST', '/api/v1/recognize', { token: gt, body: { h: FP.toB64(FP.codes(slice(room(x, 44, { snrDb: 3 }), 30, 48))) } });
  assert.equal(named.status, 200, JSON.stringify(named.j));
  assert.equal(named.j.match.id, sid); assert.equal(named.j.match.title, 'Sunset Drive'); assert.equal(named.j.match.artist, 'Nova Lights');
  assert.equal(named.j.match.url, 'https://music.youtube.com/watch?v=AAAAAAAAAAA');
  const unknown = await call('POST', '/api/v1/recognize', { token: gt, body: { h: FP.toB64(FP.codes(slice(room(y, 45, { snrDb: 3 }), 30, 48))) } });
  assert.equal(unknown.j.match, null);
  assert.equal((await call('POST', '/api/v1/recognize', { body: { h: '' } })).status, 401);

  // the host marks another song but the room plays this one: the AI says so, and no charge
  guest.put({ t: 'act', name: 'bid', a: { sid: 'yt:BBBBBBBBBBB', amt: 10, round: 2 } });
  await guest.until('wallet'); await host.until('act');
  host.put({ t: 'state', s: { phase: 'live', now: { sid: 'yt:BBBBBBBBBBB', started: 303 }, prios: [{ sid }] } });
  assert.deepEqual(await host.until('song'), { t: 'song', play: '303', sid: 'yt:BBBBBBBBBBB', known: false, checked: true });
  const other = await hearAll(host, '303', rec(55, 0, 40), (m) => m.match);
  assert.equal(other.match, sid);
  await new Promise((r) => setTimeout(r, 1100));
  host.put({ t: 'charge', who: 'Fan', amt: 10, round: 2, sid: 'yt:BBBBBBBBBBB', song: 'Paper Boats' });
  assert.equal((await host.until('error')).msg, "JukeBoBs heard a different song, so the bid wasn't charged.");
  host.close(); guest.close();
  // the third party's take lined up with the approved print, so it was added on its own
  assert.equal((await call('POST', '/api/v1/parties/' + code + '/end', { token: ht })).status, 200);
  const after = (await call('GET', '/api/v1/admin/songs/' + sid, { token: admin })).j.print;
  assert.equal(after.hosts, 3); assert.equal(after.merged, 1);
});

test('music from next door: a known song lining up stronger than the marked one stops the charge', async () => {
  const D = 'yt:DDDDDDDDDDD', E = 'yt:EEEEEEEEEEE', d = song(11, 70), e = song(12, 70);
  const hearAll = async (host, play, codes) => {
    let last = null;
    for (const c of FP.clips(codes)) { host.put({ t: 'hear', play, t0: c.t0, t1: c.t1, h: FP.toB64(c.pairs) }); last = await host.until('heard'); }
    return last;
  };
  // the JukeBoBs team teaches both songs at a listening session
  const admin = await staffToken(), lc = await newParty(admin, 'Listening session 2');
  const lh = socket(lc, admin);
  await lh.next();
  for (const [sid, x, started, seed] of [[D, d, 1001, 71], [E, e, 1002, 72]]) {
    lh.put({ t: 'state', s: { phase: 'live', now: { sid, started } } });
    await lh.until('song');
    await hearAll(lh, String(started), FP.shift(FP.codes(slice(room(x, seed, { snrDb: 3 }), 0, 60)), 0));
  }
  assert.equal((await call('POST', '/api/v1/parties/' + lc + '/end', { token: admin })).status, 200);
  lh.close();
  for (const sid of [D, E]) assert.ok((await call('GET', '/api/v1/admin/songs/' + sid, { token: admin })).j.song.known, sid + ' known');

  // a party: Night Market plays, with Quiet Lanes a little quieter from next door; Night Market isn't in the queue
  const mixed = d.map((v, i) => v + 0.8 * e[i]);
  const ht = (await pass('Next door host')).token, gt = (await pass('Next door fan')).token, code = await newParty(ht, 'Next door');
  const host = socket(code, ht);
  await host.next();
  const guest = socket(code, gt);
  await guest.next(); await host.until('join');
  guest.put({ t: 'act', name: 'bid', a: { sid: E, amt: 20, round: 1 } });
  await guest.until('wallet'); await host.until('act');
  // the host marks Quiet Lanes: on its own it would line up, but Night Market lines up stronger
  host.put({ t: 'state', s: { phase: 'live', now: { sid: E, started: 1101 } } });
  assert.equal((await host.until('song')).known, true);
  const h = await hearAll(host, '1101', FP.shift(FP.codes(slice(room(mixed, 81, { snrDb: 6 }), 0, 60)), 0));
  assert.equal(h.confirmed, false, JSON.stringify(h)); assert.ok(h.score >= 60, 'Quiet Lanes lines up well enough to confirm on its own: ' + h.score);
  host.put({ t: 'charge', who: 'Next door fan', amt: 20, round: 1, sid: E, song: 'Quiet Lanes' });
  assert.equal((await host.until('error')).msg, "JukeBoBs heard a different song, so the bid wasn't charged.");

  // the host marks what is really playing: it is confirmed and charged, the quieter song doesn't get in the way
  guest.put({ t: 'act', name: 'bid', a: { sid: D, amt: 20, round: 2 } });
  await guest.until('wallet'); await host.until('act');
  host.put({ t: 'state', s: { phase: 'live', now: { sid: D, started: 1102 } } });
  assert.equal((await host.until('song')).known, true);
  const ok = await hearAll(host, '1102', FP.shift(FP.codes(slice(room(mixed, 82, { snrDb: 6 }), 0, 60)), 0));
  assert.equal(ok.confirmed, true, JSON.stringify(ok));
  host.put({ t: 'charge', who: 'Next door fan', amt: 20, round: 2, sid: D, song: 'Night Market' });
  await new Promise((r) => setTimeout(r, 600));
  assert.equal((await me(gt)).ledger[0].text, 'Played: Night Market · AI heard 30 s');
  host.close(); guest.close();
});

test('anyone registers a song by its details, the admin checks it, and the queue shows demand', async () => {
  const admin = await staffToken();
  const a = (await pass('Crowd A')).token, b = (await pass('Crowd B')).token;
  assert.equal((await call('POST', '/api/v1/songs/register', { body: { sid: 'yt:BBBBBBBBBBB' } })).status, 401);
  assert.equal((await call('POST', '/api/v1/songs/register', { token: a, body: { sid: 'yt:ZZZZZZZZZZZ' } })).status, 404);

  // from a search: JukeBoBs looks it up itself and it waits for an admin
  const r1 = await call('POST', '/api/v1/songs/register', { token: a, body: { sid: 'yt:BBBBBBBBBBB', note: 'big at college parties' } });
  assert.equal(r1.status, 200, JSON.stringify(r1.j));
  assert.equal(r1.j.status, 'pending'); assert.equal(r1.j.song.title, 'Paper Boats'); assert.equal(r1.j.song.artist, 'Harbor Kids');
  assert.equal(r1.j.song.url, 'https://music.youtube.com/watch?v=BBBBBBBBBBB');
  // someone else asks for it too: same queue item, one more ask
  const r2 = (await call('POST', '/api/v1/songs/register', { token: b, body: { sid: 'yt:BBBBBBBBBBB' } })).j;
  assert.equal(r2.submission, r1.j.submission);
  assert.equal((await call('POST', '/api/v1/songs/register', { token: b, body: { sid: 'yt:BBBBBBBBBBB' } })).j.submission, r1.j.submission);
  // by title and artist: JukeBoBs picks the official upload, not the live fan video; this one is already in
  const r3 = (await call('POST', '/api/v1/songs/register', { token: a, body: { title: 'Sunset Drive', artist: 'Nova Lights' } })).j;
  assert.equal(r3.song.id, 'yt:AAAAAAAAAAA'); assert.equal(r3.status, 'registered'); assert.ok(r3.song.known);
  // a fan's live upload
  const r4 = (await call('POST', '/api/v1/songs/register', { token: b, body: { sid: 'yt:CCCCCCCCCCC' } })).j;
  assert.equal(r4.status, 'pending');

  assert.equal((await call('GET', '/api/v1/admin/submissions', { token: a })).status, 403);
  const items = (await call('GET', '/api/v1/admin/submissions?kind=song', { token: admin })).j.items;
  const boats = items.find((i) => i.sid === 'yt:BBBBBBBBBBB'), live = items.find((i) => i.sid === 'yt:CCCCCCCCCCC');
  assert.equal(boats.asks, 2); assert.equal(boats.verdict, 'good'); assert.equal(boats.checks.official, 'topic');
  assert.equal(boats.note, 'big at college parties'); assert.equal(boats.who, 'Crowd A'); assert.equal(boats.role, 'crowd');
  assert.equal(live.verdict, 'check'); assert.deepEqual(live.checks.flags, ['live']); assert.equal(live.checks.official, '');
  assert.ok(items.indexOf(boats) < items.indexOf(live), 'good ones come first');

  // the admin fixes a detail and approves one, and turns the other down with a reason
  const ok = await call('POST', '/api/v1/admin/submissions/' + boats.id, { token: admin, body: { action: 'approve', artist: 'The Harbor Kids' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.j));
  assert.equal((await call('POST', '/api/v1/admin/submissions/' + live.id, { token: admin, body: { action: 'reject' } })).status, 422);
  assert.equal((await call('POST', '/api/v1/admin/submissions/' + live.id, { token: admin, body: { action: 'reject', reason: 'A live fan video. Register the studio version.' } })).status, 200);

  // a later search doesn't undo the admin's fix
  await call('GET', '/api/v1/music/search?q=paper+boats', { token: a });
  const mine = (await call('GET', '/api/v1/me/songs', { token: b })).j;
  const mb = mine.songs.find((s) => s.id === 'yt:BBBBBBBBBBB'), mc = mine.songs.find((s) => s.id === 'yt:CCCCCCCCCCC');
  assert.equal(mb.status, 'registered'); assert.equal(mb.artist, 'The Harbor Kids'); assert.equal(mb.known, false);
  assert.equal(mc.status, 'rejected'); assert.equal(mc.reason, 'A live fan video. Register the studio version.');
  assert.equal(mine.left_today, 18);
  // asking again for a turned-down song says why, and doesn't queue it again
  const again = (await call('POST', '/api/v1/songs/register', { token: a, body: { sid: 'yt:CCCCCCCCCCC' } })).j;
  assert.equal(again.status, 'rejected'); assert.match(again.reason, /live fan video/);

  const ov = (await call('GET', '/api/v1/admin/corpus', { token: admin })).j;
  assert.ok(ov.songs.registered >= 2); assert.ok(ov.known >= 1); assert.ok(ov.index_rows > 100);
  assert.ok(ov.wanted.some((s) => s.id === 'yt:BBBBBBBBBBB'), 'registered but not heard yet: wanted');
  assert.ok(ov.recent.some((l) => l.action === 'reject song' && l.who === 'staff'));
  const list = (await call('GET', '/api/v1/admin/songs?show=wanted&q=paper', { token: admin })).j.songs;
  assert.deepEqual(list.map((s) => s.id), ['yt:BBBBBBBBBBB']);
});

test('a party the JukeBoBs team hosts teaches a song on its own; an admin can remove a print', async () => {
  const sid = 'yt:BBBBBBBBBBB', y = song(8, 70);
  const admin = await staffToken(), code = await newParty(admin, 'Listening session');
  const host = socket(code, admin);
  await host.next();
  host.put({ t: 'state', s: { phase: 'live', now: { sid, started: 909 } } });
  assert.equal((await host.until('song')).known, false);
  for (const c of FP.clips(FP.codes(slice(room(y, 66, { snrDb: 3 }), 0, 50)))) {
    host.put({ t: 'hear', play: '909', t0: c.t0, t1: c.t1, h: FP.toB64(c.pairs) });
    await host.until('heard');
  }
  assert.equal((await call('POST', '/api/v1/parties/' + code + '/end', { token: admin })).status, 200);
  host.close();
  const info = (await call('GET', '/api/v1/admin/songs/' + sid, { token: admin })).j;
  assert.ok(info.song.known); assert.equal(info.print.hosts, 1);
  const named = (await call('POST', '/api/v1/recognize', { token: admin, body: { h: FP.toB64(FP.codes(slice(room(y, 67, { snrDb: 3 }), 20, 38))) } })).j.match;
  assert.equal(named && named.id, sid); assert.equal(named.artist, 'The Harbor Kids');
  const ov = (await call('GET', '/api/v1/admin/corpus', { token: admin })).j;
  assert.ok(ov.recent.some((l) => l.action === 'approve print' && l.sid === sid && /JukeBoBs team/.test(l.note)));

  // the admin removes it: JukeBoBs no longer names it
  assert.equal((await call('DELETE', '/api/v1/admin/songs/' + sid + '/print?reason=test', { token: admin })).status, 200);
  assert.equal((await call('POST', '/api/v1/recognize', { token: admin, body: { h: FP.toB64(FP.codes(slice(room(y, 68, { snrDb: 3 }), 20, 38))) } })).j.match, null);
  assert.equal((await call('GET', '/api/v1/admin/songs/' + sid, { token: admin })).j.song.known, false);
});

// ---------------------------------------------------------------- buying coins (Razorpay)
test('coins are bought at the server\'s price and added once, only for a checked payment', async () => {
  const t = (await pass('Buyer')).token;
  assert.equal((await call('POST', '/api/v1/wallet/order', { token: t, body: { coins: 7 } })).status, 422);
  assert.equal((await call('POST', '/api/v1/wallet/order', { body: { coins: 250 } })).status, 401);
  const o = (await call('POST', '/api/v1/wallet/order', { token: t, body: { coins: 250, method: 'upi' } })).j;
  assert.equal(o.amount, 25000); assert.equal(o.key, 'rzp_test_jb'); assert.equal(o.mode, 'test'); assert.equal(o.prefill.method, 'upi');
  assert.equal(RZ.orders[o.order_id].amount, 25000);

  // a made-up signature, or a payment for a different amount, adds nothing
  const p = pays(o.order_id);
  assert.equal((await call('POST', '/api/v1/wallet/verify', { token: t, body: { ...p, razorpay_signature: 'f'.repeat(64) } })).status, 400);
  const cheap = pays(o.order_id, { amount: 100 });
  assert.equal((await call('POST', '/api/v1/wallet/verify', { token: t, body: cheap })).status, 400);
  // someone else can't claim it
  const other = (await pass('Thief')).token;
  assert.equal((await call('POST', '/api/v1/wallet/verify', { token: other, body: p })).status, 404);
  assert.equal((await me(t)).wallet.paid, 0);

  const ok = await call('POST', '/api/v1/wallet/verify', { token: t, body: p });
  assert.equal(ok.status, 200, JSON.stringify(ok.j));
  assert.deepEqual(ok.j.user.wallet, { free: 500, paid: 250, hold: 0 });
  assert.match(ok.j.user.ledger[0].text, /^Bought 250 coins · UPI \(test\)$/);
  // again, and the webhook for the same payment: still 250
  assert.equal((await call('POST', '/api/v1/wallet/verify', { token: t, body: p })).j.already, true);
  assert.equal(await hook('payment.captured', { payment: { entity: RZ.payments[p.razorpay_payment_id] } }), 200);
  assert.equal((await me(t)).wallet.paid, 250);
  assert.equal(await hook('payment.captured', { payment: { entity: RZ.payments[p.razorpay_payment_id] } }, 'wrong'), 400);

  // a payment that is only authorised gets captured first
  const o2 = (await call('POST', '/api/v1/wallet/order', { token: t, body: { coins: 100 } })).j;
  assert.equal((await call('POST', '/api/v1/wallet/verify', { token: t, body: pays(o2.order_id, { status: 'authorized', method: 'card' }) })).status, 200);
  assert.equal((await me(t)).wallet.paid, 350);

  // the phone closed before it could say: the signed webhook adds the coins
  const o3 = (await call('POST', '/api/v1/wallet/order', { token: t, body: { coins: 500 } })).j;
  const p3 = pays(o3.order_id);
  assert.equal(await hook('payment.failed', { payment: { entity: { ...RZ.payments[p3.razorpay_payment_id], status: 'failed' } } }), 200);
  assert.equal(await hook('order.paid', { payment: { entity: RZ.payments[p3.razorpay_payment_id] } }), 200);
  assert.equal((await me(t)).wallet.paid, 850);
  const info = (await call('GET', '/api/v1/wallet/pay', { token: t })).j;
  assert.equal(info.on, true); assert.deepEqual(info.packs, [100, 250, 500]); assert.equal(info.refundable, 850);
});

test('unused paid coins go back to the account; coins in a bid stay; a failed refund gives them back', async () => {
  const ht = (await pass('RHost')).token, gt = (await pass('RGuest')).token;
  const o = (await call('POST', '/api/v1/wallet/order', { token: gt, body: { coins: 250 } })).j;
  await call('POST', '/api/v1/wallet/verify', { token: gt, body: pays(o.order_id) });
  const code = await newParty(ht, 'Refunds');
  const host = socket(code, ht); await host.next();
  const guest = socket(code, gt); await guest.next(); await host.next();
  // 600 in a bid: 500 free and 100 paid, so 150 paid coins are free to go back
  guest.put({ t: 'act', name: 'bid', a: { sid: 'yt:abc', amt: 600, round: 1 } });
  assert.deepEqual(await guest.next(), { t: 'wallet', wallet: { free: 500, paid: 250, hold: 600 } });
  assert.equal((await call('GET', '/api/v1/wallet/pay', { token: gt })).j.refundable, 150);
  assert.equal((await call('POST', '/api/v1/wallet/refund', { token: gt, body: { coins: 200 } })).status, 422);
  assert.equal((await call('POST', '/api/v1/wallet/refund', { token: gt, body: { coins: 5 } })).status, 422);

  // the gateway refuses: nothing changes
  RZ.refundFails = true;
  assert.equal((await call('POST', '/api/v1/wallet/refund', { token: gt, body: { coins: 150 } })).status, 502);
  RZ.refundFails = false;
  let u = await me(gt);
  assert.equal(u.wallet.paid, 250); assert.match(u.ledger[0].text, /coins back$/);

  const r = await call('POST', '/api/v1/wallet/refund', { token: gt, body: { coins: 150 } });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  assert.equal(r.j.coins, 150); assert.equal(r.j.days, 3); assert.equal(r.j.user.wallet.paid, 100);
  const rf = Object.values(RZ.refunds).find((x) => x.payment_id === RZ.payments[Object.keys(RZ.payments).find((k) => RZ.payments[k].order_id === o.order_id)].id);
  assert.equal(rf.amount, 15000); assert.equal(rf.speed, 'optimum');
  let info = (await call('GET', '/api/v1/wallet/pay', { token: gt })).j;
  assert.equal(info.refundable, 0); assert.equal(info.refund_pending, 150);

  // the bank refund fails later: the coins come back, once
  assert.equal(await hook('refund.failed', { refund: { entity: { ...rf, status: 'failed' } } }), 200);
  assert.equal(await hook('refund.failed', { refund: { entity: { ...rf, status: 'failed' } } }), 200);
  u = await me(gt);
  assert.equal(u.wallet.paid, 250);
  info = (await call('GET', '/api/v1/wallet/pay', { token: gt })).j;
  assert.equal(info.refund_pending, 0); assert.equal(info.refundable, 150);

  // switching to live is refused while paid coins sit in a bid, then clears every test coin
  const staff = (await call('POST', '/api/v1/auth/google', { body: { credential: 'staff' } })).j.token;
  assert.equal((await call('POST', '/api/v1/admin/payments/clear-test', { token: gt })).status, 403);
  assert.equal((await call('POST', '/api/v1/admin/payments/clear-test', { token: staff })).status, 409);
  assert.equal((await call('POST', '/api/v1/parties/' + code + '/end', { token: ht })).status, 200);
  host.close(); guest.close();
  const cl = await call('POST', '/api/v1/admin/payments/clear-test', { token: staff });
  assert.equal(cl.status, 200, JSON.stringify(cl.j));
  u = await me(gt);
  assert.deepEqual(u.wallet, { free: 500, paid: 0, hold: 0 }); assert.match(u.ledger[0].text, /^Test coins cleared/);
  const ov = (await call('GET', '/api/v1/admin/payments', { token: staff })).j;
  assert.equal(ov.mode, 'test'); assert.ok(ov.payments.some((x) => x.status === 'paid'));
});

test('the website is still served', async () => {
  const r = await fetch(BASE + '/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html/);
  assert.equal((await call('GET', '/api/nope')).status, 404);
});

// ---------------------------------------------------------------- the admin Inbox
// wrangler dev hands a raw message to the Worker's email() handler at /cdn-cgi/handler/email
async function mail(to, from, raw) {
  const r = await fetch(BASE + '/cdn-cgi/handler/email?from=' + encodeURIComponent(from) + '&to=' + encodeURIComponent(to), { method: 'POST', body: raw.replace(/\n/g, '\r\n') });
  assert.ok(r.status < 300, 'email handler answered ' + r.status);
}

test('mail to hello@ and privacy@ lands in the admin Inbox, staff only', async () => {
  const stamp = Date.now();
  await mail('hello@jukebobs.com', 'ravi@x.in', `From: Ravi Kumar <ravi@x.in>
To: hello@jukebobs.com
Subject: Can I host on Friday? ${stamp}
Message-ID: <${stamp}@x.in>
Content-Type: text/plain; charset=utf-8

Hi team,
can I host a party on Friday? — Ravi
`);
  await mail('privacy@jukebobs.com', 'priya@gmail.com', `From: Priya <priya@gmail.com>
To: privacy@jukebobs.com
Subject: Delete my data ${stamp}
Message-ID: <p${stamp}@gmail.com>
Content-Type: text/html; charset=utf-8

<p>Please delete my account.</p>
`);
  const guest = (await pass('Inbox snooper', '#FF2E88')).token;
  assert.equal((await call('GET', '/api/v1/admin/inbox', { token: guest })).status, 403);
  const admin = await staffToken();
  const all = (await call('GET', '/api/v1/admin/inbox', { token: admin })).j;
  const hi = all.items.find((m) => m.subject === 'Can I host on Friday? ' + stamp);
  const pr = all.items.find((m) => m.subject === 'Delete my data ' + stamp);
  assert.ok(hi && pr, 'both messages listed');
  assert.equal(hi.box, 'hello'); assert.equal(hi.from, 'ravi@x.in'); assert.equal(hi.name, 'Ravi Kumar'); assert.equal(hi.status, 'new');
  assert.match(hi.snippet, /^Hi team, can I host a party on Friday\?/);
  assert.equal(pr.box, 'privacy');
  assert.ok((await call('GET', '/api/v1/admin/overview', { token: admin })).j.inbox_new >= 2);
  // one mailbox at a time
  const only = (await call('GET', '/api/v1/admin/inbox?box=privacy', { token: admin })).j.items;
  assert.ok(only.length && only.every((m) => m.box === 'privacy'));
  // opening a message marks it read; done moves it out of the open list
  const full = (await call('GET', '/api/v1/admin/inbox/' + hi.id, { token: admin })).j;
  assert.equal(full.body, 'Hi team,\ncan I host a party on Friday? — Ravi'); assert.equal(full.status, 'read');
  assert.equal((await call('POST', '/api/v1/admin/inbox/' + hi.id, { token: admin, body: { action: 'done' } })).j.status, 'done');
  assert.ok(!(await call('GET', '/api/v1/admin/inbox', { token: admin })).j.items.some((m) => m.id === hi.id));
  assert.ok((await call('GET', '/api/v1/admin/inbox?show=done', { token: admin })).j.items.some((m) => m.id === hi.id));
  assert.equal((await call('POST', '/api/v1/admin/inbox/' + hi.id, { token: guest, body: { action: 'delete' } })).status, 403);
  assert.equal((await call('POST', '/api/v1/admin/inbox/' + pr.id, { token: admin, body: { action: 'delete' } })).j.status, 'deleted');
  assert.equal((await call('GET', '/api/v1/admin/inbox/' + pr.id, { token: admin })).status, 404);
  assert.equal((await call('POST', '/api/v1/admin/inbox/' + hi.id, { token: admin, body: { action: 'shred' } })).status, 400);
});
