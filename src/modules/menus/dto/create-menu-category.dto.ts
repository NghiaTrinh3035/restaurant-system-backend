import { IsString, IsOptional, IsBoolean, IsInt, IsUrl, IsNotEmpty, ValidateIf } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';

export class CreateMenuCategoryDto {
  @ApiProperty({ description: 'Tên danh mục món ăn' })
  @IsString()
  @IsNotEmpty()
  name: string;

  @ApiPropertyOptional({ description: 'Mô tả danh mục' })
  @IsString()
  @IsOptional()
  description?: string;

  @ApiPropertyOptional({ description: 'URL ảnh minh họa' })
  @Transform(({ value }: { value: unknown }) => {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    return null;
  })
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsUrl({}, { message: 'URL ảnh danh mục không hợp lệ' })
  @IsOptional()
  imageUrl?: string | null;

  @ApiPropertyOptional({ description: 'Trạng thái hiển thị' })
  @IsBoolean()
  @IsOptional()
  isActive?: boolean;

  @ApiPropertyOptional({ description: 'Thứ tự hiển thị' })
  @IsInt()
  @IsOptional()
  order?: number;
}
