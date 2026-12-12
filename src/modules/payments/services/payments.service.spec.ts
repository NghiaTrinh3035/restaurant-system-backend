import { BadRequestException } from '@nestjs/common';
import { PaymentProvider } from '@prisma/client';
import { PaymentsService } from './payments.service';

describe('PaymentsService (IPN Signature & Callback Idempotency Security)', () => {
  const mockPrisma = {
    $transaction: jest.fn(),
    paymentTransaction: {
      update: jest.fn(),
      findUnique: jest.fn(),
    },
  };
  const mockRedis = {
    set: jest.fn(),
    eval: jest.fn(),
  };
  const mockMomoGateway = {
    createPayment: jest.fn(),
    verifyCallback: jest.fn(),
  };
  const mockSepayGateway = {
    createPayment: jest.fn(),
    verifyIpn: jest.fn(),
  };
  const mockTablesGateway = { notifyUser: jest.fn() };
  const mockMailService = { sendMail: jest.fn() };
  const mockNotificationsService = {};
  const mockTableLockService = { consumeSlotLocks: jest.fn() };

  let service: PaymentsService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new PaymentsService(
      mockPrisma as never,
      mockRedis as never,
      mockMomoGateway as never,
      mockSepayGateway as never,
      mockTablesGateway as never,
      mockMailService as never,
      mockNotificationsService as never,
      mockTableLockService as never,
    );
  });

  it('rejects MoMo IPN when HMAC signature verification fails without touching DB', async () => {
    mockMomoGateway.verifyCallback.mockReturnValue({
      isValidSignature: false,
      transactionCode: 'MM20261212001',
    });

    const res = await service.handleMomoIpn({ orderId: 'MM20261212001' } as never);
    expect(res).toEqual({ accepted: false, reason: 'INVALID_SIGNATURE' });
    expect(mockPrisma.paymentTransaction.findUnique).not.toHaveBeenCalled();
  });

  it('rejects SePay IPN when secret header is invalid without touching DB', async () => {
    mockSepayGateway.verifyIpn.mockReturnValue({
      isValidSecret: false,
      transactionCode: 'SP20261212001',
    });

    const res = await service.handleSepayIpn({}, { order: { order_invoice_number: 'SP20261212001' } } as never);
    expect(res).toEqual({ accepted: false, reason: 'INVALID_SECRET_KEY' });
    expect(mockPrisma.paymentTransaction.findUnique).not.toHaveBeenCalled();
  });

  it('throws BadRequestException on verifyReturn with tampered MoMo signature', async () => {
    mockMomoGateway.verifyCallback.mockReturnValue({
      isValidSignature: false,
      transactionCode: 'MM_BAD',
    });

    await expect(
      service.verifyReturn(PaymentProvider.MOMO, { orderId: 'MM_BAD' }),
    ).rejects.toThrow(BadRequestException);
  });
});
