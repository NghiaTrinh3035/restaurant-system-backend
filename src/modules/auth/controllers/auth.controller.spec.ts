import {
  ExecutionContext,
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Role } from '@prisma/client';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { IS_PUBLIC_KEY } from 'src/core/common/decorators/public.decorator';
import { GlobalExceptionFilter } from 'src/core/common/filters/global-exception.filter';
import { GoogleAuthGuard } from 'src/core/common/guards/google-auth.guard';
import { TransformInterceptor } from 'src/core/common/interceptors/transform.interceptor';
import { ApiResponseDto } from 'src/core/dto/api-response.dto';
import { AuthCookieService } from '../services/auth-cookie.service';
import { AuthService } from '../services/auth.service';
import { AuthController } from './auth.controller';

describe('AuthController HTTP Integration (Supertest + Validation + Auth)', () => {
  let app: INestApplication;

  const mockAuthService = {
    requestOtp: jest.fn(),
    register: jest.fn(),
    login: jest.fn(),
    refreshToken: jest.fn(),
    forgotPassword: jest.fn(),
    resetPassword: jest.fn(),
    resendOtp: jest.fn(),
    logout: jest.fn(),
    googleLogin: jest.fn(),
  };

  const mockAuthCookieService = {
    setAuthCookies: jest.fn(),
    clearAuthCookies: jest.fn(),
  };

  const mockConfigService = {
    getOrThrow: jest.fn(),
  };

  const httpServer = () => app.getHttpServer() as Parameters<typeof request>[0];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        Reflector,
        { provide: AuthService, useValue: mockAuthService },
        { provide: AuthCookieService, useValue: mockAuthCookieService },
        { provide: ConfigService, useValue: mockConfigService },
        {
          provide: APP_GUARD,
          useFactory: (reflector: Reflector) => ({
            canActivate: (context: ExecutionContext) => {
              const isPublic = reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
                context.getHandler(),
                context.getClass(),
              ]);
              if (isPublic) return true;

              const req = context.switchToHttp().getRequest<{
                headers: Record<string, string | undefined>;
              }>();
              if (!req.headers.authorization && !req.headers['x-test-auth']) {
                throw new UnauthorizedException('Unauthorized');
              }
              return true;
            },
          }),
          inject: [Reflector],
        },
      ],
    })
      .overrideGuard(GoogleAuthGuard)
      .useValue({
        canActivate: (context: ExecutionContext) => {
          const req = context.switchToHttp().getRequest<{
            user?: { id: string; email: string };
          }>();
          req.user = { id: 'google-1', email: 'oauth@foodhub.vn' };
          return true;
        },
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    app.useGlobalInterceptors(new TransformInterceptor(app.get(Reflector)));
    app.useGlobalFilters(new GlobalExceptionFilter());
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockConfigService.getOrThrow.mockReturnValue('https://foodhub.test');
  });

  describe('register/request-otp, resend-otp, forgot-password, reset-password', () => {
    it('returns 400 for invalid email on request-otp and 200 on valid request', async () => {
      await request(httpServer())
        .post('/api/auth/register/request-otp')
        .send({ email: 'not-an-email' })
        .expect(400);

      mockAuthService.requestOtp.mockResolvedValueOnce(
        new ApiResponseDto(true, 'Mã OTP đã được gửi đến email của bạn', null),
      );
      const res = await request(httpServer())
        .post('/api/auth/register/request-otp')
        .send({ email: 'new@foodhub.vn' })
        .expect(200);

      expect((res.body as { success: boolean }).success).toBe(true);
      expect(mockAuthService.requestOtp).toHaveBeenCalledWith({ email: 'new@foodhub.vn' });
    });

    it('returns 400 for invalid forgot-password payload and 200 on valid payload', async () => {
      await request(httpServer())
        .post('/api/auth/forgot-password')
        .send({ email: 'bad', extra: true })
        .expect(400);

      mockAuthService.forgotPassword.mockResolvedValueOnce(
        new ApiResponseDto(true, 'OK', null),
      );
      await request(httpServer())
        .post('/api/auth/forgot-password')
        .send({ email: 'user@foodhub.vn' })
        .expect(200);

      expect(mockAuthService.forgotPassword).toHaveBeenCalledWith({ email: 'user@foodhub.vn' });
    });

    it('returns 400 for invalid reset-password DTO and 200 on valid payload', async () => {
      await request(httpServer())
        .post('/api/auth/reset-password')
        .send({ email: 'user@foodhub.vn', otp: '123', newPassword: '12' })
        .expect(400);

      mockAuthService.resetPassword.mockResolvedValueOnce(
        new ApiResponseDto(true, 'Đặt lại mật khẩu thành công.', null),
      );
      await request(httpServer())
        .post('/api/auth/reset-password')
        .send({ email: 'user@foodhub.vn', otp: '123456', newPassword: 'Password1!' })
        .expect(200);

      expect(mockAuthService.resetPassword).toHaveBeenCalledWith({
        email: 'user@foodhub.vn',
        otp: '123456',
        newPassword: 'Password1!',
      });
    });

    it('returns 400 for invalid resend-otp email and 200 on valid email', async () => {
      await request(httpServer())
        .post('/api/auth/resend-otp')
        .send({ email: '' })
        .expect(400);

      mockAuthService.resendOtp.mockResolvedValueOnce(
        new ApiResponseDto(true, 'OK', null),
      );
      await request(httpServer())
        .post('/api/auth/resend-otp')
        .send({ email: 'user@foodhub.vn' })
        .expect(200);

      expect(mockAuthService.resendOtp).toHaveBeenCalledWith({ email: 'user@foodhub.vn' });
    });
  });

  describe('register, login, refresh, logout', () => {
    it('returns 400 for invalid register payload and 201 with cookies on success', async () => {
      await request(httpServer())
        .post('/api/auth/register')
        .send({ email: 'a@foodhub.vn', otp: 'abc' })
        .expect(400);

      const user = { id: 'u1', email: 'a@foodhub.vn', role: Role.USER };
      mockAuthService.register.mockResolvedValueOnce({
        accessToken: 'acc-1',
        refreshToken: 'ref-1',
        user,
      });

      const res = await request(httpServer())
        .post('/api/auth/register')
        .send({
          fullName: 'Nguyen A',
          email: 'a@foodhub.vn',
          phone: '0901234567',
          password: 'Password1!',
          confirmPassword: 'Password1!',
          otp: '123456',
        })
        .expect(201);

      const body = res.body as { success: boolean; data: { user: typeof user } };
      expect(body.success).toBe(true);
      expect(body.data).toEqual({ user });
      expect(mockAuthCookieService.setAuthCookies).toHaveBeenCalledWith(
        expect.anything(),
        'acc-1',
        'ref-1',
      );
    });

    it('returns 400 for invalid login payload and 200 with metadata and cookies on success', async () => {
      await request(httpServer())
        .post('/api/auth/login')
        .send({ email: 'bad-email', password: '123' })
        .expect(400);

      const user = { id: 'u1', email: 'a@foodhub.vn', role: Role.STAFF };
      mockAuthService.login.mockResolvedValueOnce({
        accessToken: 'acc-2',
        refreshToken: 'ref-2',
        user,
      });

      const res = await request(httpServer())
        .post('/api/auth/login')
        .set('User-Agent', 'SupertestAgent')
        .send({ email: 'a@foodhub.vn', password: 'Password1!' })
        .expect(200);

      const body = res.body as { success: boolean; data: { user: typeof user } };
      expect(body.success).toBe(true);
      expect(body.data).toEqual({ user });
      expect(mockAuthService.login).toHaveBeenCalledWith(
        { email: 'a@foodhub.vn', password: 'Password1!' },
        expect.objectContaining({ userAgent: 'SupertestAgent' }),
      );
      expect(mockAuthCookieService.setAuthCookies).toHaveBeenCalledWith(
        expect.anything(),
        'acc-2',
        'ref-2',
      );
    });

    it('rotates refresh token from cookie and returns 401 when service rejects missing cookie', async () => {
      mockAuthService.refreshToken.mockRejectedValueOnce(
        new UnauthorizedException('Refresh token is required'),
      );
      await request(httpServer()).post('/api/auth/refresh').expect(401);
      expect(mockAuthService.refreshToken).toHaveBeenCalledWith('');

      const user = { id: 'u1', email: 'a@foodhub.vn', role: Role.USER };
      mockAuthService.refreshToken.mockResolvedValueOnce({
        accessToken: 'acc-3',
        refreshToken: 'ref-3',
        user,
      });

      const res = await request(httpServer())
        .post('/api/auth/refresh')
        .set('Cookie', ['refreshToken=old-rt'])
        .expect(200);

      expect((res.body as { data: { user: typeof user } }).data).toEqual({ user });
      expect(mockAuthService.refreshToken).toHaveBeenCalledWith('old-rt');
      expect(mockAuthCookieService.setAuthCookies).toHaveBeenCalledWith(
        expect.anything(),
        'acc-3',
        'ref-3',
      );
    });

    it('returns 401 on logout without auth and clears cookies when authenticated', async () => {
      await request(httpServer()).post('/api/auth/logout').expect(401);

      await request(httpServer())
        .post('/api/auth/logout')
        .set('Authorization', 'Bearer header-access')
        .set('Cookie', ['refreshToken=rt-cookie', 'accessToken=cookie-access'])
        .expect(200);

      expect(mockAuthService.logout).toHaveBeenCalledWith('rt-cookie', 'header-access');
      expect(mockAuthCookieService.clearAuthCookies).toHaveBeenCalledTimes(1);

      jest.clearAllMocks();
      await request(httpServer())
        .post('/api/auth/logout')
        .set('x-test-auth', '1')
        .set('Cookie', ['refreshToken=rt-only', 'accessToken=cookie-access'])
        .expect(200);

      expect(mockAuthService.logout).toHaveBeenCalledWith('rt-only', 'cookie-access');
      expect(mockAuthCookieService.clearAuthCookies).toHaveBeenCalledTimes(1);
    });
  });

  describe('google OAuth endpoints', () => {
    it('allows GET /api/auth/google through public route and GoogleAuthGuard', async () => {
      await request(httpServer()).get('/api/auth/google').expect(200);
    });

    it.each([
      [Role.ADMIN, '/admin'],
      [Role.STAFF, '/staff'],
      [Role.KITCHEN, '/kitchen'],
      [Role.USER, '/'],
    ])(
      'DEF-04: redirects googleAuthRedirect for role %s to %s',
      async (role, expectedPath) => {
        mockConfigService.getOrThrow.mockReturnValue('https://foodhub.test///');
        mockAuthService.googleLogin.mockResolvedValueOnce({
          accessToken: 'g-access',
          refreshToken: 'g-refresh',
          user: { id: 'u-google', role },
        });

        const res = await request(httpServer())
          .get('/api/auth/google/callback')
          .expect(302);

        expect(res.headers.location).toBe(`https://foodhub.test${expectedPath}`);
        expect(mockAuthCookieService.setAuthCookies).toHaveBeenCalledWith(
          expect.anything(),
          'g-access',
          'g-refresh',
        );
      },
    );

    it('DEF-04: redirects googleAuthRedirect to / when role is unrecognized', async () => {
      mockConfigService.getOrThrow.mockReturnValue('https://foodhub.test');
      mockAuthService.googleLogin.mockResolvedValueOnce({
        accessToken: 'g-access',
        refreshToken: 'g-refresh',
        user: { id: 'u-google', role: 'UNKNOWN' },
      });

      const res = await request(httpServer())
        .get('/api/auth/google/callback')
        .expect(302);

      expect(res.headers.location).toBe('https://foodhub.test/');
    });
  });
});
