import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { AuthCookieService } from './auth-cookie.service';

describe('AuthCookieService', () => {
  const createConfigMock = (values: Record<string, string | undefined>) =>
    ({
      get: jest.fn((key: string) => values[key]),
      getOrThrow: jest.fn((key: string) => {
        const value = values[key];
        if (value === undefined) {
          throw new Error(`Missing config key: ${key}`);
        }
        return value;
      }),
    }) as unknown as ConfigService;

  const createResponseMock = () => {
    const cookie = jest.fn();
    const clearCookie = jest.fn();
    return {
      res: { cookie, clearCookie } as unknown as Response,
      cookie,
      clearCookie,
    };
  };

  it('sets httpOnly, secure, lax cookies with configured maxAge in production', () => {
    const config = createConfigMock({
      NODE_ENV: 'production',
      JWT_ACCESS_EXPIRES_IN: '15m',
      JWT_REFRESH_EXPIRES_IN: '7d',
    });
    const service = new AuthCookieService(config);
    const { res, cookie } = createResponseMock();

    service.setAuthCookies(res, 'access-token', 'refresh-token');

    expect(cookie).toHaveBeenCalledTimes(2);
    expect(cookie).toHaveBeenNthCalledWith(1, 'accessToken', 'access-token', {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      maxAge: 15 * 60 * 1000,
    });
    expect(cookie).toHaveBeenNthCalledWith(2, 'refreshToken', 'refresh-token', {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });
  });

  it('sets secure=false cookies with configured maxAge in development', () => {
    const config = createConfigMock({
      NODE_ENV: 'development',
      JWT_ACCESS_EXPIRES_IN: '30m',
      JWT_REFRESH_EXPIRES_IN: '1d',
    });
    const service = new AuthCookieService(config);
    const { res, cookie } = createResponseMock();

    service.setAuthCookies(res, 'dev-access', 'dev-refresh');

    expect(cookie).toHaveBeenCalledTimes(2);
    expect(cookie).toHaveBeenNthCalledWith(1, 'accessToken', 'dev-access', {
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
      maxAge: 30 * 60 * 1000,
    });
    expect(cookie).toHaveBeenNthCalledWith(2, 'refreshToken', 'dev-refresh', {
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
      maxAge: 24 * 60 * 60 * 1000,
    });
  });

  it('uses secure=false when NODE_ENV is not production', () => {
    const config = createConfigMock({
      NODE_ENV: undefined,
      JWT_ACCESS_EXPIRES_IN: '10m',
      JWT_REFRESH_EXPIRES_IN: '2d',
    });
    const service = new AuthCookieService(config);
    const { res, cookie } = createResponseMock();

    service.setAuthCookies(res, 'a-token', 'r-token');

    expect(cookie).toHaveBeenNthCalledWith(1, 'accessToken', 'a-token', {
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
      maxAge: 10 * 60 * 1000,
    });
    expect(cookie).toHaveBeenNthCalledWith(2, 'refreshToken', 'r-token', {
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
      maxAge: 2 * 24 * 60 * 60 * 1000,
    });
  });

  it('clears both auth cookies with production attributes', () => {
    const config = createConfigMock({ NODE_ENV: 'production' });
    const service = new AuthCookieService(config);
    const { res, clearCookie } = createResponseMock();

    service.clearAuthCookies(res);

    expect(clearCookie).toHaveBeenCalledTimes(2);
    expect(clearCookie).toHaveBeenNthCalledWith(1, 'accessToken', {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
    });
    expect(clearCookie).toHaveBeenNthCalledWith(2, 'refreshToken', {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
    });
  });

  it('clears both auth cookies with development attributes', () => {
    const config = createConfigMock({ NODE_ENV: 'development' });
    const service = new AuthCookieService(config);
    const { res, clearCookie } = createResponseMock();

    service.clearAuthCookies(res);

    expect(clearCookie).toHaveBeenCalledTimes(2);
    expect(clearCookie).toHaveBeenNthCalledWith(1, 'accessToken', {
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
    });
    expect(clearCookie).toHaveBeenNthCalledWith(2, 'refreshToken', {
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
    });
  });
});
