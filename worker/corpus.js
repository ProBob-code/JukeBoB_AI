// The song corpus: what JukeBoBs knows about songs, and how it grows. docs/CORPUS.md is the
// admin's guide to it.
//
// Two things make a song part of the corpus, and an admin checks both:
//
//   1. Its details. Anyone signed in (a host, someone in the crowd, or the JukeBoBs team)
//      registers a song by picking it from a search or typing its title and artist. JukeBoBs
//      looks it up itself on YouTube (and Spotify, when set up) and keeps its own record:
//      title, artist, length, links. Nothing is played and no audio is fetched. The
//      registration waits in the admin queue (kind 'song') with checks; asking again for a
//      song that is already waiting only adds to its count, so the queue shows demand.
//   2. Its fingerprint, learned by ear at parties (prints.js, kind 'print').
//
// The JukeBoBs team's own registrations are approved straight away unless a check fails.
import { ApiError, NOT_THE_SONG, findOnYouTube, getSong, resolveSong, searchOn, ytVideos } from './music.js';
import { now, staffEmails } from './db.js';

export const DAILY_LIMIT = 20;   // registrations a day for one person (staff have none)

export const isStaff = (env, u) => !!(u && u.email && staffEmails(env).includes(u.email));

export const publicSong = (s) => s && {
  id: s.id, title: s.title, artist: s.artist, dur: s.dur, url: s.yt, spotify: s.sp, thumb: s.thumb,
  status: s.status, known: !!s.known, hosts: s.hosts, asks: s.asks,
};

const logStmt = (db, uid, action, sid, sub, note = '') => db.prepare('INSERT INTO corpus_log (t, uid, action, sid, sub, note) VALUES (?, ?, ?, ?, ?, ?)')
  .bind(now(), uid, action, sid || '', sub === undefined ? null : sub, String(note || '').slice(0, 300));

const ytId = (v) => {
  const s = String(v || '').trim();
  const m = /(?:v=|youtu\.be\/|\/shorts\/|\/embed\/|^yt:|^)([\w-]{11})(?:[?&#]|$)/.exec(s);
  return m ? m[1] : '';
};

// ---------------------------------------------------------------- checks on a song's details
async function songChecks(env, row) {
  const c = { found: true, dur: row.dur, spotify: !!row.sp, official: '', flags: [], dupes: [] };
  try {
    const v = (await ytVideos(env, [row.id.slice(3)]))[row.id.slice(3)];
    if (!v) c.found = false;
    else {
      c.channel = v.channel; c.yt_title = v.title; c.embeddable = v.embeddable;
      c.official = /\s-\sTopic$/i.test(v.channel) ? 'topic' : /vevo$/i.test(v.channel) || /official\s+(music\s+)?(video|audio)/i.test(v.title) ? 'official' : '';
      c.flags = [...new Set((v.title.match(new RegExp(NOT_THE_SONG.source, 'gi')) || []).map((x) => x.toLowerCase()))];
    }
  } catch (e) { c.found = null; }   // YouTube didn't answer; the admin can still look
  const d = await env.DB.prepare("SELECT id FROM songs WHERE id <> ? AND status IN ('registered', 'pending') AND lower(title) = lower(?) AND lower(artist) = lower(?) LIMIT 3")
    .bind(row.id, row.title, row.artist).all();
  c.dupes = d.results.map((r) => r.id);
  c.length_ok = row.dur >= 60 && row.dur <= 900;
  c.verdict = c.found === false || c.embeddable === false ? 'bad' : c.official && !c.flags.length && !c.dupes.length && c.length_ok ? 'good' : 'check';
  return c;
}

// ---------------------------------------------------------------- registering a song
/** b: { sid } from a search, or { title, artist }; optional note. */
export async function registerSong(env, u, b) {
  const db = env.DB, staff = isStaff(env, u);
  if (!searchOn(env).youtube) throw new ApiError(503, 'Song look-up is not set up yet.');
  const n = await db.prepare('SELECT COUNT(*) AS n FROM song_asks WHERE uid = ? AND at > ?').bind(u.id, now() - 86400).first();
  if (!staff && n.n >= DAILY_LIMIT) throw new ApiError(429, 'That is ' + DAILY_LIMIT + ' songs today. You can register more tomorrow.');
  let sid = String(b.sid || '').trim();
  const title = String(b.title || '').trim().slice(0, 120), artist = String(b.artist || '').trim().slice(0, 120);
  if (!sid) {
    if (!title) throw new ApiError(422, 'Pick a song, or type its title.');
    const v = await findOnYouTube(env, { title, artist });
    if (!v) throw new ApiError(404, "JukeBoBs couldn't find the official upload of that song on YouTube. Check the spelling, or pick it from a search.");
    sid = 'yt:' + v.id;
  }
  if (!/^(yt:[\w-]{11}|sp:[A-Za-z0-9]{22})$/.test(sid)) throw new ApiError(422, "That isn't a song JukeBoBs can look up.");
  const row = await resolveSong(env, sid);
  if (!row) throw new ApiError(404, "JukeBoBs couldn't find that song on YouTube.");

  const ins = await db.prepare('INSERT OR IGNORE INTO song_asks (sid, uid, at) VALUES (?, ?, ?)').bind(row.id, u.id, now()).run();
  const fresh = ins.meta.changes > 0;
  if (fresh) await db.prepare('UPDATE songs SET asks = asks + 1 WHERE id = ?').bind(row.id).run();
  if (row.status === 'registered') return { song: publicSong(await getSong(db, row.id)), status: 'registered' };
  if (row.status === 'rejected' && !staff) {
    const r = await db.prepare("SELECT reason FROM submissions WHERE sid = ? AND kind = 'song' AND status = 'rejected' ORDER BY id DESC LIMIT 1").bind(row.id).first();
    return { song: publicSong(row), status: 'rejected', reason: r ? r.reason : '' };
  }

  const checks = await songChecks(env, row), t = now();
  const note = String(b.note || '').trim().slice(0, 300);
  const open = await db.prepare("SELECT id FROM submissions WHERE sid = ? AND kind = 'song' AND status = 'pending'").bind(row.id).first();
  let id;
  if (open) {
    id = open.id;
    await db.prepare('UPDATE submissions SET asks = asks + ?, verdict = ?, checks = ?, updated = ? WHERE id = ?').bind(fresh ? 1 : 0, checks.verdict, JSON.stringify(checks), t, id).run();
  } else {
    const role = staff ? 'staff' : u.hosted ? 'host' : 'crowd';
    id = (await db.prepare("INSERT INTO submissions (kind, sid, uid, role, verdict, checks, note, created, updated) VALUES ('song', ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id")
      .bind(row.id, u.id, role, checks.verdict, JSON.stringify(checks), note, t, t).first()).id;
  }
  if (staff && checks.verdict !== 'bad') {
    await approveSong(env, u.id, { id, sid: row.id }, {}, 'auto: added by the JukeBoBs team');
    return { song: publicSong(await getSong(db, row.id)), status: 'registered', submission: id };
  }
  await db.prepare("UPDATE songs SET status = 'pending' WHERE id = ? AND status IN ('listed', 'rejected')").bind(row.id).run();
  return { song: publicSong(await getSong(db, row.id)), status: 'pending', submission: id };
}

/** What one person registered, and what became of it. */
export async function mySongs(env, u) {
  const db = env.DB;
  const rows = (await db.prepare(
    `SELECT s.*, a.at AS asked FROM song_asks a JOIN songs s ON s.id = a.sid WHERE a.uid = ? ORDER BY a.at DESC LIMIT 50`,
  ).bind(u.id).all()).results;
  const out = [];
  for (const s of rows) {
    const sub = await db.prepare("SELECT status, reason FROM submissions WHERE sid = ? AND kind = 'song' ORDER BY id DESC LIMIT 1").bind(s.id).first();
    out.push({ ...publicSong(s), asked: s.asked, reason: sub && sub.status === 'rejected' ? sub.reason : '' });
  }
  const prints = (await db.prepare(
    `SELECT b.id, b.sid, b.status, b.verdict, b.reason, b.updated, s.title, s.artist FROM submissions b LEFT JOIN songs s ON s.id = b.sid
     WHERE b.uid = ? AND b.kind = 'print' ORDER BY b.id DESC LIMIT 30`,
  ).bind(u.id).all()).results;
  return { songs: out, prints, left_today: isStaff(env, u) ? null : Math.max(0, DAILY_LIMIT - (await db.prepare('SELECT COUNT(*) AS n FROM song_asks WHERE uid = ? AND at > ?').bind(u.id, now() - 86400).first()).n) };
}

// ---------------------------------------------------------------- the admin's review
async function approveSong(env, by, s, b, note = '') {
  const db = env.DB, t = now();
  let sid = s.sid;
  const stmts = [];
  // the right upload is a different video (say the crawl found a lyric video): use that one
  if (b.yt) {
    const vid = ytId(b.yt);
    if (!vid) throw new ApiError(422, 'That is not a YouTube link.');
    const row = await resolveSong(env, 'yt:' + vid);
    if (!row) throw new ApiError(404, "JukeBoBs couldn't find that video on YouTube.");
    if (row.id !== sid) {
      stmts.push(
        db.prepare("UPDATE songs SET status = 'rejected' WHERE id = ? AND status <> 'registered'").bind(sid),
        db.prepare('UPDATE OR IGNORE song_asks SET sid = ? WHERE sid = ?').bind(row.id, sid),
        db.prepare('UPDATE songs SET asks = asks + (SELECT asks FROM songs WHERE id = ?) WHERE id = ?').bind(sid, row.id),
      );
      note = (note ? note + '; ' : '') + 'replaced ' + sid;
      sid = row.id;
    }
  }
  const sets = ["status = 'registered'", 'reg_by = ?', 'reg_at = ?'], vals = [by, t];
  const title = String(b.title || '').trim().slice(0, 200), artist = String(b.artist || '').trim().slice(0, 200);
  if (title) { sets.push('title = ?'); vals.push(title); }
  if (artist) { sets.push('artist = ?'); vals.push(artist); }
  if (title || artist) note = (note ? note + '; ' : '') + 'details fixed';
  stmts.push(
    db.prepare('UPDATE songs SET ' + sets.join(', ') + ' WHERE id = ?').bind(...vals, sid),
    db.prepare("UPDATE submissions SET status = 'approved', sid = ?, reviewed_by = ?, reviewed_at = ?, updated = ?, reason = ? WHERE id = ?").bind(sid, by, t, t, note, s.id),
    logStmt(db, by, 'approve song', sid, s.id, note),
  );
  await db.batch(stmts);
  return { ok: true, sid };
}

/** An admin's decision on one queue item. b: { action: approve | reject, reason, title, artist, yt }. */
export async function review(env, admin, id, b) {
  const db = env.DB;
  const s = await db.prepare('SELECT * FROM submissions WHERE id = ?').bind(id).first();
  if (!s) throw new ApiError(404, 'No such submission.');
  if (s.status !== 'pending') throw new ApiError(409, 'That one was already ' + s.status + '.');
  const action = String(b.action || ''), reason = String(b.reason || '').trim().slice(0, 300), t = now();
  if (action === 'approve') {
    if (s.kind === 'song') return approveSong(env, admin.id, s, b);
    const r = await env.SONGS.getByName(s.sid).approve(s.sid, admin.id);
    if (r.ok) return { ok: true, sid: s.sid, hosts: r.hosts };
    await db.batch([
      db.prepare("UPDATE submissions SET status = 'rejected', reviewed_by = ?, reviewed_at = ?, updated = ?, reason = ? WHERE id = ?").bind(admin.id, t, t, 'the recordings had expired', s.id),
      logStmt(db, admin.id, 'expire print', s.sid, s.id),
    ]);
    throw new ApiError(410, 'Those recordings have expired. The song will come back to the queue the next time it plays at a party.');
  }
  if (action === 'reject') {
    if (!reason) throw new ApiError(422, 'Say why, so the person who sent it knows.');
    const stmts = [
      db.prepare("UPDATE submissions SET status = 'rejected', reviewed_by = ?, reviewed_at = ?, updated = ?, reason = ? WHERE id = ?").bind(admin.id, t, t, reason, s.id),
      logStmt(db, admin.id, 'reject ' + s.kind, s.sid, s.id, reason),
    ];
    if (s.kind === 'song') stmts.push(db.prepare("UPDATE songs SET status = 'rejected' WHERE id = ? AND status <> 'registered'").bind(s.sid));
    else await env.SONGS.getByName(s.sid).reject();
    await db.batch(stmts);
    return { ok: true };
  }
  throw new ApiError(422, 'action must be approve or reject.');
}

const parseChecks = (r) => { try { return JSON.parse(r.checks || '{}'); } catch (e) { return {}; } };

/** The admin queue. q: status (pending), kind (song | print | all). */
export async function submissions(env, url) {
  const status = ['pending', 'approved', 'rejected'].includes(url.searchParams.get('status')) ? url.searchParams.get('status') : 'pending';
  const kind = ['song', 'print'].includes(url.searchParams.get('kind')) ? url.searchParams.get('kind') : '';
  const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get('limit') || '50', 10) || 50));
  const rows = (await env.DB.prepare(
    `SELECT b.*, s.title, s.artist, s.dur, s.yt, s.sp, s.thumb, s.asks AS song_asks, s.status AS song_status, s.known, u.name AS who
     FROM submissions b LEFT JOIN songs s ON s.id = b.sid LEFT JOIN users u ON u.id = b.uid
     WHERE b.status = ?1 AND (?2 = '' OR b.kind = ?2) ORDER BY ` + (status === 'pending' ? "CASE b.verdict WHEN 'good' THEN 0 WHEN 'check' THEN 1 ELSE 2 END, b.asks DESC, b.id" : 'b.updated DESC') + ' LIMIT ?3',
  ).bind(status, kind, limit).all()).results;
  return {
    items: rows.map((r) => ({
      id: r.id, kind: r.kind, sid: r.sid, status: r.status, verdict: r.verdict, role: r.role, who: r.who || '', asks: r.asks,
      note: r.note, reason: r.reason, created: r.created, updated: r.updated, checks: parseChecks(r),
      song: { title: r.title || '', artist: r.artist || '', dur: r.dur || 0, url: r.yt || '', spotify: r.sp || '', thumb: r.thumb || '', status: r.song_status || '', known: !!r.known, asks: r.song_asks || 0 },
    })),
  };
}

/** The corpus at a glance, for the admin's first tab. */
export async function overview(env) {
  const db = env.DB;
  const [byStatus, known, idx, queue, wanted, recent, today] = await db.batch([
    db.prepare('SELECT status, COUNT(*) AS n FROM songs GROUP BY status'),
    db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(hosts), 0) AS hosts FROM songs WHERE known = 1'),
    db.prepare('SELECT COUNT(*) AS n FROM fp_index'),
    db.prepare("SELECT kind, verdict, COUNT(*) AS n FROM submissions WHERE status = 'pending' GROUP BY kind, verdict"),
    db.prepare("SELECT * FROM songs WHERE status = 'registered' AND known = 0 ORDER BY asks DESC, reg_at DESC LIMIT 20"),
    db.prepare('SELECT l.*, u.name AS who FROM corpus_log l LEFT JOIN users u ON u.id = l.uid ORDER BY l.id DESC LIMIT 25'),
    db.prepare("SELECT COUNT(DISTINCT sid) AS n FROM corpus_log WHERE action = 'approve print' AND t > ?").bind(now() - 86400),
  ]);
  const songs = { listed: 0, pending: 0, registered: 0, rejected: 0 };
  for (const r of byStatus.results) songs[r.status] = r.n;
  const q = { song: { good: 0, check: 0, bad: 0 }, print: { good: 0, check: 0, bad: 0 } };
  for (const r of queue.results) if (q[r.kind]) q[r.kind][r.verdict] = r.n;
  return {
    songs, known: known.results[0].n, takes_in_prints: known.results[0].hosts, index_rows: idx.results[0].n,
    learned_today: today.results[0].n, queue: q,
    wanted: wanted.results.map(publicSong),
    recent: recent.results.map((r) => ({ t: r.t, who: r.who || r.uid, action: r.action, sid: r.sid, note: r.note })),
    // free D1: 5 GB and 100k rows written a day; each learned song writes about 2-3k index rows
    limits: { index_rows_per_song: known.results[0].n ? Math.round(idx.results[0].n / known.results[0].n) : 0 },
  };
}

/** The corpus list. q: text; show: all | known | wanted | pending. */
export async function corpusSongs(env, url) {
  const q = String(url.searchParams.get('q') || '').trim().slice(0, 80);
  const show = url.searchParams.get('show') || 'all';
  const where = { known: 'known = 1', wanted: "status = 'registered' AND known = 0", pending: "status = 'pending'", all: "status <> 'listed' OR known = 1" }[show] || "status <> 'listed' OR known = 1";
  const like = '%' + q.replace(/[%_]/g, '') + '%';
  const rows = (await env.DB.prepare(
    'SELECT * FROM songs WHERE (' + where + ') AND (?1 = \'\' OR title LIKE ?2 OR artist LIKE ?2) ORDER BY known DESC, asks DESC, added DESC LIMIT 100',
  ).bind(q, like).all()).results;
  return { songs: rows.map(publicSong) };
}

export async function songPrint(env, sid) {
  const s = await getSong(env.DB, sid);
  if (!s) throw new ApiError(404, 'No such song.');
  return { song: publicSong(s), print: await env.SONGS.getByName(sid).info() };
}

export async function clearPrint(env, admin, sid, reason) {
  const s = await getSong(env.DB, sid);
  if (!s) throw new ApiError(404, 'No such song.');
  await env.SONGS.getByName(sid).clear(sid);
  await logStmt(env.DB, admin.id, 'remove print', sid, undefined, reason).run();
  return { ok: true };
}
