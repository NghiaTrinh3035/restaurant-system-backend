import { Inject, Injectable, Logger } from '@nestjs/common';
import Redis from 'ioredis';
import { PrismaService } from 'src/prisma/prisma.service';
import { REDIS_CLIENT } from 'src/redis/redis.module';

const CHECK_TIMEOUT_MS = 3000;

export interface DependencyCheck {
  status: 'up' | 'down';
  latencyMs: number;
}

export interface HealthReport {
  status: 'ok' | 'error';
  uptimeSec: number;
  checks: {
    database: DependencyCheck;
    redis: DependencyCheck;
  };
}

@Injectable()
export class HealthService {
  private readonly logger = new Logger(HealthService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async check(): Promise<HealthReport> {
    const [database, redis] = await Promise.all([
      this.probe('database', () => this.prisma.$queryRaw`SELECT 1`),
      this.probe('redis', () => this.redis.ping()),
    ]);

    return {
      status: database.status === 'up' && redis.status === 'up' ? 'ok' : 'error',
      uptimeSec: Math.round(process.uptime()),
      checks: { database, redis },
    };
  }

  private async probe(name: string, run: () => Promise<unknown>): Promise<DependencyCheck> {
    const startedAt = Date.now();
    let timer: NodeJS.Timeout | undefined;
    // Giới hạn thời gian để health check không treo khi DB/Redis mất kết nối
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timeout sau ${CHECK_TIMEOUT_MS}ms`)), CHECK_TIMEOUT_MS);
    });

    try {
      await Promise.race([run(), timeout]);
      return { status: 'up', latencyMs: Date.now() - startedAt };
    } catch (error) {
      // Chi tiết lỗi chỉ ghi log, không trả ra endpoint công khai
      this.logger.error(`Health check ${name} thất bại: ${error instanceof Error ? error.message : String(error)}`);
      return { status: 'down', latencyMs: Date.now() - startedAt };
    } finally {
      clearTimeout(timer);
    }
  }
}
