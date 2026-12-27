// The admin Inbox reads mail sent to hello@, privacy@ and legal@ (worker/inbox.js).
// Run: node --test worker/test/inbox.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMail, receive } from '../inbox.js';

const enc = (s) => new TextEncoder().encode(s.replace(/\n/g, '\r\n'));
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/(.{76})/g, '$1\n');

test('Outlook: multipart/alternative, quoted-printable text, a signature and an encoded name', () => {
  const m = parseMail(enc(`From: =?utf-8?Q?Jos=C3=A9_Mart=C3=ADnez?= <Jose@Example.ES>
To: "hello@jukebobs.com" <hello@jukebobs.com>
Subject: =?utf-8?B?${Buffer.from('¿Cómo funciona la puja? 🎵').toString('base64')}?=
Date: Sat, 27 Dec 2026 15:48:00 +0530
Message-ID: <abc@example.es>
MIME-Version: 1.0
Content-Type: multipart/alternative;
\tboundary="_000_PAXP_"

--_000_PAXP_
Content-Type: text/plain; charset="utf-8"
Content-Transfer-Encoding: quoted-printable

Hola, =C2=BFc=C3=B3mo funciona la puja? Si nadie la escucha, =C2=BFme =
devuelven las monedas?

Thanks and Regards,
Jos=C3=A9

--_000_PAXP_
Content-Type: text/html; charset="utf-8"
Content-Transfer-Encoding: quoted-printable

<html><body><p>Hola</p></body></html>

--_000_PAXP_--
`));
  assert.equal(m.from, 'jose@example.es');
  assert.equal(m.name, 'José Martínez');
  assert.equal(m.subject, '¿Cómo funciona la puja? 🎵');
  assert.match(m.body, /^Hola, ¿cómo funciona la puja\? Si nadie la escucha, ¿me devuelven las monedas\?/);
  assert.match(m.body, /Thanks and Regards,\nJosé$/);
  assert.equal(m.files.length, 0);
  assert.equal(m.msgid, '<abc@example.es>');
});

test('Gmail: mixed with base64 text, an attachment with an RFC 2231 name, and a Reply-To', () => {
  const m = parseMail(enc(`From: Priya <priya@gmail.com>
Reply-To: priya.work@company.in
To: privacy@jukebobs.com
Subject: Delete my data
Content-Type: multipart/mixed; boundary="mix"

--mix
Content-Type: multipart/alternative; boundary="alt"

--alt
Content-Type: text/plain; charset="UTF-8"
Content-Transfer-Encoding: base64

${b64('नमस्ते, please delete my account and my party history.\n')}
--alt
Content-Type: text/html; charset="UTF-8"

<div>नमस्ते</div>
--alt--

--mix
Content-Type: application/pdf; name="id.pdf"
Content-Disposition: attachment; filename*=utf-8''r%C3%A9sum%C3%A9.pdf
Content-Transfer-Encoding: base64

JVBERi0xLjQK
--mix--
`));
  assert.equal(m.from, 'priya@gmail.com');
  assert.equal(m.reply_to, 'priya.work@company.in');
  assert.equal(m.body, 'नमस्ते, please delete my account and my party history.');
  assert.deepEqual(m.files.map((f) => f.name), ['résumé.pdf']);
  assert.equal(m.files[0].type, 'application/pdf');
});

test('HTML only: turned into readable text, scripts dropped, links kept', () => {
  const m = parseMail(enc(`From: noreply@site.com
To: legal@jukebobs.com
Subject: Notice
Content-Type: text/html; charset=iso-8859-1
Content-Transfer-Encoding: quoted-printable

<html><head><style>p{color:red}</style><script>alert(1)</script></head><body><p>Caf=E9 &amp; music</p><p>See <a href=3D"https://x.example/terms">our terms</a><br>Thanks</p></body></html>
`));
  assert.equal(m.body, 'Café & music\nSee our terms (https://x.example/terms)\nThanks');
  assert.doesNotMatch(m.body, /alert|color/);
});

test('plain 7-bit mail with no MIME headers, and raw UTF-8 headers', () => {
  const m = parseMail(enc(`From: Ravi Kumar <ravi@x.in>
Subject: Party at Indiranagar — can I host?

Hi team,
can I host on Friday?
`));
  assert.equal(m.subject, 'Party at Indiranagar — can I host?');
  assert.equal(m.body, 'Hi team,\ncan I host on Friday?');
  assert.equal(m.name, 'Ravi Kumar');
});

// a stand-in for Cloudflare's EmailMessage and a D1 that keeps rows in memory
function fakeMessage(raw, to, opts = {}) {
  const bytes = enc(raw);
  return {
    from: 'bounce@mail.example', to, rawSize: bytes.length, headers: new Headers({ 'authentication-results': 'mx.cloudflare.net; dmarc=pass header.from=x.in' }),
    raw: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }),
    forwarded: [], rejected: null,
    async forward(a) { if (opts.forwardFails) throw new Error('destination not verified'); this.forwarded.push(a); },
    setReject(r) { this.rejected = r; },
  };
}
function fakeDb(fail) {
  const rows = [];
  const stmt = (sql) => ({
    args: [], bind(...a) { this.args = a; return this; },
    async first() { if (fail) throw new Error('D1 down'); return { n: 0 }; },
    async run() { return { meta: { changes: 1 } }; },
    sql,
  });
  return {
    rows, prepare: stmt,
    async batch(list) { if (fail) throw new Error('D1 down'); for (const s of list) if (/^INSERT INTO inbox/.test(s.sql)) rows.push(s.args); return []; },
  };
}

test('receive: kept in D1, forwarded, and the mailbox and DMARC result noted', async () => {
  const db = fakeDb(false), msg = fakeMessage('From: Ravi <ravi@x.in>\nSubject: Hi\n\nHello there\n', 'hello@jukebobs.com');
  const r = await receive(msg, { DB: db, INBOX_FORWARD: 'team@example.com' });
  assert.equal(r.stored, true); assert.equal(r.forwarded, true);
  assert.deepEqual(msg.forwarded, ['team@example.com']);
  const [t, box, from, name, , subject, body, , , dmarc] = db.rows[0];
  assert.ok(t > 0); assert.equal(box, 'hello'); assert.equal(from, 'ravi@x.in'); assert.equal(name, 'Ravi');
  assert.equal(subject, 'Hi'); assert.equal(body, 'Hello there'); assert.equal(dmarc, 'pass');
  assert.equal(msg.rejected, null);
});

test('receive: storage down still forwards; both down bounces instead of losing the mail', async () => {
  const a = fakeMessage('Subject: x\n\ny\n', 'legal@jukebobs.com');
  const r = await receive(a, { DB: fakeDb(true), INBOX_FORWARD: 'team@example.com' });
  assert.equal(r.stored, false); assert.equal(r.forwarded, true); assert.equal(a.rejected, null);
  const b = fakeMessage('Subject: x\n\ny\n', 'legal@jukebobs.com', { forwardFails: true });
  await receive(b, { DB: fakeDb(true), INBOX_FORWARD: 'team@example.com' });
  assert.match(b.rejected, /could not take this message/);
  const c = fakeMessage('Subject: x\n\ny\n', 'hello@jukebobs.com');
  const rc = await receive(c, { DB: fakeDb(false) });   // no INBOX_FORWARD: kept only
  assert.equal(rc.stored, true); assert.equal(rc.forwarded, false); assert.equal(c.rejected, null);
});
