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
import { DurableObject } from 'cloudflare:workers';
import { getParty, getUser, ledgerStmt, now, placeHold, publicParty, releaseHold, chargeHold, trimLedgerStmt, walletOf } from './db.js';

const send = (ws, msg) => { try { ws.send(JSON.stringify(msg)); } catch (e) { /* closed */ } };

function holdKey(code, rnd) {
  const n = parseInt(rnd, 10);
  return code + ':' + (Number.isFinite(n) ? n : 0);
}

export class PartyRoom extends DurableObject {
  hostSockets() { return this.ctx.getWebSockets('host'); }
  guestSockets() { return this.ctx.getWebSockets('guest'); }

  async markOnline(gone) {
    const p = this.code;
    if (!p) return;
    const open = (list) => list.filter((w) => w !== gone && w.readyState !== WebSocket.CLOSED && w.readyState !== WebSocket.CLOSING).length;
    await this.env.DB.prepare('UPDATE parties SET host_online = ?, guests_online = ? WHERE code = ? AND ended = 0')
      .bind(open(this.hostSockets()) ? 1 : 0, open(this.guestSockets()), p).run();
  }

  get code() { return this._code || null; }

  /** WebSocket upgrade, forwarded by the Worker after it checked the token and the party. */
  async fetch(request) {
    const uid = request.headers.get('X-JB-Uid');
    const code = request.headers.get('X-JB-Code');
    this._code = code;
    await this.ctx.storage.put('code', code);
    const db = this.env.DB;
    const [u, p] = await Promise.all([getUser(db, uid), getParty(db, code)]);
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
      let row = await db.prepare('SELECT handle FROM party_members WHERE code = ? AND uid = ?').bind(code, u.id).first();
      let handle = row && row.handle;
      if (!handle) {
        const taken = new Set((await db.prepare('SELECT handle FROM party_members WHERE code = ?').bind(code).all()).results.map((r) => r.handle));
        for (const x of [p.host_name, 'Host', 'AI', 'JukeBoB', '*']) taken.add(x);
        handle = u.name;
        for (let i = 2; taken.has(handle); i++) handle = u.name + ' ' + i;
        await db.batch([
          db.prepare('INSERT INTO party_members (code, handle, uid) VALUES (?, ?, ?)').bind(code, handle, u.id),
          db.prepare('UPDATE users SET joined = joined + 1 WHERE id = ?').bind(u.id),
          db.prepare('INSERT INTO user_parties (uid, code, t, role, at, host) VALUES (?, ?, ?, ?, ?, ?)').bind(u.id, code, p.title, 'guest', now(), p.host_name),
        ]);
      }
      this.ctx.acceptWebSocket(server, ['guest']);
      server.serializeAttachment({ uid: u.id, who: handle, host: false });
      const wallet = await walletOf(db, u);
      send(server, { t: 'hello', role: 'guest', me: handle, party: await publicParty(db, p), wallet, state });
      for (const h of this.hostSockets()) send(h, { t: 'join', who: handle, wallet, color: u.color });
    }
    await this.markOnline();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    let m;
    try { m = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)); } catch (e) { return; }
    if (!m || typeof m !== 'object' || Array.isArray(m)) return;
    const me = ws.deserializeAttachment() || {};
    const code = this._code || (this._code = await this.ctx.storage.get('code'));
    const p = await getParty(this.env.DB, code);
    if (!p || p.ended) return;
    try {
      if (me.host) {
        if (m.t === 'state' && m.s && typeof m.s === 'object' && !Array.isArray(m.s)) {
          await this.ctx.storage.put('state', m.s);
          for (const g of this.guestSockets()) send(g, { t: 'state', s: m.s });
        } else if (m.t === 'release' || m.t === 'charge') {
          await this.hostCoins(p, m);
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
      const ok = await placeHold(db, me.uid, holdKey(p.code, a.round), amt);
      if (!ok) { send(ws, { t: 'error', msg: 'Not enough coins for that bid.' }); return; }
      await db.batch([ledgerStmt(db, me.uid, 'Bid at ' + p.title + ' · held, not spent', amt + ' on hold', 'hold'), trimLedgerStmt(db, me.uid)]);
      await this.pushWallet(me.uid);
    } else if (name === 'refill') {
      send(ws, { t: 'error', msg: 'Buying coins opens once payments are set up.' });
      return;
    }
    for (const h of hosts) send(h, { t: 'act', name, a });
  }

  async hostCoins(p, m) {
    const db = this.env.DB;
    const row = await db.prepare('SELECT uid FROM party_members WHERE code = ? AND handle = ?').bind(p.code, String(m.who || '')).first();
    if (!row) return;
    const amt = Math.max(0, parseInt(m.amt, 10));
    if (!Number.isFinite(amt)) return;
    const song = String(m.song || '').slice(0, 80);
    const key = holdKey(p.code, m.round);
    if (m.t === 'release') await releaseHold(db, row.uid, key, amt, song || p.title);
    else if (!(await chargeHold(db, row.uid, p.host, key, amt, song))) return;
    await this.pushWallet(row.uid);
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
    const holders = (await db.prepare(
      "SELECT DISTINCT h.uid FROM holds h JOIN party_members m ON m.uid = h.uid AND m.code = ?1 WHERE h.hkey LIKE ?1 || ':%'",
    ).bind(code).all()).results;
    const stmts = [db.prepare('UPDATE parties SET ended = 1, host_online = 0, guests_online = 0 WHERE code = ?').bind(code)];
    for (const h of holders) {
      stmts.push(db.prepare("DELETE FROM holds WHERE uid = ?1 AND hkey LIKE ?2 || ':%'").bind(h.uid, code));
      stmts.push(ledgerStmt(db, h.uid, 'Party ended · hold released', '0 spent', 'refund'));
    }
    await db.batch(stmts);
    for (const ws of this.ctx.getWebSockets()) {
      if (!(ws.deserializeAttachment() || {}).host) send(ws, { t: 'ended' });
      try { ws.close(1000, 'ended'); } catch (e) {}
    }
    await this.ctx.storage.delete('state');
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
