// Buying coins with Razorpay, and sending unused paid coins back to the bank account.
//
// One switch for the whole site: RAZORPAY_MODE is "test" (Razorpay's test keys, no real
// money) or "live". Each mode has its own keys, set as Worker secrets:
//   RAZORPAY_TEST_KEY_ID, RAZORPAY_TEST_KEY_SECRET, RAZORPAY_TEST_WEBHOOK_SECRET
//   RAZORPAY_LIVE_KEY_ID, RAZORPAY_LIVE_KEY_SECRET, RAZORPAY_LIVE_WEBHOOK_SECRET
// Every payment row remembers the mode it was made in. Before switching to live, an admin
// clears the test money (POST /api/v1/admin/payments/clear-test), so test coins never meet
// real ones. See docs/PAYMENTS.md.
//
// The rules:
//   - 1 coin = ₹1, and the price is the server's: the phone only says how many coins.
//   - Paid coins are added only after the server has checked the payment with Razorpay:
//     the checkout's signature (HMAC with the key secret) and the payment itself (captured,
//     same order, same amount), or a signed webhook. Each order adds its coins once.
//   - JukeBoBs keeps Razorpay's fee: ₹250 buys 250 coins.
//   - Unused paid coins (not needed for the person's bids) can go back to the account they
//     were paid from. The coins leave the wallet at once; the money goes back through
//     Razorpay's refund API against the person's own payments, newest first, and reaches
//     them within 3 working days. If Razorpay refuses or fails a refund, the coins come back.
import { ApiError } from './music.js';
import { ledgerStmt, now, randomHex, trimLedgerStmt } from './db.js';

export const PACKS = [100, 250, 500];
const REFUND_WINDOW = 170 * 86400; // Razorpay refunds payments up to about six months old
const MIN_REFUND = 10;

const env1 = (env, name) => String(env[name] || '').trim();
export const payMode = (env) => (env1(env, 'RAZORPAY_MODE').toLowerCase() === 'live' ? 'live' : 'test');
const keysFor = (env, mode) => {
  const M = mode.toUpperCase();
  return { id: env1(env, `RAZORPAY_${M}_KEY_ID`), secret: env1(env, `RAZORPAY_${M}_KEY_SECRET`), hook: env1(env, `RAZORPAY_${M}_WEBHOOK_SECRET`) };
};
export const paymentsOn = (env) => { const k = keysFor(env, payMode(env)); return !!(k.id && k.secret); };
const API = (env) => env1(env, 'RAZORPAY_API_BASE') || 'https://api.razorpay.com/v1';

async function rzp(env, mode, method, path, data) {
  const k = keysFor(env, mode);
  if (!k.id || !k.secret) throw new ApiError(503, 'Payments are not set up yet.');
  let r, j;
  try {
    r = await fetch(API(env) + path, {
      method,
      headers: { Authorization: 'Basic ' + btoa(k.id + ':' + k.secret), 'Content-Type': 'application/json' },
      body: data ? JSON.stringify(data) : undefined,
    });
    j = await r.json();
  } catch (e) {
    throw new ApiError(502, 'Could not reach the payment gateway. Try again.');
  }
  if (!r.ok) {
    console.error('razorpay', method, path, r.status, j && j.error && j.error.code, j && j.error && j.error.description);
    const err = new ApiError(r.status >= 500 ? 502 : 400, (j && j.error && j.error.description) || 'The payment gateway said no.');
    err.gateway = true;
    throw err;
  }
  return j;
}

async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function sameHex(a, b) {
  a = String(a || '').toLowerCase(); b = String(b || '').toLowerCase();
  if (a.length !== b.length || !a.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const str = (v) => (typeof v === 'string' ? v : '');
const METHOD = { upi: 'UPI', card: 'card', netbanking: 'netbanking', wallet: 'wallet', emi: 'EMI', paylater: 'pay later' };

/** Coins in the wallet that no bid needs: bids use free coins first. */
async function refundable(db, uid) {
  const r = await db.prepare(
    `SELECT u.free AS free, u.paid AS paid, COALESCE((SELECT SUM(amt) FROM holds WHERE uid = u.id), 0) AS hold FROM users u WHERE u.id = ?`,
  ).bind(uid).first();
  if (!r) return 0;
  return Math.max(0, r.paid - Math.max(0, r.hold - r.free));
}

export async function payInfo(env, u) {
  const db = env.DB, mode = payMode(env);
  const [can, back] = await Promise.all([
    refundable(db, u.id),
    db.prepare(`SELECT COALESCE(SUM(amount - refunded), 0) AS p FROM payments WHERE uid = ? AND mode = ? AND status = 'paid' AND paid_at > ?`)
      .bind(u.id, mode, now() - REFUND_WINDOW).first(),
  ]);
  const pending = await db.prepare(`SELECT COALESCE(SUM(coins), 0) AS c FROM refunds WHERE uid = ? AND status IN ('starting', 'pending')`).bind(u.id).first();
  return {
    on: paymentsOn(env), mode, packs: PACKS,
    refundable: Math.min(can, Math.floor((back ? back.p : 0) / 100)),
    refund_pending: pending ? pending.c : 0,
  };
}

// ---------------------------------------------------------------- buying
export async function createOrder(env, u, b) {
  const db = env.DB, mode = payMode(env), coins = Math.round(+b.coins);
  if (!PACKS.includes(coins)) throw new ApiError(422, 'Pick ' + PACKS.join(', ') + ' coins.');
  if (!paymentsOn(env)) throw new ApiError(503, 'Payments are not set up yet.');
  const open = await db.prepare(`SELECT COUNT(*) AS n FROM payments WHERE uid = ? AND created > ?`).bind(u.id, now() - 3600).first();
  if (open && open.n >= 15) throw new ApiError(429, 'Too many tries in an hour. Try again later.');
  const receipt = 'jb_' + randomHex(8);
  const o = await rzp(env, mode, 'POST', '/orders', { amount: coins * 100, currency: 'INR', receipt, notes: { uid: u.id, coins: String(coins) } });
  if (!o || !o.id || o.amount !== coins * 100) throw new ApiError(502, 'The payment gateway sent back a wrong order.');
  await db.prepare(`INSERT INTO payments (order_id, uid, coins, amount, mode, status, created) VALUES (?, ?, ?, ?, ?, 'created', ?)`)
    .bind(o.id, u.id, coins, coins * 100, mode, now()).run();
  const method = ['upi', 'card', 'netbanking'].includes(b.method) ? b.method : '';
  return {
    key: keysFor(env, mode).id, order_id: o.id, amount: coins * 100, currency: 'INR', mode, coins,
    name: 'JukeBoBs', description: coins + ' coins',
    prefill: { name: u.name, email: u.email || '', method },
  };
}

/** Add an order's coins, once. Safe to call from both the phone's check and the webhook. */
async function credit(db, orderId, paymentId, method) {
  const t = now(), how = METHOD[method] ? ' · ' + METHOD[method] : '';
  const res = await db.batch([
    db.prepare(`UPDATE users SET paid = paid + (SELECT coins FROM payments WHERE order_id = ?1 AND status IN ('created', 'failed'))
                WHERE id = (SELECT uid FROM payments WHERE order_id = ?1 AND status IN ('created', 'failed'))`).bind(orderId),
    db.prepare(`INSERT INTO ledger (uid, t, text, amt, kind)
                SELECT uid, ?2, 'Bought ' || coins || ' coins' || ?3 || CASE WHEN mode = 'test' THEN ' (test)' ELSE '' END, '+' || coins || ' paid', 'paid'
                FROM payments WHERE order_id = ?1 AND status IN ('created', 'failed')`).bind(orderId, t, how),
    db.prepare(`UPDATE payments SET status = 'paid', payment_id = ?2, method = ?3, paid_at = ?4 WHERE order_id = ?1 AND status IN ('created', 'failed')`)
      .bind(orderId, paymentId, method || '', t),
  ]);
  const row = await db.prepare('SELECT uid FROM payments WHERE order_id = ?').bind(orderId).first();
  if (row && res[2].meta.changes) await trimLedgerStmt(db, row.uid).run();
  return res[2].meta.changes > 0;
}

/** The phone's word after checkout: check the signature, then the payment itself. */
export async function verifyPayment(env, u, b) {
  const db = env.DB, orderId = str(b.razorpay_order_id), paymentId = str(b.razorpay_payment_id), sig = str(b.razorpay_signature);
  const p = await db.prepare('SELECT * FROM payments WHERE order_id = ?').bind(orderId).first();
  if (!p || p.uid !== u.id) throw new ApiError(404, 'No such payment.');
  if (p.status === 'paid') return { ok: true, coins: p.coins, already: true };
  const k = keysFor(env, p.mode);
  if (!k.secret || !sameHex(await hmacHex(k.secret, orderId + '|' + paymentId), sig)) throw new ApiError(400, 'That payment could not be checked.');
  let pay = await rzp(env, p.mode, 'GET', '/payments/' + encodeURIComponent(paymentId));
  if (pay.order_id !== orderId || pay.amount !== p.amount || pay.currency !== 'INR') throw new ApiError(400, 'That payment does not match the order.');
  if (pay.status === 'authorized') pay = await rzp(env, p.mode, 'POST', '/payments/' + encodeURIComponent(paymentId) + '/capture', { amount: p.amount, currency: 'INR' });
  if (pay.status !== 'captured') throw new ApiError(402, 'The payment has not gone through yet. If money left your account, the coins arrive in a few minutes.');
  await credit(db, orderId, paymentId, pay.method);
  return { ok: true, coins: p.coins };
}

// ---------------------------------------------------------------- refunds
export async function requestRefund(env, u, b) {
  const db = env.DB, mode = payMode(env);
  if (!paymentsOn(env)) throw new ApiError(503, 'Payments are not set up yet.');
  const info = await payInfo(env, u);
  const want = b.coins === undefined || b.coins === null || b.coins === 'all' ? info.refundable : Math.floor(+b.coins);
  if (!(want >= MIN_REFUND)) throw new ApiError(422, 'You can send back ' + MIN_REFUND + ' coins or more.');
  if (want > info.refundable) throw new ApiError(422, info.refundable ? 'You can send back up to ' + info.refundable + ' coins.' : 'There are no unused paid coins to send back.');

  // newest payments first; each is refunded at most up to what it paid
  const pays = (await db.prepare(
    `SELECT order_id, payment_id, amount, refunded FROM payments WHERE uid = ? AND mode = ? AND status = 'paid' AND amount > refunded AND paid_at > ? ORDER BY paid_at DESC`,
  ).bind(u.id, mode, now() - REFUND_WINDOW).all()).results;
  let left = want * 100;
  const plan = [];
  for (const p of pays) { if (!left) break; const a = Math.min(left, p.amount - p.refunded); plan.push({ ...p, a }); left -= a; }
  if (left) throw new ApiError(422, 'Those coins were bought too long ago to send back.');

  let sent = 0, failed = 0;
  for (const p of plan) {
    const id = 'rf_' + randomHex(8), coins = p.a / 100, t = now();
    // take the coins and book the refund in one go: only if they are still unused
    const res = await db.batch([
      db.prepare(`INSERT INTO refunds (id, uid, order_id, payment_id, amount, coins, mode, status, created, updated)
                  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, 'starting', ?8, ?8 FROM users
                  WHERE id = ?2 AND paid - ?6 >= MAX(0, COALESCE((SELECT SUM(amt) FROM holds WHERE uid = ?2), 0) - free)
                    AND (SELECT amount - refunded FROM payments WHERE order_id = ?3) >= ?5`)
        .bind(id, u.id, p.order_id, p.payment_id, p.a, coins, mode, t),
      db.prepare(`UPDATE users SET paid = paid - ?2 WHERE id = ?1 AND EXISTS (SELECT 1 FROM refunds WHERE id = ?3)`).bind(u.id, coins, id),
      db.prepare(`UPDATE payments SET refunded = refunded + ?2 WHERE order_id = ?1 AND EXISTS (SELECT 1 FROM refunds WHERE id = ?3)`).bind(p.order_id, p.a, id),
    ]);
    if (!res[0].meta.changes) break; // a bid took them meanwhile
    try {
      const r = await rzp(env, mode, 'POST', '/payments/' + encodeURIComponent(p.payment_id) + '/refund',
        { amount: p.a, speed: 'optimum', receipt: id, notes: { uid: u.id, coins: String(coins) } });
      await db.batch([
        db.prepare(`UPDATE refunds SET rzp_id = ?2, status = ?3, updated = ?4 WHERE id = ?1`).bind(id, r.id || '', r.status === 'processed' ? 'processed' : 'pending', now()),
        ledgerStmt(db, u.id, 'Sent back to your account · ₹' + coins + (mode === 'test' ? ' (test)' : ''), '−' + coins + ' paid', 'out'),
        trimLedgerStmt(db, u.id),
      ]);
      sent += coins;
    } catch (e) {
      if (!e.gateway) console.error('refund', id, e && e.stack);
      await giveBack(db, id, 'The bank refund did not start');
      failed += coins;
      if (!e.gateway) break;
    }
  }
  if (!sent) throw new ApiError(failed ? 502 : 409, failed ? 'The payment gateway could not start the refund. Your coins are back in your wallet.' : 'Those coins are in a bid now.');
  return { ok: true, coins: sent, failed, days: 3 };
}

/** A refund that did not happen: the coins go back into the wallet, once. */
async function giveBack(db, id, why) {
  const t = now();
  await db.batch([
    db.prepare(`UPDATE users SET paid = paid + (SELECT coins FROM refunds WHERE id = ?1 AND status IN ('starting', 'pending'))
                WHERE id = (SELECT uid FROM refunds WHERE id = ?1 AND status IN ('starting', 'pending'))`).bind(id),
    db.prepare(`UPDATE payments SET refunded = refunded - (SELECT amount FROM refunds WHERE id = ?1 AND status IN ('starting', 'pending'))
                WHERE order_id = (SELECT order_id FROM refunds WHERE id = ?1 AND status IN ('starting', 'pending'))`).bind(id),
    db.prepare(`INSERT INTO ledger (uid, t, text, amt, kind) SELECT uid, ?2, ?3, '+' || coins || ' paid', 'refund' FROM refunds WHERE id = ?1 AND status IN ('starting', 'pending')`)
      .bind(id, t, why + ' · coins back'),
    db.prepare(`UPDATE refunds SET status = 'failed', updated = ?2 WHERE id = ?1 AND status IN ('starting', 'pending')`).bind(id, t),
  ]);
}

// ---------------------------------------------------------------- webhook
/** Razorpay's own word, signed with the webhook secret. Always answers 200 once the signature is good. */
export async function webhook(env, request) {
  const raw = await request.text(), sig = request.headers.get('X-Razorpay-Signature') || '';
  let mode = null;
  for (const m of ['live', 'test']) {
    const s = keysFor(env, m).hook;
    if (s && sameHex(await hmacHex(s, raw), sig)) { mode = m; break; }
  }
  if (!mode) throw new ApiError(400, 'Bad signature.');
  let ev;
  try { ev = JSON.parse(raw); } catch (e) { throw new ApiError(400, 'Bad JSON.'); }
  const db = env.DB, pay = ev && ev.payload && ev.payload.payment && ev.payload.payment.entity;
  const ref = ev && ev.payload && ev.payload.refund && ev.payload.refund.entity;
  if ((ev.event === 'payment.captured' || ev.event === 'order.paid') && pay && pay.order_id) {
    const p = await db.prepare('SELECT * FROM payments WHERE order_id = ?').bind(pay.order_id).first();
    if (p && p.mode === mode && pay.amount === p.amount && pay.status === 'captured') await credit(db, p.order_id, pay.id, pay.method);
  } else if (ev.event === 'payment.failed' && pay && pay.order_id) {
    await db.prepare(`UPDATE payments SET status = 'failed' WHERE order_id = ? AND status = 'created'`).bind(pay.order_id).run();
  } else if ((ev.event === 'refund.processed' || ev.event === 'refund.failed') && ref && ref.id) {
    const r = await db.prepare('SELECT id FROM refunds WHERE rzp_id = ? OR id = ?').bind(ref.id, str(ref.receipt)).first();
    if (r) {
      if (ev.event === 'refund.processed') await db.prepare(`UPDATE refunds SET status = 'processed', rzp_id = ?2, updated = ?3 WHERE id = ?1 AND status IN ('starting', 'pending')`).bind(r.id, ref.id, now()).run();
      else await giveBack(db, r.id, 'The bank refund failed');
    }
  }
  return { ok: true };
}

// ---------------------------------------------------------------- the switch to live
/** Before RAZORPAY_MODE becomes live: take every test coin out, so none can meet real money. */
export async function clearTest(env) {
  const db = env.DB;
  if (payMode(env) !== 'test') throw new ApiError(409, 'This only runs in test mode, just before switching to live.');
  const busy = await db.prepare(
    `SELECT COUNT(*) AS n FROM users u WHERE COALESCE((SELECT SUM(amt) FROM holds WHERE uid = u.id), 0) > u.free`,
  ).first();
  if (busy && busy.n) throw new ApiError(409, busy.n + ' people have paid coins in a bid. Try again when the parties are over.');
  const t = now();
  const res = await db.batch([
    db.prepare(`INSERT INTO ledger (uid, t, text, amt, kind) SELECT id, ?1, 'Test coins cleared: JukeBoBs payments are live now', '−' || paid || ' paid', 'out' FROM users WHERE paid > 0`).bind(t),
    db.prepare(`UPDATE users SET paid = 0, earn_paid = 0 WHERE paid > 0 OR earn_paid > 0`),
    db.prepare(`UPDATE refunds SET status = 'cleared', updated = ?1 WHERE mode = 'test' AND status IN ('starting', 'pending')`).bind(t),
  ]);
  return { ok: true, people: res[1].meta.changes };
}

export async function paymentsOverview(env) {
  const db = env.DB;
  const [pays, refs] = await Promise.all([
    db.prepare(`SELECT mode, status, COUNT(*) AS n, COALESCE(SUM(amount), 0) AS paise FROM payments GROUP BY mode, status`).all(),
    db.prepare(`SELECT mode, status, COUNT(*) AS n, COALESCE(SUM(amount), 0) AS paise FROM refunds GROUP BY mode, status`).all(),
  ]);
  return { mode: payMode(env), on: paymentsOn(env), payments: pays.results, refunds: refs.results };
}
