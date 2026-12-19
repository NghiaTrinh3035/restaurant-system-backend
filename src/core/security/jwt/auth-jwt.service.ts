import { Inject, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { Role } from '@prisma/client';
import type Redis from 'ioredis';
import ms, { StringValue } from 'ms';
import { REDIS_CLIENT } from 'src/redis/redis.module';
import { IJwtPayload } from '../../common/interfaces/auth.interface';

const BLACKLIST_PREFIX = 'jwt:blacklist:';
const REVOKED_BEFORE_PREFIX = 'jwt:revoked_before:';
const AUTH_USER_CACHE_PREFIX = 'auth:user:';
const AUTH_USER_CACHE_TTL_SEC = 60;

export interface ICachedAuthUser {
  id: string;
  email: string;
  role: Role;
  branchId: string | null;
  isActive: boolean;
}

@Injectable()
export class AuthJwtService {
  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    @Inject(REDIS_CLIENT) private readonly redisClient: Redis,
  ) {}

  generateAccessToken(payload: IJwtPayload): string {
    return this.jwtService.sign(
      {
        ...payload,
        jti: crypto.randomUUID(),
        issuedAtMs: Date.now(),
      },
      {
        secret: this.configService.getOrThrow<string>('JWT_ACCESS_SECRET'),
        expiresIn: this.configService.getOrThrow<string>('JWT_ACCESS_EXPIRES_IN') as StringValue,
      },
    );
  }

  generateRefreshToken(payload: IJwtPayload): string {
    return this.jwtService.sign(payload, {
      secret: this.configService.getOrThrow<string>('JWT_REFRESH_SECRET'),
      expiresIn: this.configService.getOrThrow<string>('JWT_REFRESH_EXPIRES_IN') as StringValue,
    });
  }

  verifyAccessToken(token: string): IJwtPayload {
    return this.jwtService.verify<IJwtPayload>(token, {
      secret: this.configService.getOrThrow<string>('JWT_ACCESS_SECRET'),
    });
  }

  verifyRefreshToken(token: string): IJwtPayload {
    return this.jwtService.verify<IJwtPayload>(token, {
      secret: this.configService.getOrThrow<string>('JWT_REFRESH_SECRET'),
    });
  }

  async blacklistAccessToken(token?: string | null): Promise<void> {
    if (!token) return;
    try {
      const payload = this.verifyAccessToken(token);
      if (!payload.jti) return;

      const nowSec = Math.floor(Date.now() / 1000);
      const remainingSec = payload.exp ? payload.exp - nowSec : 900;
      if (remainingSec <= 0) return;

      await this.redisClient.set(
        `${BLACKLIST_PREFIX}${payload.jti}`,
        '1',
        'EX',
        remainingSec,
      );
    } catch {
      // Token hết hạn hoặc không hợp lệ không cần đưa vào blacklist
    }
  }

  async revokeUserAccessTokensFromNow(userId: string): Promise<void> {
    if (!userId) return;
    const accessExpires = this.configService.getOrThrow<string>('JWT_ACCESS_EXPIRES_IN');
    const parsedMs = ms(accessExpires as StringValue);
    const ttlSec = Math.max(60, Math.ceil((typeof parsedMs === 'number' ? parsedMs : 900_000) / 1000));

    await Promise.all([
      this.redisClient.set(
        `${REVOKED_BEFORE_PREFIX}${userId}`,
        Date.now().toString(),
        'EX',
        ttlSec,
      ),
      this.invalidateAuthUserCache(userId),
    ]);
  }

  async invalidateAuthUserCache(userId?: string | null): Promise<void> {
    if (!userId) return;
    try {
      await this.redisClient.del(`${AUTH_USER_CACHE_PREFIX}${userId}`);
    } catch {
      // Bỏ qua lỗi xóa cache để không chặn luồng nghiệp vụ chính
    }
  }

  async resolveActiveUser(
    payload: IJwtPayload,
    findUserById: (id: string) => Promise<ICachedAuthUser | null>,
  ): Promise<ICachedAuthUser | null> {
    if (!payload.sub || (await this.isAccessTokenRevoked(payload))) {
      return null;
    }

    const cacheKey = `${AUTH_USER_CACHE_PREFIX}${payload.sub}`;
    try {
      const cachedRaw = await this.redisClient.get(cacheKey);
      if (cachedRaw) {
        const cachedUser = JSON.parse(cachedRaw) as ICachedAuthUser;
        return cachedUser.isActive ? cachedUser : null;
      }
    } catch {
      // Nếu lỗi Redis hoặc JSON hỏng thì đọc trực tiếp từ PostgreSQL bên dưới
    }

    const user = await findUserById(payload.sub);
    if (!user || !user.isActive) {
      return null;
    }

    try {
      await this.redisClient.set(cacheKey, JSON.stringify(user), 'EX', AUTH_USER_CACHE_TTL_SEC);
    } catch {
      // Cache ghi thất bại không ảnh hưởng kết quả xác thực
    }

    return user;
  }

  async isAccessTokenRevoked(payload: IJwtPayload): Promise<boolean> {
    const [blacklisted, revokedBeforeRaw] = await Promise.all([
      payload.jti
        ? this.redisClient.exists(`${BLACKLIST_PREFIX}${payload.jti}`)
        : Promise.resolve(0),
      payload.sub
        ? this.redisClient.get(`${REVOKED_BEFORE_PREFIX}${payload.sub}`)
        : Promise.resolve(null),
    ]);

    if (blacklisted === 1) {
      return true;
    }

    if (revokedBeforeRaw) {
      const revokedBeforeMs = Number(revokedBeforeRaw);
      let tokenIssuedAtMs = 0;
      if (typeof payload.issuedAtMs === 'number') {
        tokenIssuedAtMs = payload.issuedAtMs;
      } else if (typeof payload.iat === 'number') {
        tokenIssuedAtMs = payload.iat * 1000;
      }
      if (Number.isFinite(revokedBeforeMs) && tokenIssuedAtMs < revokedBeforeMs) {
        return true;
      }
    }

    return false;
  }
}
