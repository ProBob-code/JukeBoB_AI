// One PartyRoom Durable Object per party code: the live room.
//
// The host's device runs the party state machine. Guests send actions; the room stamps who
// sent each one (nobody can act as someone else) and relays it to the host. The host
// broadcasts the party state, which the room keeps for anyone who joins later. Coins only
// change here through db.js: a guest's bid becomes a hold, and the host can release a hold
// or charge it after the song is verified, never for more than was held.
//
// Sockets use the hibernation API, so an idle party costs nothing; each socket carries
// { uid, who, host } as its attachment and the party state is kept in storage.
//
// Hearing the room. Every new song the host starts is a "play" (the host state's now.started),
// and the room looks the song up in JukeBoBs' own catalogue (music.js resolveSong: JukeBoBs
// finds and checks the YouTube link itself). While listening is on, the host's phone sends
// codes every 10 s ({t:'hear'}); the room lines them up against the songs JukeBoBs knows that
// could be playing (this one and the queue) and answers {t:'heard'}. When the play ends, its
// codes go to that song's SongPrint so the song can learn (prints.js): an admin approves a new
// song's print, unless a JukeBoBs staff member hosted the party.
//
// Charging. A bid is charged only for the song it was made on, and only when the room saw
// that song play: if JukeBoBs knows the song, it must have heard 30 seconds of it, and no other
// song it knows may line up stronger in that stretch (music from next door: louderSong); if not
// (yet), the host must have marked it as playing for 30 seconds by the server's clock.
import { DurableObject } from 'cloudflare:workers';
import { getParty, getUser, ledgerStmt, now, placeHold, publicParty, releaseHold, chargeHold, staffEmails, trimLedgerStmt, walletOf } from './db.js';
import { confirmed, fromB64, index, lineUp, match, recognised } from '../frontend/fingerprint.js';
import { knownId, resolveSong } from './music.js';
import { bestMatch } from './prints.js';

// a song's last codes may arrive this long after the next song started (FP_GRACE_MS in tests)
const grace = (env) => Number(env.FP_GRACE_MS || 15000);
// how often the room writes its online counts, and re-reads its party row
const ONLINE_MS = 2000, PARTY_MS = 60000;

const send = (ws, msg) => { try { ws.send(JSON.stringify(msg)); } catch (e) { /* closed */ } };

function holdKey(code, rnd) {
  const n = parseInt(rnd, 10);
  return code + ':' + (Number.isFinite(n) ? n : 0);
}

export class PartyRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS take (play TEXT NOT NULL, t0 REAL NOT NULL, codes BLOB NOT NULL)');
    });
  }

  hostSockets() { return this.ctx.getWebSockets('host'); }
  guestSockets() { return this.ctx.getWebSockets('guest'); }

  // Online counts reach D1 at most every 2 seconds: a crowd joining at once is a few writes,
  // not one per guest. A change inside the gap is written by alarm(), so the last one lands.
  async markOnline(gone) {
    if (!this.code) return;
    const t = Date.now();
    if (t - (this._markAt || 0) >= ONLINE_MS) { this._markAt = t; await this.writeOnline(gone); return; }
    if (!this._markLater) { this._markLater = true; await this.ctx.storage.setAlarm(this._markAt + ONLINE_MS); }
  }

  async alarm() {
    this._markLater = false;
    this._code = this._code || (await this.ctx.storage.get('code'));
    this._markAt = Date.now();
    await this.writeOnline();
  }

  async writeOnline(gone) {
    const p = this.code;
    if (!p) return;
    const open = (list) => list.filter((w) => w !== gone && w.readyState !== WebSocket.CLOSED && w.readyState !== WebSocket.CLOSING).length;
    await this.env.DB.prepare('UPDATE parties SET host_online = ?, guests_online = ? WHERE code = ? AND ended = 0')
      .bind(open(this.hostSockets()) ? 1 : 0, open(this.guestSockets()), p).run();
  }

  get code() { return this._code || null; }

  // The party's row, kept in memory. Only this room ends a party (end() below) and nothing
  // else changes what the room reads from the row, so it's read from D1 once after the room
  // wakes and then at most once a minute, not on every vote, bid and state update.
  async party(code) {
    const c = this._p;
    if (c && c.p && c.code === code && (c.p.ended || Date.now() - c.at < PARTY_MS)) return c.p;
    return this.keepParty(code, await getParty(this.env.DB, code));
  }

  keepParty(code, p) { this._p = { code, p, at: Date.now() }; return p; }

  /** WebSocket upgrade, forwarded by the Worker after it checked the token and the party. */
  async fetch(request) {
    const uid = request.headers.get('X-JB-Uid');
    const code = request.headers.get('X-JB-Code');
    this._code = code;
    await this.ctx.storage.put('code', code);
    const db = this.env.DB;
    const [u, p] = await Promise.all([getUser(db, uid), getParty(db, code)]);
    this.keepParty(code, p);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    if (!u || !p || p.ended) {
      server.accept();
      send(server, { t: 'error', msg: !u ? 'Sign in again.' : 'No live party with that code.' });
      server.close(1008, 'refused');
      return new Response(null, { status: 101, webSocket: client });
    }
    const state = (await this.ctx.storage.get('state')) || null;
    if (p.host === u.id) {
      for (const old of this.hostSockets()) { send(old, { t: 'replaced' }); try { old.close(4000, 'replaced'); } catch (e) {} }
      this.ctx.acceptWebSocket(server, ['host']);
      server.serializeAttachment({ uid: u.id, who: p.host_name, host: true });
      const rows = (await db.prepare('SELECT m.handle, u.id, u.free, u.paid, u.color FROM party_members m JOIN users u ON u.id = m.uid WHERE m.code = ?').bind(code).all()).results;
      const members = [];
      for (const m of rows) members.push({ who: m.handle, wallet: await walletOf(db, m), color: m.color });
      send(server, { t: 'hello', role: 'host', me: p.host_name, party: await publicParty(db, { ...p, host_online: 1 }), members, state });
    } else {
      const handle = await this.memberHandle(db, code, p, u);
      this.ctx.acceptWebSocket(server, ['guest']);
      server.serializeAttachment({ uid: u.id, who: handle, host: false });
      const wallet = await walletOf(db, u);
      send(server, { t: 'hello', role: 'guest', me: handle, party: await publicParty(db, p), wallet, state });
      for (const h of this.hostSockets()) send(h, { t: 'join', who: handle, wallet, color: u.color });
    }
    await this.markOnline();
    return new Response(null, { status: 101, webSocket: client });
  }

  // Guests get their name at the party one at a time. Without this, two guests called the same
  // arriving together could both pick "Rahul 2", and the second one's join failed.
  memberHandle(db, code, p, u) {
    const run = () => this.pickHandle(db, code, p, u);
    const next = (this._joins || Promise.resolve()).then(run, run);
    this._joins = next.catch(() => {});
    return next;
  }

  async pickHandle(db, code, p, u) {
    const row = await db.prepare('SELECT handle FROM party_members WHERE code = ? AND uid = ?').bind(code, u.id).first();
    if (row) return row.handle;
    const taken = new Set((await db.prepare('SELECT handle FROM party_members WHERE code = ?').bind(code).all()).results.map((r) => r.handle));
    for (const x of [p.host_name, 'Host', 'AI', 'JukeBoBs', 'JukeBoB', '*']) taken.add(x);
    let handle = u.name;
    for (let i = 2; taken.has(handle); i++) handle = u.name + ' ' + i;
    await db.batch([
      db.prepare('INSERT INTO party_members (code, handle, uid) VALUES (?, ?, ?)').bind(code, handle, u.id),
      db.prepare('UPDATE users SET joined = joined + 1 WHERE id = ?').bind(u.id),
      db.prepare('INSERT INTO user_parties (uid, code, t, role, at, host) VALUES (?, ?, ?, ?, ?, ?)').bind(u.id, code, p.title, 'guest', now(), p.host_name),
    ]);
    return handle;
  }

  async webSocketMessage(ws, raw) {
    let m;
    try { m = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)); } catch (e) { return; }
    if (!m || typeof m !== 'object' || Array.isArray(m)) return;
    const me = ws.deserializeAttachment() || {};
    const code = this._code || (this._code = await this.ctx.storage.get('code'));
    const p = await this.party(code);
    if (!p || p.ended) return;
    try {
      if (me.host) {
        if (m.t === 'state' && m.s && typeof m.s === 'object' && !Array.isArray(m.s)) {
          await this.ctx.storage.put('state', m.s);
          for (const g of this.guestSockets()) send(g, { t: 'state', s: m.s });
          await this.followPlay(p, ws, m.s);
        } else if (m.t === 'hear') {
          await this.hear(p, ws, m);
        } else if (m.t === 'release' || m.t === 'charge') {
          await this.hostCoins(p, ws, m);
        }
      } else if (m.t === 'act') {
        await this.guestAct(p, ws, me, m);
      }
    } catch (e) {
      console.error('party', code, 'could not handle', m.t, e && e.stack);
    }
  }

  async guestAct(p, ws, me, m) {
    const name = String(m.name || '').slice(0, 20);
    const a = m.a && typeof m.a === 'object' && !Array.isArray(m.a) ? m.a : {};
    if (!me.who || !/^[a-zA-Z]+$/.test(name)) return;
    const hosts = this.hostSockets();
    if (!hosts.length) { send(ws, { t: 'error', msg: 'The host is offline. Try again in a moment.' }); return; }
    a.who = me.who; // the server decides who sent it
    const db = this.env.DB;
    if (name === 'bid') {
      const amt = parseInt(a.amt === undefined ? 0 : a.amt, 10);
      if (!Number.isFinite(amt)) return;
      const key = holdKey(p.code, a.round);
      const ok = await placeHold(db, me.uid, key, amt);
      if (!ok) { send(ws, { t: 'error', msg: 'Not enough coins for that bid.' }); return; }
      await this.ctx.storage.put('bid:' + key + ':' + me.uid, String(a.sid || '').slice(0, 40));
      await db.batch([ledgerStmt(db, me.uid, 'Bid at ' + p.title + ' · held, not spent', amt + ' on hold', 'hold'), trimLedgerStmt(db, me.uid)]);
      await this.pushWallet(me.uid);
    } else if (name === 'refill') {
      send(ws, { t: 'error', msg: 'Buying coins opens once payments are set up.' });
      return;
    }
    for (const h of hosts) send(h, { t: 'act', name, a });
  }

  async hostCoins(p, ws, m) {
    const db = this.env.DB;
    const row = await db.prepare('SELECT uid FROM party_members WHERE code = ? AND handle = ?').bind(p.code, String(m.who || '')).first();
    if (!row) return;
    const amt = Math.max(0, parseInt(m.amt, 10));
    if (!Number.isFinite(amt)) return;
    const song = String(m.song || '').slice(0, 80);
    const key = holdKey(p.code, m.round);
    if (m.t === 'release') await releaseHold(db, row.uid, key, amt, song || p.title);
    else {
      const sid = String(m.sid || '');
      const bidOn = await this.ctx.storage.get('bid:' + key + ':' + row.uid);
      const v = bidOn && bidOn !== sid ? { ok: false, why: 'That bid was for a different song, so it was not charged.' } : await this.playOk(sid);
      if (!v.ok) { send(ws, { t: 'error', msg: v.why }); return; }
      if (!(await chargeHold(db, row.uid, p.host, key, amt, song, v.how))) return;
      await this.ctx.storage.delete('bid:' + key + ':' + row.uid);
    }
    await this.pushWallet(row.uid);
  }

  // ---------------------------------------------------------------- hearing the room
  async claims() {
    if (!this._claims) this._claims = (await this.ctx.storage.get('claims')) || [];
    return this._claims;
  }

  async saveClaims() { await this.ctx.storage.put('claims', this._claims || []); }

  /** The host's state names the song that's on. A new now.started is a new play. */
  async followPlay(p, ws, s) {
    const n = s.now && typeof s.now === 'object' ? s.now : null;
    const play = n && n.started ? String(n.started).slice(0, 24) : '';
    if (this._cur === undefined) this._cur = (await this.ctx.storage.get('cur')) || '';
    if (play === this._cur) return;
    const prevPlay = this._cur;
    this._cur = play;
    await this.ctx.storage.put('cur', play);
    const cl = await this.claims();
    const prev = cl.find((c) => c.play === prevPlay && !c.end);
    if (prev) prev.end = Date.now();
    let c = null;
    if (play) {
      c = { play, psid: n && typeof n.sid === 'string' ? n.sid.slice(0, 40) : '', csid: '', at: Date.now(), end: 0, known: false, confirmed: false, other: '', louder: '', done: false };
      cl.unshift(c);
    }
    await this.finishOld(p, cl.slice(12));
    cl.length = Math.min(cl.length, 12);
    await this.saveClaims();
    await this.finishOld(p, cl);
    if (c && c.psid) {
      const song = await resolveSong(this.env, c.psid);
      if (song) { c.csid = song.id; c.known = !!song.known; await this.saveClaims(); }
      send(ws, { t: 'song', play, sid: c.psid, known: c.known, checked: !!song });
    }
  }

  /** The host's phone heard the room: codes for one stretch of the current play. */
  async hear(p, ws, m) {
    const cl = await this.claims();
    const c = cl.find((x) => x.play === String(m.play || ''));
    if (!c || c.done || (c.end && Date.now() - c.end > grace(this.env))) return;
    let codes;
    try { codes = fromB64(String(m.h || '')); } catch (e) { return; }
    const t0 = Number(m.t0), t1 = Number(m.t1);
    if (codes.length < 2 || codes.length > 40000 || !(t1 > t0) || t1 - t0 > 20 || t0 < 0) return;
    if (c.csid) this.ctx.storage.sql.exec('INSERT INTO take (play, t0, codes) VALUES (?, ?, ?)', c.play, t0, codes.buffer);
    const hits = (await this.ctx.storage.get('hits:' + c.play)) || {};
    let mine = null, other = null;
    for (const k of await this.candidates(c)) {
      const keys = await this.keysFor(k.csid);
      if (!keys) continue;
      const r = match(codes, keys);
      (hits[k.csid] = hits[k.csid] || []).push({ score: r.score, offset: r.offset, piles: r.piles, t0, t1 });
      if (hits[k.csid].length > 40) hits[k.csid].shift();
      const L = lineUp(hits[k.csid]);
      if (k.csid === c.csid) mine = L;
      else if (recognised(L) && (!other || L.score > other.L.score)) other = { psid: k.psid, L };
    }
    await this.ctx.storage.put('hits:' + c.play, hits);
    if (c.known && !c.confirmed && !c.louder && mine && confirmed(mine)) {
      const louder = await this.louderSong(c, mine, t1);
      if (louder) c.louder = louder;
      else if (louder === '') c.confirmed = true; // null: the check couldn't run; try again with the next clip
    }
    if (other && !c.confirmed && (!mine || mine.score * 2 < other.L.score)) c.other = other.psid;
    await this.saveClaims();
    send(ws, { t: 'heard', play: c.play, sid: c.psid, known: c.known, confirmed: c.confirmed,
      match: c.other || (mine && recognised(mine) ? c.psid : ''), score: mine ? mine.score : 0 });
  }

  /**
   * Before a known song counts as heard, the last 45 s of the room go through every song JukeBoBs
   * knows (not just this party's queue): if another one lines up stronger, it is most likely the
   * one playing (music from next door, or the host marked the wrong song), so the bid isn't charged.
   * Returns that song's id, '' when the marked song is the strongest, or null if the check failed.
   */
  async louderSong(c, mine, t1) {
    const rows = this.ctx.storage.sql.exec('SELECT codes FROM take WHERE play = ? AND t0 >= ? ORDER BY t0', c.play, t1 - 45).toArray();
    if (!rows.length) return '';
    const parts = rows.map((r) => new Uint32Array(r.codes));
    const codes = new Uint32Array(parts.reduce((n, x) => n + x.length, 0));
    let o = 0;
    for (const x of parts) { codes.set(x, o); o += x.length; }
    try {
      const w = await bestMatch(this.env, codes, c.csid);
      return w && w.L.score > mine.score ? w.sid : '';
    } catch (e) {
      console.error('party', 'louder-song check failed', c.csid, e && e.stack);
      return null;
    }
  }

  /** Known songs that could be playing: the one the host marked, and the queue. */
  async candidates(c) {
    if (this._cands && this._cands.play === c.play && Date.now() - this._cands.at < 60000) return this._cands.list;
    const s = (await this.ctx.storage.get('state')) || {}, db = this.env.DB;
    const want = [c.psid];
    for (const x of [].concat(Array.isArray(s.prios) ? s.prios : [], Array.isArray(s.free) ? s.free.slice(0, 8) : [])) if (x && typeof x.sid === 'string') want.push(x.sid);
    const pairs = [];
    for (const ps of [...new Set(want.filter(Boolean))].slice(0, 10)) {
      const id = ps === c.psid ? c.csid : await knownId(db, ps);
      if (id) pairs.push({ psid: ps, csid: id });
    }
    let list = [];
    if (pairs.length) {
      const known = new Set((await db.prepare('SELECT id FROM songs WHERE known = 1 AND id IN (' + pairs.map(() => '?').join(', ') + ')')
        .bind(...pairs.map((x) => x.csid)).all()).results.map((r) => r.id));
      list = pairs.filter((x) => known.has(x.csid));
    }
    this._cands = { play: c.play, at: Date.now(), list };
    return list;
  }

  async keysFor(csid) {
    this._keys = this._keys || new Map();
    const k = this._keys.get(csid);
    if (k && Date.now() - k.at < 600000) return k.keys;
    const buf = await this.env.SONGS.getByName(csid).ref();
    const keys = buf ? index(new Uint32Array(buf)) : null;
    this._keys.set(csid, { keys, at: Date.now() });
    if (this._keys.size > 24) this._keys.delete(this._keys.keys().next().value);
    return keys;
  }

  /** Plays that ended a while ago: hand their codes to the song so it can learn. */
  async finishOld(p, list, all = false) {
    let staff = null;
    for (const c of list) {
      if (c.done || !c.end || (!all && Date.now() - c.end < grace(this.env))) continue;
      c.done = true;
      await this.saveClaims();
      const sql = this.ctx.storage.sql;
      const rows = sql.exec('SELECT codes FROM take WHERE play = ? ORDER BY t0', c.play).toArray();
      sql.exec('DELETE FROM take WHERE play = ?', c.play);
      await this.ctx.storage.delete('hits:' + c.play);
      // only a play nobody doubts teaches the song: not one where JukeBoBs heard another song,
      // nor a known song it didn't hear
      if (!c.csid || !rows.length || c.other || c.louder || (c.known && !c.confirmed)) continue;
      const parts = rows.map((r) => new Uint32Array(r.codes));
      const all32 = new Uint32Array(parts.reduce((n, x) => n + x.length, 0));
      let o = 0;
      for (const x of parts) { all32.set(x, o); o += x.length; }
      try {
        if (staff === null) { const h = await getUser(this.env.DB, p.host); staff = !!(h && h.email && staffEmails(this.env).includes(h.email)); }
        const r = await this.env.SONGS.getByName(c.csid).addTake(c.csid, p.host, p.code, all32.buffer, staff);
        if (r.added && this._keys) this._keys.delete(c.csid);
      } catch (e) {
        console.error('party', p.code, 'could not teach', c.csid, e && e.stack);
      }
    }
  }

  /** May a bid on this song be charged? { ok, how } or { ok: false, why }. */
  async playOk(psid) {
    const c = psid ? (await this.claims()).find((x) => x.psid === psid) : null;
    if (!c) return { ok: false, why: "JukeBoBs didn't see that song play, so the bid wasn't charged." };
    if (c.other || c.louder) return { ok: false, why: 'JukeBoBs heard a different song, so the bid wasn\'t charged.' };
    if (c.known) return c.confirmed ? { ok: true, how: 'AI heard 30 s' } : { ok: false, why: "JukeBoBs hasn't heard 30 seconds of that song yet, so the bid wasn't charged." };
    const need = Number(this.env.FP_HOST_SECONDS || 28) * 1000;
    return ((c.end || Date.now()) - c.at) >= need ? { ok: true, how: 'host marked it, 30 s' }
      : { ok: false, why: "That song hasn't played for 30 seconds yet, so the bid wasn't charged." };
  }

  async pushWallet(uid) {
    const u = await getUser(this.env.DB, uid);
    if (!u) return;
    const wallet = await walletOf(this.env.DB, u);
    for (const g of this.guestSockets()) if ((g.deserializeAttachment() || {}).uid === uid) send(g, { t: 'wallet', wallet });
  }

  /** The host ended the party: release every hold made here and tell everyone. */
  async end(code) {
    const db = this.env.DB;
    const p = await getParty(db, code);
    if (p) {
      const cl = await this.claims();
      for (const c of cl) if (!c.end) c.end = Date.now();
      await this.finishOld(p, cl, true);
    }
    const holders = (await db.prepare(
      "SELECT DISTINCT h.uid FROM holds h JOIN party_members m ON m.uid = h.uid AND m.code = ?1 WHERE h.hkey LIKE ?1 || ':%'",
    ).bind(code).all()).results;
    const stmts = [db.prepare('UPDATE parties SET ended = 1, host_online = 0, guests_online = 0 WHERE code = ?').bind(code)];
    for (const h of holders) {
      stmts.push(db.prepare("DELETE FROM holds WHERE uid = ?1 AND hkey LIKE ?2 || ':%'").bind(h.uid, code));
      stmts.push(ledgerStmt(db, h.uid, 'Party ended · hold released', '0 spent', 'refund'));
    }
    await db.batch(stmts);
    if (p) this.keepParty(code, { ...p, ended: 1, host_online: 0, guests_online: 0 });
    for (const ws of this.ctx.getWebSockets()) {
      if (!(ws.deserializeAttachment() || {}).host) send(ws, { t: 'ended' });
      try { ws.close(1000, 'ended'); } catch (e) {}
    }
    const bids = await this.ctx.storage.list({ prefix: 'bid:' });
    await this.ctx.storage.delete(['state', 'claims', 'cur', ...bids.keys()].slice(0, 128));
    this._claims = []; this._cur = '';
    return true;
  }

  async webSocketClose(ws, codeNum, reason) {
    try { ws.close(codeNum, reason); } catch (e) {}
    this._code = this._code || (await this.ctx.storage.get('code'));
    await this.markOnline(ws);
  }

  async webSocketError(ws) {
    this._code = this._code || (await this.ctx.storage.get('code'));
    await this.markOnline(ws);
  }
}
