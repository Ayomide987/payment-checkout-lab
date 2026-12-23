'use strict';
/* Payment Checkout Lab — dashboard + API. Fictional mock provider, synthetic
 * data, no real keys or money. Node built-ins only. */
const http = require('node:http');
const { CheckoutLab, CheckoutError } = require('./checkout');

const lab = new CheckoutLab({ webhookSecret: process.env.WEBHOOK_SECRET || undefined });
const PORT = Number(process.env.PORT || 4182);

// Seed two synthetic orders so the dashboard is not empty on first load.
(function seed() {
  const a = lab.createCheckout({ amountMinor: 250000, currency: 'NGN', customerEmail: 'ada.synthetic@example.com', description: 'Synthetic demo order A' }, 'seed-key-demo-a-0001');
  lab.mockProviderComplete(a.session.id, 'paid');
  lab.createCheckout({ amountMinor: 4999, currency: 'USD', customerEmail: 'bola.synthetic@example.com', description: 'Synthetic demo order B (pending)' }, 'seed-key-demo-b-0002');
})();

function send(res, status, body, type = 'application/json') {
  const payload = type === 'application/json' ? JSON.stringify(body, null, 2) : body;
  res.writeHead(status, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' });
  res.end(payload);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 64 * 1024) reject(new CheckoutError('too_large', 'Body too large.', 413)); else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (o) => `${o.currency} ${(o.amountMinor / 100).toLocaleString('en-NG', { minimumFractionDigits: 2 })}`;

function dashboard() {
  const orders = [...lab.orders.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const rec = lab.reconcile();
  const rows = orders.map((o) => `<tr><td><code>${esc(o.id)}</code></td><td>${esc(money(o))}</td><td>${esc(o.customerEmail)}</td><td><span class="pill ${esc(o.status)}">${esc(o.status)}</span></td><td>${esc(o.createdAt)}</td></tr>`).join('');
  const mismatches = rec.mismatches.length
    ? rec.mismatches.map((m) => `<li><strong>${esc(m.kind)}</strong> — ${esc(m.detail)}</li>`).join('')
    : '<li>None. Orders and webhook events reconcile cleanly.</li>';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Payment Checkout Lab — Ayomide Titus Alonge</title><style>
body{font-family:system-ui,sans-serif;margin:2rem auto;max-width:960px;padding:0 1rem;color:#0f172a}
.banner{background:#fef3c7;border:1px solid #d97706;padding:.75rem 1rem;border-radius:.5rem}
table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid #e2e8f0;padding:.5rem;text-align:left}
.pill{padding:.1rem .5rem;border-radius:999px;background:#e2e8f0}.paid{background:#bbf7d0}.pending{background:#fde68a}
.failed,.expired{background:#fecaca}.refunded{background:#ddd6fe}code{font-size:.85em}</style></head><body>
<h1>Payment Checkout Lab</h1>
<p class="banner"><strong>Lab project.</strong> Fictional mock provider (“MockPay”), synthetic data, no real keys, no real money, no card data. Built by Ayomide Titus Alonge, Ibadan, Nigeria.</p>
<p>Orders: <strong>${rec.orders}</strong> · Webhook events: <strong>${rec.events}</strong> · Reconciliation: <strong>${rec.clean ? 'clean' : rec.mismatches.length + ' mismatch(es)'}</strong></p>
<h2>Orders</h2><table><thead><tr><th>Order</th><th>Amount</th><th>Customer</th><th>Status</th><th>Created</th></tr></thead><tbody>${rows}</tbody></table>
<h2>Reconciliation mismatches</h2><ul>${mismatches}</ul>
<h2>Try the API</h2>
<pre>curl -X POST localhost:${PORT}/api/checkout -H 'Idempotency-Key: demo-key-12345678' \\
  -H 'Content-Type: application/json' \\
  -d '{"amountMinor":250000,"currency":"NGN","customerEmail":"you@example.com"}'
curl -X POST localhost:${PORT}/api/mock/complete -d '{"sessionId":"cs_...","outcome":"paid"}'
curl localhost:${PORT}/api/reconciliation</pre>
</body></html>`;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, dashboard(), 'text/html; charset=utf-8');
    if (req.method === 'GET' && url.pathname === '/api/health') return send(res, 200, { ok: true, lab: true, mockProvider: true, synthetic: true });
    if (req.method === 'GET' && url.pathname === '/api/orders') return send(res, 200, { orders: [...lab.orders.values()] });
    if (req.method === 'GET' && url.pathname === '/api/reconciliation') return send(res, 200, lab.reconcile());
    if (req.method === 'GET' && url.pathname.startsWith('/api/orders/')) return send(res, 200, { order: lab.getOrder(decodeURIComponent(url.pathname.slice(12))) });

    if (req.method === 'POST' && url.pathname === '/api/checkout') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const { order, session, replayed } = lab.createCheckout(body, req.headers['idempotency-key']);
      return send(res, replayed ? 200 : 201, { order, session, replayed });
    }
    if (req.method === 'POST' && url.pathname === '/api/mock/complete') {
      const body = JSON.parse((await readBody(req)) || '{}');
      return send(res, 200, lab.mockProviderComplete(body.sessionId, body.outcome || 'paid'));
    }
    if (req.method === 'POST' && url.pathname === '/api/webhooks/mockpay') {
      const raw = await readBody(req); // raw body: signature is over exact bytes
      return send(res, 200, lab.receiveWebhook(raw, req.headers['mockpay-signature']));
    }
    if (req.method === 'POST' && /^\/api\/orders\/[^/]+\/refund$/.test(url.pathname)) {
      const orderId = decodeURIComponent(url.pathname.split('/')[3]);
      const body = JSON.parse((await readBody(req)) || '{}');
      const { order } = lab.refund(orderId, body.reason);
      return send(res, 200, { order });
    }
    if (req.method === 'POST' && url.pathname === '/api/expire-stale') return send(res, 200, { expired: lab.expireStaleSessions() });
    return send(res, 404, { error: 'not_found', message: 'Route not found.' });
  } catch (err) {
    if (err instanceof CheckoutError) return send(res, err.status, { error: err.code, message: err.message });
    if (err instanceof SyntaxError) return send(res, 400, { error: 'bad_json', message: 'Request body is not valid JSON.' });
    return send(res, 500, { error: 'internal', message: 'Internal error.' });
  }
});

if (require.main === module) {
  server.listen(PORT, '127.0.0.1', () => console.log(`Payment Checkout Lab (mock provider, synthetic) at http://127.0.0.1:${PORT}`));
}
module.exports = { server, lab };
