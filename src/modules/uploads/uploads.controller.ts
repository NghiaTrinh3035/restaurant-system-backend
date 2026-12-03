import {
  BadRequestException,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { memoryStorage } from 'multer';
import { CurrentUser } from 'src/core/common/decorators/current-user.decorator';
import { ResponseMessage } from 'src/core/common/decorators/response-message.decorator';
import { Roles } from 'src/core/common/decorators/roles.decorator';
import { JwtAuthGuard } from 'src/core/common/guards/jwt-auth.guard';
import { RolesGuard } from 'src/core/common/guards/roles.guard';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';
import { UploadImageQueryDto } from './dto/upload-image-query.dto';
import { ALLOWED_UPLOAD_MIME_TYPES, MAX_UPLOAD_IMAGE_BYTES, UploadsService } from './uploads.service';

@ApiTags('Uploads')
@ApiBearerAuth()
@Controller('uploads')
@UseGuards(JwtAuthGuard, RolesGuard)
export class UploadsController {
  constructor(private readonly uploadsService: UploadsService) {}

  @Post('image')
  @Throttle({ default: { limit: 10, ttl: 60000 } }) // Tối đa 10 ảnh / 1 phút
  @HttpCode(HttpStatus.CREATED)
  @Roles(Role.USER, Role.STAFF, Role.KITCHEN, Role.ADMIN)
  @ApiOperation({ summary: 'Tải ảnh trực tiếp lên Cloudinary (multipart/form-data)' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: {
        file: {
          type: 'string',
          format: 'binary',
        },
      },
    },
  })
  @ResponseMessage('Tải ảnh lên thành công.')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: {
        fileSize: MAX_UPLOAD_IMAGE_BYTES,
      },
      fileFilter: (_req, file, callback) => {
        if (!ALLOWED_UPLOAD_MIME_TYPES.has(file.mimetype)) {
          callback(
            new BadRequestException('Chỉ hỗ trợ tệp ảnh định dạng JPG, PNG hoặc WEBP.'),
            false,
          );
          return;
        }
        callback(null, true);
      },
    }),
  )
  async uploadImage(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Query() query: UploadImageQueryDto,
    @CurrentUser() user: ICurrentUser,
  ) {
    return this.uploadsService.uploadImage(file, query.folder, user);
  }
}
