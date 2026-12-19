import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthProvider, Prisma, Role } from '@prisma/client';
import * as crypto from 'crypto';
import { AuthJwtService } from 'src/core/security/jwt/auth-jwt.service';
import { PasswordService } from 'src/core/security/password/password.service';
import {
  EmailAlreadyExistsException,
  InvalidCredentialsException,
  InvalidOtpException,
  OtpExpiredException,
  PasswordMismatchException,
} from 'src/core/exceptions/auth.exception';
import { MailService } from 'src/mail/mail.service';
import { NotificationsService } from 'src/modules/notifications/services/notifications.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { OtpType } from '../enums/otp-type.enum';
import { AuthService } from './auth.service';
import { OtpService } from './otp.service';

const sha256 = (value: string): string =>
  crypto.createHash('sha256').update(value).digest('hex');

interface MockTransactionClient {
  user: {
    create: jest.Mock;
    update: jest.Mock;
    findUnique: jest.Mock;
  };
  refreshToken: {
    create: jest.Mock;
    findFirst: jest.Mock;
    updateMany: jest.Mock;
  };
}

describe('AuthService', () => {
  const mockPrisma = {
    user: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    refreshToken: {
      create: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    $transaction: jest.fn(),
  };
  const mockPasswordService = {
    hashPassword: jest.fn(),
    verifyPassword: jest.fn(),
  };
  const mockJwtService = {
    generateAccessToken: jest.fn(),
    generateRefreshToken: jest.fn(),
    verifyRefreshToken: jest.fn(),
    revokeUserAccessTokensFromNow: jest.fn(),
    blacklistAccessToken: jest.fn(),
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
    getOrThrow: jest.fn(),
  };
  const mockNotificationsService = {
    onUserRegistered: jest.fn(),
    onUserLogin: jest.fn(),
    onPasswordChanged: jest.fn(),
    onSessionsRevoked: jest.fn(),
  };

  let service: AuthService;

  const createTxMock = (overrides?: Partial<MockTransactionClient>): MockTransactionClient => ({
    user: {
      create: jest.fn(),
      update: jest.fn(),
      findUnique: jest.fn(),
      ...overrides?.user,
    },
    refreshToken: {
      create: jest.fn(),
      findFirst: jest.fn(),
      updateMany: jest.fn(),
      ...overrides?.refreshToken,
    },
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockConfigService.getOrThrow.mockReturnValue('7d');
    mockJwtService.generateAccessToken.mockReturnValue('access.jwt.token');
    mockJwtService.generateRefreshToken.mockReturnValue('refresh.jwt.token');
    mockJwtService.revokeUserAccessTokensFromNow.mockResolvedValue(undefined);
    mockJwtService.blacklistAccessToken.mockResolvedValue(undefined);
    mockNotificationsService.onUserRegistered.mockResolvedValue(undefined);
    mockNotificationsService.onUserLogin.mockResolvedValue(undefined);
    mockNotificationsService.onPasswordChanged.mockResolvedValue(undefined);
    mockNotificationsService.onSessionsRevoked.mockResolvedValue(undefined);

    service = new AuthService(
      mockPrisma as unknown as PrismaService,
      mockPasswordService as unknown as PasswordService,
      mockJwtService as unknown as AuthJwtService,
      mockOtpService as unknown as OtpService,
      mockMailService as unknown as MailService,
      mockConfigService as unknown as ConfigService,
      mockNotificationsService as unknown as NotificationsService,
    );
  });

  describe('requestOtp & resendOtp', () => {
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

    it('uses REGISTER type when resending OTP for non-existent email', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce(null);
      mockOtpService.resendOtp.mockResolvedValueOnce('654321');

      const res = await service.resendOtp({ email: '  Guest@FoodHub.vn ' });

      expect(res.success).toBe(true);
      expect(mockOtpService.resendOtp).toHaveBeenCalledWith(
        'guest@foodhub.vn',
        OtpType.REGISTER,
      );
      expect(mockMailService.sendOtpEmail).toHaveBeenCalledWith('guest@foodhub.vn', '654321');
    });

    it('uses FORGOT_PASSWORD type when resending OTP for active user', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce({ id: 'u1', isActive: true });
      mockOtpService.resendOtp.mockResolvedValueOnce('112233');

      const res = await service.resendOtp({ email: 'user@foodhub.vn' });

      expect(res.success).toBe(true);
      expect(mockOtpService.resendOtp).toHaveBeenCalledWith(
        'user@foodhub.vn',
        OtpType.FORGOT_PASSWORD,
      );
      expect(mockMailService.sendOtpEmail).toHaveBeenCalledWith('user@foodhub.vn', '112233');
    });

    it('rejects resendOtp when existing user is inactive', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce({ id: 'u1', isActive: false });

      await expect(service.resendOtp({ email: 'locked@foodhub.vn' })).rejects.toThrow(
        UnauthorizedException,
      );
      expect(mockOtpService.resendOtp).not.toHaveBeenCalled();
      expect(mockMailService.sendOtpEmail).not.toHaveBeenCalled();
    });
  });

  describe('register', () => {
    const validRegisterDto = {
      email: 'a@foodhub.vn',
      fullName: 'Nguyễn A',
      phone: '0901234567',
      password: 'Password1!',
      confirmPassword: 'Password1!',
      otp: '123456',
    };

    it('validates confirmPassword, OTP existence and OTP validity during register', async () => {
      await expect(
        service.register({ ...validRegisterDto, confirmPassword: 'OtherPassword1!' }),
      ).rejects.toThrow(PasswordMismatchException);

      mockOtpService.hasOtp.mockResolvedValueOnce(false);
      await expect(service.register(validRegisterDto)).rejects.toThrow(OtpExpiredException);

      mockOtpService.hasOtp.mockResolvedValueOnce(true);
      mockOtpService.verifyOtp.mockResolvedValueOnce(false);
      await expect(
        service.register({ ...validRegisterDto, otp: '000000' }),
      ).rejects.toThrow(InvalidOtpException);
    });

    it('creates user and hashed refresh token inside transaction on valid register', async () => {
      mockOtpService.hasOtp.mockResolvedValue(true);
      mockOtpService.verifyOtp.mockResolvedValue(true);
      mockPasswordService.hashPassword.mockResolvedValue('bcrypt-hash');
      const txMock = createTxMock();
      txMock.user.create.mockResolvedValue({
        id: 'u-new',
        email: 'a@foodhub.vn',
        fullName: 'Nguyễn A',
        phone: '0901234567',
        role: Role.USER,
        provider: AuthProvider.LOCAL,
        passwordHash: 'bcrypt-hash',
        isActive: true,
      });
      txMock.refreshToken.create.mockResolvedValue({ id: 'rt-1' });
      mockPrisma.$transaction.mockImplementation(
        async (cb: (tx: MockTransactionClient) => Promise<unknown>) => cb(txMock),
      );

      const result = await service.register({ ...validRegisterDto, email: '  A@FoodHub.vn ' });

      expect(result.accessToken).toBe('access.jwt.token');
      expect(result.refreshToken).toBe('refresh.jwt.token');
      expect(result.user.email).toBe('a@foodhub.vn');
      expect(result.user.passwordHash).toBeUndefined();
      expect(txMock.refreshToken.create).toHaveBeenCalledWith({
        data: {
          userId: 'u-new',
          tokenHash: sha256('refresh.jwt.token'),
          expiresAt: expect.any(Date) as Date,
        },
      });
      expect(mockNotificationsService.onUserRegistered).toHaveBeenCalledWith({
        id: 'u-new',
        fullName: 'Nguyễn A',
      });
    });

    it('maps Prisma P2002 unique constraint error to EmailAlreadyExistsException', async () => {
      mockOtpService.hasOtp.mockResolvedValue(true);
      mockOtpService.verifyOtp.mockResolvedValue(true);
      mockPasswordService.hashPassword.mockResolvedValue('bcrypt-hash');
      const duplicateError = new Prisma.PrismaClientKnownRequestError(
        'Unique constraint failed on email',
        { code: 'P2002', clientVersion: '6.19.3' },
      );
      mockPrisma.$transaction.mockRejectedValueOnce(duplicateError);

      await expect(service.register(validRegisterDto)).rejects.toThrow(
        EmailAlreadyExistsException,
      );
    });

    it('rethrows unexpected errors during register transaction', async () => {
      mockOtpService.hasOtp.mockResolvedValue(true);
      mockOtpService.verifyOtp.mockResolvedValue(true);
      mockPasswordService.hashPassword.mockResolvedValue('bcrypt-hash');
      mockPrisma.$transaction.mockRejectedValueOnce(new Error('DB connection lost'));

      await expect(service.register(validRegisterDto)).rejects.toThrow('DB connection lost');
    });

    it('ignores notification failure after user registration succeeds', async () => {
      mockOtpService.hasOtp.mockResolvedValue(true);
      mockOtpService.verifyOtp.mockResolvedValue(true);
      mockPasswordService.hashPassword.mockResolvedValue('bcrypt-hash');
      const txMock = createTxMock();
      txMock.user.create.mockResolvedValue({
        id: 'u-notify',
        email: 'a@foodhub.vn',
        fullName: 'Nguyễn A',
        role: Role.USER,
        provider: AuthProvider.LOCAL,
        passwordHash: 'bcrypt-hash',
        isActive: true,
      });
      txMock.refreshToken.create.mockResolvedValue({ id: 'rt-1' });
      mockPrisma.$transaction.mockImplementation(
        async (cb: (tx: MockTransactionClient) => Promise<unknown>) => cb(txMock),
      );
      mockNotificationsService.onUserRegistered.mockRejectedValueOnce(new Error('Socket down'));

      const result = await service.register(validRegisterDto);
      expect(result.user.id).toBe('u-notify');
    });
  });

  describe('login', () => {
    it('rejects missing user or account without passwordHash', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce(null);
      await expect(
        service.login({ email: 'missing@foodhub.vn', password: 'Password1!' }),
      ).rejects.toThrow(InvalidCredentialsException);

      mockPrisma.user.findUnique.mockResolvedValueOnce({
        id: 'u-google',
        email: 'g@foodhub.vn',
        passwordHash: null,
        isActive: true,
        role: Role.USER,
      });
      await expect(
        service.login({ email: 'g@foodhub.vn', password: 'Password1!' }),
      ).rejects.toThrow(InvalidCredentialsException);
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
      mockNotificationsService.onUserLogin.mockRejectedValueOnce(new Error('Notify failed'));

      const loginRes = await service.login(
        { email: '  U1@FoodHub.vn ', password: 'Password1!' },
        { ip: '127.0.0.1', userAgent: 'Jest' },
      );

      expect(loginRes.accessToken).toBe('access.jwt.token');
      expect(loginRes.user.role).toBe(Role.ADMIN);
      expect(loginRes.user.passwordHash).toBeUndefined();
      expect(mockPrisma.refreshToken.create).toHaveBeenCalledWith({
        data: {
          userId: 'u1',
          tokenHash: sha256('refresh.jwt.token'),
          expiresAt: expect.any(Date) as Date,
        },
      });
      expect(mockNotificationsService.onUserLogin).toHaveBeenCalledWith({
        user: { id: 'u1', fullName: 'User One', role: Role.ADMIN },
        ip: '127.0.0.1',
        userAgent: 'Jest',
      });
    });
  });

  describe('forgotPassword & resetPassword', () => {
    it('returns the same generic message without sending OTP when email does not exist or account is inactive (#83)', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce(null);
      const missingRes = await service.forgotPassword({ email: 'unknown@foodhub.vn' });

      mockPrisma.user.findUnique.mockResolvedValueOnce({ id: 'u-locked', isActive: false });
      const lockedRes = await service.forgotPassword({ email: 'locked@foodhub.vn' });

      expect(missingRes.success).toBe(true);
      expect(missingRes.data).toBeNull();
      expect(missingRes.message).toBe('Nếu email tồn tại, mã OTP đã được gửi.');
      expect(lockedRes.message).toBe(missingRes.message);
      expect(mockOtpService.generateAndSaveOtp).not.toHaveBeenCalled();
      expect(mockMailService.sendOtpEmail).not.toHaveBeenCalled();
    });

    it('generates and emails FORGOT_PASSWORD OTP with the same generic message when active user exists (#83)', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce({ id: 'u1', isActive: true });
      mockOtpService.generateAndSaveOtp.mockResolvedValueOnce('987654');

      const res = await service.forgotPassword({ email: '  User@FoodHub.vn ' });

      expect(res.success).toBe(true);
      expect(res.message).toBe('Nếu email tồn tại, mã OTP đã được gửi.');
      expect(mockOtpService.generateAndSaveOtp).toHaveBeenCalledWith(
        'user@foodhub.vn',
        OtpType.FORGOT_PASSWORD,
      );
      expect(mockMailService.sendOtpEmail).toHaveBeenCalledWith('user@foodhub.vn', '987654');
    });

    it('throws InvalidOtpException when resetPassword OTP is invalid or expired', async () => {
      mockOtpService.verifyOtp.mockResolvedValueOnce(false);

      await expect(
        service.resetPassword({
          email: 'user@foodhub.vn',
          otp: '000000',
          newPassword: 'NewPassword1!',
        }),
      ).rejects.toThrow(InvalidOtpException);

      expect(mockPasswordService.hashPassword).not.toHaveBeenCalled();
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('updates password, revokes refresh/access tokens, and ignores notification failure on resetPassword', async () => {
      mockOtpService.verifyOtp.mockResolvedValueOnce(true);
      mockPasswordService.hashPassword.mockResolvedValueOnce('new-bcrypt-hash');
      const txMock = createTxMock();
      txMock.user.findUnique.mockResolvedValueOnce({ id: 'u1', isActive: true });
      txMock.user.update.mockResolvedValueOnce({ id: 'u1' });
      txMock.refreshToken.updateMany.mockResolvedValueOnce({ count: 2 });
      mockPrisma.$transaction.mockImplementationOnce(
        async (cb: (tx: MockTransactionClient) => Promise<unknown>) => cb(txMock),
      );
      mockNotificationsService.onPasswordChanged.mockRejectedValueOnce(new Error('Notify fail'));

      const res = await service.resetPassword({
        email: '  USER@FoodHub.vn ',
        otp: '123456',
        newPassword: 'NewPassword1!',
      });

      expect(res.success).toBe(true);
      expect(txMock.user.findUnique).toHaveBeenCalledWith({
        where: { email: 'user@foodhub.vn' },
        select: { id: true, isActive: true },
      });
      expect(txMock.user.update).toHaveBeenCalledWith({
        where: { id: 'u1' },
        data: { passwordHash: 'new-bcrypt-hash' },
        select: { id: true },
      });
      expect(txMock.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 'u1' },
        data: { revoked: true },
      });
      expect(mockJwtService.revokeUserAccessTokensFromNow).toHaveBeenCalledWith('u1');
      expect(mockNotificationsService.onPasswordChanged).toHaveBeenCalledWith('u1');
    });

    it('throws NotFoundException when resetPassword target user no longer exists and UnauthorizedException when locked (#83)', async () => {
      mockOtpService.verifyOtp.mockResolvedValueOnce(true);
      mockPasswordService.hashPassword.mockResolvedValueOnce('new-bcrypt-hash');
      const txMissing = createTxMock();
      txMissing.user.findUnique.mockResolvedValueOnce(null);
      mockPrisma.$transaction.mockImplementationOnce(
        async (cb: (tx: MockTransactionClient) => Promise<unknown>) => cb(txMissing),
      );

      await expect(
        service.resetPassword({
          email: 'deleted@foodhub.vn',
          otp: '123456',
          newPassword: 'NewPassword1!',
        }),
      ).rejects.toThrow(NotFoundException);

      mockOtpService.verifyOtp.mockResolvedValueOnce(true);
      mockPasswordService.hashPassword.mockResolvedValueOnce('new-bcrypt-hash');
      const txLocked = createTxMock();
      txLocked.user.findUnique.mockResolvedValueOnce({ id: 'u-locked', isActive: false });
      mockPrisma.$transaction.mockImplementationOnce(
        async (cb: (tx: MockTransactionClient) => Promise<unknown>) => cb(txLocked),
      );

      await expect(
        service.resetPassword({
          email: 'locked@foodhub.vn',
          otp: '123456',
          newPassword: 'NewPassword1!',
        }),
      ).rejects.toThrow(UnauthorizedException);
      expect(txLocked.user.update).not.toHaveBeenCalled();
      expect(mockJwtService.revokeUserAccessTokensFromNow).not.toHaveBeenCalled();
    });
  });

  describe('googleLogin', () => {
    it('throws when req.user or email is missing', async () => {
      await expect(service.googleLogin({})).rejects.toThrow(InvalidCredentialsException);
      await expect(service.googleLogin({ user: { id: 'g-1' } })).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('rejects disabled Google user', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce({
        id: 'u-disabled',
        email: 'locked@foodhub.vn',
        isActive: false,
      });

      await expect(
        service.googleLogin({ user: { id: 'g-1', email: 'locked@foodhub.vn' } }),
      ).rejects.toThrow(UnauthorizedException);
      expect(mockPrisma.user.create).not.toHaveBeenCalled();
    });

    it('creates a new GOOGLE user and notifies login with isNewGoogleUser=true', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce(null);
      mockPrisma.user.create.mockResolvedValueOnce({
        id: 'u-g1',
        email: 'newgoogle@foodhub.vn',
        fullName: 'Nguyen Google',
        avatar: 'https://img.example/a.png',
        provider: AuthProvider.GOOGLE,
        providerId: '12345',
        role: Role.USER,
        passwordHash: null,
        isActive: true,
      });
      mockPrisma.refreshToken.create.mockResolvedValueOnce({ id: 'rt-g1' });

      const res = await service.googleLogin({
        ip: '10.0.0.1',
        headers: { 'user-agent': 'Chrome' },
        user: {
          id: 12345,
          email: '  NewGoogle@FoodHub.vn ',
          firstName: 'Nguyen',
          lastName: 'Google',
          picture: 'https://img.example/a.png',
        },
      });

      expect(mockPrisma.user.create).toHaveBeenCalledWith({
        data: {
          email: 'newgoogle@foodhub.vn',
          fullName: 'Nguyen Google',
          avatar: 'https://img.example/a.png',
          provider: AuthProvider.GOOGLE,
          providerId: '12345',
          role: Role.USER,
          isActive: true,
        },
      });
      expect(res.user.passwordHash).toBeUndefined();
      expect(mockNotificationsService.onUserLogin).toHaveBeenCalledWith({
        user: { id: 'u-g1', fullName: 'Nguyen Google', role: Role.USER },
        ip: '10.0.0.1',
        userAgent: 'Chrome',
        isNewGoogleUser: true,
      });
    });

    it('uses email prefix as fullName and nulls missing avatar/providerId for new Google user', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce(null);
      mockPrisma.user.create.mockResolvedValueOnce({
        id: 'u-g2',
        email: 'solo@foodhub.vn',
        fullName: 'solo',
        avatar: null,
        provider: AuthProvider.GOOGLE,
        providerId: null,
        role: Role.USER,
        isActive: true,
      });
      mockPrisma.refreshToken.create.mockResolvedValueOnce({ id: 'rt-g2' });

      const res = await service.googleLogin({
        user: { email: 'solo@foodhub.vn' },
      });

      expect(mockPrisma.user.create).toHaveBeenCalledWith({
        data: {
          email: 'solo@foodhub.vn',
          fullName: 'solo',
          avatar: null,
          provider: AuthProvider.GOOGLE,
          providerId: null,
          role: Role.USER,
          isActive: true,
        },
      });
      expect(res.user.id).toBe('u-g2');
    });

    it('links providerId for existing local user without Google ID and ignores notification failure', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce({
        id: 'u-local',
        email: 'local@foodhub.vn',
        fullName: 'Local User',
        providerId: null,
        role: Role.STAFF,
        isActive: true,
      });
      mockPrisma.user.update.mockResolvedValueOnce({
        id: 'u-local',
        email: 'local@foodhub.vn',
        fullName: 'Local User',
        providerId: 'google-999',
        role: Role.STAFF,
        passwordHash: 'secret',
        isActive: true,
      });
      mockPrisma.refreshToken.create.mockResolvedValueOnce({ id: 'rt-g3' });
      mockNotificationsService.onUserLogin.mockRejectedValueOnce(new Error('Notify fail'));

      const res = await service.googleLogin({
        user: { id: 'google-999', email: 'local@foodhub.vn' },
      });

      expect(mockPrisma.user.update).toHaveBeenCalledWith({
        where: { id: 'u-local' },
        data: { providerId: 'google-999' },
      });
      expect(res.user.passwordHash).toBeUndefined();
      expect(mockNotificationsService.onUserLogin).toHaveBeenCalledWith({
        user: { id: 'u-local', fullName: 'Local User', role: Role.STAFF },
        ip: undefined,
        userAgent: undefined,
        isNewGoogleUser: false,
      });
    });

    it('logs in existing Google user without calling user.update', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce({
        id: 'u-existing',
        email: 'existing@foodhub.vn',
        fullName: 'Existing User',
        providerId: 'google-1',
        role: Role.USER,
        isActive: true,
      });
      mockPrisma.refreshToken.create.mockResolvedValueOnce({ id: 'rt-g4' });

      const res = await service.googleLogin({
        user: { id: 'google-1', email: 'existing@foodhub.vn' },
      });

      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(res.accessToken).toBe('access.jwt.token');
    });
  });

  describe('refreshToken', () => {
    const oldToken = 'old.refresh.token';
    const validPayload = { sub: 'u1', email: 'u1@foodhub.vn', role: Role.USER };

    it('rejects empty refresh token', async () => {
      await expect(service.refreshToken('')).rejects.toThrow('Refresh token is required');
    });

    it('rotates valid refresh token and stores new hashed token', async () => {
      mockJwtService.verifyRefreshToken.mockReturnValueOnce(validPayload);
      mockJwtService.generateAccessToken.mockReturnValueOnce('new.access.token');
      mockJwtService.generateRefreshToken.mockReturnValueOnce('new.refresh.token');
      const txMock = createTxMock();
      txMock.refreshToken.findFirst.mockResolvedValueOnce({
        id: 'rt-old',
        userId: 'u1',
        tokenHash: sha256(oldToken),
        revoked: false,
        expiresAt: new Date(Date.now() + 60_000),
      });
      txMock.refreshToken.updateMany.mockResolvedValueOnce({ count: 1 });
      txMock.user.findUnique.mockResolvedValueOnce({
        id: 'u1',
        email: 'u1@foodhub.vn',
        role: Role.USER,
        passwordHash: 'secret',
        isActive: true,
      });
      txMock.refreshToken.create.mockResolvedValueOnce({ id: 'rt-new' });
      mockPrisma.$transaction.mockImplementationOnce(
        async (cb: (tx: MockTransactionClient) => Promise<unknown>) => cb(txMock),
      );

      const res = await service.refreshToken(oldToken);

      expect(res.accessToken).toBe('new.access.token');
      expect(res.refreshToken).toBe('new.refresh.token');
      expect(res.user.passwordHash).toBeUndefined();
      expect(txMock.refreshToken.findFirst).toHaveBeenCalledWith({
        where: { userId: 'u1', tokenHash: sha256(oldToken) },
      });
      expect(txMock.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { id: 'rt-old', revoked: false },
        data: { revoked: true },
      });
      expect(txMock.refreshToken.create).toHaveBeenCalledWith({
        data: {
          userId: 'u1',
          tokenHash: sha256('new.refresh.token'),
          expiresAt: expect.any(Date) as Date,
        },
      });
    });

    it('rejects unknown stored refresh token', async () => {
      mockJwtService.verifyRefreshToken.mockReturnValueOnce(validPayload);
      const txMock = createTxMock();
      txMock.refreshToken.findFirst.mockResolvedValueOnce(null);
      mockPrisma.$transaction.mockImplementationOnce(
        async (cb: (tx: MockTransactionClient) => Promise<unknown>) => cb(txMock),
      );

      await expect(service.refreshToken(oldToken)).rejects.toThrow('Invalid refresh token');
    });

    it('rejects expired refresh token in database', async () => {
      mockJwtService.verifyRefreshToken.mockReturnValueOnce(validPayload);
      const txMock = createTxMock();
      txMock.refreshToken.findFirst.mockResolvedValueOnce({
        id: 'rt-expired',
        userId: 'u1',
        tokenHash: sha256(oldToken),
        revoked: false,
        expiresAt: new Date(Date.now() - 60_000),
      });
      mockPrisma.$transaction.mockImplementationOnce(
        async (cb: (tx: MockTransactionClient) => Promise<unknown>) => cb(txMock),
      );

      await expect(service.refreshToken(oldToken)).rejects.toThrow('Refresh token expired');
    });

    it('revokes all sessions when a revoked refresh token is reused', async () => {
      mockJwtService.verifyRefreshToken.mockReturnValue(validPayload);
      const txMock = createTxMock();
      txMock.refreshToken.findFirst.mockResolvedValueOnce({
        id: 'rt-revoked',
        userId: 'u1',
        tokenHash: sha256(oldToken),
        revoked: true,
        expiresAt: new Date(Date.now() + 60_000),
      });
      mockPrisma.$transaction.mockImplementationOnce(
        async (cb: (tx: MockTransactionClient) => Promise<unknown>) => cb(txMock),
      );
      mockPrisma.refreshToken.updateMany.mockResolvedValueOnce({ count: 3 });

      await expect(service.refreshToken(oldToken)).rejects.toThrow(
        'Refresh token has been revoked. All sessions terminated.',
      );

      expect(mockPrisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 'u1' },
        data: { revoked: true },
      });
      expect(mockJwtService.revokeUserAccessTokensFromNow).toHaveBeenCalledWith('u1');
      expect(mockNotificationsService.onSessionsRevoked).toHaveBeenCalledWith('u1');
    });

    it('revokes all sessions when concurrent claim fails (claimed.count === 0)', async () => {
      mockJwtService.verifyRefreshToken.mockReturnValue(validPayload);
      const txMock = createTxMock();
      txMock.refreshToken.findFirst.mockResolvedValueOnce({
        id: 'rt-race',
        userId: 'u1',
        tokenHash: sha256(oldToken),
        revoked: false,
        expiresAt: new Date(Date.now() + 60_000),
      });
      txMock.refreshToken.updateMany.mockResolvedValueOnce({ count: 0 });
      mockPrisma.$transaction.mockImplementationOnce(
        async (cb: (tx: MockTransactionClient) => Promise<unknown>) => cb(txMock),
      );
      mockPrisma.refreshToken.updateMany.mockResolvedValueOnce({ count: 2 });
      mockNotificationsService.onSessionsRevoked.mockRejectedValueOnce(new Error('Notify down'));

      await expect(service.refreshToken(oldToken)).rejects.toThrow(
        'Refresh token has been revoked. All sessions terminated.',
      );

      expect(mockPrisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 'u1' },
        data: { revoked: true },
      });
      expect(mockNotificationsService.onSessionsRevoked).toHaveBeenCalledWith('u1');
    });

    it('rejects refresh when user is inactive or missing', async () => {
      mockJwtService.verifyRefreshToken.mockReturnValueOnce(validPayload);
      const txMock = createTxMock();
      txMock.refreshToken.findFirst.mockResolvedValueOnce({
        id: 'rt-ok',
        userId: 'u1',
        tokenHash: sha256(oldToken),
        revoked: false,
        expiresAt: new Date(Date.now() + 60_000),
      });
      txMock.refreshToken.updateMany.mockResolvedValueOnce({ count: 1 });
      txMock.user.findUnique.mockResolvedValueOnce({ id: 'u1', isActive: false });
      mockPrisma.$transaction.mockImplementationOnce(
        async (cb: (tx: MockTransactionClient) => Promise<unknown>) => cb(txMock),
      );

      await expect(service.refreshToken(oldToken)).rejects.toThrow(
        'User is not active or not found',
      );
    });

    it('converts JWT verification failure to UnauthorizedException', async () => {
      mockJwtService.verifyRefreshToken.mockImplementationOnce(() => {
        throw new Error('jwt malformed');
      });

      await expect(service.refreshToken('bad.token')).rejects.toThrow(
        'Invalid or expired refresh token',
      );
    });
  });

  describe('logout & token revocation', () => {
    it('revokes refresh token hash and blacklists access token on logout', async () => {
      mockPrisma.refreshToken.updateMany.mockResolvedValueOnce({ count: 1 });

      await service.logout('refresh.raw', 'access.raw');

      expect(mockPrisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { tokenHash: sha256('refresh.raw') },
        data: { revoked: true },
      });
      expect(mockJwtService.blacklistAccessToken).toHaveBeenCalledWith('access.raw');
    });

    it('handles logout when only one or no token is provided', async () => {
      await service.logout(undefined, undefined);
      expect(mockPrisma.refreshToken.updateMany).not.toHaveBeenCalled();
      expect(mockJwtService.blacklistAccessToken).not.toHaveBeenCalled();

      await service.logout(undefined, 'access.only');
      expect(mockPrisma.refreshToken.updateMany).not.toHaveBeenCalled();
      expect(mockJwtService.blacklistAccessToken).toHaveBeenCalledWith('access.only');
    });

    it('returns early in revokeToken when token is empty', async () => {
      await service.revokeToken('');
      expect(mockPrisma.refreshToken.updateMany).not.toHaveBeenCalled();
    });

    it('revokes all user refresh and access tokens in revokeAllUserTokens', async () => {
      mockPrisma.refreshToken.updateMany.mockResolvedValueOnce({ count: 4 });

      await service.revokeAllUserTokens('u1');

      expect(mockPrisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 'u1' },
        data: { revoked: true },
      });
      expect(mockJwtService.revokeUserAccessTokensFromNow).toHaveBeenCalledWith('u1');
    });
  });
});
