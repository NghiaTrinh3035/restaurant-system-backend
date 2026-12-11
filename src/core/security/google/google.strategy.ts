import { PassportStrategy } from '@nestjs/passport';
import { Strategy, VerifyCallback } from 'passport-google-oauth20';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

interface GoogleProfile {
  id?: string;
  name?: {
    givenName?: string;
    familyName?: string;
  };
  emails?: Array<{ value?: string }>;
  photos?: Array<{ value?: string }>;
}

@Injectable()
export class GoogleStrategy extends PassportStrategy(Strategy, 'google') {
  constructor(configService: ConfigService) {
    super({
      clientID: configService.getOrThrow<string>('GOOGLE_CLIENT_ID'),
      clientSecret: configService.getOrThrow<string>('GOOGLE_CLIENT_SECRET'),
      callbackURL: configService.getOrThrow<string>('GOOGLE_CALLBACK_URL'),
      scope: ['email', 'profile'],
    });
  }

  validate(accessToken: string, _refreshToken: string, profile: GoogleProfile, done: VerifyCallback): void {
    const { id, name, emails, photos } = profile;
    const email = emails?.[0]?.value ? emails[0].value : '';
    const firstName = name?.givenName ? name.givenName : '';
    const lastName = name?.familyName ? name.familyName : '';
    const picture = photos?.[0]?.value ? photos[0].value : null;
    const user = {
      id,
      email,
      firstName,
      lastName,
      picture,
      accessToken,
    };
    done(null, user);
  }
}
