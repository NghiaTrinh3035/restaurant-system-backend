import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class CreateReviewDto {
  @ApiPropertyOptional({
    description: 'Mã UUID của đơn đặt bàn đã hoàn tất (chọn 1 trong 2: reservationId hoặc pickupOrderId)',
  })
  @IsOptional()
  @IsUUID()
  reservationId?: string;

  @ApiPropertyOptional({
    description: 'Mã UUID của đơn đặt món mang về đã hoàn tất (chọn 1 trong 2: reservationId hoặc pickupOrderId)',
  })
  @IsOptional()
  @IsUUID()
  pickupOrderId?: string;

  @ApiProperty({ description: 'Điểm đánh giá chất lượng món ăn (1–5)', minimum: 1, maximum: 5, example: 5 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  foodRating: number;

  @ApiProperty({ description: 'Điểm đánh giá không gian nhà hàng (1–5)', minimum: 1, maximum: 5, example: 5 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  ambianceRating: number;

  @ApiProperty({ description: 'Điểm đánh giá chất lượng phục vụ (1–5)', minimum: 1, maximum: 5, example: 5 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  serviceRating: number;

  @ApiPropertyOptional({ description: 'Nhận xét chi tiết của khách hàng (tối đa 1000 ký tự)', maxLength: 1000 })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comment?: string;
}
