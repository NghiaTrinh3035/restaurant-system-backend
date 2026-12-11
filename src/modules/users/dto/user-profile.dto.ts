import { IsEnum, IsOptional, IsString, IsUrl, ValidateIf } from 'class-validator';
import { EGender } from '../enums/gender.enum';

export class UpdateUserProfileRequest {
  @IsString()
  @IsOptional()
  fullName?: string;

  @IsString()
  @IsOptional()
  phone?: string;

  @ValidateIf((_, value) => value !== null && value !== undefined && value !== '')
  @IsUrl(
    { protocols: ['http', 'https'], require_protocol: true },
    { message: 'Đường dẫn ảnh đại diện phải là URL HTTP/HTTPS hợp lệ' },
  )
  @IsOptional()
  avatar?: string | null;

  @IsEnum(EGender, { message: 'Vui lòng nhập giới tính hợp lệ' })
  @IsOptional()
  gender?: EGender;
}
