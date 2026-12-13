import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';

import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import { IJwtPayload } from 'src/core/common/interfaces/auth.interface';
import { PrismaService } from 'src/prisma/prisma.service';
import { AuthJwtService } from './auth-jwt.service';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
    constructor(
        configService: ConfigService,
        private readonly prisma: PrismaService,
        private readonly authJwtService: AuthJwtService,
    ) {
        super({
            jwtFromRequest: ExtractJwt.fromExtractors([
                ExtractJwt.fromAuthHeaderAsBearerToken(),
                (request: Request): string | null => {
                    const token = (request?.cookies as Record<string, unknown> | undefined)?.accessToken;
                    return typeof token === 'string' ? token : null;
                },
            ]),

            ignoreExpiration: false,

            secretOrKey: configService.getOrThrow<string>('JWT_ACCESS_SECRET'),
        });
    }

    async validate(payload: IJwtPayload) {
        const user = await this.authJwtService.resolveActiveUser(payload, (id) =>
            this.prisma.user.findUnique({
                where: { id },
                select: {
                    id: true,
                    email: true,
                    role: true,
                    branchId: true,
                    isActive: true,
                },
            }),
        );

        if (!user) {
            throw new UnauthorizedException('Phiên đăng nhập không hợp lệ hoặc tài khoản đã bị vô hiệu hóa.');
        }

        return {
            id: user.id,
            email: user.email,
            role: user.role,
            branchId: user.branchId,
            isActive: user.isActive,
        };
    }
}