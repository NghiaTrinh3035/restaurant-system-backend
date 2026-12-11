import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Role } from '@prisma/client';
import { v2 as cloudinary, UploadApiResponse } from 'cloudinary';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';
import { UploadFolder } from './dto/upload-image-query.dto';

export const MAX_UPLOAD_IMAGE_BYTES = 5 * 1024 * 1024;
export const ALLOWED_UPLOAD_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

export interface UploadedImagePayload {
  url: string;
  publicId: string;
  width: number;
  height: number;
  format: string;
  bytes: number;
}

function hasValidImageSignature(buffer: Buffer, mimetype: string): boolean {
  if (buffer.length < 12) return false;

  if (mimetype === 'image/jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }

  if (mimetype === 'image/png') {
    return (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    );
  }

  if (mimetype === 'image/webp') {
    return (
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }

  return false;
}

@Injectable()
export class UploadsService {
  private readonly logger = new Logger(UploadsService.name);
  private readonly baseFolder: string;

  constructor(private readonly configService: ConfigService) {
    const cloudName = this.configService.getOrThrow<string>('cloudinary.cloudName');
    const apiKey = this.configService.getOrThrow<string>('cloudinary.apiKey');
    const apiSecret = this.configService.getOrThrow<string>('cloudinary.apiSecret');
    this.baseFolder = this.configService.getOrThrow<string>('cloudinary.folder');

    cloudinary.config({
      cloud_name: cloudName,
      api_key: apiKey,
      api_secret: apiSecret,
      secure: true,
    });
  }

  async uploadImage(
    file: Express.Multer.File | undefined,
    folder: UploadFolder,
    user: ICurrentUser,
  ): Promise<UploadedImagePayload> {
    if (folder !== UploadFolder.AVATARS && user.role !== Role.ADMIN) {
      throw new ForbiddenException(
        'Chỉ quản trị viên mới có quyền tải ảnh cho danh mục quản trị.',
      );
    }

    if (!file || !file.buffer || file.buffer.length === 0) {
      throw new BadRequestException('Vui lòng chọn tệp ảnh hợp lệ để tải lên.');
    }

    if (file.size > MAX_UPLOAD_IMAGE_BYTES) {
      throw new BadRequestException('Dung lượng ảnh tối đa là 5MB.');
    }

    if (
      !ALLOWED_UPLOAD_MIME_TYPES.has(file.mimetype) ||
      !hasValidImageSignature(file.buffer, file.mimetype)
    ) {
      throw new BadRequestException(
        'Chỉ hỗ trợ tệp ảnh hợp lệ định dạng JPG, PNG hoặc WEBP.',
      );
    }

    const targetFolder = `${this.baseFolder}/${folder}`;

    const uploaded = await new Promise<UploadApiResponse>((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder: targetFolder,
          resource_type: 'image',
        },
        (error, result) => {
          if (error || !result) {
            reject(
              error instanceof Error
                ? error
                : new InternalServerErrorException('Không thể tải ảnh lên Cloudinary.'),
            );
            return;
          }
          resolve(result);
        },
      );

      uploadStream.end(file.buffer);
    }).catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      this.logger.error(`[Cloudinary] Upload failed: ${detail}`);
      throw new BadRequestException('Tải ảnh lên thất bại, vui lòng thử lại.');
    });

    return {
      url: uploaded.secure_url,
      publicId: uploaded.public_id,
      width: uploaded.width,
      height: uploaded.height,
      format: uploaded.format,
      bytes: uploaded.bytes,
    };
  }
}
