import { Body, Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { Public } from 'src/core/common/decorators/public.decorator';
import { CreateClientLogDto } from '../dto/create-client-log.dto';
import { ClientLogsService } from '../services/client-logs.service';

@ApiTags('Client Logs')
@Controller('client-logs')
export class ClientLogsController {
  constructor(private readonly clientLogsService: ClientLogsService) {}

  @Post()
  @Public()
  // Chống spam log từ client chưa đăng nhập
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Ghi nhận lỗi runtime phía trình duyệt vào log hệ thống' })
  create(@Body() dto: CreateClientLogDto, @Req() req: Request): void {
    this.clientLogsService.record(dto, req.ip);
  }
}
