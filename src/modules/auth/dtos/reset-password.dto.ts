import { IsEmail, IsNotEmpty, IsNumberString, IsString, Length, MinLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class ResetPasswordDto {
  @ApiProperty()
  @IsEmail()
  email: string;

  @ApiProperty({ description: 'Mã OTP 6 số' })
  @IsString()
  @IsNotEmpty({ message: 'Mã OTP không được để trống' })
  @IsNumberString({}, { message: 'Mã OTP phải gồm 6 chữ số' })
  @Length(6, 6, { message: 'Mã OTP phải gồm đúng 6 chữ số' })
  otp: string;

  @ApiProperty({ minLength: 6 })
  @MinLength(6, { message: 'Mật khẩu phải có ít nhất 6 ký tự' })
  newPassword: string;
}
