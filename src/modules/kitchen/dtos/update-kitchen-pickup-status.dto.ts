import { ApiProperty } from '@nestjs/swagger';
import { PickupOrderStatus } from '@prisma/client';
import { IsIn, IsNotEmpty } from 'class-validator';

export class UpdateKitchenPickupStatusDto {
  @ApiProperty({
    description: 'Trạng thái bếp được phép cập nhật cho đơn mang về',
    enum: [PickupOrderStatus.PREPARING, PickupOrderStatus.READY],
    example: PickupOrderStatus.PREPARING,
  })
  @IsNotEmpty()
  @IsIn([PickupOrderStatus.PREPARING, PickupOrderStatus.READY], {
    message: 'Bếp chỉ được phép cập nhật trạng thái PREPARING hoặc READY.',
  })
  status: PickupOrderStatus;
}
