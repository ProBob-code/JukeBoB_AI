// Tests for the Cloudflare Worker API: accounts, the live party room and the coin rules.
//
// Start the Worker locally with a fresh database and a fake Google endpoint, then run:
//   npx wrangler dev --port 8787 --local --persist-to <empty folder> \
//     --var GOOGLE_CLIENT_ID:test-client.apps.googleusercontent.com \
//     --var GOOGLE_TOKENINFO_URL:http://127.0.0.1:8798/tokeninfo --var ADMIN_EMAILS:staff@gmail.test
//   node --test --test-concurrency=1 worker/test/api.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const BASE = process.env.JB_BASE || 'http://127.0.0.1:8787';
const CLIENT = 'test-client.apps.googleusercontent.com';
let google;

// fake Google tokeninfo: credential "who" -> sub g-who, email who@gmail.test
before(async () => {
  google = http.createServer((req, res) => {
    const cred = new URL(req.url, 'http://x').searchParams.get('id_token') || '';
    res.setHeader('Content-Type', 'application/json');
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
  assert.deepEqual(u.ledger[0], { t: u.ledger[0].t, text: 'Welcome gift from JukeBoB', amt: '+500 free', kind: 'free' });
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
  // a new Google account makes a new JukeBoB account with the gift
  const fresh = (await call('POST', '/api/v1/auth/google', { body: { credential: 'new' + uniq() } })).j;
  assert.ok(fresh.new); assert.equal(fresh.user.wallet.free, 500); assert.ok(!fresh.user.pass);
});

test('profile, features off without keys, no top-up, admin is staff only', async () => {
  const t = (await pass('Kim')).token;
  const u = (await call('PATCH', '/api/v1/me', { token: t, body: { name: 'Kimmy', color: '#A3E635', city: 'Mumbai', tastes: ['Pop', 'EDM'], setup: true, color2: 'x' } })).j.user;
  assert.equal(u.name, 'Kimmy'); assert.equal(u.color, '#A3E635'); assert.equal(u.city, 'Mumbai'); assert.deepEqual(u.tastes, ['Pop', 'EDM']); assert.ok(u.setup);
  assert.equal((await call('PATCH', '/api/v1/me', { token: t, body: { color: 'red' } })).j.user.color, '#A3E635');
  const cfg = (await call('GET', '/api/v1/config')).j;
  assert.equal(cfg.youtube, false); assert.equal(cfg.recognition, null); assert.equal(cfg.payments, false);
  assert.equal((await call('GET', '/api/v1/music/search?q=hello')).status, 503);
  assert.deepEqual((await call('GET', '/api/v1/music/search?q=')).j, { items: [], source: null });
  assert.equal((await call('POST', '/api/v1/wallet/topup', { token: t })).status, 501);
  assert.equal((await call('GET', '/api/v1/admin/overview', { token: t })).status, 403);
  const staff = (await call('POST', '/api/v1/auth/google', { body: { credential: 'staff' } })).j.token;
  const ov = await call('GET', '/api/v1/admin/overview', { token: staff });
  assert.equal(ov.status, 200); assert.ok(ov.j.users >= 1);
  assert.deepEqual((await call('GET', '/api/wtpt/approved-events')).j, { events: [] });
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

  // the host can't charge more than was held, and can't charge someone who isn't in the party
  host.put({ t: 'charge', who: 'Guest', amt: 400, song: 'Song', round: 1 });
  assert.deepEqual(await guest.next(), { t: 'wallet', wallet: { free: 460, paid: 0, hold: 0 } });
  host.put({ t: 'charge', who: 'Other', amt: 50, round: 1 });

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
  assert.equal(g.ledger[0].text, 'Played: Song · AI heard 30 s'); assert.equal(g.ledger[0].amt, '−40 free'); assert.equal(g.ledger[0].kind, 'spent');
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

test('the website is still served', async () => {
  const r = await fetch(BASE + '/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html/);
  assert.equal((await call('GET', '/api/nope')).status, 404);
});
