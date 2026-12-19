import { BadGatewayException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { hmacSha256Hex } from '../helpers/payment-crypto.helper';
import { MomoGatewayService } from './momo-gateway.service';

const configMap: Record<string, string> = {
  'payment.momo.partnerCode': 'MOMO_PARTNER',
  'payment.momo.accessKey': 'ACCESS_KEY',
  'payment.momo.secretKey': 'SECRET_KEY',
  'payment.momo.endpoint': 'https://test-payment.momo.vn/v2/gateway/api/create',
  'payment.callbackBaseUrl': 'https://api.foodhub.vn/',
  'app.appPublicUrl': 'https://foodhub.vn/',
};

function makeConfigService(): ConfigService {
  return {
    getOrThrow: jest.fn((key: string) => configMap[key]),
  } as unknown as ConfigService;
}

describe('MomoGatewayService', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('creates payment URL with valid HMAC signature', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ resultCode: 0, message: 'OK', payUrl: 'https://momo.test/pay' }),
    });
    global.fetch = fetchMock;

    const service = new MomoGatewayService(makeConfigService());
    const url = await service.createPayment({
      transactionCode: 'MM001',
      amount: 150000,
      orderInfo: 'Dat coc',
    });

    expect(url).toBe('https://momo.test/pay');
    const [, init] = fetchMock.mock.calls[0] as [string, { body: string }];
    const parsed = JSON.parse(init.body) as { signature: string; ipnUrl: string };
    expect(parsed.ipnUrl).toBe('https://api.foodhub.vn/api/payments/momo/ipn');
    expect(parsed.signature).toMatch(/^[a-f0-9]{64}$/);
  });

  it('throws BadGatewayException on HTTP error, non-zero resultCode, and propagates timeout', async () => {
    const service = new MomoGatewayService(makeConfigService());

    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: false,
      status: 502,
      text: () => Promise.resolve('Bad Gateway'),
    });
    await expect(
      service.createPayment({ transactionCode: 'MM002', amount: 10000, orderInfo: 'Test' }),
    ).rejects.toThrow(BadGatewayException);

    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ resultCode: 1001, message: 'Insufficient' }),
    });
    await expect(
      service.createPayment({ transactionCode: 'MM003', amount: 10000, orderInfo: 'Test' }),
    ).rejects.toThrow(BadGatewayException);

    const timeoutErr = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    global.fetch = jest.fn().mockRejectedValueOnce(timeoutErr);
    await expect(
      service.createPayment({ transactionCode: 'MM004', amount: 10000, orderInfo: 'Test' }),
    ).rejects.toThrow('aborted');
  });

  it('verifies valid and tampered MoMo callback signatures', () => {
    const service = new MomoGatewayService(makeConfigService());
    const rawSignature =
      'accessKey=ACCESS_KEY&amount=150000&extraData=&message=Successful.&orderId=MM001' +
      '&orderInfo=Dat coc&orderType=momo_wallet&partnerCode=MOMO_PARTNER&payType=qr' +
      '&requestId=MM001&responseTime=1700000000&resultCode=0&transId=999';
    const validSig = hmacSha256Hex('SECRET_KEY', rawSignature);

    const valid = service.verifyCallback({
      partnerCode: 'MOMO_PARTNER',
      orderId: 'MM001',
      requestId: 'MM001',
      amount: 150000,
      orderInfo: 'Dat coc',
      orderType: 'momo_wallet',
      transId: 999,
      resultCode: 0,
      message: 'Successful.',
      payType: 'qr',
      responseTime: 1700000000,
      extraData: '',
      signature: validSig,
    });
    expect(valid.isValidSignature).toBe(true);
    expect(valid.isSuccess).toBe(true);

    const invalid = service.verifyCallback({
      partnerCode: 'MOMO_PARTNER',
      orderId: 'MM001',
      amount: 150000,
      signature: 'deadbeef',
    });
    expect(invalid.isValidSignature).toBe(false);
    expect(invalid.isSuccess).toBe(false);

    const missingPartner = service.verifyCallback({
      partnerCode: 'WRONG',
      orderId: 'MM001',
      amount: 150000,
      signature: validSig,
    });
    expect(missingPartner.isValidSignature).toBe(false);
  });
});
