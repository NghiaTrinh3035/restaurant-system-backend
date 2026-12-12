import {
  acquirePaymentLock,
  formatVietnamDateTime,
  generateTransactionCode,
  hmacSha256Base64,
  hmacSha256Hex,
  normalizeClientIp,
  releasePaymentLock,
  sanitizePayloadForStorage,
  timingSafeEqualHex,
  timingSafeEqualString,
} from './payment-crypto.helper';

describe('PaymentCryptoHelper (Security, HMAC & Distributed Redis Lock)', () => {
  it('signs and verifies HMAC-SHA256 hex & base64 payloads safely', () => {
    const hex = hmacSha256Hex('secret-key', 'amount=50000&orderId=PAY123');
    expect(hex).toHaveLength(64);
    expect(timingSafeEqualHex(hex.toUpperCase(), hex)).toBe(true);
    expect(timingSafeEqualHex(hex, '0'.repeat(64))).toBe(false);
    expect(timingSafeEqualHex(hex, 'short')).toBe(false);

    const b64 = hmacSha256Base64('secret-key', 'payload');
    expect(timingSafeEqualString(b64, b64)).toBe(true);
    expect(timingSafeEqualString(b64, '')).toBe(false);
  });

  it('acquires and releases Redis payment lock only when lockValue matches', async () => {
    const mockRedis = {
      set: jest.fn().mockResolvedValueOnce('OK'),
      eval: jest.fn().mockResolvedValueOnce(1),
    };

    const lockVal = await acquirePaymentLock(mockRedis as never, 'pay:lock:tx-1');
    expect(lockVal).toBeTruthy();
    expect(mockRedis.set).toHaveBeenCalledWith('pay:lock:tx-1', lockVal, 'PX', 15000, 'NX');

    await releasePaymentLock(mockRedis as never, 'pay:lock:tx-1', lockVal!);
    expect(mockRedis.eval).toHaveBeenCalledWith(
      expect.stringContaining("redis.call('del', KEYS[1])"),
      1,
      'pay:lock:tx-1',
      lockVal,
    );
  });

  it('returns null when payment lock remains contested after 3 retries', async () => {
    jest.spyOn(global, 'setTimeout').mockImplementation(((cb: () => void) => {
      cb();
      return 0 as unknown as NodeJS.Timeout;
    }) as typeof setTimeout);

    const mockRedis = {
      set: jest.fn().mockResolvedValue(null),
    };

    const lockVal = await acquirePaymentLock(mockRedis as never, 'pay:lock:busy');
    expect(lockVal).toBeNull();
    expect(mockRedis.set).toHaveBeenCalledTimes(3);
    jest.restoreAllMocks();
  });

  it('normalizes IPv6/forwarded IPs, formats VN timestamp and sanitizes IPN payloads', () => {
    expect(normalizeClientIp(undefined)).toBe('127.0.0.1');
    expect(normalizeClientIp('::ffff:14.231.10.2, 10.0.0.1')).toBe('14.231.10.2');
    expect(formatVietnamDateTime(new Date('2026-12-12T00:05:09.000Z'))).toBe('20261212070509');
    expect(generateTransactionCode('MOMO')).toMatch(/^MOMO\d{14}[0-9A-F]{6}$/);

    const sanitized = sanitizePayloadForStorage({
      resultCode: 0,
      message: 'Success',
      ok: true,
      nested: { raw: 1 },
      ignored: undefined,
    });
    expect(sanitized.resultCode).toBe(0);
    expect(sanitized.ignored).toBeUndefined();
    expect(typeof sanitized.nested).toBe('string');
  });
});
