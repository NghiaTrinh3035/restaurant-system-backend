import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import * as crypto from 'crypto';
import Redis from 'ioredis';
import { REDIS_CLIENT } from 'src/redis/redis.module';
import { OtpType } from '../enums/otp-type.enum';

const OTP_TTL_SECONDS = 5 * 60;
const OTP_COOLDOWN_SECONDS = 60;
const MAX_OTP_ATTEMPTS = 5;

// Kiểm tra và vô hiệu hóa OTP nguyên tử tránh race condition khi nhiều request gửi đồng thời
const VERIFY_OTP_LUA = `
local otpKey = KEYS[1]
local attemptsKey = KEYS[2]
local submittedOtp = ARGV[1]
local maxAttempts = tonumber(ARGV[2])
local ttlSeconds = tonumber(ARGV[3])

local attempts = tonumber(redis.call('GET', attemptsKey) or '0')
if attempts >= maxAttempts then
  redis.call('DEL', otpKey, attemptsKey)
  return 0
end

local storedOtp = redis.call('GET', otpKey)
if not storedOtp then
  return 0
end

if storedOtp == submittedOtp then
  redis.call('DEL', otpKey, attemptsKey)
  return 1
end

local nextAttempts = redis.call('INCR', attemptsKey)
redis.call('EXPIRE', attemptsKey, ttlSeconds)
if nextAttempts >= maxAttempts then
  redis.call('DEL', otpKey)
end
return 0
`;

@Injectable()
export class OtpService {
  private readonly logger = new Logger(OtpService.name);

  constructor(
    @Inject(REDIS_CLIENT) private readonly redisClient: Redis,
  ) {}

  private getRedisKey(email: string, type: OtpType): string {
    return `otp:${type.toLowerCase()}:${email}`;
  }

  private getAttemptsKey(email: string, type: OtpType): string {
    return `otp_attempts:${type.toLowerCase()}:${email}`;
  }

  private getCooldownKey(email: string, type: OtpType): string {
    return `otp_cooldown:${type.toLowerCase()}:${email}`;
  }

  private async enforceAndSetCooldown(email: string, type: OtpType): Promise<void> {
    const cooldownKey = this.getCooldownKey(email, type);
    const remaining = await this.redisClient.ttl(cooldownKey);
    if (remaining > 0) {
      throw new BadRequestException(
        `Vui lòng chờ ${remaining} giây trước khi yêu cầu gửi lại mã OTP.`,
      );
    }
    await this.redisClient.set(cooldownKey, '1', 'EX', OTP_COOLDOWN_SECONDS);
  }

  async generateAndSaveOtp(email: string, type: OtpType, resetAttempts = true): Promise<string> {
    await this.enforceAndSetCooldown(email, type);

    const otp = crypto.randomInt(100000, 1000000).toString();
    const redisKey = this.getRedisKey(email, type);
    const attemptsKey = this.getAttemptsKey(email, type);

    await this.redisClient.set(redisKey, otp, 'EX', OTP_TTL_SECONDS);
    if (resetAttempts) {
      await this.redisClient.del(attemptsKey);
    }

    this.logger.log(`OTP generated securely for ${email} (TTL: ${OTP_TTL_SECONDS}s)`);
    return otp;
  }

  async verifyOtp(email: string, otp: string, type: OtpType): Promise<boolean> {
    const redisKey = this.getRedisKey(email, type);
    const attemptsKey = this.getAttemptsKey(email, type);

    const result = await this.redisClient.eval(
      VERIFY_OTP_LUA,
      2,
      redisKey,
      attemptsKey,
      otp,
      String(MAX_OTP_ATTEMPTS),
      String(OTP_TTL_SECONDS),
    );

    return Number(result) === 1;
  }

  async clearOtp(email: string, type: OtpType): Promise<void> {
    const redisKey = this.getRedisKey(email, type);
    await this.redisClient.del(redisKey);
    this.logger.log(`OTP cleared for ${email}`);
  }

  async resendOtp(email: string, type: OtpType): Promise<string> {
    await this.clearOtp(email, type);
    // Giữ nguyên bộ đếm nhập sai trên cùng chu kỳ TTL khi resend để chống reset giới hạn brute-force
    return this.generateAndSaveOtp(email, type, false);
  }

  async hasOtp(email: string, type: OtpType): Promise<boolean> {
    const redisKey = this.getRedisKey(email, type);
    const exists = await this.redisClient.exists(redisKey);
    return exists === 1;
  }
}
