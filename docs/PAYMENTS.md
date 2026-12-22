# Payments (Razorpay)

People buy paid coins in the Wallet (1 coin = ₹1, packs of 100, 250 and 500) through
Razorpay Checkout: UPI, cards and netbanking. Unused paid coins can be sent back to the
account they were paid from. The code is in `worker/payments.js`; the wallet screen and the
admin console's Payments card are in `frontend/App.dc.html`.

## How it works

- **The server sets the price.** The phone only says which pack. The server creates a
  Razorpay order for that many rupees and stores it in the `payments` table.
- **Coins are added only for a checked payment.** After checkout the phone sends Razorpay's
  reply to `POST /api/v1/wallet/verify`. The server checks the signature with the key secret,
  then asks Razorpay for the payment itself: same order, same amount, captured (it captures
  an authorised payment first). If the phone closes before that, Razorpay's signed webhook
  adds the coins instead. Each order adds its coins once, however many times either arrives.
- **JukeBoBs keeps the gateway fee.** ₹250 buys 250 coins.
- **Refunds.** Unplayed bids come back to the wallet straight away, as before. Unused paid
  coins (not needed for the person's bids, which use free coins first) can go back to the
  bank account: the coins leave the wallet at once and the money goes back through Razorpay
  against the person's own payments, newest first, with `speed: optimum` (instant where the
  bank allows it). The app promises it within 3 working days. If Razorpay refuses a refund
  or it fails later, the coins come back to the wallet. Payments older than about six
  months can't be refunded this way.

## Test and live: one switch

`RAZORPAY_MODE` is `test` (the default) or `live`. Each mode has its own keys. In test mode
the wallet says so, the ledger marks test purchases "(test)", and no real money moves.

Test coins must never meet real money. Before switching to live, a staff account opens the
admin console and taps **Clear test coins before going live** (twice). That sets every paid
balance and the hosts' paid earnings to zero and writes it in each person's coin activity.
It refuses while anyone has paid coins in a bid, so run it when no party is running.

## Setting it up

All keys go in the Cloudflare dashboard, never in the code or in a chat:
**Workers & Pages > jukebob-ai > Settings > Variables and secrets**. Add each key as a
**Secret**. Add `RAZORPAY_MODE` as a plain **Text** variable.

### 1. Test mode

1. In the Razorpay Dashboard switch to **Test Mode**, then **Account & Settings > API Keys >
   Generate Key**. Save the two values as secrets:
   - `RAZORPAY_TEST_KEY_ID` (starts `rzp_test_`)
   - `RAZORPAY_TEST_KEY_SECRET`
2. Still in Test Mode: **Account & Settings > Webhooks > Add New Webhook**.
   - URL: `https://jukebobs.com/api/v1/razorpay/webhook`
   - Secret: make up a long random one and save it as the secret `RAZORPAY_TEST_WEBHOOK_SECRET`
   - Events: `payment.captured`, `payment.failed`, `order.paid`, `refund.processed`, `refund.failed`
3. Leave `RAZORPAY_MODE` unset, or set it to `test`.
4. Buy a pack in the app. Test card `4111 1111 1111 1111` (any future date, any CVV), or UPI
   ID `success@razorpay` (`failure@razorpay` shows a failed payment).

### 2. Going live

1. Finish Razorpay's account activation (KYC, bank account, and the website checks: Razorpay
   looks for terms, privacy, a refund and cancellation policy, and contact details on the site).
2. In **Live Mode**, generate API keys and save them as `RAZORPAY_LIVE_KEY_ID` (starts
   `rzp_live_`) and `RAZORPAY_LIVE_KEY_SECRET`.
3. In Live Mode add the same webhook (same URL and events) with a **new** secret, saved as
   `RAZORPAY_LIVE_WEBHOOK_SECRET`.
4. In the admin console, **Clear test coins before going live**.
5. Set `RAZORPAY_MODE` to `live`. The wallet stops showing the test note.

Payment capture should stay on **automatic** (Razorpay's default); the server captures an
authorised payment itself if it isn't.

## Endpoints

| | |
|---|---|
| `GET /api/v1/wallet/pay` | mode, whether payments are on, packs, coins that can go back, refunds on the way |
| `POST /api/v1/wallet/order` `{coins, method}` | a Razorpay order for one pack |
| `POST /api/v1/wallet/verify` | the checkout's reply: checks it and adds the coins |
| `POST /api/v1/wallet/refund` `{coins}` | send unused paid coins back to the account |
| `POST /api/v1/razorpay/webhook` | Razorpay's signed events |
| `GET /api/v1/admin/payments` | staff: totals by mode and status |
| `POST /api/v1/admin/payments/clear-test` | staff, test mode only: take every test coin out |

The API tests (`worker/test/api.test.mjs`) run all of this against a fake Razorpay.
