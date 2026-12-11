import { IsOptional, IsInt, Min, Max } from 'class-validator';
import { Type } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';

export class BasePageQueryDto {
  @ApiPropertyOptional({ description: 'Trang hiện tại (mặc định: 1)', default: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  page: number = 1;
}

export class PaginationQueryDto extends BasePageQueryDto {
  @ApiPropertyOptional({ description: 'Số lượng bản ghi trên một trang (mặc định: 10, tối đa: 100)', default: 10 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  @IsOptional()
  limit: number = 10;
}
