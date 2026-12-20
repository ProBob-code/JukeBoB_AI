// One SongPrint Durable Object per song (by its JukeBoBs id, yt:VIDEO_ID): what JukeBoBs has
// learned that song sounds like.
//
// Songs are learned by ear at parties, never downloaded or played by JukeBoBs. While a host
// plays a song on their own speakers with listening on, the host's phone sends codes (never
// audio) to the party room; when the song ends the room hands the whole recording (a "take")
// to this object.
//
// Until an admin has approved a print for the song, takes wait here (at most 6, for 14 days)
// and the song has one item in the admin queue (D1 submissions, kind 'print') with checks:
// how many different hosts' takes line up with each other, how long the take is against the
// song's length on YouTube, how dense the codes are (a quiet room gives few), and whether it
// sounds like a different song JukeBoBs already knows. Approving builds the song's reference
// from the takes that agree and indexes it for "name that song". A take from a party a JukeBoBs
// staff member hosted is approved on arrival when its checks pass: that is how the team
// teaches songs in its own listening sessions.
//
// Once a song has an approved print, every later take that lines up with it is added to it, so
// the song gets easier to hear the more it plays; a take that doesn't line up is dropped (the
// host probably marked the wrong song) and only counted.
import { DurableObject } from 'cloudflare:workers';
import { FPS, agree, clips, index, indexed, lineUp, match, recognised, shift, union } from '../frontend/fingerprint.js';

const MAX_REF = 160000;               // stop growing a reference past this many codes (about 1.3 MB)
const MAX_TAKES = 6;                  // takes kept while a song waits for an admin
const TAKE_MS = 14 * 86400 * 1000;    // and for how long
const MIN_DENSITY = 8;                // codes a second below this: the phone barely heard music

const u32 = (buf) => new Uint32Array(buf instanceof ArrayBuffer ? buf.slice(0) : buf);
const nowS = () => Math.floor(Date.now() / 1000);

function spanOf(codes) {
  let lo = Infinity, hi = 0;
  for (let i = 1; i < codes.length; i += 2) { lo = Math.min(lo, codes[i]); hi = Math.max(hi, codes[i]); }
  return hi > lo ? { lo, secs: (hi - lo) / FPS } : { lo: 0, secs: 0 };
}

/** The codes from the first `secs` seconds of a recording. */
function opening(codes, secs) {
  const { lo } = spanOf(codes), out = [];
  for (let i = 0; i + 1 < codes.length; i += 2) if (codes[i + 1] - lo < secs * FPS) out.push(codes[i], codes[i + 1]);
  return new Uint32Array(out);
}

export class SongPrint extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const sql = ctx.storage.sql;
      sql.exec(`CREATE TABLE IF NOT EXISTS takes (uid TEXT PRIMARY KEY, party TEXT NOT NULL, at INTEGER NOT NULL, codes BLOB NOT NULL, staff INTEGER NOT NULL DEFAULT 0, secs INTEGER NOT NULL DEFAULT 0)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS agrees (a TEXT NOT NULL, b TEXT NOT NULL, PRIMARY KEY (a, b))`);
      sql.exec(`CREATE TABLE IF NOT EXISTS ref (id INTEGER PRIMARY KEY CHECK (id = 1), sid TEXT NOT NULL, codes BLOB NOT NULL, hosts INTEGER NOT NULL, indexed INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL DEFAULT 0, by TEXT NOT NULL DEFAULT '')`);
      sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL)`);
    });
  }

  row(q, ...a) { const r = this.ctx.storage.sql.exec(q, ...a).toArray(); return r[0] || null; }
  bump(k) { this.ctx.storage.sql.exec('INSERT INTO meta (k, v) VALUES (?, 1) ON CONFLICT (k) DO UPDATE SET v = v + 1', k); }
  dropTake(uid) {
    this.ctx.storage.sql.exec('DELETE FROM takes WHERE uid = ?', uid);
    this.ctx.storage.sql.exec('DELETE FROM agrees WHERE a = ? OR b = ?', uid, uid);
  }
  takeCodes(uid) { return u32(this.row('SELECT codes FROM takes WHERE uid = ?', uid).codes); }

  /** The song's approved reference codes, or null while it has none. */
  ref() {
    const r = this.row('SELECT codes FROM ref WHERE id = 1');
    return r ? r.codes : null;
  }

  /** For the admin: what this song's print is made of. */
  info() {
    const r = this.row('SELECT hosts, at, by, length(codes) AS n FROM ref WHERE id = 1');
    const t = this.row('SELECT COUNT(*) AS n FROM takes');
    const m = Object.fromEntries(this.ctx.storage.sql.exec('SELECT k, v FROM meta').toArray().map((x) => [x.k, x.v]));
    return {
      known: !!r, hosts: r ? r.hosts : 0, codes: r ? r.n / 8 : 0, approved_at: r ? r.at : 0, approved_by: r ? r.by : '',
      takes_waiting: t.n, merged: m.merged || 0, differs: m.differs || 0,
    };
  }

  /**
   * A host's recording of this song (times in frames of the song as the host played it).
   * staff: the party's host is on the JukeBoBs team. Returns { known, added, pending, why }.
   */
  async addTake(sid, uid, party, codes, staff = false) {
    const sql = this.ctx.storage.sql;
    const take = u32(codes), { secs } = spanOf(take);
    const ref = this.row('SELECT codes, hosts, indexed FROM ref WHERE id = 1');
    if (take.length < 400 || secs < 30) return { known: !!ref, added: false, why: 'short' };
    const song = await this.env.DB.prepare('SELECT status, dur FROM songs WHERE id = ?').bind(sid).first();
    if (!song || song.status === 'rejected') return { known: false, added: false, why: 'rejected' };

    if (ref) {
      let have = u32(ref.codes);
      if (have.length >= MAX_REF * 2) return { known: true, added: false, why: 'full' };
      const g = agree(have, take);
      if (!g.same) { this.bump('differs'); return { known: true, added: false, why: 'differs' }; }
      have = union(have, shift(take, g.offset));
      this.bump('merged');
      await this.saveRef(sid, have, ref.hosts + 1, ref.indexed);
      return { known: true, added: true };
    }

    // no approved print yet: keep the take for the admin, noting which other takes it lines up with
    for (const old of sql.exec('SELECT uid FROM takes WHERE at < ?', Date.now() - TAKE_MS).toArray()) this.dropTake(old.uid);
    this.dropTake(uid);
    for (const o of sql.exec('SELECT uid, codes FROM takes WHERE party <> ?', party).toArray()) {
      if (agree(u32(o.codes), take).same) {
        sql.exec('INSERT OR IGNORE INTO agrees (a, b) VALUES (?, ?)', o.uid, uid);
        sql.exec('INSERT OR IGNORE INTO agrees (a, b) VALUES (?, ?)', uid, o.uid);
      }
    }
    sql.exec('INSERT INTO takes (uid, party, at, codes, staff, secs) VALUES (?, ?, ?, ?, ?, ?)', uid, party, Date.now(), take.buffer, staff ? 1 : 0, Math.round(secs));
    for (const old of sql.exec('SELECT uid FROM takes ORDER BY at DESC LIMIT -1 OFFSET ?', MAX_TAKES).toArray()) this.dropTake(old.uid);

    const cand = this.candidate();
    const checks = await this.checks(sid, song, cand);
    await this.queue(sid, cand, checks);
    if (cand.staff && checks.verdict !== 'bad') {
      await this.approve(sid, cand.staffUid, 'auto: hosted by the JukeBoBs team');
      return { known: true, added: true, auto: true };
    }
    return { known: false, added: false, pending: true, hosts: cand.hosts };
  }

  /** The best group of takes: the one most different hosts agree on; a staff take breaks a tie. */
  candidate() {
    const sql = this.ctx.storage.sql;
    const takes = sql.exec('SELECT uid, staff, secs FROM takes').toArray();
    if (!takes.length) return null;
    const ag = new Map();
    for (const r of sql.exec('SELECT a, b FROM agrees').toArray()) { if (!ag.has(r.a)) ag.set(r.a, []); ag.get(r.a).push(r.b); }
    const staffOf = new Map(takes.map((t) => [t.uid, !!t.staff]));
    let best = null;
    for (const t of takes) {
      const members = [t.uid, ...(ag.get(t.uid) || [])];
      const staffUid = members.find((m) => staffOf.get(m)) || '';
      const score = members.length * 1000 + (staffUid ? 500 : 0) + (staffOf.get(t.uid) ? 100 : 0) + Math.min(99, t.secs / 10);
      if (!best || score > best.score) best = { score, base: t.uid, members, hosts: members.length, staff: !!staffUid, staffUid, takes: takes.length };
    }
    return best;
  }

  /** What the admin sees about a candidate print. */
  async checks(sid, song, cand) {
    const base = this.row('SELECT codes, secs FROM takes WHERE uid = ?', cand.base);
    const codes = u32(base.codes);
    const c = {
      hosts: cand.hosts, takes: cand.takes, secs: base.secs, dur: song.dur || 0,
      density: Math.round(codes.length / 2 / Math.max(1, base.secs)), staff: cand.staff,
    };
    c.too_long = c.dur > 0 && c.secs > c.dur + 10;
    c.quiet = c.density < MIN_DENSITY;
    let other = null;
    try { other = await bestMatch(this.env, opening(codes, 45), sid); } catch (e) { /* the check is optional */ }
    c.sounds_like = other ? { id: other.sid, title: other.song.title, artist: other.song.artist } : null;
    c.verdict = c.quiet || c.too_long || c.sounds_like ? 'bad' : c.hosts >= 2 ? 'good' : 'check';
    return c;
  }

  /** The song's one pending 'print' item in the admin queue, added or brought up to date. */
  async queue(sid, cand, checks) {
    const db = this.env.DB, t = nowS();
    const open = await db.prepare("SELECT id FROM submissions WHERE sid = ? AND kind = 'print' AND status = 'pending'").bind(sid).first();
    const role = cand.staff ? 'staff' : 'host', uid = cand.staffUid || cand.base;
    if (open) {
      await db.prepare('UPDATE submissions SET uid = ?, role = ?, verdict = ?, checks = ?, asks = ?, updated = ? WHERE id = ?')
        .bind(uid, role, checks.verdict, JSON.stringify(checks), cand.hosts, t, open.id).run();
      return open.id;
    }
    const r = await db.prepare("INSERT INTO submissions (kind, sid, uid, role, verdict, checks, asks, created, updated) VALUES ('print', ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id")
      .bind(sid, uid, role, checks.verdict, JSON.stringify(checks), cand.hosts, t, t).first();
    return r.id;
  }

  /**
   * Make the best group of waiting takes the song's print (an admin approved it, or a staff
   * host's take passed its checks). The song counts as registered from then on.
   */
  async approve(sid, by, note = '') {
    const sql = this.ctx.storage.sql;
    if (this.row('SELECT 1 AS x FROM ref WHERE id = 1')) return { ok: true, already: true };
    const cand = this.candidate();
    if (!cand) return { ok: false };
    let have = this.takeCodes(cand.base), hosts = 1;
    for (const m of cand.members) {
      if (m === cand.base) continue;
      const take = this.takeCodes(m), g = agree(have, take);
      if (g.same) { have = union(have, shift(take, g.offset)); hosts += 1; }
    }
    // takes are not kept once they are part of the print, nor the ones that didn't agree
    sql.exec('DELETE FROM takes');
    sql.exec('DELETE FROM agrees');
    const db = this.env.DB, t = nowS();
    await this.saveRef(sid, have, hosts, 0, by, [
      db.prepare("UPDATE songs SET status = 'registered', reg_by = COALESCE(reg_by, ?), reg_at = COALESCE(reg_at, ?) WHERE id = ?").bind(by, t, sid),
      db.prepare("UPDATE submissions SET status = 'approved', reviewed_by = ?, reviewed_at = ?, updated = ?, reason = ? WHERE sid = ? AND status = 'pending'").bind(by, t, t, note, sid),
      db.prepare('INSERT INTO corpus_log (t, uid, action, sid, note) VALUES (?, ?, ?, ?, ?)').bind(t, by, 'approve print', sid, note || hosts + ' host(s)'),
    ]);
    return { ok: true, hosts, codes: have.length / 2 };
  }

  /** The admin turned the waiting takes down: their codes are deleted. */
  reject() {
    const n = this.row('SELECT COUNT(*) AS n FROM takes').n;
    this.ctx.storage.sql.exec('DELETE FROM takes');
    this.ctx.storage.sql.exec('DELETE FROM agrees');
    return { dropped: n };
  }

  /** Forget the song's print entirely (an admin found it wrong); it can be learned again. */
  async clear(sid) {
    for (const t of ['takes', 'agrees', 'ref', 'meta']) this.ctx.storage.sql.exec('DELETE FROM ' + t);
    const db = this.env.DB;
    await db.batch([
      db.prepare('DELETE FROM fp_index WHERE sid = ?').bind(sid),
      db.prepare('UPDATE songs SET known = 0, hosts = 0 WHERE id = ?').bind(sid),
    ]);
    return { ok: true };
  }

  async saveRef(sid, codes, hosts, wasIndexed, by = '', more = []) {
    const sql = this.ctx.storage.sql;
    const prev = this.row('SELECT at, by FROM ref WHERE id = 1');
    sql.exec('INSERT OR REPLACE INTO ref (id, sid, codes, hosts, indexed, at, by) VALUES (1, ?, ?, ?, ?, ?, ?)',
      sid, codes.buffer, hosts, wasIndexed, prev ? prev.at : nowS(), prev ? prev.by : by);
    // the "name that song" index: rebuilt when the reference has grown by a quarter
    if (codes.length / 2 >= wasIndexed * 1.25) {
      await this.reindex(sid, codes, hosts, more);
      sql.exec('UPDATE ref SET indexed = ? WHERE id = 1', codes.length / 2);
    } else {
      const db = this.env.DB;
      await db.batch([db.prepare('UPDATE songs SET known = 1, hosts = ? WHERE id = ?').bind(hosts, sid), ...more]);
    }
  }

  async reindex(sid, codes, hosts, more = []) {
    const db = this.env.DB, rows = [], seen = new Set();
    for (let i = 0; i + 1 < codes.length; i += 2) {
      const h = codes[i];
      if (!indexed(h)) continue;
      const k = h * 65536 + codes[i + 1];
      if (seen.has(k)) continue;
      seen.add(k);
      rows.push(h, codes[i + 1]);
    }
    const stmts = [db.prepare('DELETE FROM fp_index WHERE sid = ?').bind(sid)];
    for (let i = 0; i < rows.length; i += 60) { // 30 rows, 90 values per statement
      const part = rows.slice(i, i + 60), vals = [], marks = [];
      for (let j = 0; j < part.length; j += 2) { marks.push('(?, ?, ?)'); vals.push(part[j], sid, part[j + 1]); }
      stmts.push(db.prepare('INSERT INTO fp_index (h, sid, t) VALUES ' + marks.join(', ')).bind(...vals));
    }
    stmts.push(db.prepare('UPDATE songs SET known = 1, hosts = ? WHERE id = ?').bind(hosts, sid), ...more);
    await db.batch(stmts);
  }
}

/**
 * The known song a recording lines up with best, other than `exclude`: { sid, L, song } or
 * null. The sampled index finds the few known songs that share codes with it at one consistent
 * time gap; each of those is then lined up properly against its full reference.
 */
export async function bestMatch(env, codes, exclude = '') {
  const db = env.DB, want = new Map();
  for (let i = 0; i + 1 < codes.length; i += 2) {
    const h = codes[i];
    if (!indexed(h)) continue;
    if (!want.has(h)) want.set(h, []);
    want.get(h).push(codes[i + 1]);
  }
  const hs = [...want.keys()];
  if (!hs.length) return null;
  const stmts = [];
  for (let i = 0; i < hs.length; i += 90) {
    const part = hs.slice(i, i + 90);
    stmts.push(db.prepare('SELECT h, sid, t FROM fp_index WHERE h IN (' + part.map(() => '?').join(', ') + ')').bind(...part));
  }
  const votes = new Map();
  for (const r of await db.batch(stmts)) {
    for (const row of r.results) {
      if (row.sid === exclude) continue;
      let m = votes.get(row.sid);
      if (!m) votes.set(row.sid, (m = new Map()));
      for (const tc of want.get(row.h) || []) m.set(row.t - tc, (m.get(row.t - tc) || 0) + 1);
    }
  }
  const ranked = [...votes.entries()].map(([sid, m]) => {
    let best = 0;
    for (const d of m.keys()) best = Math.max(best, (m.get(d - 1) || 0) + m.get(d) + (m.get(d + 1) || 0));
    return { sid, best };
  }).filter((x) => x.best >= 2).sort((a, b) => b.best - a.best).slice(0, 5);
  let win = null;
  for (const c of ranked) {
    const buf = await env.SONGS.getByName(c.sid).ref();
    if (!buf) continue;
    const keys = index(new Uint32Array(buf));
    const L = lineUp(clips(codes).map((x) => ({ ...match(x.pairs, keys), t0: x.t0, t1: x.t1 })));
    if (recognised(L) && (!win || L.score > win.L.score)) win = { sid: c.sid, L };
  }
  if (!win) return null;
  const song = await db.prepare('SELECT * FROM songs WHERE id = ?').bind(win.sid).first();
  return song ? { ...win, song } : null;
}

/** "Name that song": a phone's codes from a 15-20 s recording. Returns the song or null. */
export async function nameThatSong(env, codes) {
  const w = await bestMatch(env, codes);
  if (!w) return null;
  const s = w.song;
  return {
    id: s.id, title: s.title, artist: s.artist, youtube: s.id.slice(3), url: s.yt, spotify: s.sp, thumb: s.thumb,
    score: Math.min(99, Math.round(60 + w.L.score / 5)), offset_s: Math.max(0, Math.round(w.L.offset / FPS)),
  };
}
