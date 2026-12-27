// JukeBoBs on Cloudflare Workers: the website (frontend/, static files) and the API in one Worker.
//
//   /api/v1/...      accounts, wallets, parties, song search and "name that song" (this file)
//   /ws/v1/party/X   the live party room, one PartyRoom Durable Object per party (party.js)
//   SongPrint        what each song sounds like, learned at parties (prints.js)
//   the corpus       registering songs and the admin's review (corpus.js, docs/CORPUS.md)
//   email()          mail to hello@, privacy@ and legal@ for the admin Inbox (inbox.js)
//   anything else    the static site
//
// Keys are Worker variables or secrets (dashboard > Settings > Variables and secrets); a feature
// whose keys are missing reports itself as off in GET /api/v1/config instead of failing.
import {
  ensureSchema, getParty, getUser, issueToken, newUserId, newUserStmts, now, publicParty, publicUser,
  sha256Hex, userForToken,
} from './db.js';
import { ApiError, musicSearch, searchOn } from './music.js';
import { nameThatSong } from './prints.js';
import { clearPrint, corpusSongs, isStaff, mySongs, overview, registerSong, review, songPrint, submissions } from './corpus.js';
import { fromB64 } from '../frontend/fingerprint.js';
import { inboxAct, inboxGet, inboxList, inboxNew, receive } from './inbox.js';
import { clearTest, createOrder, payInfo, paymentsOn, payMode, paymentsOverview, requestRefund, verifyPayment, webhook } from './payments.js';

export { PartyRoom } from './party.js';
export { SongPrint } from './prints.js';

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// ---------------------------------------------------------------- Party Pass
// Sign-up with no email or password: a name and a colour make the account, and the server
// hands back a Party Key (four words and four digits, about 44 bits) for signing in on another
// device. Only a hash of the key is stored. Google can be connected later to sync.
const KEY_WORDS = (
  'amber anthem arcade atlas aura bass beacon beat bingo bloom blaze bongo boom bounce brass breeze ' +
  'bubble cactus candy canyon cedar chant charm chorus cider cinema citrus clap cloud clover cobalt ' +
  'comet coral cosmic crown crystal cymbal dance dash delta disco drift drum dune echo ember encore ' +
  'fable falcon fiesta flame flare flash flute fog forest fox frost funk galaxy gecko giant ginger ' +
  'glide glitter glow gold groove guitar harbor harp haze hero honey hoop horizon hype indigo iris ' +
  'island ivory jade jazz jelly jet jingle jolly jungle karma kite koala lagoon lantern laser lava ' +
  'lemon lilac lime lotus lucky lunar lyric magic mango maple marble meadow melody meteor mint mirror ' +
  'mocha moon mosaic motion nebula neon nova oasis ocean olive onyx opal orbit orchid otter panda ' +
  'papaya party pearl pepper piano pixel planet plum pulse quartz quest radio rain rapid raven reggae ' +
  'remix rhythm ripple river robin rocket rumba saffron salsa samba sapphire scarlet shadow shimmer ' +
  'siren sky solar sonic spark spice spiral splash spring star stereo storm strobe summer sunset ' +
  'swing tabla taco tango tempo thunder tiger topaz track treble tribe tulip tune turbo twist ukulele ' +
  'unity vapor velvet venus vinyl viola violet vista vivid voice volt waltz wave willow wind wonder ' +
  'yodel zebra zen zephyr zigzag zinc zing zoom'
).split(' ');

function randomBelow(n) {
  const a = new Uint32Array(1);
  const lim = Math.floor(0x100000000 / n) * n;
  do crypto.getRandomValues(a); while (a[0] >= lim);
  return a[0] % n;
}

const newPartyKey = () => [0, 1, 2, 3].map(() => KEY_WORDS[randomBelow(KEY_WORDS.length)]).join('-') + '-' + String(randomBelow(10000)).padStart(4, '0');
const normKey = (key) => (String(key || '').toLowerCase().match(/[a-z]+|[0-9]+/g) || []).join('-');
const keyHash = (key) => sha256Hex('jukebob-party-key:' + normKey(key));

/** A fresh Party Key for the user (the old one stops working). */
async function setPartyKey(db, uid) {
  for (;;) {
    const key = newPartyKey();
    const h = await keyHash(key);
    const r = await db.prepare('UPDATE users SET keyh = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM users WHERE keyh = ?)').bind(h, uid, h).run();
    if (r.meta.changes) return key;
  }
}

const clientIp = (request) => request.headers.get('CF-Connecting-IP') || (request.headers.get('X-Forwarded-For') || '').split(',')[0].trim() || '?';

async function keyLimited(db, ip) {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM key_fails WHERE ip = ? AND t > ?').bind(ip, now() - 600).first();
  return (r ? r.n : 0) >= 10;
}

// ---------------------------------------------------------------- Google
async function verifyGoogle(env, credential) {
  const cid = String(env.GOOGLE_CLIENT_ID || '').trim();
  if (!cid) throw new ApiError(503, 'Google sign-in is not set up yet.');
  let r, info;
  try {
    const u = new URL(env.GOOGLE_TOKENINFO_URL || 'https://oauth2.googleapis.com/tokeninfo');
    u.searchParams.set('id_token', String(credential || ''));
    r = await fetch(u);
    info = await r.json();
  } catch (e) {
    throw new ApiError(502, 'Could not reach Google. Try again.');
  }
  if (r.status !== 200 || info.aud !== cid || !['accounts.google.com', 'https://accounts.google.com'].includes(info.iss)) throw new ApiError(401, 'Google sign-in failed.');
  if (String(info.email_verified).toLowerCase() !== 'true') throw new ApiError(401, 'Verify your Google email first.');
  return info;
}

// ---------------------------------------------------------------- helpers
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

async function body(request) {
  try { const j = await request.json(); return j && typeof j === 'object' && !Array.isArray(j) ? j : {}; } catch (e) { throw new ApiError(422, 'Send JSON.'); }
}

const str = (v) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));

async function needUser(env, request) {
  const u = await userForToken(env.DB, request.headers.get('Authorization'));
  if (!u) throw new ApiError(401, 'Please sign in again.');
  return u;
}

const bearer = (request) => {
  const a = request.headers.get('Authorization') || '';
  return a.toLowerCase().startsWith('bearer ') ? a.slice(7) : a;
};

const signedIn = async (env, uid, isNew) => {
  const u = await getUser(env.DB, uid);
  return { token: await issueToken(env.DB, uid), user: await publicUser(env.DB, env, u), new: isNew };
};

// ---------------------------------------------------------------- routes
const routes = [];
const route = (method, pattern, fn) => routes.push({ method, re: new RegExp('^' + pattern + '$'), fn });

route('GET', '/api/v1/config', (env) => {
  const s = searchOn(env);
  return {
    google_client_id: String(env.GOOGLE_CLIENT_ID || '').trim(), youtube: s.youtube, spotify: s.spotify,
    recognition: 'jukebob', payments: paymentsOn(env), payments_mode: payMode(env), public_url: String(env.PUBLIC_BASE_URL || '').trim(),
  };
});

route('POST', '/api/v1/auth/pass', async (env, request) => {
  const b = await body(request);
  const name = str(b.name).trim().slice(0, 24);
  if (!name) throw new ApiError(400, 'Tell us the name guests should see.');
  const color = /^#[0-9A-Fa-f]{6}$/.test(str(b.color)) ? b.color : '#FF2E88';
  const id = newUserId();
  await env.DB.batch(newUserStmts(env.DB, { id, name, color }));
  const key = await setPartyKey(env.DB, id);
  return { ...(await signedIn(env, id, true)), key };
});

route('POST', '/api/v1/auth/key', async (env, request) => {
  const db = env.DB, ip = clientIp(request);
  if (await keyLimited(db, ip)) throw new ApiError(429, 'Too many tries. Wait 10 minutes and try again.');
  const b = await body(request);
  const u = normKey(b.key) ? await db.prepare('SELECT id FROM users WHERE keyh = ?').bind(await keyHash(b.key)).first() : null;
  if (!u) {
    await db.batch([
      db.prepare('INSERT INTO key_fails (ip, t) VALUES (?, ?)').bind(ip, now()),
      db.prepare('DELETE FROM key_fails WHERE t < ?').bind(now() - 3600),
    ]);
    throw new ApiError(401, "That Party Key doesn't match an account. Check the words and the number.");
  }
  return signedIn(env, u.id, false);
});

route('POST', '/api/v1/me/key', async (env, request) => {
  const u = await needUser(env, request);
  const key = await setPartyKey(env.DB, u.id);
  return { key, user: await publicUser(env.DB, env, await getUser(env.DB, u.id)) };
});

route('POST', '/api/v1/me/google', async (env, request) => {
  const u = await needUser(env, request);
  const info = await verifyGoogle(env, (await body(request)).credential);
  const db = env.DB, sub = info.sub, email = str(info.email).toLowerCase() || null;
  const other = await db.prepare('SELECT id FROM users WHERE (google = ?1 OR (?2 IS NOT NULL AND email = ?2)) AND id <> ?3').bind(sub, email, u.id).first();
  if (other) throw new ApiError(409, 'That Google account already has its own JukeBoBs account. Sign out and use Continue with Google to open it.');
  if (u.google && u.google !== sub) throw new ApiError(409, 'This account is already connected to a different Google account.');
  await db.prepare('UPDATE users SET google = ?, picture = ?, email = COALESCE(?, email) WHERE id = ?').bind(sub, str(info.picture), email, u.id).run();
  return { user: await publicUser(db, env, await getUser(db, u.id)) };
});

route('POST', '/api/v1/auth/google', async (env, request) => {
  const info = await verifyGoogle(env, (await body(request)).credential);
  const db = env.DB, sub = info.sub, email = str(info.email).toLowerCase() || null;
  let u = await db.prepare('SELECT * FROM users WHERE google = ?').bind(sub).first();
  if (!u && email) u = await db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
  let isNew = false;
  if (!u) {
    const id = newUserId();
    await db.batch(newUserStmts(db, { id, name: str(info.given_name || info.name || (email || 'guest').split('@')[0]).slice(0, 24) || 'Guest', email }));
    u = await getUser(db, id);
    isNew = true;
  }
  await db.prepare('UPDATE users SET google = ?, picture = ? WHERE id = ?').bind(sub, str(info.picture), u.id).run();
  const out = await signedIn(env, u.id, isNew);
  out.new = isNew || !u.setup;
  return out;
});

route('POST', '/api/v1/auth/logout', async (env, request) => {
  await env.DB.prepare('DELETE FROM tokens WHERE token = ?').bind(bearer(request)).run();
  return { ok: true };
});

route('GET', '/api/v1/me', async (env, request) => ({ user: await publicUser(env.DB, env, await needUser(env, request)) }));

route('PATCH', '/api/v1/me', async (env, request) => {
  const u = await needUser(env, request);
  const b = await body(request);
  const sets = [], vals = [];
  const set = (col, v) => { sets.push(col + ' = ?'); vals.push(v); };
  if (typeof b.name === 'string' && b.name.trim()) set('name', b.name.trim().slice(0, 24));
  if (typeof b.color === 'string' && /^#[0-9A-Fa-f]{6}$/.test(b.color)) set('color', b.color);
  if (typeof b.city === 'string') set('city', b.city.slice(0, 40));
  if (Array.isArray(b.tastes)) set('tastes', JSON.stringify(b.tastes.map((t) => str(t).slice(0, 30)).slice(0, 20)));
  if (typeof b.upi === 'string') set('upi', b.upi.trim().slice(0, 60));
  if (typeof b.setup === 'boolean') set('setup', b.setup ? 1 : 0);
  if (sets.length) await env.DB.prepare('UPDATE users SET ' + sets.join(', ') + ' WHERE id = ?').bind(...vals, u.id).run();
  return { user: await publicUser(env.DB, env, await getUser(env.DB, u.id)) };
});

// Buying coins and sending unused paid coins back (payments.js, docs/PAYMENTS.md)
route('GET', '/api/v1/wallet/pay', async (env, request) => payInfo(env, await needUser(env, request)));
route('POST', '/api/v1/wallet/order', async (env, request) => createOrder(env, await needUser(env, request), await body(request)));
route('POST', '/api/v1/wallet/verify', async (env, request) => {
  const u = await needUser(env, request);
  const r = await verifyPayment(env, u, await body(request));
  return { ...r, user: await publicUser(env.DB, env, await getUser(env.DB, u.id)) };
});
route('POST', '/api/v1/wallet/refund', async (env, request) => {
  const u = await needUser(env, request);
  const r = await requestRefund(env, u, await body(request));
  return { ...r, user: await publicUser(env.DB, env, await getUser(env.DB, u.id)) };
});
route('POST', '/api/v1/razorpay/webhook', (env, request) => webhook(env, request));

// a new search counts against the signed-in account, or the address when no one is signed in
// (guests at one party often share Wi-Fi, so accounts are counted apart)
const searcher = (env, request) => async () => {
  const u = await userForToken(env.DB, request.headers.get('Authorization')).catch(() => null);
  return u ? 'u:' + u.id : 'ip:' + clientIp(request);
};
route('GET', '/api/v1/music/search', (env, request, url) => musicSearch(env, url, searcher(env, request)));

// JukeBoBs' own song recognition: the phone sends codes from 15-20 s of the room (never audio).
route('POST', '/api/v1/recognize', async (env, request) => {
  await needUser(env, request);
  let codes;
  try { codes = fromB64(str((await body(request)).h)); } catch (e) { throw new ApiError(422, 'Send the codes as h.'); }
  if (codes.length > 30000) throw new ApiError(413, 'Clip too long.');
  const t0 = Date.now();
  return { match: await nameThatSong(env, codes), took: Math.round((Date.now() - t0) / 10) / 100 };
});

route('POST', '/api/v1/parties', async (env, request) => {
  const u = await needUser(env, request);
  const b = await body(request);
  const title = str(b.title).trim().slice(0, 40) || u.name + "'s party";
  const db = env.DB;
  for (;;) {
    let code = '';
    for (let i = 0; i < 6; i++) code += CODE_CHARS[randomBelow(CODE_CHARS.length)];
    try {
      await db.batch([
        db.prepare('INSERT INTO parties (code, title, host, host_name, mode, approve, bids, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .bind(code, title, u.id, u.name, str(b.mode || 'jukebox').slice(0, 20), b.approve === false ? 0 : 1, b.bids === false ? 0 : 1, now()),
        db.prepare('UPDATE users SET hosted = hosted + 1 WHERE id = ?').bind(u.id),
        db.prepare('INSERT INTO user_parties (uid, code, t, role, at) VALUES (?, ?, ?, ?, ?)').bind(u.id, code, title, 'host', now()),
      ]);
    } catch (e) {
      if (/UNIQUE|PRIMARY/i.test(String(e && e.message))) continue;
      throw e;
    }
    return { party: await publicParty(db, await getParty(db, code)) };
  }
});

const livePartyOr404 = async (db, code) => {
  const p = await getParty(db, code);
  if (!p || p.ended) throw new ApiError(404, 'No live party with that code.');
  return p;
};

route('GET', '/api/v1/parties/([A-Za-z0-9]{1,12})', async (env, request, url, m) => ({ party: await publicParty(env.DB, await livePartyOr404(env.DB, m[1])) }));

route('POST', '/api/v1/parties/([A-Za-z0-9]{1,12})/end', async (env, request, url, m) => {
  const u = await needUser(env, request);
  const p = await livePartyOr404(env.DB, m[1]);
  if (p.host !== u.id) throw new ApiError(403, 'Only the host can end the party.');
  await env.PARTY.getByName(p.code).end(p.code);
  return { ok: true };
});

// ---------------------------------------------------------------- the song corpus
// Anyone signed in registers a song (JukeBoBs looks its details up itself); an admin checks it.
route('POST', '/api/v1/songs/register', async (env, request) => registerSong(env, await needUser(env, request), await body(request)));
route('GET', '/api/v1/me/songs', async (env, request) => mySongs(env, await needUser(env, request)));

async function needStaff(env, request) {
  const u = await needUser(env, request);
  if (!isStaff(env, u)) throw new ApiError(403, 'Staff only.');
  return u;
}
const SID = '(yt:[\\w-]{11})';
route('GET', '/api/v1/admin/corpus', async (env, request) => { await needStaff(env, request); return overview(env); });
route('GET', '/api/v1/admin/submissions', async (env, request, url) => { await needStaff(env, request); return submissions(env, url); });
route('POST', '/api/v1/admin/submissions/([0-9]{1,12})', async (env, request, url, m) => review(env, await needStaff(env, request), +m[1], await body(request)));
route('GET', '/api/v1/admin/songs', async (env, request, url) => { await needStaff(env, request); return corpusSongs(env, url); });
route('GET', '/api/v1/admin/songs/' + SID, async (env, request, url, m) => { await needStaff(env, request); return songPrint(env, m[1]); });
route('DELETE', '/api/v1/admin/songs/' + SID + '/print', async (env, request, url, m) => {
  const u = await needStaff(env, request);
  return clearPrint(env, u, m[1], str(url.searchParams.get('reason')).slice(0, 300));
});

route('GET', '/api/v1/admin/inbox', async (env, request, url) => { await needStaff(env, request); return inboxList(env, url); });
route('GET', '/api/v1/admin/inbox/([0-9]{1,12})', async (env, request, url, m) => { await needStaff(env, request); return inboxGet(env, +m[1]); });
route('POST', '/api/v1/admin/inbox/([0-9]{1,12})', async (env, request, url, m) => { await needStaff(env, request); return inboxAct(env, +m[1], await body(request)); });
route('GET', '/api/v1/admin/payments', async (env, request) => { await needStaff(env, request); return paymentsOverview(env); });
route('POST', '/api/v1/admin/payments/clear-test', async (env, request) => { await needStaff(env, request); return clearTest(env); });
route('GET', '/api/v1/admin/overview', async (env, request) => {
  await needStaff(env, request);
  const db = env.DB;
  const [live, users, held, mail] = await Promise.all([
    db.prepare('SELECT * FROM parties WHERE ended = 0 AND host_online = 1').all(),
    db.prepare('SELECT COUNT(*) AS n FROM users').first(),
    db.prepare('SELECT COALESCE(SUM(amt), 0) AS n FROM holds').first(),
    inboxNew(db),
  ]);
  const parties = [];
  for (const p of live.results) parties.push(await publicParty(db, p));
  return {
    live_parties: live.results.length, guests_online: live.results.reduce((s, p) => s + p.guests_online, 0),
    users: users.n, parties, coins_on_hold: held.n, inbox_new: mail,
  };
});

// WTPT: approved events that haven't started yet (added by the JukeBoBs team).
route('GET', '/api/wtpt/approved-events', async (env, request, url) => {
  const city = (url.searchParams.get('city') || '').toLowerCase();
  const rows = (await env.DB.prepare('SELECT data, city, event_datetime FROM events WHERE approved = 1').all()).results;
  const t = Date.now();
  const events = [];
  for (const r of rows) {
    const at = Date.parse(r.event_datetime);
    if (Number.isFinite(at) && at < t) continue;
    if (city && String(r.city).toLowerCase() !== city) continue;
    try { events.push(JSON.parse(r.data)); } catch (e) { /* skip a bad row */ }
  }
  return { events };
});

// ---------------------------------------------------------------- party socket
async function partySocket(env, request, url, code) {
  if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') return json({ detail: 'Expected a WebSocket.' }, 426);
  const [u, p] = await Promise.all([userForToken(env.DB, url.searchParams.get('token') || ''), getParty(env.DB, code)]);
  if (!u || !p || p.ended) {
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    server.send(JSON.stringify({ t: 'error', msg: !u ? 'Sign in again.' : 'No live party with that code.' }));
    server.close(1008, 'refused');
    return new Response(null, { status: 101, webSocket: client });
  }
  const headers = new Headers(request.headers);
  headers.set('X-JB-Uid', u.id);
  headers.set('X-JB-Code', p.code);
  return env.PARTY.getByName(p.code).fetch(new Request(request.url, { headers }));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (!path.startsWith('/api/') && !path.startsWith('/ws/')) return env.ASSETS.fetch(request);
    try {
      await ensureSchema(env.DB);
      const ws = /^\/ws\/v1\/party\/([A-Za-z0-9]{1,12})$/.exec(path);
      if (ws) return await partySocket(env, request, url, ws[1].toUpperCase());
      for (const r of routes) {
        const m = r.re.exec(path);
        if (m && r.method === request.method) return json(await r.fn(env, request, url, m));
      }
      if (routes.some((r) => r.re.test(path))) return json({ detail: 'Method Not Allowed' }, 405);
      return json({ detail: 'Not Found' }, 404);
    } catch (e) {
      if (e instanceof ApiError) return json({ detail: e.message }, e.status);
      console.error('api error', path, e && e.stack);
      return json({ detail: 'Something went wrong on our side. Try again.' }, 500);
    }
  },
  // Email Routing: hello@, privacy@ and legal@jukebobs.com are sent to this Worker
  async email(message, env) { await receive(message, env); },
};

