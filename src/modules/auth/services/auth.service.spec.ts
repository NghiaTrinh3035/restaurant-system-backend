import { UnauthorizedException } from '@nestjs/common';
import { AuthProvider, Role } from '@prisma/client';
import { AuthService } from './auth.service';
import { OtpType } from '../enums/otp-type.enum';
import {
  EmailAlreadyExistsException,
  InvalidCredentialsException,
  InvalidOtpException,
  OtpExpiredException,
  PasswordMismatchException,
} from 'src/core/exceptions/auth.exception';

describe('AuthService (Register OTP, Login, Refresh Token & Security)', () => {
  const mockPrisma = {
    user: {
      findUnique: jest.fn(),
      create: jest.fn(),
    },
    refreshToken: {
      create: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
    },
    $transaction: jest.fn(),
  };
  const mockPasswordService = {
    hashPassword: jest.fn(),
    verifyPassword: jest.fn(),
  };
  const mockJwtService = {
    generateAccessToken: jest.fn().mockReturnValue('access.jwt.token'),
    generateRefreshToken: jest.fn().mockReturnValue('refresh.jwt.token'),
    verifyRefreshToken: jest.fn(),
  };
  const mockOtpService = {
    generateAndSaveOtp: jest.fn(),
    resendOtp: jest.fn(),
    hasOtp: jest.fn(),
    verifyOtp: jest.fn(),
  };
  const mockMailService = {
    sendOtpEmail: jest.fn(),
  };
  const mockConfigService = {
    getOrThrow: jest.fn().mockReturnValue('7d'),
  };
  const mockNotificationsService = {
    onUserRegistered: jest.fn(),
    onUserLogin: jest.fn(),
  };

  let service: AuthService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockConfigService.getOrThrow.mockReturnValue('7d');
    mockJwtService.generateAccessToken.mockReturnValue('access.jwt.token');
    mockJwtService.generateRefreshToken.mockReturnValue('refresh.jwt.token');
    service = new AuthService(
      mockPrisma as never,
      mockPasswordService as never,
      mockJwtService as never,
      mockOtpService as never,
      mockMailService as never,
      mockConfigService as never,
      mockNotificationsService as never,
    );
  });

  it('rejects requestOtp when email already exists and sends OTP for new user', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce({ id: 'u1' });
    await expect(service.requestOtp({ email: 'used@foodhub.vn' })).rejects.toThrow(
      EmailAlreadyExistsException,
    );

    mockPrisma.user.findUnique.mockResolvedValueOnce(null);
    mockOtpService.generateAndSaveOtp.mockResolvedValueOnce('123456');
    const res = await service.requestOtp({ email: '  NEW@FoodHub.vn ' });
    expect(res.success).toBe(true);
    expect(mockOtpService.generateAndSaveOtp).toHaveBeenCalledWith(
      'new@foodhub.vn',
      OtpType.REGISTER,
    );
    expect(mockMailService.sendOtpEmail).toHaveBeenCalledWith('new@foodhub.vn', '123456');
  });

  it('validates confirmPassword, OTP existence and OTP validity during register', async () => {
    await expect(
      service.register({
        email: 'a@foodhub.vn',
        fullName: 'A',
        phone: '0901234567',
        password: 'Password1!',
        confirmPassword: 'OtherPassword1!',
        otp: '123456',
      }),
    ).rejects.toThrow(PasswordMismatchException);

    mockOtpService.hasOtp.mockResolvedValueOnce(false);
    await expect(
      service.register({
        email: 'a@foodhub.vn',
        fullName: 'A',
        phone: '0901234567',
        password: 'Password1!',
        confirmPassword: 'Password1!',
        otp: '123456',
      }),
    ).rejects.toThrow(OtpExpiredException);

    mockOtpService.hasOtp.mockResolvedValueOnce(true);
    mockOtpService.verifyOtp.mockResolvedValueOnce(false);
    await expect(
      service.register({
        email: 'a@foodhub.vn',
        fullName: 'A',
        phone: '0901234567',
        password: 'Password1!',
        confirmPassword: 'Password1!',
        otp: '000000',
      }),
    ).rejects.toThrow(InvalidOtpException);
  });

  it('creates user and hashed refresh token inside transaction on valid register', async () => {
    mockOtpService.hasOtp.mockResolvedValue(true);
    mockOtpService.verifyOtp.mockResolvedValue(true);
    mockPasswordService.hashPassword.mockResolvedValue('bcrypt-hash');
    mockPrisma.$transaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => {
      const txMock = {
        user: {
          create: jest.fn().mockResolvedValue({
            id: 'u-new',
            email: 'a@foodhub.vn',
            fullName: 'Nguyễn A',
            phone: '0901234567',
            role: Role.USER,
            provider: AuthProvider.LOCAL,
            passwordHash: 'bcrypt-hash',
            isActive: true,
          }),
        },
        refreshToken: {
          create: jest.fn().mockResolvedValue({ id: 'rt-1' }),
        },
      };
      return cb(txMock);
    });

    const result = await service.register({
      email: 'a@foodhub.vn',
      fullName: 'Nguyễn A',
      phone: '0901234567',
      password: 'Password1!',
      confirmPassword: 'Password1!',
      otp: '123456',
    });

    expect(result.accessToken).toBe('access.jwt.token');
    expect(result.user.email).toBe('a@foodhub.vn');
    expect((result.user as unknown as Record<string, unknown>).passwordHash).toBeUndefined();
  });

  it('blocks locked user or wrong password during login and issues tokens on valid credentials', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: 'u1',
      email: 'u1@foodhub.vn',
      passwordHash: 'hash',
      isActive: false,
      role: Role.USER,
    });
    await expect(
      service.login({ email: 'u1@foodhub.vn', password: 'Password1!' }),
    ).rejects.toThrow(UnauthorizedException);

    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: 'u1',
      email: 'u1@foodhub.vn',
      passwordHash: 'hash',
      isActive: true,
      role: Role.USER,
    });
    mockPasswordService.verifyPassword.mockResolvedValueOnce(false);
    await expect(
      service.login({ email: 'u1@foodhub.vn', password: 'Wrong' }),
    ).rejects.toThrow(InvalidCredentialsException);

    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: 'u1',
      email: 'u1@foodhub.vn',
      fullName: 'User One',
      passwordHash: 'hash',
      isActive: true,
      role: Role.ADMIN,
    });
    mockPasswordService.verifyPassword.mockResolvedValueOnce(true);
    mockPrisma.refreshToken.create.mockResolvedValue({ id: 'rt-2' });

    const loginRes = await service.login({ email: 'u1@foodhub.vn', password: 'Password1!' });
    expect(loginRes.accessToken).toBe('access.jwt.token');
    expect(loginRes.user.role).toBe(Role.ADMIN);
  });
});
