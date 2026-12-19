import http from 'k6/http';
import { check, sleep } from 'k6';
import { Rate } from 'k6/metrics';

const BASE_URL = (__ENV.BASE_URL || 'http://127.0.0.1:3001').replace(/\/+$/, '');
const SEED_PATH = __ENV.LOAD_SEED_PATH || './load-seed.json';

function assertLocalBaseUrl(url) {
  const match = /^https?:\/\/([^/:?#]+)/.exec(url);
  if (!match || (match[1] !== 'localhost' && match[1] !== '127.0.0.1')) {
    throw new Error(
      `Refusing to run k6 read test against non-local BASE_URL "${url}". Only localhost or 127.0.0.1 is allowed.`,
    );
  }
}

assertLocalBaseUrl(BASE_URL);

const seed = JSON.parse(open(SEED_PATH));
const serverErrorRate = new Rate('server_error_rate');

export const options = {
  stages: [
    { duration: '20s', target: 50 },
    { duration: '30s', target: 50 },
    { duration: '20s', target: 100 },
    { duration: '30s', target: 100 },
    { duration: '20s', target: 0 },
  ],
  thresholds: {
    http_req_duration: ['avg<=500', 'p(95)<=1000'],
    server_error_rate: ['rate<0.01'],
  },
};

function vuHeaders() {
  const vu = __VU;
  return {
    'X-Forwarded-For': `10.10.${Math.floor(vu / 250)}.${(vu % 250) + 1}`,
  };
}

export default function () {
  const headers = vuHeaders();
  const date = seed.dates[__VU % seed.dates.length];
  const time = seed.times[__ITER % seed.times.length];

  const responses = http.batch([
    ['GET', `${BASE_URL}/api/restaurants/branches?page=1&limit=10`, null, { headers }],
    ['GET', `${BASE_URL}/api/menu-categories?page=1&limit=20`, null, { headers }],
    ['GET', `${BASE_URL}/api/menu-items?page=1&limit=20`, null, { headers }],
    [
      'GET',
      `${BASE_URL}/api/reservations/available-slots?branchId=${seed.branchId}&date=${date}&guestCount=2`,
      null,
      { headers },
    ],
    [
      'GET',
      `${BASE_URL}/api/tables/search-available?branchId=${seed.branchId}&partySize=4&date=${date}&time=${time}`,
      null,
      { headers },
    ],
  ]);

  for (const res of responses) {
    serverErrorRate.add(res.status >= 500);
    check(res, {
      'status is 200': (r) => r.status === 200,
    });
  }

  // Pace requests to stay below global 100 req/min and 10 req/s limits per client IP.
  sleep(4);
}

export function handleSummary(data) {
  return {
    'test/load/results/read-summary.json': JSON.stringify(data, null, 2),
  };
}
