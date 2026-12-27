// D1 storage for accounts, wallets, holds and parties.
//
// Coins: the server is the only place a balance changes. Free and paid coins are separate
// columns everywhere. A bid is a *hold* (a row in holds) that must fit in the balance left
// after the guest's other holds; the host can only release a hold or charge it, never for
// more than was held. Every coin change is one SQL statement or one D1 batch (a transaction),
// so two parties touching the same guest at once cannot break those rules.

export const SIGNUP_GIFT = 500;
export const TOKEN_DAYS = 30;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE, color TEXT NOT NULL DEFAULT '#FF2E88',
    city TEXT NOT NULL DEFAULT 'Bangalore', tastes TEXT NOT NULL DEFAULT '[]', upi TEXT NOT NULL DEFAULT '',
    created INTEGER NOT NULL, setup INTEGER NOT NULL DEFAULT 0,
    free INTEGER NOT NULL DEFAULT 0 CHECK (free >= 0), paid INTEGER NOT NULL DEFAULT 0 CHECK (paid >= 0),
    last_use_free INTEGER NOT NULL DEFAULT 0,
    hosted INTEGER NOT NULL DEFAULT 0, joined INTEGER NOT NULL DEFAULT 0, requests INTEGER NOT NULL DEFAULT 0, bids_won INTEGER NOT NULL DEFAULT 0,
    cred_free INTEGER NOT NULL DEFAULT 0, earn_free INTEGER NOT NULL DEFAULT 0, earn_paid INTEGER NOT NULL DEFAULT 0,
    google TEXT UNIQUE, picture TEXT NOT NULL DEFAULT '', keyh TEXT UNIQUE)`,
  `CREATE TABLE IF NOT EXISTS tokens (token TEXT PRIMARY KEY, uid TEXT NOT NULL, exp INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS tokens_uid ON tokens (uid)`,
  `CREATE TABLE IF NOT EXISTS holds (uid TEXT NOT NULL, hkey TEXT NOT NULL, amt INTEGER NOT NULL CHECK (amt > 0), PRIMARY KEY (uid, hkey))`,
  `CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, t INTEGER NOT NULL, text TEXT NOT NULL, amt TEXT NOT NULL, kind TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS ledger_uid ON ledger (uid, id)`,
  `CREATE TABLE IF NOT EXISTS user_parties (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, code TEXT NOT NULL, t TEXT NOT NULL, role TEXT NOT NULL, at INTEGER NOT NULL, host TEXT)`,
  `CREATE INDEX IF NOT EXISTS user_parties_uid ON user_parties (uid, id)`,
  `CREATE TABLE IF NOT EXISTS parties (
    code TEXT PRIMARY KEY, title TEXT NOT NULL, host TEXT NOT NULL, host_name TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'jukebox',
    approve INTEGER NOT NULL DEFAULT 1, bids INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL, ended INTEGER NOT NULL DEFAULT 0,
    host_online INTEGER NOT NULL DEFAULT 0, guests_online INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS party_members (code TEXT NOT NULL, handle TEXT NOT NULL, uid TEXT NOT NULL, PRIMARY KEY (code, handle))`,
  `CREATE INDEX IF NOT EXISTS party_members_uid ON party_members (code, uid)`,
  `CREATE TABLE IF NOT EXISTS key_fails (ip TEXT NOT NULL, t INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS key_fails_ip ON key_fails (ip, t)`,
  `CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, data TEXT NOT NULL, approved INTEGER NOT NULL DEFAULT 0, city TEXT NOT NULL DEFAULT '', event_datetime TEXT NOT NULL DEFAULT '')`,
  // JukeBoBs' song catalogue, filled only by JukeBoBs' own look-ups on YouTube and Spotify
  // (music.js). status: listed (seen in a search), pending (someone registered it and an admin
  // has to check it), registered (an admin checked the details) or rejected. known is 1 once an
  // admin approved a fingerprint for it (prints.js); fp_index holds 1 code in 8 of each known
  // song, enough to find candidates for "name that song".
  `CREATE TABLE IF NOT EXISTS songs (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, artist TEXT NOT NULL DEFAULT '', dur INTEGER NOT NULL DEFAULT 0,
    yt TEXT NOT NULL DEFAULT '', sp TEXT NOT NULL DEFAULT '', thumb TEXT NOT NULL DEFAULT '',
    known INTEGER NOT NULL DEFAULT 0, hosts INTEGER NOT NULL DEFAULT 0, added INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'listed', asks INTEGER NOT NULL DEFAULT 0, reg_by TEXT, reg_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS songs_status ON songs (status, known, asks)`,
  // The corpus queue (corpus.js): kind song (someone registered a song's details) or print (a
  // fingerprint learned at parties, waiting for an admin). One pending row per song and kind.
  `CREATE TABLE IF NOT EXISTS submissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, sid TEXT NOT NULL, uid TEXT NOT NULL, role TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', verdict TEXT NOT NULL DEFAULT 'check', checks TEXT NOT NULL DEFAULT '{}',
    note TEXT NOT NULL DEFAULT '', asks INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL, updated INTEGER NOT NULL,
    reviewed_by TEXT, reviewed_at INTEGER, reason TEXT NOT NULL DEFAULT '')`,
  `CREATE INDEX IF NOT EXISTS submissions_queue ON submissions (status, kind, id)`,
  `CREATE INDEX IF NOT EXISTS submissions_sid ON submissions (sid, kind, status)`,
  `CREATE INDEX IF NOT EXISTS submissions_uid ON submissions (uid, id)`,
  // who asked for which song (one row per person and song), for "my songs" and the daily limit
  `CREATE TABLE IF NOT EXISTS song_asks (sid TEXT NOT NULL, uid TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (sid, uid))`,
  `CREATE INDEX IF NOT EXISTS song_asks_uid ON song_asks (uid, at)`,
  // every admin decision, and every print approved automatically
  `CREATE TABLE IF NOT EXISTS corpus_log (id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER NOT NULL, uid TEXT NOT NULL, action TEXT NOT NULL, sid TEXT NOT NULL DEFAULT '', sub INTEGER, note TEXT NOT NULL DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS song_alias (alias TEXT PRIMARY KEY, id TEXT NOT NULL)`,
  // Razorpay (payments.js): one row per order; mode is test or live, amounts in paise
  `CREATE TABLE IF NOT EXISTS payments (
    order_id TEXT PRIMARY KEY, uid TEXT NOT NULL, coins INTEGER NOT NULL CHECK (coins > 0), amount INTEGER NOT NULL CHECK (amount > 0),
    mode TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'created', payment_id TEXT, method TEXT NOT NULL DEFAULT '',
    created INTEGER NOT NULL, paid_at INTEGER, refunded INTEGER NOT NULL DEFAULT 0 CHECK (refunded >= 0 AND refunded <= amount))`,
  `CREATE INDEX IF NOT EXISTS payments_uid ON payments (uid, status, paid_at)`,
  `CREATE TABLE IF NOT EXISTS refunds (
    id TEXT PRIMARY KEY, uid TEXT NOT NULL, order_id TEXT NOT NULL, payment_id TEXT NOT NULL, amount INTEGER NOT NULL CHECK (amount > 0),
    coins INTEGER NOT NULL, mode TEXT NOT NULL, status TEXT NOT NULL, rzp_id TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS refunds_uid ON refunds (uid, status)`,
  `CREATE INDEX IF NOT EXISTS refunds_rzp ON refunds (rzp_id)`,
  // answers to song searches, so the same search doesn't spend YouTube quota again (music.js)
  `CREATE TABLE IF NOT EXISTS search_cache (k TEXT PRIMARY KEY, items TEXT NOT NULL, t INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS search_cache_t ON search_cache (t)`,
  // how many new searches each person made in each clock hour (music.js searchLimit)
  `CREATE TABLE IF NOT EXISTS search_use (who TEXT NOT NULL, slot INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (who, slot))`,
  `CREATE TABLE IF NOT EXISTS fp_index (h INTEGER NOT NULL, sid TEXT NOT NULL, t INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS fp_index_h ON fp_index (h)`,
  `CREATE INDEX IF NOT EXISTS fp_index_sid ON fp_index (sid)`,
  // mail to hello@, privacy@ and legal@ for the admin console's Inbox (inbox.js); status: new, read
  // or done. Kept 12 months at most.
  `CREATE TABLE IF NOT EXISTS inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER NOT NULL, box TEXT NOT NULL, from_addr TEXT NOT NULL, from_name TEXT NOT NULL DEFAULT '',
    reply_to TEXT NOT NULL DEFAULT '', subject TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', files TEXT NOT NULL DEFAULT '[]',
    size INTEGER NOT NULL DEFAULT 0, dmarc TEXT NOT NULL DEFAULT '', msgid TEXT NOT NULL DEFAULT '', forwarded INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'new')`,
  `CREATE INDEX IF NOT EXISTS inbox_t ON inbox (t)`,
];

let ready = null;
export function ensureSchema(db) {
  if (!ready) ready = db.batch(SCHEMA.map((s) => db.prepare(s))).catch((e) => { ready = null; throw e; });
  return ready;
}

export const now = () => Math.floor(Date.now() / 1000);

export function randomHex(bytes) {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function randomToken() {
  const a = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...a)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function sha256Hex(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------- accounts
export function ledgerStmt(db, uid, text, amt, kind) {
  return db.prepare('INSERT INTO ledger (uid, t, text, amt, kind) VALUES (?, ?, ?, ?, ?)').bind(uid, now(), text, amt, kind);
}

export function trimLedgerStmt(db, uid) {
  return db.prepare('DELETE FROM ledger WHERE uid = ?1 AND id NOT IN (SELECT id FROM ledger WHERE uid = ?1 ORDER BY id DESC LIMIT 60)').bind(uid);
}

/** Statements that create a user with the sign-up gift. */
export function newUserStmts(db, { id, name, email = null, color = '#FF2E88' }) {
  const t = now();
  return [
    db.prepare('INSERT INTO users (id, name, email, color, created, free) VALUES (?, ?, ?, ?, ?, ?)').bind(id, name, email, color, t, SIGNUP_GIFT),
    db.prepare('INSERT INTO ledger (uid, t, text, amt, kind) VALUES (?, ?, ?, ?, ?)').bind(id, t, 'Welcome gift from JukeBoBs', '+' + SIGNUP_GIFT + ' free', 'free'),
  ];
}

export const newUserId = () => 'u_' + randomHex(8);

export async function getUser(db, uid) {
  return uid ? await db.prepare('SELECT * FROM users WHERE id = ?').bind(uid).first() : null;
}

export async function heldTotal(db, uid) {
  const r = await db.prepare('SELECT COALESCE(SUM(amt), 0) AS h FROM holds WHERE uid = ?').bind(uid).first();
  return r ? r.h : 0;
}

export async function walletOf(db, u) {
  return { free: u.free, paid: u.paid, hold: await heldTotal(db, u.id) };
}

export function staffEmails(env) {
  return String(env.ADMIN_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
}

export async function publicUser(db, env, u) {
  const [ledger, parties, hold] = await Promise.all([
    db.prepare('SELECT t, text, amt, kind FROM ledger WHERE uid = ? ORDER BY id DESC LIMIT 30').bind(u.id).all(),
    db.prepare('SELECT code, t, role, at, host FROM user_parties WHERE uid = ? ORDER BY id DESC LIMIT 10').bind(u.id).all(),
    heldTotal(db, u.id),
  ]);
  let tastes = [];
  try { tastes = JSON.parse(u.tastes || '[]'); } catch (e) { tastes = []; }
  const email = u.email || '';
  return {
    id: u.id, name: u.name, email, color: u.color || '#FF2E88', city: u.city || 'Bangalore', tastes, upi: u.upi || '',
    setup: !!u.setup, since: u.created || 0,
    wallet: { free: u.free, paid: u.paid, hold },
    ledger: ledger.results,
    stats: { hosted: u.hosted, joined: u.joined, requests: u.requests, bids_won: u.bids_won },
    cred_free: u.cred_free, earn_free: u.earn_free, earn_paid: u.earn_paid,
    parties: parties.results.map((p) => (p.host ? p : { code: p.code, t: p.t, role: p.role, at: p.at })),
    staff: !!email && staffEmails(env).includes(email), google: !!u.google, pass: !!u.keyh,
  };
}

export async function issueToken(db, uid) {
  const tok = randomToken();
  await db.prepare('INSERT INTO tokens (token, uid, exp) VALUES (?, ?, ?)').bind(tok, uid, now() + TOKEN_DAYS * 86400).run();
  return tok;
}

export async function userForToken(db, token) {
  if (!token) return null;
  if (token.toLowerCase().startsWith('bearer ')) token = token.slice(7);
  const t = await db.prepare('SELECT uid, exp FROM tokens WHERE token = ?').bind(token).first();
  if (!t || t.exp < now()) return null;
  return getUser(db, t.uid);
}

// ---------------------------------------------------------------- coins
/**
 * Place or change a hold. One statement: it only writes if the amount fits in the balance
 * left after the guest's other holds. Returns true when the hold was placed.
 */
export async function placeHold(db, uid, hkey, amt) {
  const r = await db.prepare(
    `INSERT INTO holds (uid, hkey, amt)
       SELECT ?1, ?2, CAST(?3 AS INTEGER) WHERE CAST(?3 AS INTEGER) > 0 AND CAST(?3 AS INTEGER) <= (SELECT free + paid FROM users WHERE id = ?1)
         - (SELECT COALESCE(SUM(amt), 0) FROM holds WHERE uid = ?1 AND hkey <> ?2)
     ON CONFLICT (uid, hkey) DO UPDATE SET amt = excluded.amt`,
  ).bind(uid, hkey, amt).run();
  return r.meta.changes > 0;
}

export async function holdOf(db, uid, hkey) {
  const r = await db.prepare('SELECT amt FROM holds WHERE uid = ? AND hkey = ?').bind(uid, hkey).first();
  return r ? r.amt : 0;
}

/** Give back up to amt of a hold. */
export async function releaseHold(db, uid, hkey, amt, label) {
  const held = await holdOf(db, uid, hkey);
  if (!held) return;
  const back = Math.min(held, amt);
  await db.batch([
    db.prepare('UPDATE holds SET amt = amt - ? WHERE uid = ? AND hkey = ? AND amt > ?').bind(back, uid, hkey, back),
    db.prepare('DELETE FROM holds WHERE uid = ? AND hkey = ? AND amt <= ?').bind(uid, hkey, back),
    ledgerStmt(db, uid, 'Refund · ' + label, '+' + back + ' back', 'refund'),
    trimLedgerStmt(db, uid),
  ]);
}

/**
 * Charge a verified play: never more than was held, free coins before paid coins, and the
 * host earns the same split. One transaction; last_use_free carries the free part between
 * the statements (every SET in one UPDATE sees the old row, so MIN(free, amt) is exact).
 */
export async function chargeHold(db, guestId, hostId, hkey, amt, song, how = 'AI heard 30 s') {
  const held = await holdOf(db, guestId, hkey);
  amt = Math.min(amt, held);
  if (!amt) return false;
  await db.batch([
    db.prepare(`UPDATE users SET last_use_free = MIN(free, CAST(?2 AS INTEGER)), free = free - MIN(free, CAST(?2 AS INTEGER)), paid = paid - (CAST(?2 AS INTEGER) - MIN(free, CAST(?2 AS INTEGER))),
                bids_won = bids_won + 1 WHERE id = ?1`).bind(guestId, amt),
    db.prepare('UPDATE holds SET amt = amt - ? WHERE uid = ? AND hkey = ? AND amt > ?').bind(amt, guestId, hkey, amt),
    db.prepare('DELETE FROM holds WHERE uid = ? AND hkey = ? AND amt <= ?').bind(guestId, hkey, amt),
    db.prepare(`INSERT INTO ledger (uid, t, text, amt, kind)
                SELECT id, ?2, ?3, '−' || last_use_free || ' free' || CASE WHEN CAST(?4 AS INTEGER) - last_use_free > 0 THEN ' −' || (CAST(?4 AS INTEGER) - last_use_free) || ' paid' ELSE '' END, 'spent'
                FROM users WHERE id = ?1`).bind(guestId, now(), 'Played: ' + song + ' · ' + how, amt),
    db.prepare(`UPDATE users SET cred_free = cred_free + (SELECT last_use_free FROM users WHERE id = ?2),
                earn_free = earn_free + (SELECT last_use_free FROM users WHERE id = ?2),
                earn_paid = earn_paid + (CAST(?3 AS INTEGER) - (SELECT last_use_free FROM users WHERE id = ?2)) WHERE id = ?1`).bind(hostId, guestId, amt),
    trimLedgerStmt(db, guestId),
  ]);
  return true;
}

// ---------------------------------------------------------------- parties
export async function getParty(db, code) {
  return db.prepare('SELECT * FROM parties WHERE code = ?').bind(String(code || '').toUpperCase()).first();
}

export async function publicParty(db, p) {
  const g = await db.prepare('SELECT COUNT(*) AS n FROM party_members WHERE code = ?').bind(p.code).first();
  return {
    code: p.code, title: p.title, host_name: p.host_name, mode: p.mode || 'jukebox',
    approve: !!p.approve, bids: !!p.bids, guests: g ? g.n : 0, live: !!p.host_online,
  };
}
