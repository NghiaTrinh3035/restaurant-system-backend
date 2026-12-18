import { Controller, Get, Header, HttpCode, HttpStatus, ServiceUnavailableException } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from 'src/core/common/decorators/public.decorator';
import { ResponseMessage } from 'src/core/common/decorators/response-message.decorator';
import { HealthReport, HealthService } from '../services/health.service';

@ApiTags('Health')
@Controller('health')
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  @Get()
  @Public()
  @SkipThrottle()
  @HttpCode(HttpStatus.OK)
  // Không cho Cloudflare cache, nếu không monitor sẽ đọc phải kết quả cũ
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Kiểm tra tình trạng API, PostgreSQL và Redis' })
  @ResponseMessage('Hệ thống hoạt động bình thường.')
  async getHealth(): Promise<HealthReport> {
    const report = await this.healthService.check();
    if (report.status !== 'ok') {
      throw new ServiceUnavailableException({
        message: 'Hệ thống đang gặp sự cố kết nối dịch vụ nền.',
        error: report,
      });
    }
    return report;
  }
}
