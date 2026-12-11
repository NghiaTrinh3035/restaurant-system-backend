import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import { PaginationQueryDto } from 'src/core/dto/pagination-query.dto';

export class QueryReviewDto extends PaginationQueryDto {
  @ApiPropertyOptional({ description: 'Lọc theo mã UUID chi nhánh' })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({ description: 'Lọc theo điểm đánh giá tối thiểu (1–5)', minimum: 1, maximum: 5 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  minRating?: number;

  @ApiPropertyOptional({ description: 'Lọc theo trạng thái hiển thị (true/false)' })
  @IsOptional()
  @Transform(({ value }) => {
    if (value === 'true' || value === true) return true;
    if (value === 'false' || value === false) return false;
    return undefined;
  })
  @IsBoolean()
  isVisible?: boolean;

  @ApiPropertyOptional({ description: 'Tìm kiếm theo tên khách hàng, tên chi nhánh hoặc nội dung nhận xét' })
  @IsOptional()
  @IsString()
  search?: string;
}
