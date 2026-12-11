import { Controller, Get, HttpCode, HttpStatus, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Roles } from 'src/core/common/decorators/roles.decorator';
import { ResponseMessage } from 'src/core/common/decorators/response-message.decorator';
import { JwtAuthGuard } from 'src/core/common/guards/jwt-auth.guard';
import { RolesGuard } from 'src/core/common/guards/roles.guard';
import { QueryRevenueDto } from '../dto/query-revenue.dto';
import { StatisticsService } from '../services/statistics.service';

@ApiTags('Statistics')
@Controller('statistics')
export class StatisticsController {
  constructor(private readonly statisticsService: StatisticsService) {}

  @Get('revenue')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Thống kê doanh thu theo khoảng thời gian, chi nhánh, kênh bán và phương thức thanh toán' })
  @ResponseMessage('Lấy thống kê doanh thu thành công.')
  async getRevenueStatistics(@Query() query: QueryRevenueDto) {
    return this.statisticsService.getRevenueStatistics(query);
  }
}
