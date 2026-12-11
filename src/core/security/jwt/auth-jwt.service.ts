import { Inject, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import type Redis from 'ioredis';
import ms, { StringValue } from 'ms';
import { REDIS_CLIENT } from 'src/redis/redis.module';
import { IJwtPayload } from '../../common/interfaces/auth.interface';

const BLACKLIST_PREFIX = 'jwt:blacklist:';
const REVOKED_BEFORE_PREFIX = 'jwt:revoked_before:';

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

    await this.redisClient.set(
      `${REVOKED_BEFORE_PREFIX}${userId}`,
      Date.now().toString(),
      'EX',
      ttlSec,
    );
  }

  async isAccessTokenRevoked(payload: IJwtPayload): Promise<boolean> {
    if (payload.jti) {
      const blacklisted = await this.redisClient.exists(`${BLACKLIST_PREFIX}${payload.jti}`);
      if (blacklisted === 1) return true;
    }

    if (payload.sub) {
      const revokedBeforeRaw = await this.redisClient.get(
        `${REVOKED_BEFORE_PREFIX}${payload.sub}`,
      );
      if (revokedBeforeRaw) {
        const revokedBeforeMs = Number(revokedBeforeRaw);
        const tokenIssuedAtMs =
          typeof payload.issuedAtMs === 'number'
            ? payload.issuedAtMs
            : typeof payload.iat === 'number'
              ? payload.iat * 1000
              : 0;
        if (Number.isFinite(revokedBeforeMs) && tokenIssuedAtMs < revokedBeforeMs) {
          return true;
        }
      }
    }

    return false;
  }
}
