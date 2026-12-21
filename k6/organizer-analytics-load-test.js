/**
 * PROJECT DREXDEL - ORGANIZER ANALYTICS LOAD TEST
 * FILE: k6/organizer-analytics-load-test.js
 *
 * Load-tests GET /v1/organizer/analytics — the Organiser Hub dashboard reads
 * several cross-event aggregates (payments net of refunds per currency,
 * engagement GROUP BYs, staff codes) per request. After the 60 s Redis cache
 * only one in every ~60 seconds of traffic hits Postgres, so this script
 * measures BOTH the cold (cache-miss → DB) and warm (cache-hit) paths.
 *
 * Run:
 *   npm run loadtest:analytics
 *   # or with overrides:
 *   BASE_URL=http://staging.drexdel.app AUTH_TOKEN=<organiser-jwt> \
 *     k6 run k6/organizer-analytics-load-test.js --vus 200 --duration 2m
 *
 * Required env:
 *   - BASE_URL    (default http://localhost:5050)
 *   - AUTH_TOKEN  JWT for an ORGANISER (or ADMIN) account with a realistic
 *                 event catalog (ideally 100+ events / 10k+ posts) so the
 *                 cold path reflects production-scale aggregation.
 *
 * NOTE: k6 must be installed (https://k6.io/docs/getting-started/installation).
 * This script is ES-module k6 syntax and is NOT executable with plain node.
 */
import http from 'k6/http';
import { check, sleep, group } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:5050';
const AUTH_TOKEN = __ENV.AUTH_TOKEN || '';

export const options = {
  scenarios: {
    organizer_dashboard: {
      executor: 'ramping-vus',
      startVUs: 10,
      stages: [
        { duration: '30s', target: 100 }, // warm-up (populates the Redis cache)
        { duration: '2m', target: 200 }, // steady dashboard traffic
        { duration: '30s', target: 200 }, // sustain
        { duration: '30s', target: 0 }, // ramp-down
      ],
      gracefulRampDown: '15s',
      exec: 'default',
    },
  },
  thresholds: {
    // Warm (cache-hit) responses must be fast; cold aggregates get a looser
    // ceiling but must stay well under the mobile client's timeout.
    http_req_duration: ['p(95) < 500', 'p(99) < 2000'],
    http_req_failed: ['rate < 0.01'],
  },
};

function authHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  if (AUTH_TOKEN) {
    headers.Authorization = `Bearer ${AUTH_TOKEN}`;
  }
  return { headers };
}

export default function () {
  group('analytics', () => {
    const res = http.get(`${BASE_URL}/v1/organizer/analytics`, authHeaders());
    check(res, {
      'status 200': (r) => r.status === 200,
      'has revenue buckets': (r) => {
        try {
          const body = r.json();
          return body && typeof body.totalTicketsSoldAllTime === 'number' && typeof body.revenueByCurrency === 'object';
        } catch {
          return false;
        }
      },
    });
  });
  // Organisers poll the dashboard on pull-to-refresh — ~2s between loads.
  sleep(2);
}
