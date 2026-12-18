import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export const CLIENT_LOG_SOURCES = [
  'react-boundary',
  'window-error',
  'unhandled-rejection',
] as const;

export type ClientLogSource = (typeof CLIENT_LOG_SOURCES)[number];

export class CreateClientLogDto {
  @ApiProperty({ enum: CLIENT_LOG_SOURCES })
  @IsIn(CLIENT_LOG_SOURCES)
  source!: ClientLogSource;

  @ApiProperty({ maxLength: 500 })
  @IsString()
  @MaxLength(500)
  message!: string;

  @ApiPropertyOptional({ maxLength: 4000 })
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  stack?: string;

  @ApiProperty({ maxLength: 500 })
  @IsString()
  @MaxLength(500)
  url!: string;

  @ApiProperty({ maxLength: 300 })
  @IsString()
  @MaxLength(300)
  userAgent!: string;
}
