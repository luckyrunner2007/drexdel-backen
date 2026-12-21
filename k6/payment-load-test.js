/**
 * PROJECT DREXDEL - PAYMENT LOAD TEST
 * FILE: k6/load-test.js (payment scenario)
 *
 * Load-tests the payment pipeline (the high-value, revenue-critical surface)
 * under realistic concurrent traffic — the Step-9 staging rehearsal gate:
 * "load test realistic traffic, exercise payment/refund/support flows".
 *
 * Run:
 *   npm run loadtest:payment
 *   # or with overrides:
 *   BASE_URL=http://staging.drexdel.app AUTH_TOKEN=<jwt> TELECOM_WEBHOOK_SECRET=<secret> \
 *     k6 run k6/payment-load-test.js --vus 500 --duration 2m
 *
 * Required env for staging:
 *   - BASE_URL            (default http://localhost:5050)
 *   - AUTH_TOKEN          JWT for the authenticated checkout path
 *   - TELECOM_WEBHOOK_SECRET  HMAC secret (so the telecom-webhook path is exercised,
 *                             not short-circuited on signature failure)
 *
 * NOTE: k6 must be installed (`brew install k6` / `choco install k6` / see
 * https://k6.io/docs/getting-started/installation). This script is ES-module
 * k6 syntax and is NOT executable with plain node.
 */
import http from 'k6/http';
import crypto from 'k6/crypto';
import { check, sleep, group } from 'k6';
import { Counter } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:5050';
const AUTH_TOKEN = __ENV.AUTH_TOKEN || '';
const TELECOM_SECRET = __ENV.TELECOM_WEBHOOK_SECRET || '';
const checkoutAttempts = new Counter('checkout_attempts');
const webhookAttempts = new Counter('webhook_attempts');

export const options = {
  scenarios: {
    payment_pipeline: {
      executor: 'ramping-vus',
      startVUs: 10,
      stages: [
        { duration: '30s', target: 100 }, // warm-up
        { duration: '2m', target: 500 }, // peak
        { duration: '30s', target: 500 }, // sustain
        { duration: '30s', target: 0 }, // ramp-down
      ],
      gracefulRampDown: '15s',
      exec: 'default',
    },
  },
  thresholds: {
    http_req_duration: ['p(95) < 1500', 'p(99) < 3000'],
    http_req_failed: ['rate < 0.05'],
    checkout_attempts: ['count > 0'],
    webhook_attempts: ['count > 0'],
  },
};

function authHeaders(extra = {}) {
  const headers = { 'Content-Type': 'application/json', ...extra };
  if (AUTH_TOKEN) {
    headers.Authorization = `Bearer ${AUTH_TOKEN}`;
  }
  return { headers };
}

export default function () {
  // ─── 1. Authenticated checkout init (PaymentIntent / provider queueing) ───
  if (AUTH_TOKEN) {
    group('checkout', () => {
      checkoutAttempts.add(1);
      const payload = JSON.stringify({
        eventId: 'evt_0195',
        tierId: 'tir_0195',
        amount: 12500,
        currency: 'RWF',
        paymentMethod: 'MTN_MOMO',
        quantity: 1,
        customerPhone: '+250788000000',
        customerEmail: 'loadtest@drexdel.app',
        idempotencyKey: `loadtest-${__VU}-${__ITER}-${Date.now()}`,
      });

      const res = http.post(`${BASE_URL}/v1/payments/checkout`, payload, authHeaders());
      check(res, {
        'checkout accepts request': (r) => r.status === 201 || r.status === 202 || r.status === 409,
        'checkout not 5xx': (r) => r.status < 500,
      });
    });
  }

  // ─── 2. Telecom provider webhook callback (unauthenticated, HMAC-signed) ───
  group('telecom_webhook', () => {
    webhookAttempts.add(1);
    const body = JSON.stringify({
      externalId: `tx_${Date.now()}_${__VU}`,
      status: 'SUCCESSFUL',
      transactionId: `prov_${__VU}_${__ITER}`,
    });

    const headers = { 'Content-Type': 'application/json' };
    if (TELECOM_SECRET) {
      const digest = String(crypto.hmac('sha256', TELECOM_SECRET, body, 'hex'));
      headers['X-Webhook-Signature'] = `sha256=${digest}`;
    }

    const res = http.post(`${BASE_URL}/v1/payments/telecom-webhook`, body, { headers });
    check(res, {
      'webhook acknowledged with 200': (r) => r.status === 200,
    });
  });

  sleep(0.1);
}
