import { IsEnum, IsNumber, IsOptional, IsString, IsUUID, Max, Min } from 'class-validator';
import { RestaurantTableStatus } from '@prisma/client';

export class BulkCreateRestaurantTableDto {
  @IsString()
  prefix: string;

  @IsNumber()
  @Min(1)
  startNumber: number;

  @IsNumber()
  @Min(1)
  @Max(100, { message: 'Số lượng tạo hàng loạt tối đa 100 bàn mỗi lần.' })
  quantity: number;

  @IsNumber()
  @Min(1)
  @Max(50)
  floor: number;

  @IsOptional()
  @IsEnum(RestaurantTableStatus)
  status: RestaurantTableStatus = RestaurantTableStatus.AVAILABLE;

  @IsOptional()
  @IsString()
  note?: string;

  @IsUUID()
  branchId: string;

  @IsUUID()
  tableTypeId: string;
}
