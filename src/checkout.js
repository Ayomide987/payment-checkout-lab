'use strict';
/*
 * Payment Checkout Lab — core engine.
 * LAB PROJECT with a fictional mock payment provider. No real keys, no real
 * money, no card data ever touches this code (hosted-checkout pattern).
 */
const crypto = require('node:crypto');

const CURRENCIES = { NGN: 2, USD: 2, EUR: 2, GBP: 2 }; // minor-unit exponent
const MIN_MINOR = 100;            // e.g. ₦1.00 / $1.00 floor for the lab
const MAX_MINOR = 100_000_000;    // sanity ceiling, minor units
const SESSION_TTL_MS = 30 * 60 * 1000;
const REPLAY_WINDOW_SEC = 300;    // 5 minutes

// Order state machine. Terminal states have no outgoing transitions.
const TRANSITIONS = {
  pending: ['paid', 'failed', 'expired'],
  paid: ['refunded'],
  failed: [],
  expired: [],
  refunded: [],
};

class CheckoutError extends Error {
  constructor(code, message, status = 400) {
    super(message); this.code = code; this.status = status;
  }
}

function id(prefix) { return `${prefix}_${crypto.randomBytes(12).toString('hex')}`; }
function nowIso(ms) { return new Date(ms).toISOString(); }

function validateCheckoutInput(input) {
  if (!input || typeof input !== 'object') throw new CheckoutError('invalid_input', 'Body must be a JSON object.');
  const { amountMinor, currency, customerEmail, description } = input;
  if (!Number.isInteger(amountMinor)) throw new CheckoutError('invalid_amount', 'amountMinor must be an integer in minor units (e.g. kobo/cents). Never send floats for money.');
  if (amountMinor < MIN_MINOR || amountMinor > MAX_MINOR) throw new CheckoutError('invalid_amount', `amountMinor must be between ${MIN_MINOR} and ${MAX_MINOR}.`);
  if (typeof currency !== 'string' || !(currency in CURRENCIES)) throw new CheckoutError('invalid_currency', `currency must be one of ${Object.keys(CURRENCIES).join(', ')}.`);
  if (typeof customerEmail !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) throw new CheckoutError('invalid_email', 'customerEmail must be a valid email address.');
  if (description !== undefined && (typeof description !== 'string' || description.length > 200)) throw new CheckoutError('invalid_description', 'description must be a string of at most 200 characters.');
  return { amountMinor, currency, customerEmail, description: description || '' };
}

class CheckoutLab {
  constructor({ webhookSecret, clock } = {}) {
    // Fictional lab secret. In production this comes from a secret manager,
    // never from source control.
    this.webhookSecret = webhookSecret || 'whsec_lab_fake_secret_not_real';
    this.clock = clock || (() => Date.now());
    this.orders = new Map();          // orderId -> order
    this.sessions = new Map();        // sessionId -> orderId
    this.idempotency = new Map();     // key -> { fingerprint, orderId }
    this.events = [];                 // accepted webhook events (audit log)
    this.seenEventIds = new Set();    // duplicate-webhook guard
  }

  /* ---------------- checkout creation (idempotent) ---------------- */
  createCheckout(input, idempotencyKey) {
    const clean = validateCheckoutInput(input);
    if (!idempotencyKey || typeof idempotencyKey !== 'string' || idempotencyKey.length < 8 || idempotencyKey.length > 128) {
      throw new CheckoutError('missing_idempotency_key', 'Provide an Idempotency-Key header (8-128 chars) so retries cannot create duplicate orders.');
    }
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify(clean)).digest('hex');
    const prior = this.idempotency.get(idempotencyKey);
    if (prior) {
      if (prior.fingerprint !== fingerprint) {
        throw new CheckoutError('idempotency_conflict', 'Idempotency-Key was already used with a different payload.', 409);
      }
      const order = this.orders.get(prior.orderId);
      return { order, session: this.sessionFor(order), replayed: true };
    }
    const t = this.clock();
    const order = {
      id: id('ord'), status: 'pending',
      amountMinor: clean.amountMinor, currency: clean.currency,
      customerEmail: clean.customerEmail, description: clean.description,
      sessionId: id('cs'), createdAt: nowIso(t), updatedAt: nowIso(t),
      expiresAt: nowIso(t + SESSION_TTL_MS),
      paidAt: null, refundedAt: null, history: [{ from: null, to: 'pending', at: nowIso(t), reason: 'checkout_created' }],
    };
    this.orders.set(order.id, order);
    this.sessions.set(order.sessionId, order.id);
    this.idempotency.set(idempotencyKey, { fingerprint, orderId: order.id });
    return { order, session: this.sessionFor(order), replayed: false };
  }

  sessionFor(order) {
    return {
      id: order.sessionId, orderId: order.id, status: order.status,
      amountMinor: order.amountMinor, currency: order.currency,
      // Hosted-checkout pattern: customer pays on the provider's page.
      checkoutUrl: `https://checkout.mockpay.example/pay/${order.sessionId}`,
      expiresAt: order.expiresAt,
    };
  }

  getOrder(orderId) {
    const order = this.orders.get(orderId);
    if (!order) throw new CheckoutError('not_found', 'Order not found.', 404);
    return order;
  }

  transition(order, to, reason) {
    const allowed = TRANSITIONS[order.status] || [];
    if (!allowed.includes(to)) {
      throw new CheckoutError('invalid_transition', `Order ${order.id} cannot move from ${order.status} to ${to}.`, 409);
    }
    const t = this.clock();
    order.history.push({ from: order.status, to, at: nowIso(t), reason });
    order.status = to; order.updatedAt = nowIso(t);
    if (to === 'paid') order.paidAt = nowIso(t);
    if (to === 'refunded') order.refundedAt = nowIso(t);
    return order;
  }

  expireStaleSessions() {
    const t = this.clock(); let expired = 0;
    for (const order of this.orders.values()) {
      if (order.status === 'pending' && Date.parse(order.expiresAt) <= t) {
        this.transition(order, 'expired', 'session_ttl_elapsed'); expired++;
      }
    }
    return expired;
  }

  /* ---------------- mock provider (fictional) ----------------
   * Simulates the provider completing/failing a hosted checkout and then
   * delivering a signed webhook, exactly like a real provider would.
   * The merchant side below never trusts the browser redirect — only the
   * signed webhook moves an order to paid. */
  mockProviderComplete(sessionId, outcome = 'paid') {
    const orderId = this.sessions.get(sessionId);
    if (!orderId) throw new CheckoutError('not_found', 'Checkout session not found.', 404);
    const order = this.orders.get(orderId);
    const type = outcome === 'paid' ? 'checkout.completed'
      : outcome === 'failed' ? 'payment.failed' : 'checkout.expired';
    const event = {
      id: id('evt'), type, created: Math.floor(this.clock() / 1000),
      data: { orderId: order.id, sessionId, amountMinor: order.amountMinor, currency: order.currency },
    };
    return this.deliverWebhook(event);
  }

  signPayload(rawBody, timestampSec) {
    const sig = crypto.createHmac('sha256', this.webhookSecret)
      .update(`${timestampSec}.${rawBody}`).digest('hex');
    return `t=${timestampSec},v1=${sig}`;
  }

  deliverWebhook(event) {
    const rawBody = JSON.stringify(event);
    const header = this.signPayload(rawBody, Math.floor(this.clock() / 1000));
    return this.receiveWebhook(rawBody, header);
  }

  /* ---------------- webhook receiver ---------------- */
  verifySignature(rawBody, header) {
    if (typeof header !== 'string') throw new CheckoutError('missing_signature', 'Missing webhook signature header.', 401);
    const parts = Object.fromEntries(header.split(',').map((p) => p.split('=').map((s) => s.trim())));
    const t = Number(parts.t); const v1 = parts.v1;
    if (!Number.isFinite(t) || !v1) throw new CheckoutError('bad_signature_header', 'Signature header must be t=<unix>,v1=<hex>.', 401);
    const ageSec = Math.abs(Math.floor(this.clock() / 1000) - t);
    if (ageSec > REPLAY_WINDOW_SEC) throw new CheckoutError('stale_webhook', 'Webhook timestamp outside the 5-minute replay window.', 401);
    const expected = crypto.createHmac('sha256', this.webhookSecret).update(`${t}.${rawBody}`).digest('hex');
    const a = Buffer.from(expected, 'hex'); const b = Buffer.from(v1, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new CheckoutError('bad_signature', 'Webhook signature verification failed.', 401);
    }
    return true;
  }

  receiveWebhook(rawBody, signatureHeader) {
    this.verifySignature(rawBody, signatureHeader);
    let event;
    try { event = JSON.parse(rawBody); } catch { throw new CheckoutError('bad_json', 'Webhook body is not valid JSON.'); }
    if (!event.id || !event.type || !event.data || !event.data.orderId) {
      throw new CheckoutError('bad_event', 'Webhook event needs id, type and data.orderId.');
    }
    // Duplicate delivery: providers retry; processing twice must be harmless.
    if (this.seenEventIds.has(event.id)) return { received: true, duplicate: true, eventId: event.id };
    const order = this.orders.get(event.data.orderId);
    if (!order) throw new CheckoutError('unknown_order', 'Webhook references an unknown order.', 404);

    // Amount/currency must match what we created — never trust the payload
    // to redefine what was owed (double-spend / tamper guard).
    if (event.data.amountMinor !== order.amountMinor || event.data.currency !== order.currency) {
      this.events.push({ ...event, receivedAt: nowIso(this.clock()), outcome: 'amount_mismatch' });
      this.seenEventIds.add(event.id);
      throw new CheckoutError('amount_mismatch', 'Webhook amount/currency does not match the order. Flagged for reconciliation.', 409);
    }

    const target = { 'checkout.completed': 'paid', 'payment.failed': 'failed', 'checkout.expired': 'expired', 'charge.refunded': 'refunded' }[event.type];
    if (!target) {
      this.events.push({ ...event, receivedAt: nowIso(this.clock()), outcome: 'ignored_unknown_type' });
      this.seenEventIds.add(event.id);
      return { received: true, ignored: true, eventId: event.id };
    }
    // Already in the target state (e.g. a second, distinct completed event):
    // acknowledge without re-transitioning — no double fulfilment.
    if (order.status === target) {
      this.events.push({ ...event, receivedAt: nowIso(this.clock()), outcome: 'already_applied' });
      this.seenEventIds.add(event.id);
      return { received: true, duplicate: true, eventId: event.id, orderStatus: order.status };
    }
    this.transition(order, target, `webhook:${event.type}`);
    this.events.push({ ...event, receivedAt: nowIso(this.clock()), outcome: 'applied' });
    this.seenEventIds.add(event.id);
    return { received: true, duplicate: false, eventId: event.id, orderStatus: order.status };
  }

  /* ---------------- refunds ---------------- */
  refund(orderId, reason = 'requested_by_customer') {
    const order = this.getOrder(orderId);
    if (order.status !== 'paid') {
      throw new CheckoutError('not_refundable', `Only paid orders can be refunded; this order is ${order.status}.`, 409);
    }
    // Provider processes the refund, then confirms by signed webhook.
    const event = {
      id: id('evt'), type: 'charge.refunded', created: Math.floor(this.clock() / 1000),
      data: { orderId: order.id, sessionId: order.sessionId, amountMinor: order.amountMinor, currency: order.currency, reason },
    };
    const result = this.deliverWebhook(event);
    return { order, webhook: result };
  }

  /* ---------------- reconciliation ----------------
   * Compares orders against accepted webhook events and flags every
   * mismatch a finance/ops review would need to chase. */
  reconcile() {
    const mismatches = [];
    const appliedByOrder = new Map();
    for (const e of this.events) {
      if (!appliedByOrder.has(e.data.orderId)) appliedByOrder.set(e.data.orderId, []);
      appliedByOrder.get(e.data.orderId).push(e);
      if (e.outcome === 'amount_mismatch') {
        mismatches.push({ kind: 'amount_mismatch', orderId: e.data.orderId, eventId: e.id, detail: `Webhook ${e.type} amount ${e.data.amountMinor} ${e.data.currency} != order amount.` });
      }
    }
    for (const order of this.orders.values()) {
      const evts = appliedByOrder.get(order.id) || [];
      const applied = evts.filter((e) => e.outcome === 'applied');
      if ((order.status === 'paid' || order.status === 'refunded') && !applied.some((e) => e.type === 'checkout.completed')) {
        mismatches.push({ kind: 'paid_without_webhook', orderId: order.id, detail: 'Order is paid/refunded but no applied checkout.completed webhook exists.' });
      }
      if (order.status === 'refunded' && !applied.some((e) => e.type === 'charge.refunded')) {
        mismatches.push({ kind: 'refunded_without_webhook', orderId: order.id, detail: 'Order is refunded but no applied charge.refunded webhook exists.' });
      }
      if (order.status === 'pending' && Date.parse(order.expiresAt) <= this.clock()) {
        mismatches.push({ kind: 'stale_pending', orderId: order.id, detail: 'Order still pending past session expiry; run expiry sweep.' });
      }
      const completions = evts.filter((e) => e.type === 'checkout.completed' && e.outcome !== 'amount_mismatch');
      if (completions.length > 1) {
        mismatches.push({ kind: 'duplicate_completion_events', orderId: order.id, detail: `${completions.length} checkout.completed events received; only the first was applied.` });
      }
    }
    const byStatus = {};
    let paidMinorByCurrency = {};
    for (const o of this.orders.values()) {
      byStatus[o.status] = (byStatus[o.status] || 0) + 1;
      if (o.status === 'paid') paidMinorByCurrency[o.currency] = (paidMinorByCurrency[o.currency] || 0) + o.amountMinor;
    }
    return {
      generatedAt: nowIso(this.clock()), synthetic: true,
      orders: this.orders.size, events: this.events.length,
      byStatus, paidMinorByCurrency, mismatches,
      clean: mismatches.length === 0,
    };
  }
}

module.exports = { CheckoutLab, CheckoutError, validateCheckoutInput, TRANSITIONS, CURRENCIES };
