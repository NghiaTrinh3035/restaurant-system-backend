import {
    IsEnum,
    IsNumber,
    IsOptional,
    IsString,
    IsUrl,
    ValidateIf,
    ValidateNested,
} from "class-validator";
import { Transform, Type } from 'class-transformer';
import { RestaurantBranchStatus } from '@prisma/client';

class CreateRestaurantBranchAddressDto {
    @IsString()
    provinceCode: string;

    @IsString()
    wardCode: string;

    @IsString()
    detail: string;
}

export class CreateRestaurantBranchDto {
    @IsString()
    name: string;

    @ValidateNested()
    @Type(() => CreateRestaurantBranchAddressDto)
    address: CreateRestaurantBranchAddressDto;

    @IsString()
    phone: string;

    @IsNumber()
    latitude: number;

    @IsNumber()
    longitude: number;

    @IsEnum(RestaurantBranchStatus)
    status?: RestaurantBranchStatus;

    @IsOptional()
    @Transform(({ value }: { value: unknown }) => {
        if (typeof value === 'string') {
            const trimmed = value.trim();
            return trimmed.length > 0 ? trimmed : null;
        }
        return null;
    })
    @ValidateIf((_, value) => value !== null && value !== undefined)
    @IsUrl({}, { message: 'Đường dẫn ảnh chi nhánh không hợp lệ' })
    imageUrl?: string | null;
}