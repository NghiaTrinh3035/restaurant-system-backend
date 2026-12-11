import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

export class ModerateReviewDto {
  @ApiPropertyOptional({ description: 'Bật/tắt hiển thị đánh giá công khai trên trang chi nhánh' })
  @IsOptional()
  @IsBoolean()
  isVisible?: boolean;

  @ApiPropertyOptional({
    description: 'Nội dung phản hồi chính thức từ quản trị viên (gửi chuỗi rỗng để xóa phản hồi)',
    maxLength: 1000,
  })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  adminReply?: string;
}
