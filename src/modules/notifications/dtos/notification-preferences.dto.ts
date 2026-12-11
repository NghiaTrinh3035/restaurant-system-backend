import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsBoolean, IsOptional, ValidateNested } from 'class-validator';

export class InAppPreferencesDto {
  @ApiPropertyOptional({ default: true })
  @IsBoolean()
  @IsOptional()
  reservation?: boolean;

  @ApiPropertyOptional({ default: true })
  @IsBoolean()
  @IsOptional()
  pickup?: boolean;

  @ApiPropertyOptional({ default: true })
  @IsBoolean()
  @IsOptional()
  kitchen?: boolean;

  @ApiPropertyOptional({ default: true })
  @IsBoolean()
  @IsOptional()
  payment?: boolean;

  @ApiPropertyOptional({ default: true })
  @IsBoolean()
  @IsOptional()
  security?: boolean;

  @ApiPropertyOptional({ default: true })
  @IsBoolean()
  @IsOptional()
  account?: boolean;
}

export class EmailPreferencesDto {
  @ApiPropertyOptional({ default: true })
  @IsBoolean()
  @IsOptional()
  reservation?: boolean;

  @ApiPropertyOptional({ default: true })
  @IsBoolean()
  @IsOptional()
  pickup?: boolean;
}

export class UpdateNotificationPreferencesDto {
  @ApiPropertyOptional({ type: InAppPreferencesDto })
  @ValidateNested()
  @Type(() => InAppPreferencesDto)
  @IsOptional()
  inApp?: InAppPreferencesDto;

  @ApiPropertyOptional({ type: EmailPreferencesDto })
  @ValidateNested()
  @Type(() => EmailPreferencesDto)
  @IsOptional()
  email?: EmailPreferencesDto;

  @ApiPropertyOptional({ default: true })
  @IsBoolean()
  @IsOptional()
  soundEnabled?: boolean;
}

export interface NotificationPreferences {
  inApp: {
    reservation: boolean;
    pickup: boolean;
    kitchen: boolean;
    payment: boolean;
    security: boolean;
    account: boolean;
  };
  email: {
    reservation: boolean;
    pickup: boolean;
  };
  soundEnabled: boolean;
}

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  inApp: {
    reservation: true,
    pickup: true,
    kitchen: true,
    payment: true,
    security: true,
    account: true,
  },
  email: {
    reservation: true,
    pickup: true,
  },
  soundEnabled: true,
};

function readBool(source: Record<string, unknown>, key: string, fallback: boolean): boolean {
  return typeof source[key] === 'boolean' ? source[key] : fallback;
}

export function mergeNotificationPreferences(raw: unknown): NotificationPreferences {
  const input: Record<string, unknown> =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const inApp: Record<string, unknown> =
    input.inApp && typeof input.inApp === 'object'
      ? (input.inApp as Record<string, unknown>)
      : {};
  const email: Record<string, unknown> =
    input.email && typeof input.email === 'object'
      ? (input.email as Record<string, unknown>)
      : {};

  return {
    inApp: {
      reservation: readBool(inApp, 'reservation', DEFAULT_NOTIFICATION_PREFERENCES.inApp.reservation),
      pickup: readBool(inApp, 'pickup', DEFAULT_NOTIFICATION_PREFERENCES.inApp.pickup),
      kitchen: readBool(inApp, 'kitchen', DEFAULT_NOTIFICATION_PREFERENCES.inApp.kitchen),
      payment: readBool(inApp, 'payment', DEFAULT_NOTIFICATION_PREFERENCES.inApp.payment),
      security: readBool(inApp, 'security', DEFAULT_NOTIFICATION_PREFERENCES.inApp.security),
      account: readBool(inApp, 'account', DEFAULT_NOTIFICATION_PREFERENCES.inApp.account),
    },
    email: {
      reservation: readBool(email, 'reservation', DEFAULT_NOTIFICATION_PREFERENCES.email.reservation),
      pickup: readBool(email, 'pickup', DEFAULT_NOTIFICATION_PREFERENCES.email.pickup),
    },
    soundEnabled: readBool(input, 'soundEnabled', DEFAULT_NOTIFICATION_PREFERENCES.soundEnabled),
  };
}
