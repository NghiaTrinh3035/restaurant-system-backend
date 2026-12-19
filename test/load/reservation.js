import http from 'k6/http';
import { check, sleep } from 'k6';
import { Rate } from 'k6/metrics';

const BASE_URL = (__ENV.BASE_URL || 'http://127.0.0.1:3001').replace(/\/+$/, '');
const SEED_PATH = __ENV.LOAD_SEED_PATH || './load-seed.json';

function assertLocalBaseUrl(url) {
  const match = /^https?:\/\/([^/:?#]+)/.exec(url);
  if (!match || (match[1] !== 'localhost' && match[1] !== '127.0.0.1')) {
    throw new Error(
      `Refusing to run k6 reservation test against non-local BASE_URL "${url}". Only localhost or 127.0.0.1 is allowed.`,
    );
  }
}

assertLocalBaseUrl(BASE_URL);

const seed = JSON.parse(open(SEED_PATH));
const serverErrorRate = new Rate('server_error_rate');
const conflictRate = new Rate('conflict_rate');

export const options = {
  stages: [
    { duration: '15s', target: 50 },
    { duration: '45s', target: 50 },
    { duration: '15s', target: 0 },
  ],
  thresholds: {
    http_req_duration: ['p(95)<=2000'],
    server_error_rate: ['rate<0.01'],
  },
};

export default function () {
  const vu = __VU;
  const iter = __ITER;
  const date = seed.dates[vu % seed.dates.length];
  const time = seed.times[iter % seed.times.length];
  const phone = `09${String(vu).padStart(3, '0')}${String(iter).padStart(5, '0')}`;

  const payload = JSON.stringify({
    branchId: seed.branchId,
    customerName: `Load Guest ${vu}-${iter}`,
    customerPhone: phone,
    guestCount: 4,
    reservationDate: date,
    reservationTime: time,
  });

  const res = http.post(`${BASE_URL}/api/reservations`, payload, {
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': `10.20.${Math.floor(vu / 250)}.${(vu % 250) + 1}`,
    },
  });

  serverErrorRate.add(res.status >= 500);
  conflictRate.add(res.status === 409);

  check(res, {
    'created or serializable conflict': (r) => r.status === 201 || r.status === 409,
  });

  // Stay strictly below POST /api/reservations throttle limit of 10 req/min per IP.
  sleep(7);
}

export function handleSummary(data) {
  return {
    'test/load/results/reservation-summary.json': JSON.stringify(data, null, 2),
  };
}
