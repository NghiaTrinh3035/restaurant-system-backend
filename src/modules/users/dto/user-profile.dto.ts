import { IsEnum, IsOptional, IsString, ValidateIf } from "class-validator";
import { EGender } from "../enums/gender.enum";
export class UpdateUserProfileRequest {
    @IsString()
    @IsOptional()
    fullName?: string;

    @IsString()
    @IsOptional()
    phone?: string;

    @ValidateIf((_, value) => value !== null && value !== undefined)
    @IsString()
    @IsOptional()
    avatar?: string | null;

    @IsEnum(EGender, { message: 'Vui lòng nhập giới tính hợp lệ' })
    @IsOptional()
    gender?: EGender
}