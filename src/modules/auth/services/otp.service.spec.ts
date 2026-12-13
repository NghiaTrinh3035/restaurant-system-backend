import { BadRequestException } from '@nestjs/common';
import { OtpService } from './otp.service';
import { OtpType } from '../enums/otp-type.enum';

describe('OtpService', () => {
  const mockRedis = {
    ttl: jest.fn(),
    set: jest.fn(),
    del: jest.fn(),
    eval: jest.fn(),
    exists: jest.fn(),
  };

  let service: OtpService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new OtpService(mockRedis as never);
  });

  it('generates a 6-digit OTP, enforces cooldown, and saves TTL keys in Redis', async () => {
    mockRedis.ttl.mockResolvedValue(-2);
    mockRedis.set.mockResolvedValue('OK');
    mockRedis.del.mockResolvedValue(1);

    const otp = await service.generateAndSaveOtp('khach@foodhub.vn', OtpType.REGISTER);

    expect(otp).toMatch(/^\d{6}$/);
    expect(mockRedis.set).toHaveBeenCalledWith(
      'otp_cooldown:register:khach@foodhub.vn',
      '1',
      'EX',
      60,
    );
    expect(mockRedis.set).toHaveBeenCalledWith(
      'otp:register:khach@foodhub.vn',
      otp,
      'EX',
      300,
    );
    expect(mockRedis.del).toHaveBeenCalledWith('otp_attempts:register:khach@foodhub.vn');
  });

  it('throws BadRequestException when cooldown is still active', async () => {
    mockRedis.ttl.mockResolvedValue(42);
    await expect(
      service.generateAndSaveOtp('khach@foodhub.vn', OtpType.REGISTER),
    ).rejects.toThrow(BadRequestException);
    expect(mockRedis.set).not.toHaveBeenCalled();
  });

  it('verifies OTP atomically via Redis Lua script (returns true only when Lua returns 1)', async () => {
    mockRedis.eval.mockResolvedValueOnce(1).mockResolvedValueOnce(0);

    expect(await service.verifyOtp('khach@foodhub.vn', '123456', OtpType.FORGOT_PASSWORD)).toBe(
      true,
    );
    expect(await service.verifyOtp('khach@foodhub.vn', '000000', OtpType.FORGOT_PASSWORD)).toBe(
      false,
    );
  });

  it('resends OTP without resetting attempt counter and clears old OTP key', async () => {
    mockRedis.ttl.mockResolvedValue(0);
    mockRedis.set.mockResolvedValue('OK');
    mockRedis.del.mockResolvedValue(1);

    const nextOtp = await service.resendOtp('khach@foodhub.vn', OtpType.REGISTER);
    expect(nextOtp).toMatch(/^\d{6}$/);
    // Chỉ gọi del đúng 1 lần (clearOtp), không xóa otp_attempts khi resend
    expect(mockRedis.del).toHaveBeenCalledTimes(1);
    expect(mockRedis.del).toHaveBeenCalledWith('otp:register:khach@foodhub.vn');
  });

  it('reports OTP existence accurately via hasOtp', async () => {
    mockRedis.exists.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    expect(await service.hasOtp('a@test.com', OtpType.REGISTER)).toBe(true);
    expect(await service.hasOtp('a@test.com', OtpType.REGISTER)).toBe(false);
  });
});
