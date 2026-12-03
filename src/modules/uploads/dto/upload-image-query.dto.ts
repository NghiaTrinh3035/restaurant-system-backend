import { ApiProperty } from '@nestjs/swagger';
import { IsEnum } from 'class-validator';

export enum UploadFolder {
  BRANCHES = 'branches',
  CATEGORIES = 'categories',
  ITEMS = 'items',
  AVATARS = 'avatars',
}

export class UploadImageQueryDto {
  @ApiProperty({
    enum: UploadFolder,
    description: 'Thư mục lưu ảnh trên Cloudinary',
  })
  @IsEnum(UploadFolder, {
    message: 'Thư mục upload không hợp lệ (branches, categories, items, avatars)',
  })
  folder: UploadFolder;
}
