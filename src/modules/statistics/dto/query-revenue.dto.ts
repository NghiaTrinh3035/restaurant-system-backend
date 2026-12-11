import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsUUID, Matches } from 'class-validator';

export type RevenueGroupBy = 'day' | 'month';

export class QueryRevenueDto {
  @ApiPropertyOptional({ description: 'Ngày bắt đầu (YYYY-MM-DD)', example: '2026-12-01' })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'fromDate phải đúng định dạng YYYY-MM-DD.' })
  fromDate?: string;

  @ApiPropertyOptional({ description: 'Ngày kết thúc (YYYY-MM-DD)', example: '2026-12-31' })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'toDate phải đúng định dạng YYYY-MM-DD.' })
  toDate?: string;

  @ApiPropertyOptional({ description: 'Lọc theo mã UUID chi nhánh' })
  @IsOptional()
  @IsUUID('4', { message: 'branchId phải là UUID hợp lệ.' })
  branchId?: string;

  @ApiPropertyOptional({ description: 'Nhóm dữ liệu theo ngày hoặc tháng', enum: ['day', 'month'], default: 'day' })
  @IsOptional()
  @IsIn(['day', 'month'], { message: 'groupBy chỉ chấp nhận day hoặc month.' })
  groupBy?: RevenueGroupBy;
}
