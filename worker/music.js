// Song search (YouTube Data API, Spotify) and song recognition (ACRCloud or AudD).
// Each feature turns on when its keys are set and reports itself as off otherwise.

export class ApiError extends Error {
  constructor(status, detail) { super(detail); this.status = status; }
}

const env1 = (env, name, dflt = '') => String(env[name] || dflt).trim();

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

async function ytSearch(env, q, n) {
  const key = env1(env, 'YOUTUBE_API_KEY');
  const u = new URL('https://www.googleapis.com/youtube/v3/search');
  u.search = new URLSearchParams({ part: 'snippet', q, type: 'video', videoCategoryId: '10', maxResults: String(n), safeSearch: 'moderate', regionCode: env1(env, 'YOUTUBE_REGION', 'IN'), key });
  const items = (await getJson(u)).items || [];
  const ids = items.map((i) => i.id && i.id.videoId).filter(Boolean);
  const durs = {};
  if (ids.length) {
    const v = new URL('https://www.googleapis.com/youtube/v3/videos');
    v.search = new URLSearchParams({ part: 'contentDetails', id: ids.join(','), key });
    try {
      const r = await fetch(v);
      if (r.ok) for (const x of (await r.json()).items || []) durs[x.id] = isoDur(x.contentDetails && x.contentDetails.duration);
    } catch (e) { /* durations are optional */ }
  }
  const out = [];
  for (const i of items) {
    const vid = i.id && i.id.videoId;
    if (!vid) continue;
    const sn = i.snippet || {};
    const title = (sn.title || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    const artist = (sn.channelTitle || '').replace(/\s*-\s*Topic$|VEVO$/, '').trim();
    out.push({ id: 'yt:' + vid, t: title, a: artist, d: durs[vid] || 210, c: await colorFor(vid),
      thumb: ((sn.thumbnails || {}).medium || {}).url || '', url: 'https://music.youtube.com/watch?v=' + vid, src: 'youtube' });
  }
  return out;
}

const spotify = { token: '', exp: 0 };
async function spotifyToken(env) {
  if (spotify.token && spotify.exp > Date.now() / 1000 + 30) return spotify.token;
  const basic = btoa(env1(env, 'SPOTIFY_CLIENT_ID') + ':' + env1(env, 'SPOTIFY_CLIENT_SECRET'));
  const j = await getJson('https://accounts.spotify.com/api/token', {
    method: 'POST', body: new URLSearchParams({ grant_type: 'client_credentials' }),
    headers: { Authorization: 'Basic ' + basic, 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  spotify.token = j.access_token;
  spotify.exp = Date.now() / 1000 + (j.expires_in || 3600);
  return spotify.token;
}

async function spSearch(env, q, n) {
  const u = new URL('https://api.spotify.com/v1/search');
  u.search = new URLSearchParams({ q, type: 'track', limit: String(n), market: env1(env, 'SPOTIFY_MARKET', 'IN') });
  const j = await getJson(u, { headers: { Authorization: 'Bearer ' + (await spotifyToken(env)) } });
  const out = [];
  for (const t of (j.tracks || {}).items || []) {
    const imgs = (t.album || {}).images || [];
    out.push({ id: 'sp:' + t.id, t: t.name, a: (t.artists || []).map((a) => a.name).join(', '),
      d: Math.round((t.duration_ms || 0) / 1000) || 210, c: await colorFor(t.id),
      thumb: imgs.length ? imgs[imgs.length - 1].url : '', url: (t.external_urls || {}).spotify || '',
      album: (t.album || {}).name || '', src: 'spotify' });
  }
  return out;
}

export const searchOn = (env) => ({ youtube: !!env1(env, 'YOUTUBE_API_KEY'), spotify: !!(env1(env, 'SPOTIFY_CLIENT_ID') && env1(env, 'SPOTIFY_CLIENT_SECRET')) });

export async function musicSearch(env, url) {
  const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
  const source = url.searchParams.get('source') || 'auto';
  const n = Math.min(15, Math.max(1, parseInt(url.searchParams.get('n') || '8', 10) || 8));
  if (!q) return { items: [], source: null };
  const on = searchOn(env);
  if (source === 'spotify' && !on.spotify) throw new ApiError(503, 'Spotify search is not set up yet.');
  if (source === 'youtube' && !on.youtube) throw new ApiError(503, 'YouTube Music search is not set up yet.');
  if (!on.youtube && !on.spotify) throw new ApiError(503, 'Song search is not set up yet.');
  const src = source === 'spotify' || (source === 'auto' && !on.youtube) ? 'spotify' : 'youtube';
  const items = src === 'spotify' ? await spSearch(env, q, n) : await ytSearch(env, q, n);
  return { items, source: src };
}

// ---------------------------------------------------------------- recognition
export function recognizer(env) {
  if (env1(env, 'ACRCLOUD_HOST') && env1(env, 'ACRCLOUD_ACCESS_KEY') && env1(env, 'ACRCLOUD_ACCESS_SECRET')) return 'acrcloud';
  if (env1(env, 'AUDD_API_TOKEN')) return 'audd';
  return null;
}

async function acrIdentify(env, audio) {
  const host = env1(env, 'ACRCLOUD_HOST'), key = env1(env, 'ACRCLOUD_ACCESS_KEY'), secret = env1(env, 'ACRCLOUD_ACCESS_SECRET');
  const ts = String(Math.floor(Date.now() / 1000));
  const toSign = ['POST', '/v1/identify', key, 'audio', '1', ts].join('\n');
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(toSign)))));
  const f = new FormData();
  f.append('sample', new Blob([audio]), 'clip');
  for (const [a, b] of Object.entries({ access_key: key, data_type: 'audio', signature_version: '1', signature: sig, sample_bytes: String(audio.byteLength), timestamp: ts })) f.append(a, b);
  const j = await (await fetch('https://' + host + '/v1/identify', { method: 'POST', body: f })).json();
  if (!j.status || j.status.code !== 0) return null;
  const md = j.metadata || {};
  const m = (md.music || [])[0] || (md.humming || [])[0];
  if (!m) return null;
  const ext = m.external_metadata || {};
  return {
    title: m.title || '', artist: (m.artists || []).map((a) => a.name).join(', '), album: (m.album || {}).name || '',
    score: parseInt(m.score || 0, 10), offset_ms: m.play_offset_ms || 0, duration_ms: m.duration_ms || 0,
    youtube: (ext.youtube || {}).vid || '', spotify: ((ext.spotify || {}).track || {}).id || '',
    genre: (m.genres || []).map((g) => g.name).join(', '), year: (m.release_date || '').slice(0, 4),
  };
}

async function auddIdentify(env, audio) {
  const f = new FormData();
  f.append('file', new Blob([audio]), 'clip');
  f.append('api_token', env1(env, 'AUDD_API_TOKEN'));
  f.append('return', 'spotify');
  const j = await (await fetch('https://api.audd.io/', { method: 'POST', body: f })).json();
  const res = j.result;
  if (j.status !== 'success' || !res) return null;
  const [mm, ss] = ((res.timecode || '0:00') + ':0').split(':');
  return {
    title: res.title || '', artist: res.artist || '', album: res.album || '', score: 100,
    offset_ms: ((parseInt(mm, 10) || 0) * 60 + (parseInt(ss, 10) || 0)) * 1000,
    duration_ms: (res.spotify || {}).duration_ms || 0, youtube: '', spotify: (res.spotify || {}).id || '',
    genre: '', year: (res.release_date || '').slice(0, 4),
  };
}

export async function recognize(env, request) {
  const which = recognizer(env);
  if (!which) throw new ApiError(503, 'Song recognition is not set up yet.');
  let audio;
  try {
    const form = await request.formData();
    const file = form.get('audio');
    if (!file || typeof file === 'string') throw new Error('no file');
    audio = await file.arrayBuffer();
  } catch (e) {
    throw new ApiError(422, 'Send the clip as the "audio" file.');
  }
  if (audio.byteLength > 5 * 1024 * 1024) throw new ApiError(413, 'Clip too long.');
  const t0 = Date.now();
  let match;
  try {
    match = which === 'acrcloud' ? await acrIdentify(env, audio) : await auddIdentify(env, audio);
  } catch (e) {
    throw new ApiError(502, 'Recognition service is unreachable.');
  }
  return { match, provider: which, took: Math.round((Date.now() - t0) / 10) / 100 };
}
