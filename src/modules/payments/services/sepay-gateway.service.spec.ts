import { BadGatewayException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SepayGatewayService } from './sepay-gateway.service';

const configMap: Record<string, string> = {
  'payment.sepay.merchantId': 'MERCHANT_01',
  'payment.sepay.secretKey': 'SEPAY_SECRET',
  'payment.sepay.checkoutUrl': 'https://pay.sepay.vn/v1/checkout/init',
  'payment.sepay.apiUrl': 'https://api.sepay.vn/',
  'app.appPublicUrl': 'https://foodhub.vn/',
};

function makeConfigService(): ConfigService {
  return {
    getOrThrow: jest.fn((key: string) => configMap[key]),
  } as unknown as ConfigService;
}

describe('SepayGatewayService', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('returns redirect Location header or JSON pay_url from SePay checkout', async () => {
    const service = new SepayGatewayService(makeConfigService());

    global.fetch = jest.fn().mockResolvedValueOnce({
      status: 302,
      ok: false,
      headers: new Headers({ location: 'https://sepay.test/redirect' }),
      text: () => Promise.resolve(''),
    });

    const redirectUrl = await service.createPayment({
      transactionCode: 'SP001',
      amount: 200000,
      orderInfo: 'Thanh toan',
      paymentMethod: 'BANK_TRANSFER',
    });
    expect(redirectUrl).toBe('https://sepay.test/redirect');

    global.fetch = jest.fn().mockResolvedValueOnce({
      status: 200,
      ok: true,
      headers: new Headers(),
      text: () => Promise.resolve(JSON.stringify({ pay_url: 'https://sepay.test/checkout' })),
    });

    const jsonUrl = await service.createPayment({
      transactionCode: 'SP002',
      amount: 200000,
      orderInfo: 'Thanh toan',
    });
    expect(jsonUrl).toBe('https://sepay.test/checkout');
  });

  it('throws BadGatewayException on error response and propagates timeout', async () => {
    const service = new SepayGatewayService(makeConfigService());

    global.fetch = jest.fn().mockResolvedValueOnce({
      status: 500,
      ok: false,
      headers: new Headers(),
      text: () => Promise.resolve('Internal error'),
    });
    await expect(
      service.createPayment({ transactionCode: 'SP003', amount: 10000, orderInfo: 'Test' }),
    ).rejects.toThrow(BadGatewayException);

    global.fetch = jest.fn().mockRejectedValueOnce(
      new DOMException('timeout', 'TimeoutError'),
    );
    await expect(
      service.createPayment({ transactionCode: 'SP004', amount: 10000, orderInfo: 'Test' }),
    ).rejects.toThrow('timeout');
  });

  it('logs the response body once when HTTP 200 lacks pay_url (#87)', async () => {
    const service = new SepayGatewayService(makeConfigService());
    const errorLogSpy = jest.spyOn(
      (service as unknown as { logger: { error: (msg: string) => void } }).logger,
      'error',
    );
    const bodyText = JSON.stringify({ message: 'missing checkout link' });
    const textFn = jest.fn().mockResolvedValue(bodyText);

    global.fetch = jest.fn().mockResolvedValueOnce({
      status: 200,
      ok: true,
      headers: new Headers(),
      text: textFn,
    });

    await expect(
      service.createPayment({ transactionCode: 'SP005', amount: 10000, orderInfo: 'Test' }),
    ).rejects.toThrow(BadGatewayException);
    expect(textFn).toHaveBeenCalledTimes(1);
    expect(errorLogSpy).toHaveBeenCalledWith(expect.stringContaining('missing checkout link'));
  });

  it('verifies SePay IPN secret header and payload fields', () => {
    const service = new SepayGatewayService(makeConfigService());

    const ok = service.verifyIpn(
      { 'x-secret-key': 'SEPAY_SECRET' },
      {
        notification_type: 'ORDER_PAID',
        order: {
          order_invoice_number: 'SP001',
          order_amount: '150000',
          order_status: 'CAPTURED',
        },
        transaction: {
          transaction_id: 'tr-1',
          transaction_status: 'APPROVED',
        },
      },
    );
    expect(ok.isValidSecret).toBe(true);
    expect(ok.isSuccess).toBe(true);
    expect(ok.amount).toBe(150000);

    const badSecret = service.verifyIpn(
      { 'X-Secret-Key': 'WRONG' },
      {
        notification_type: 'ORDER_PAID',
        order: { order_invoice_number: 'SP001', order_status: 'CAPTURED' },
      },
    );
    expect(badSecret.isValidSecret).toBe(false);
    expect(badSecret.isSuccess).toBe(false);
  });

  it('fetches order status and returns null on 404 or network timeout', async () => {
    const service = new SepayGatewayService(makeConfigService());

    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            order_id: 'ord-1',
            order_status: 'CAPTURED',
            order_amount: 150000,
            transactions: [{ id: 'tx-ok', transaction_status: 'APPROVED' }],
          },
        }),
    });

    const detail = await service.fetchOrderStatus('SP001');
    expect(detail?.found).toBe(true);
    expect(detail?.gatewayTransId).toBe('tx-ok');

    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: false,
      status: 404,
    });
    expect(await service.fetchOrderStatus('SP404')).toBeNull();

    global.fetch = jest.fn().mockRejectedValueOnce(new Error('network down'));
    expect(await service.fetchOrderStatus('SPERR')).toBeNull();
  });
});
