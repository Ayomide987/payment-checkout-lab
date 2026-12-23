'use strict';
/* Payment Checkout Lab tests — synthetic data, fictional provider only. */
const assert = require('node:assert');
const { CheckoutLab, CheckoutError } = require('../src/checkout');

let passed = 0, failed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.log(`FAIL - ${name}: ${e.message}`); }
}
const valid = { amountMinor: 250000, currency: 'NGN', customerEmail: 'ada.synthetic@example.com', description: 'Synthetic' };
function freshLab(startMs = Date.parse('2026-12-23T12:00:00Z')) {
  let t = startMs;
  const lab = new CheckoutLab({ webhookSecret: 'whsec_lab_fake_secret_not_real', clock: () => t });
  return { lab, advance: (ms) => { t += ms; } };
}
function expectCode(fn, code) {
  try { fn(); } catch (e) { assert.strictEqual(e.code, code, `expected ${code}, got ${e.code}`); return; }
  assert.fail(`expected CheckoutError ${code}`);
}

/* validation */
check('valid checkout creates pending order + hosted session', () => {
  const { lab } = freshLab();
  const { order, session, replayed } = lab.createCheckout(valid, 'key-valid-0001');
  assert.strictEqual(order.status, 'pending'); assert.strictEqual(replayed, false);
  assert.ok(session.checkoutUrl.includes('mockpay.example'));
});
check('float amount rejected (money is integer minor units)', () => {
  const { lab } = freshLab();
  expectCode(() => lab.createCheckout({ ...valid, amountMinor: 25.5 }, 'key-float-0001'), 'invalid_amount');
});
check('amount below floor / above ceiling rejected', () => {
  const { lab } = freshLab();
  expectCode(() => lab.createCheckout({ ...valid, amountMinor: 1 }, 'key-low-00001'), 'invalid_amount');
  expectCode(() => lab.createCheckout({ ...valid, amountMinor: 999_999_999 }, 'key-high-0001'), 'invalid_amount');
});
check('unsupported currency rejected', () => {
  const { lab } = freshLab();
  expectCode(() => lab.createCheckout({ ...valid, currency: 'XYZ' }, 'key-cur-00001'), 'invalid_currency');
});
check('invalid email rejected', () => {
  const { lab } = freshLab();
  expectCode(() => lab.createCheckout({ ...valid, customerEmail: 'not-an-email' }, 'key-mail-0001'), 'invalid_email');
});
check('missing/short idempotency key rejected', () => {
  const { lab } = freshLab();
  expectCode(() => lab.createCheckout(valid, undefined), 'missing_idempotency_key');
  expectCode(() => lab.createCheckout(valid, 'short'), 'missing_idempotency_key');
});

/* idempotency */
check('same key + same payload replays original order, no duplicate', () => {
  const { lab } = freshLab();
  const a = lab.createCheckout(valid, 'key-replay-001');
  const b = lab.createCheckout(valid, 'key-replay-001');
  assert.strictEqual(b.replayed, true); assert.strictEqual(a.order.id, b.order.id);
  assert.strictEqual(lab.orders.size, 1);
});
check('same key + different payload is a 409 conflict', () => {
  const { lab } = freshLab();
  lab.createCheckout(valid, 'key-conflict-1');
  expectCode(() => lab.createCheckout({ ...valid, amountMinor: 300000 }, 'key-conflict-1'), 'idempotency_conflict');
});

/* state machine + webhooks */
check('signed checkout.completed webhook moves pending -> paid', () => {
  const { lab } = freshLab();
  const { order, session } = lab.createCheckout(valid, 'key-pay-000001');
  const r = lab.mockProviderComplete(session.id, 'paid');
  assert.strictEqual(r.orderStatus, 'paid'); assert.strictEqual(lab.getOrder(order.id).status, 'paid');
  assert.ok(lab.getOrder(order.id).paidAt);
});
check('payment.failed webhook moves pending -> failed (terminal)', () => {
  const { lab } = freshLab();
  const { order, session } = lab.createCheckout(valid, 'key-fail-00001');
  lab.mockProviderComplete(session.id, 'failed');
  assert.strictEqual(lab.getOrder(order.id).status, 'failed');
  expectCode(() => lab.transition(lab.getOrder(order.id), 'paid', 'x'), 'invalid_transition');
});
check('tampered webhook body fails signature verification', () => {
  const { lab } = freshLab();
  const { session } = lab.createCheckout(valid, 'key-tamper-001');
  const event = { id: 'evt_test_tamper', type: 'checkout.completed', data: { orderId: lab.sessions.get(session.id), amountMinor: 1, currency: 'NGN' } };
  const raw = JSON.stringify(event);
  const header = lab.signPayload(raw, Math.floor(lab.clock() / 1000));
  const tampered = raw.replace('"amountMinor":1', '"amountMinor":250000');
  expectCode(() => lab.receiveWebhook(tampered, header), 'bad_signature');
});
check('wrong-secret signature rejected', () => {
  const { lab } = freshLab();
  const other = new CheckoutLab({ webhookSecret: 'whsec_some_other_fake', clock: lab.clock });
  const raw = JSON.stringify({ id: 'evt_x', type: 'checkout.completed', data: { orderId: 'ord_x' } });
  expectCode(() => lab.receiveWebhook(raw, other.signPayload(raw, Math.floor(lab.clock() / 1000))), 'bad_signature');
});
check('stale webhook timestamp rejected (replay protection)', () => {
  const { lab } = freshLab();
  const raw = JSON.stringify({ id: 'evt_old', type: 'checkout.completed', data: { orderId: 'ord_x' } });
  const old = Math.floor(lab.clock() / 1000) - 3600;
  expectCode(() => lab.receiveWebhook(raw, lab.signPayload(raw, old)), 'stale_webhook');
});
check('duplicate webhook delivery is acknowledged, applied once', () => {
  const { lab } = freshLab();
  const { order } = lab.createCheckout(valid, 'key-dup-000001');
  const event = { id: 'evt_dup_1', type: 'checkout.completed', data: { orderId: order.id, amountMinor: valid.amountMinor, currency: 'NGN' } };
  const first = lab.deliverWebhook(event);
  const second = lab.deliverWebhook(event);
  assert.strictEqual(first.duplicate, false); assert.strictEqual(second.duplicate, true);
  assert.strictEqual(lab.getOrder(order.id).history.filter((h) => h.to === 'paid').length, 1);
});
check('second distinct completion event does not double-apply', () => {
  const { lab } = freshLab();
  const { order, session } = lab.createCheckout(valid, 'key-dbl-000001');
  lab.mockProviderComplete(session.id, 'paid');
  const again = lab.mockProviderComplete(session.id, 'paid');
  assert.strictEqual(again.duplicate, true);
  assert.strictEqual(lab.getOrder(order.id).status, 'paid');
});
check('webhook amount mismatch flagged, order not paid', () => {
  const { lab } = freshLab();
  const { order } = lab.createCheckout(valid, 'key-mismatch-1');
  const event = { id: 'evt_mm_1', type: 'checkout.completed', data: { orderId: order.id, amountMinor: 100, currency: 'NGN' } };
  expectCode(() => lab.deliverWebhook(event), 'amount_mismatch');
  assert.strictEqual(lab.getOrder(order.id).status, 'pending');
});
check('webhook for unknown order rejected', () => {
  const { lab } = freshLab();
  const event = { id: 'evt_unk_1', type: 'checkout.completed', data: { orderId: 'ord_nope', amountMinor: 100, currency: 'NGN' } };
  expectCode(() => lab.deliverWebhook(event), 'unknown_order');
});
check('unknown event type acknowledged and ignored', () => {
  const { lab } = freshLab();
  const { order } = lab.createCheckout(valid, 'key-ign-000001');
  const r = lab.deliverWebhook({ id: 'evt_ign_1', type: 'customer.created', data: { orderId: order.id, amountMinor: valid.amountMinor, currency: 'NGN' } });
  assert.strictEqual(r.ignored, true); assert.strictEqual(lab.getOrder(order.id).status, 'pending');
});

/* expiry */
check('stale pending session expires via sweep', () => {
  const { lab, advance } = freshLab();
  const { order } = lab.createCheckout(valid, 'key-exp-000001');
  advance(31 * 60 * 1000);
  assert.strictEqual(lab.expireStaleSessions(), 1);
  assert.strictEqual(lab.getOrder(order.id).status, 'expired');
});

/* refunds */
check('paid order refunds via signed webhook; refunded is terminal', () => {
  const { lab } = freshLab();
  const { order, session } = lab.createCheckout(valid, 'key-ref-000001');
  lab.mockProviderComplete(session.id, 'paid');
  lab.refund(order.id);
  assert.strictEqual(lab.getOrder(order.id).status, 'refunded');
  expectCode(() => lab.refund(order.id), 'not_refundable');
});
check('pending order cannot be refunded', () => {
  const { lab } = freshLab();
  const { order } = lab.createCheckout(valid, 'key-ref-000002');
  expectCode(() => lab.refund(order.id), 'not_refundable');
});

/* reconciliation */
check('clean flow reconciles with zero mismatches', () => {
  const { lab } = freshLab();
  const a = lab.createCheckout(valid, 'key-rec-000001');
  lab.mockProviderComplete(a.session.id, 'paid');
  const b = lab.createCheckout({ ...valid, amountMinor: 5000, currency: 'USD' }, 'key-rec-000002');
  lab.mockProviderComplete(b.session.id, 'paid'); lab.refund(b.order.id);
  const rec = lab.reconcile();
  assert.strictEqual(rec.clean, true, JSON.stringify(rec.mismatches));
  assert.strictEqual(rec.paidMinorByCurrency.NGN, 250000);
});
check('reconciliation flags amount mismatch + duplicate completions + stale pending', () => {
  const { lab, advance } = freshLab();
  const a = lab.createCheckout(valid, 'key-rec-000003');
  try { lab.deliverWebhook({ id: 'evt_mm_2', type: 'checkout.completed', data: { orderId: a.order.id, amountMinor: 100, currency: 'NGN' } }); } catch { /* flagged */ }
  lab.mockProviderComplete(a.session.id, 'paid');
  lab.mockProviderComplete(a.session.id, 'paid'); // duplicate completion
  lab.createCheckout(valid, 'key-rec-000004');    // will go stale
  advance(31 * 60 * 1000);
  const kinds = lab.reconcile().mismatches.map((m) => m.kind);
  assert.ok(kinds.includes('amount_mismatch'), kinds.join(','));
  assert.ok(kinds.includes('duplicate_completion_events'), kinds.join(','));
  assert.ok(kinds.includes('stale_pending'), kinds.join(','));
});
check('reconciliation flags paid-without-webhook (manual tamper simulation)', () => {
  const { lab } = freshLab();
  const { order } = lab.createCheckout(valid, 'key-rec-000005');
  lab.transition(order, 'paid', 'manual_override_simulation');
  const kinds = lab.reconcile().mismatches.map((m) => m.kind);
  assert.ok(kinds.includes('paid_without_webhook'), kinds.join(','));
});

console.log(`\n${passed} passed, ${failed} failed, ${passed + failed} total`);
process.exit(failed ? 1 : 0);
