// Song search and JukeBoBs' own song catalogue.
//
// Search uses the official YouTube Data API (free; a daily quota) and, if its keys are set,
// the Spotify Web API; answers are kept (cachedSearch), so a repeated search costs no quota,
// and each person has a cap on new searches (searchLimit), so no one can use up the quota.
// Every song a party can play is a row in `songs`, keyed by its YouTube
// video (yt:VIDEO_ID). JukeBoBs fills that row itself from YouTube (and Spotify), never from
// what a host's device says, so the link and length used to check a play are JukeBoBs' own.
//
// Finding a song "properly": a search is never trusted blindly. Each candidate is scored on
// how much of the wanted title and artist it carries, whether it comes from the artist's
// official channel ("Artist - Topic", VEVO, "Official Audio/Video"), whether its length fits,
// and loses points for covers, live takes, remixes, slowed/8D edits, karaoke and lyric videos
// the person didn't ask for. Below the bar, no match is stored rather than a wrong one.

export class ApiError extends Error {
  constructor(status, detail) { super(detail); this.status = status; }
}

const env1 = (env, name, dflt = '') => String(env[name] || dflt).trim();
const YT = (env) => env1(env, 'YOUTUBE_API_BASE', 'https://www.googleapis.com/youtube/v3');
const SP = (env) => env1(env, 'SPOTIFY_API_BASE', 'https://api.spotify.com/v1');
const SP_AUTH = (env) => env1(env, 'SPOTIFY_AUTH_URL', 'https://accounts.spotify.com/api/token');

const COLORS = ['#FF2E88', '#2EE6FF', '#7A3CFF', '#FF6A1A', '#FFDE59', '#2563FF', '#A3E635'];

async function colorFor(key) {
  const d = await crypto.subtle.digest('MD5', new TextEncoder().encode(key));
  const hex = [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return COLORS[Number(BigInt('0x' + hex) % BigInt(COLORS.length))];
}

function isoDur(s) {
  const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(s || '');
  if (!m) return 0;
  return (+(m[1] || 0)) * 3600 + (+(m[2] || 0)) * 60 + (+(m[3] || 0));
}

async function getJson(url, init) {
  let r;
  try { r = await fetch(url, init); } catch (e) { throw new ApiError(502, 'Search is unreachable right now.'); }
  if (!r.ok) throw new ApiError(502, 'Search failed (' + r.status + '). Check the API key and quota.');
  return r.json();
}

const unescape = (s) => String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
const artistOf = (channel) => String(channel || '').replace(/\s*-\s*Topic$|VEVO$/i, '').trim();
/** "Artist - Song (Official Video) [HD]" -> "Song" when the artist is known. */
function cleanTitle(title, artist) {
  let t = unescape(title).replace(/\s*[([][^)\]]*(official|video|audio|lyric|visuali[sz]er|hd|4k|mv)[^)\]]*[)\]]/gi, '').trim();
  const a = String(artist || '').toLowerCase();
  const dash = t.split(/\s+[-–—|]\s+/);
  if (dash.length === 2 && a && dash[0].toLowerCase().includes(a)) t = dash[1];
  return t.trim() || unescape(title);
}

// ---------------------------------------------------------------- YouTube
export async function ytVideos(env, ids) {
  if (!ids.length) return {};
  const u = new URL(YT(env) + '/videos');
  u.search = new URLSearchParams({ part: 'snippet,contentDetails,status', id: ids.join(','), key: env1(env, 'YOUTUBE_API_KEY') });
  const out = {};
  for (const v of (await getJson(u)).items || []) {
    const sn = v.snippet || {};
    out[v.id] = {
      id: v.id, title: unescape(sn.title), channel: sn.channelTitle || '', dur: isoDur((v.contentDetails || {}).duration),
      embeddable: (v.status || {}).embeddable !== false, thumb: ((sn.thumbnails || {}).medium || {}).url || '',
    };
  }
  return out;
}

async function ytSearchRaw(env, q, n, music = true) {
  const u = new URL(YT(env) + '/search');
  const p = { part: 'snippet', q, type: 'video', maxResults: String(n), safeSearch: 'moderate', regionCode: env1(env, 'YOUTUBE_REGION', 'IN'), key: env1(env, 'YOUTUBE_API_KEY') };
  if (music) p.videoCategoryId = '10';
  u.search = new URLSearchParams(p);
  const ids = ((await getJson(u)).items || []).map((i) => i.id && i.id.videoId).filter(Boolean);
  let info = {};
  try { info = await ytVideos(env, ids); } catch (e) { /* details are optional for a plain search */ }
  return ids.map((id) => info[id] || { id, title: '', channel: '', dur: 0, embeddable: true, thumb: '' });
}

async function ytSearch(env, q, n) {
  const out = [];
  for (const v of await ytSearchRaw(env, q, n)) {
    const artist = artistOf(v.channel);
    out.push({ id: 'yt:' + v.id, t: v.title, a: artist, d: v.dur || 210, c: await colorFor(v.id), thumb: v.thumb,
      url: 'https://music.youtube.com/watch?v=' + v.id, src: 'youtube' });
  }
  return out;
}

// ---------------------------------------------------------------- Spotify
const spotify = { token: '', exp: 0 };
async function spotifyToken(env) {
  if (spotify.token && spotify.exp > Date.now() / 1000 + 30) return spotify.token;
  const basic = btoa(env1(env, 'SPOTIFY_CLIENT_ID') + ':' + env1(env, 'SPOTIFY_CLIENT_SECRET'));
  const j = await getJson(SP_AUTH(env), {
    method: 'POST', body: new URLSearchParams({ grant_type: 'client_credentials' }),
    headers: { Authorization: 'Basic ' + basic, 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  spotify.token = j.access_token;
  spotify.exp = Date.now() / 1000 + (j.expires_in || 3600);
  return spotify.token;
}

const spGet = async (env, path) => getJson(SP(env) + path, { headers: { Authorization: 'Bearer ' + (await spotifyToken(env)) } });

const spTrack = (t) => ({
  id: t.id, title: t.name || '', artist: (t.artists || []).map((a) => a.name).join(', '), dur: Math.round((t.duration_ms || 0) / 1000),
  url: (t.external_urls || {}).spotify || 'https://open.spotify.com/track/' + t.id, album: (t.album || {}).name || '',
  thumb: (((t.album || {}).images || []).slice(-1)[0] || {}).url || '',
});

async function spSearch(env, q, n) {
  const u = '/search?' + new URLSearchParams({ q, type: 'track', limit: String(n), market: env1(env, 'SPOTIFY_MARKET', 'IN') });
  const out = [];
  for (const t of ((await spGet(env, u)).tracks || {}).items || []) {
    const s = spTrack(t);
    out.push({ id: 'sp:' + s.id, t: s.title, a: s.artist, d: s.dur || 210, c: await colorFor(s.id), thumb: s.thumb, url: s.url, album: s.album, src: 'spotify' });
  }
  return out;
}

export { artistOf, cleanTitle };

export const searchOn = (env) => ({ youtube: !!env1(env, 'YOUTUBE_API_KEY'), spotify: !!(env1(env, 'SPOTIFY_CLIENT_ID') && env1(env, 'SPOTIFY_CLIENT_SECRET')) });

// ---------------------------------------------------------------- search answers, kept
// One YouTube search costs 100 of the API's 10,000 units a day, so a search JukeBoBs has
// answered before is answered from its own copy: this Worker's memory first, then D1, which
// every data centre shares. An answer is fresh for a day; if YouTube or Spotify fails (quota
// spent, an outage), an answer up to a week old is served instead of an error. The same
// search arriving many times at once (a whole party typing the song on screen) goes out once.
const FRESH_S = 24 * 3600, STALE_S = 7 * 24 * 3600, MEM_MAX = 500;
const kept = new Map(), flying = new Map();
const nowS = () => Math.floor(Date.now() / 1000);
/** Searches that differ only in case, accents' encoding or spacing share one answer. */
export const searchKey = (src, region, n, q) => [src, region, n, String(q).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()].join('|');
function keep(k, e) { kept.delete(k); kept.set(k, e); if (kept.size > MEM_MAX) kept.delete(kept.keys().next().value); }

// New searches (ones no saved answer covers) per person: per clock hour and per 24 hours.
// SEARCH_PER_HOUR and SEARCH_PER_DAY change them; a 40-song set list fits in one hour.
const perHour = (env) => Math.max(1, parseInt(env1(env, 'SEARCH_PER_HOUR', '60'), 10) || 60);
const perDay = (env) => Math.max(1, parseInt(env1(env, 'SEARCH_PER_DAY', '200'), 10) || 200);
const limited = (detail) => Object.assign(new ApiError(429, detail), { limited: true });

/** Counts one new search for `who`, or refuses it when their hour or day is used up. */
export async function searchLimit(env, who) {
  const db = env.DB, t = nowS(), h = Math.floor(t / 3600);
  let rows;
  try { rows = (await db.prepare('SELECT slot, n FROM search_use WHERE who = ? AND slot > ?').bind(who, h - 24).all()).results || []; } catch (err) { return; }
  const earlier = rows.filter((r) => r.slot < h).reduce((a, r) => a + r.n, 0);
  const room = Math.min(perHour(env), perDay(env) - earlier);
  // one statement: the count only goes up while there is room, so a burst can't pass the cap
  let ok = null;
  if (room > 0) {
    try {
      ok = await db.prepare('INSERT INTO search_use (who, slot, n) VALUES (?, ?, 1) ON CONFLICT (who, slot) DO UPDATE SET n = n + 1 WHERE n < ? RETURNING n').bind(who, h, room).first();
      if (Math.random() < 0.02) await db.prepare('DELETE FROM search_use WHERE slot <= ?').bind(h - 24).run();
    } catch (err) { return; } // a counting fault never stops search
  }
  if (ok) return;
  // when room opens again: the next hour, and (when the day is used up) the oldest hour leaving the 24
  const cur = rows.filter((r) => r.slot === h).reduce((a, r) => a + r.n, 0);
  const used = rows.filter((r) => r.n > 0).map((r) => r.slot);
  let at = (h + 1) * 3600;
  if (earlier + cur >= perDay(env) && used.length) at = Math.max(cur >= perHour(env) ? at : 0, (Math.min(...used) + 24) * 3600);
  const mins = Math.max(1, Math.ceil((at - t) / 60));
  const wait = mins < 90 ? mins + (mins === 1 ? ' minute' : ' minutes') : Math.round(mins / 60) + ' hours';
  throw limited("You've searched for a lot of new songs. Try again in " + wait + '. Songs people have searched for before still come up.');
}

async function cachedSearch(env, src, q, n, who) {
  const k = searchKey(src, src === 'spotify' ? env1(env, 'SPOTIFY_MARKET', 'IN') : env1(env, 'YOUTUBE_REGION', 'IN'), n, q);
  let e = kept.get(k);
  if (e && nowS() - e.t < FRESH_S) return { items: e.items, source: src, cached: true };
  // joining someone else's search is free; if theirs was refused at their cap, try on our own
  if (flying.has(k)) return flying.get(k).catch((err) => { if (err.limited && who) return cachedSearch(env, src, q, n, who); throw err; });
  const job = (async () => {
    try { return await fresh(); } finally { if (flying.get(k) === job) flying.delete(k); }
  })();
  async function fresh() {
    const db = env.DB;
    if (!e) {
      try {
        const row = await db.prepare('SELECT items, t FROM search_cache WHERE k = ?').bind(k).first();
        if (row) { e = { items: JSON.parse(row.items), t: row.t }; keep(k, e); }
      } catch (err) { /* no copy: ask the service */ }
    }
    if (e && nowS() - e.t < FRESH_S) return { items: e.items, source: src, cached: true };
    // at their cap, a kept answer that is a few days old beats no answer
    if (who) {
      try { await searchLimit(env, await who()); } catch (err) {
        if (err.limited && e && nowS() - e.t < STALE_S) return { items: e.items, source: src, cached: true, stale: true };
        throw err;
      }
    }
    let items;
    try {
      items = src === 'spotify' ? await spSearch(env, q, n) : await ytSearch(env, q, n);
    } catch (err) {
      if (e && nowS() - e.t < STALE_S) return { items: e.items, source: src, cached: true, stale: true };
      throw err;
    }
    if (src === 'youtube') await saveSongs(db, items.map((i) => ({ id: i.id, title: cleanTitle(i.t, i.a), artist: i.a, dur: i.d, yt: i.url, thumb: i.thumb })));
    const t = nowS();
    keep(k, { items, t });
    try {
      await db.prepare('INSERT OR REPLACE INTO search_cache (k, items, t) VALUES (?, ?, ?)').bind(k, JSON.stringify(items), t).run();
      if (Math.random() < 0.02) await db.prepare('DELETE FROM search_cache WHERE t < ?').bind(t - STALE_S).run();
    } catch (err) { /* the answer still goes back; it just isn't kept in D1 */ }
    return { items, source: src };
  }
  flying.set(k, job);
  return job;
}

/** `who` (optional) names the person asking, e.g. 'u:<id>' or 'ip:<address>'; only new searches count. */
export async function musicSearch(env, url, who) {
  const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
  const source = url.searchParams.get('source') || 'auto';
  const n = Math.min(15, Math.max(1, parseInt(url.searchParams.get('n') || '8', 10) || 8));
  if (!q) return { items: [], source: null };
  const on = searchOn(env);
  if (source === 'spotify' && !on.spotify) throw new ApiError(503, 'Spotify search is not set up yet.');
  if (source === 'youtube' && !on.youtube) throw new ApiError(503, 'YouTube Music search is not set up yet.');
  if (!on.youtube && !on.spotify) throw new ApiError(503, 'Song search is not set up yet.');
  const src = source === 'spotify' || (source === 'auto' && !on.youtube) ? 'spotify' : 'youtube';
  return cachedSearch(env, src, q, n, who);
}

// ---------------------------------------------------------------- finding the right upload
const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'feat', 'ft', 'official', 'video', 'audio', 'music', 'lyric', 'lyrics', 'hd', '4k', 'mv', 'full', 'song', 'version', 'from', 'with']);
const words = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').split(/[^\p{L}\p{N}]+/u).filter((w) => w && !STOP.has(w));
/** Share of the wanted words found in `have`. */
function covers(want, have) {
  const w = words(want), h = new Set(words(have));
  if (!w.length) return 1;
  return w.filter((x) => h.has(x)).length / w.length;
}
export const NOT_THE_SONG = /\b(live|cover|karaoke|instrumental|remix|8d|slowed|reverb|sped ?up|nightcore|reaction|tutorial|lesson|mashup|loop|hours?|lyrics?|lyric video|unplugged|acoustic|teaser|trailer|status|whatsapp|shorts?)\b/i;

/**
 * How well a candidate fits the song wanted. want: { title, artist, dur }; have: { title,
 * channel, dur }. Returns a number; picks need >= 3.2 with most of the title present.
 */
export function fit(want, have) {
  const t = covers(want.title, have.title);
  const a = want.artist ? covers(want.artist.split(/,|&| x /i)[0], have.channel + ' ' + have.title) : 1;
  let s = 3 * t + 2 * a;
  if (/\s-\sTopic$/i.test(have.channel)) s += 1;
  else if (/vevo$/i.test(have.channel) || /official\s+(music\s+)?(video|audio)/i.test(have.title)) s += 0.5;
  // a cover, live take, remix... the person didn't ask for
  const asked = String(want.title).toLowerCase();
  if ((String(have.title).match(new RegExp(NOT_THE_SONG.source, 'gi')) || []).some((b) => !asked.includes(b.toLowerCase()))) s -= 1.5;
  if (want.dur && have.dur) {
    const d = Math.abs(want.dur - have.dur);
    s += d <= 5 ? 1 : d <= 15 ? 0.3 : d > 30 ? -2 : 0;
  }
  return { score: s, title: t, artist: a };
}
const good = (f) => f.title >= 0.6 && f.artist >= 0.5 && f.score >= 3.2;

/** The official YouTube upload of a song, or null. Costs 101 quota units. */
export async function findOnYouTube(env, want) {
  if (!searchOn(env).youtube) return null;
  const cands = (await ytSearchRaw(env, (want.artist ? want.artist + ' ' : '') + want.title, 10, false)).filter((v) => v.embeddable && v.title);
  let best = null;
  for (const v of cands) {
    const f = fit(want, v);
    if (good(f) && (!best || f.score > best.f.score)) best = { v, f };
  }
  return best && best.v;
}

/** The Spotify track of a song, or null. */
export async function findOnSpotify(env, want) {
  if (!searchOn(env).spotify) return null;
  const q = 'track:' + want.title + (want.artist ? ' artist:' + want.artist.split(/,|&/)[0].trim() : '');
  const j = await spGet(env, '/search?' + new URLSearchParams({ q, type: 'track', limit: '8', market: env1(env, 'SPOTIFY_MARKET', 'IN') }));
  let best = null;
  for (const t of (j.tracks || {}).items || []) {
    const s = spTrack(t), f = fit(want, { title: s.title, channel: s.artist + ' - Topic', dur: s.dur });
    if (good(f) && (!best || f.score > best.f.score)) best = { s, f };
  }
  return best && best.s;
}

// ---------------------------------------------------------------- the catalogue
/** Add or refresh catalogue rows. A song an admin has checked keeps its title and artist. */
export async function saveSongs(db, rows) {
  if (!rows.length) return;
  const t = Math.floor(Date.now() / 1000);
  await db.batch(rows.map((r) => db.prepare(
    `INSERT INTO songs (id, title, artist, dur, yt, sp, thumb, added) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
     ON CONFLICT (id) DO UPDATE SET title = CASE WHEN songs.status = 'registered' THEN songs.title ELSE excluded.title END,
       artist = CASE WHEN songs.status = 'registered' THEN songs.artist ELSE excluded.artist END, dur = CASE WHEN excluded.dur > 0 THEN excluded.dur ELSE songs.dur END,
       yt = excluded.yt, sp = CASE WHEN excluded.sp <> '' THEN excluded.sp ELSE songs.sp END, thumb = CASE WHEN excluded.thumb <> '' THEN excluded.thumb ELSE songs.thumb END`,
  ).bind(r.id, String(r.title || '').slice(0, 200), String(r.artist || '').slice(0, 200), r.dur | 0, r.yt || '', r.sp || '', r.thumb || '', t)));
}

export const getSong = (db, id) => db.prepare('SELECT * FROM songs WHERE id = ?').bind(id).first();

/** The catalogue id for a party's song id, looking only in JukeBoBs' own tables. */
export async function knownId(db, sid) {
  if (/^yt:[\w-]{11}$/.test(sid)) return sid;
  if (/^sp:[A-Za-z0-9]{22}$/.test(sid)) { const r = await db.prepare('SELECT id FROM song_alias WHERE alias = ?').bind(sid).first(); return r ? r.id : ''; }
  return '';
}

/**
 * JukeBoBs' own record of a party song, found and checked by JukeBoBs: a YouTube id is
 * looked up on YouTube (it must exist and be embeddable), a Spotify id is looked up on Spotify
 * and then its official YouTube upload is found. Returns the songs row, or null.
 */
export async function resolveSong(env, sid) {
  const db = env.DB;
  sid = String(sid || '');
  let id = await knownId(db, sid);
  if (id) { const row = await getSong(db, id); if (row) return row; }
  const on = searchOn(env);
  try {
    if (/^yt:[\w-]{11}$/.test(sid) && on.youtube) {
      const v = (await ytVideos(env, [sid.slice(3)]))[sid.slice(3)];
      if (!v || !v.embeddable) return null;
      const artist = artistOf(v.channel), title = cleanTitle(v.title, artist);
      const sp = await findOnSpotify(env, { title, artist, dur: v.dur }).catch(() => null);
      await saveSongs(db, [{ id: sid, title, artist, dur: v.dur, yt: 'https://music.youtube.com/watch?v=' + v.id, sp: sp ? sp.url : '', thumb: v.thumb }]);
      return getSong(db, sid);
    }
    if (/^sp:[A-Za-z0-9]{22}$/.test(sid) && on.spotify && on.youtube) {
      const s = spTrack(await spGet(env, '/tracks/' + sid.slice(3)));
      const v = await findOnYouTube(env, { title: s.title, artist: s.artist, dur: s.dur });
      if (!v) return null;
      id = 'yt:' + v.id;
      await saveSongs(db, [{ id, title: s.title, artist: s.artist, dur: v.dur || s.dur, yt: 'https://music.youtube.com/watch?v=' + v.id, sp: s.url, thumb: v.thumb || s.thumb }]);
      await db.prepare('INSERT OR REPLACE INTO song_alias (alias, id) VALUES (?, ?)').bind(sid, id).run();
      return getSong(db, id);
    }
  } catch (e) {
    console.error('could not look up', sid, e && e.message);
  }
  return null;
}
