// Mail to hello@, privacy@ and legal@jukebobs.com, for the admin console's Inbox.
//
// Cloudflare Email Routing hands each message to this Worker (the address rules' action is
// "Send to a Worker": jukebob-ai). The message is kept in D1 (table inbox) and, when the
// INBOX_FORWARD variable names a verified Email Routing destination, forwarded there too, so
// the team also gets it in their own mailbox. Only the text is kept: attachments stay in the
// forwarded copy, and the Inbox lists their names. Messages are deleted after 12 months, or
// sooner by the team.
import { ApiError } from './music.js';
import { ensureSchema, now } from './db.js';

const KEEP_DAYS = 365;          // the privacy policy says 12 months
const MAX_ROWS = 5000;          // the oldest go first past this
const DAY_CAP = 300;            // stored per day; past this mail is only forwarded (a flood)
const MAX_PARSE = 4 << 20;      // bytes of a message read for its text
const MAX_TEXT = 60000;         // characters of text kept
export const BOXES = ['hello', 'privacy', 'legal'];

// ---------------------------------------------------------------- reading a message (MIME)
const latin1 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return s; };
const bytesOf = (s) => { const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 255; return u; };
function decodeCs(bytes, cs) {
  cs = String(cs || 'utf-8').trim().toLowerCase().replace(/^"|"$/g, '');
  if (cs === 'us-ascii' || cs === 'ascii') cs = 'utf-8';
  try { return new TextDecoder(cs).decode(bytes); } catch (e) { return new TextDecoder('utf-8').decode(bytes); }
}
function qp(s, inHeader) {
  if (inHeader) s = s.replace(/_/g, ' ');
  return s.replace(/=\r?\n/g, '').replace(/=([0-9A-Fa-f]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
}
function b64(s) { try { return atob(s.replace(/[^A-Za-z0-9+/=]/g, '')); } catch (e) { return ''; } }

/** A header value: raw 8-bit text read as UTF-8, and =?charset?B|Q?...?= words decoded. */
function headerText(v) {
  if (/[\x80-\xff]/.test(v)) v = decodeCs(bytesOf(v), 'utf-8');
  return v.replace(/(=\?[^?]+\?[BbQq]\?[^?]*\?=)\s+(?==\?)/g, '$1')
    .replace(/=\?([^?*]+)(?:\*[^?]*)?\?([BbQq])\?([^?]*)\?=/g, (m, cs, enc, t) => decodeCs(bytesOf(enc.toUpperCase() === 'B' ? b64(t) : qp(t, true)), cs))
    .replace(/\s+/g, ' ').trim();
}
function splitHead(s) {
  const m = /\r?\n\r?\n/.exec(s);
  const head = m ? s.slice(0, m.index) : s, body = m ? s.slice(m.index + m[0].length) : '';
  const h = {};
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) { const k = line.slice(0, i).trim().toLowerCase(); if (!(k in h)) h[k] = line.slice(i + 1).trim(); }
  }
  return { h, body };
}
/** "type/sub; a=b; c=\"d\"" -> { value, params } (RFC 2231 name*=utf-8''... too). */
function params(v) {
  const parts = String(v || '').split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/);
  const out = { value: parts[0].trim().toLowerCase(), params: {} };
  for (const p of parts.slice(1)) {
    const i = p.indexOf('='); if (i < 0) continue;
    let k = p.slice(0, i).trim().toLowerCase(), val = p.slice(i + 1).trim().replace(/^"|"$/g, '');
    if (/\*\d*\*?$/.test(k)) {
      const star = k.endsWith('*'); k = k.replace(/\*\d*\*?$/, '');
      if (star) {
        const m = /^([^']*)'[^']*'(.*)$/.exec(val);
        if (m) out.cs = m[1] || 'utf-8';
        val = decodeCs(bytesOf((m ? m[2] : val).replace(/%([0-9A-Fa-f]{2})/g, (x, hx) => String.fromCharCode(parseInt(hx, 16)))), out.cs || 'utf-8');
      }
      out.params[k] = (out.params[k] || '') + val;
    } else if (!(k in out.params)) out.params[k] = headerText(val);
  }
  return out;
}
function htmlToText(h) {
  return h.replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h[1-6]|blockquote)>/gi, '\n').replace(/<li[^>]*>/gi, '• ')
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (m, u, t) => (t.replace(/<[^>]+>/g, '').trim() === u ? u : t + ' (' + u + ')'))
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
function walk(s, out, depth) {
  const { h, body } = splitHead(s);
  const ct = params(h['content-type'] || 'text/plain'), cd = params(h['content-disposition'] || '');
  if (ct.value.startsWith('multipart/') && ct.params.boundary && depth < 8) {
    const parts = body.split(new RegExp('(?:^|\\r?\\n)--' + ct.params.boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?:--)?[ \\t]*(?=\\r?\\n|$)'));
    for (const p of parts.slice(1)) if (p.trim()) walk(p.replace(/^\r?\n/, ''), out, depth + 1);
    return;
  }
  const cte = (h['content-transfer-encoding'] || '').toLowerCase().trim();
  const raw = cte === 'base64' ? b64(body) : cte === 'quoted-printable' ? qp(body) : body;
  const name = cd.params.filename || ct.params.name || '';
  if (cd.value === 'attachment' || name || !ct.value.startsWith('text/')) {
    out.files.push({ name: (name || (ct.value === 'message/rfc822' ? 'forwarded message' : 'attachment')).slice(0, 120), type: ct.value.slice(0, 60), size: raw.length });
    return;
  }
  const text = decodeCs(bytesOf(raw), ct.params.charset);
  if (ct.value === 'text/html') { if (!out.html) out.html = text; } else if (!out.text) out.text = text;
}

/** The parts of a raw message the Inbox shows. Pure, for tests. */
export function parseMail(u8) {
  const s = latin1(u8.length > MAX_PARSE ? u8.subarray(0, MAX_PARSE) : u8);
  const { h } = splitHead(s);
  const out = { text: '', html: '', files: [] };
  walk(s, out, 0);
  const addr = (v) => { v = headerText(v || ''); const m = /^(.*?)<\s*([^<>\s]+@[^<>\s]+)\s*>/.exec(v); return m ? { name: m[1].replace(/^[\s"']+|[\s"']+$/g, ''), email: m[2].toLowerCase() } : { name: '', email: (/[^\s<>",;]+@[^\s<>",;]+/.exec(v) || [''])[0].toLowerCase() }; };
  const from = addr(h.from), reply = addr(h['reply-to']);
  let body = (out.text || htmlToText(out.html || '')).replace(/\r\n/g, '\n').trim();
  if (body.length > MAX_TEXT) body = body.slice(0, MAX_TEXT) + '\n\n[… the rest is in the forwarded copy]';
  return {
    from: from.email, name: from.name.slice(0, 120), reply_to: reply.email !== from.email ? reply.email : '',
    subject: headerText(h.subject || '').slice(0, 300), date: headerText(h.date || ''), msgid: (h['message-id'] || '').slice(0, 300),
    body, files: out.files.slice(0, 30),
  };
}

// ---------------------------------------------------------------- receiving
async function readRaw(message) {
  const r = message.raw.getReader(), chunks = []; let n = 0;
  for (;;) {
    const { done, value } = await r.read(); if (done) break;
    if (n < MAX_PARSE) { chunks.push(value); n += value.length; }
  }
  const u = new Uint8Array(n); let o = 0; for (const c of chunks) { u.set(c, o); o += c.length; }
  return u;
}

/** The Worker's email() handler. */
export async function receive(message, env) {
  const to = String(message.to || '').toLowerCase(), box = to.split('@')[0];
  let stored = false, forwarded = false, err = null;
  const fwd = String(env.INBOX_FORWARD || '').trim();
  try {
    const db = env.DB; await ensureSchema(db);
    const t = now(), day = await db.prepare('SELECT COUNT(*) AS n FROM inbox WHERE t > ?').bind(t - 86400).first();
    if (day.n < DAY_CAP) {
      const m = parseMail(await readRaw(message));
      const auth = message.headers.get('authentication-results') || message.headers.get('arc-authentication-results') || '';
      const dmarc = (/dmarc=(\w+)/i.exec(auth) || [, ''])[1].toLowerCase();
      await db.batch([
        db.prepare('INSERT INTO inbox (t, box, from_addr, from_name, reply_to, subject, body, files, size, dmarc, msgid, forwarded) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .bind(t, BOXES.includes(box) ? box : box.slice(0, 40) || 'other', m.from || String(message.from || '').toLowerCase(), m.name, m.reply_to, m.subject, m.body, JSON.stringify(m.files), message.rawSize || 0, dmarc, m.msgid, fwd ? 1 : 0),
        db.prepare('DELETE FROM inbox WHERE t < ?').bind(t - KEEP_DAYS * 86400),
        db.prepare('DELETE FROM inbox WHERE id NOT IN (SELECT id FROM inbox ORDER BY id DESC LIMIT ?)').bind(MAX_ROWS),
      ]);
      stored = true;
    }
  } catch (e) { err = e; console.error('inbox store failed', e && e.stack); }
  if (fwd) {
    try { await message.forward(fwd); forwarded = true; } catch (e) { console.error('inbox forward failed', e && e.message); }
  }
  // neither kept nor passed on: bounce, so the sender knows it didn't arrive
  if (!stored && !forwarded) message.setReject('JukeBoBs could not take this message right now. Please try again later.');
  return { stored, forwarded, err };
}

// ---------------------------------------------------------------- the admin console
const row = (r) => ({
  id: r.id, t: r.t, box: r.box, from: r.from_addr, name: r.from_name, reply_to: r.reply_to, subject: r.subject,
  status: r.status, dmarc: r.dmarc, files: JSON.parse(r.files || '[]'), size: r.size,
});

/** GET /api/v1/admin/inbox?box=hello|privacy|legal&show=open|done|all */
export async function inboxList(env, url) {
  const db = env.DB, box = url.searchParams.get('box'), show = url.searchParams.get('show') || 'open';
  const where = [], args = [];
  if (box && box !== 'all') { where.push('box = ?'); args.push(box); }
  if (show === 'open') where.push("status <> 'done'"); else if (show === 'done') where.push("status = 'done'");
  const [list, counts] = await Promise.all([
    db.prepare('SELECT id, t, box, from_addr, from_name, reply_to, subject, status, dmarc, files, size, substr(body, 1, 160) AS snip FROM inbox' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY t DESC, id DESC LIMIT 200').bind(...args).all(),
    db.prepare("SELECT box, SUM(status = 'new') AS fresh, SUM(status <> 'done') AS open, COUNT(*) AS n FROM inbox GROUP BY box").all(),
  ]);
  return {
    items: list.results.map((r) => Object.assign(row(r), { snippet: r.snip.replace(/\s+/g, ' ').trim() })),
    counts: counts.results, forward_on: !!String(env.INBOX_FORWARD || '').trim(), keep_days: KEEP_DAYS,
  };
}

/** GET /api/v1/admin/inbox/:id: the whole message; opening it marks it read. */
export async function inboxGet(env, id) {
  const db = env.DB, r = await db.prepare('SELECT * FROM inbox WHERE id = ?').bind(id).first();
  if (!r) throw new ApiError(404, 'That message is gone.');
  if (r.status === 'new') { await db.prepare("UPDATE inbox SET status = 'read' WHERE id = ?").bind(id).run(); r.status = 'read'; }
  return Object.assign(row(r), { body: r.body, msgid: r.msgid });
}

/** POST /api/v1/admin/inbox/:id { action: done | open | unread | delete } */
export async function inboxAct(env, id, b) {
  const db = env.DB, a = b && b.action;
  const set = { done: 'done', open: 'read', unread: 'new' }[a];
  if (!set && a !== 'delete') throw new ApiError(400, 'Unknown action.');
  const r = a === 'delete' ? await db.prepare('DELETE FROM inbox WHERE id = ?').bind(id).run()
    : await db.prepare('UPDATE inbox SET status = ? WHERE id = ?').bind(set, id).run();
  if (!r.meta.changes) throw new ApiError(404, 'That message is gone.');
  return { ok: true, status: set || 'deleted' };
}

export async function inboxNew(db) {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM inbox WHERE status = 'new'").first();
  return r ? r.n : 0;
}
