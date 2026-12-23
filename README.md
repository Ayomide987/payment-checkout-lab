# Payment Checkout Lab

**Lab project** by **Ayomide Titus Alonge** (Ibadan, Nigeria) — part of a public portfolio of tested, explainable builds: https://ayomide987.github.io/

A complete merchant-side payment checkout flow against a **fictional mock provider ("MockPay")**: checkout sessions, an order state machine, HMAC-signed webhooks with replay protection, idempotency keys, refunds, and a reconciliation report. **Synthetic data only — no real keys, no real money, no card data.**

Zero dependencies. Node.js built-ins only.

## The problem

Taking payments is where small bugs become lost or duplicated money. The classic failure modes this lab is built to survive:

- A customer double-clicks / a client retries → **duplicate orders** (solved with idempotency keys).
- The browser redirect says "paid" but the payment actually failed → **fulfilling unpaid orders** (solved: only a signed webhook moves an order to `paid`).
- A webhook is delivered twice, or an attacker replays an old one → **double fulfilment** (solved: event-ID dedupe + timestamp replay window).
- A webhook arrives with a tampered amount → **underpayment accepted** (solved: amount/currency must match the order we created).
- Finance asks "do orders and provider events agree?" → **reconciliation report** flags every mismatch.

## Architecture

```
Customer ──► POST /api/checkout (Idempotency-Key) ──► order: pending
                        │ returns hosted checkoutUrl
Customer pays on provider page (mock: POST /api/mock/complete)
                        │
Provider ──► POST /api/webhooks/mockpay  (Mockpay-Signature: t=…,v1=HMAC)
                        │ verify signature → dedupe → amount check → transition
                        ▼
              order: paid / failed / expired ──► refund ──► refunded
GET /api/reconciliation ──► orders vs webhook events, mismatches flagged
```

- `src/checkout.js` — the engine: validation, state machine, idempotency store, signature verification, webhook processing, refunds, reconciliation. Pure and testable; clock is injectable.
- `src/server.js` — dashboard + JSON API (Node `http`), seeded with two synthetic orders.
- `test/run-tests.js` — 24 automated checks.

### Order state machine

`pending → paid | failed | expired`, `paid → refunded`. `failed`, `expired` and `refunded` are terminal. Every transition is recorded in the order's `history` with a reason (e.g. `webhook:checkout.completed`).

## Security decisions

- **Hosted-checkout pattern:** card data would be entered on the provider's page, never on ours. That keeps this codebase **out of PCI DSS scope** — we never see, transmit or store a card number. (In production: use a PCI-compliant provider's hosted checkout/elements, keep SAQ-A posture, and still protect accounts, webhooks and admin access.)
- **Money is integer minor units** (kobo/cents). Floats are rejected at the boundary.
- **Webhook signatures:** HMAC-SHA256 over `timestamp.rawBody`, constant-time comparison, 5-minute replay window, verified against the **raw** request bytes.
- **Idempotency:** same key + same payload replays the original order; same key + different payload is a `409` conflict.
- **Never trust the payload to redefine what was owed:** webhook amount/currency must equal the order's, or it is flagged for reconciliation and the order is not paid.
- **Duplicate-safe:** repeated event IDs and second completion events are acknowledged without re-applying — no double fulfilment.
- The webhook secret in this repo is a labelled fake (`whsec_lab_fake_secret_not_real`). In production it comes from a secret manager via `WEBHOOK_SECRET`, never from source control.

## Run it

```bash
npm test     # 24 checks
npm start    # dashboard + API on http://127.0.0.1:4182
```

```bash
# Create a checkout (synthetic)
curl -X POST localhost:4182/api/checkout \
  -H 'Idempotency-Key: demo-key-12345678' -H 'Content-Type: application/json' \
  -d '{"amountMinor":250000,"currency":"NGN","customerEmail":"you@example.com"}'

# Simulate the provider completing payment (fires a signed webhook)
curl -X POST localhost:4182/api/mock/complete \
  -H 'Content-Type: application/json' \
  -d '{"sessionId":"cs_...","outcome":"paid"}'

curl localhost:4182/api/reconciliation
curl -X POST localhost:4182/api/orders/<orderId>/refund -d '{}'
```

API: `GET /` dashboard · `GET /api/health` · `GET /api/orders` · `GET /api/orders/:id` · `POST /api/checkout` · `POST /api/mock/complete` · `POST /api/webhooks/mockpay` · `POST /api/orders/:id/refund` · `POST /api/expire-stale` · `GET /api/reconciliation`.

## Tests — actually run

`npm test` → **24 passed, 0 failed.** Coverage: input validation (floats, bounds, currency, email, idempotency key), idempotent replay and payload-conflict, state transitions incl. terminal states, signature accept / tampered body / wrong secret / stale timestamp, duplicate and double-completion webhooks, amount mismatch, unknown order/event type, session expiry sweep, refund rules, and reconciliation (clean flow = zero mismatches; mismatch, duplicate-completion, stale-pending and paid-without-webhook all flagged).

Smoke-verified locally: health, checkout creation, reconciliation and dashboard all responded correctly, then the server was stopped.

## Limitations (stated plainly)

- **Mock provider.** MockPay is fictional; no real payment network, bank, or settlement exists behind it. The merchant-side patterns (idempotency, signed webhooks, reconciliation) are the real subject.
- In-memory stores: orders, idempotency keys and events vanish on restart. Production needs a database with unique constraints on idempotency key and event ID.
- Full-amount refunds only; no partial refunds, disputes/chargebacks, 3-D Secure, taxes, or multi-currency conversion.
- Single-instance assumptions: no distributed locking; webhook processing is synchronous.
- Reconciliation compares internal orders vs received events only — a real deployment also reconciles against provider settlement reports/payouts.

## Production next steps

Swap MockPay for a real provider (e.g. Squad/Paystack/Stripe hosted checkout) behind the same interfaces; persist orders/events in Postgres with unique indexes; queue webhook processing with retries and a dead-letter view; add partial refunds and dispute webhooks; daily settlement reconciliation job; alerting on mismatch kinds; secret rotation; rate limiting and auth on merchant APIs.

## Interview talking points

- Why the redirect must never mark an order paid, and what the webhook guarantees instead.
- Idempotency keys vs database unique constraints — and why you want both.
- Replay windows, raw-body signature verification, and constant-time comparison.
- Integer minor units and where floats sneak back in (display formatting only).
- Reconciliation as a product feature: which mismatches matter, and what ops does with each.
