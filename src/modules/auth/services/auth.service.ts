import { Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import ms, { StringValue } from 'ms';
import { PrismaService } from 'src/prisma/prisma.service';
import { RegisterDto } from '../dtos/register.dto';
import { RequestRegisterOtpDto } from '../dtos/request-register-otp.dto';
import { ResendOtpDto } from '../dtos/resend-otp.dto';
import { ForgotPasswordDto } from '../dtos/forgot-password.dto';
import { ResetPasswordDto } from '../dtos/reset-password.dto';
import { AuthProvider, Prisma, Role } from '@prisma/client';
import { LoginDto } from '../dtos/login.dto';
import { PasswordService } from 'src/core/security/password/password.service';
import { AuthJwtService } from 'src/core/security/jwt/auth-jwt.service';
import { OtpService } from './otp.service';
import { MailService } from 'src/mail/mail.service';
import { NotificationsService } from 'src/modules/notifications/services/notifications.service';
import { OtpType } from '../enums/otp-type.enum';
import {
  EmailAlreadyExistsException,
  InvalidCredentialsException,
  InvalidOtpException,
  OtpExpiredException,
  PasswordMismatchException,
} from 'src/core/exceptions/auth.exception';
import { IAuthResult } from 'src/core/common/interfaces/auth.interface';
import { ApiResponseDto } from 'src/core/dto/api-response.dto';

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwordService: PasswordService,
    private readonly jwtService: AuthJwtService,
    private readonly otpService: OtpService,
    private readonly mailService: MailService,
    private readonly configService: ConfigService,
    private readonly notificationsService: NotificationsService,
  ) { }

  /**
   * Bước 1: Người dùng nhập email → gửi OTP.
   * Không tạo User. Không nhận password.
   */
  async requestOtp(dto: RequestRegisterOtpDto): Promise<ApiResponseDto<null>> {
    const email = dto.email.trim().toLowerCase();
    const existingUser = await this.prisma.user.findUnique({
      where: { email },
    });
    if (existingUser) {
      throw new EmailAlreadyExistsException();
    }

    const otp = await this.otpService.generateAndSaveOtp(email, OtpType.REGISTER);
    await this.mailService.sendOtpEmail(email, otp);

    return new ApiResponseDto(true, 'Mã OTP đã được gửi đến email của bạn', null);
  }

  /**
   * Bước 1.5: Gửi lại OTP mới, ghi đè OTP cũ, reset TTL.
   */
  async resendOtp(dto: ResendOtpDto): Promise<ApiResponseDto<null>> {
    const email = dto.email.trim().toLowerCase();
    const existingUser = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true, isActive: true },
    });

    if (existingUser && !existingUser.isActive) {
      throw new UnauthorizedException('Tài khoản của bạn đã bị khóa hoặc ngừng hoạt động.');
    }

    // Nếu user đã tồn tại -> Đây là luồng Forgot Password. Nếu chưa -> Luồng Register.
    const type = existingUser ? OtpType.FORGOT_PASSWORD : OtpType.REGISTER;

    const newOtp = await this.otpService.resendOtp(email, type);
    await this.mailService.sendOtpEmail(email, newOtp);

    return new ApiResponseDto(true, 'Mã OTP mới đã được gửi đến email của bạn', null);
  }

  /**
   * Bước 2: Người dùng nhập OTP + thông tin đăng ký → tạo tài khoản.
   * Chỉ tạo User sau khi OTP hợp lệ.
   * Password chỉ nhận đúng một lần ở bước này.
   */
  async register(dto: RegisterDto): Promise<IAuthResult> {
    const email = dto.email.trim().toLowerCase();

    // 1. Validate confirm password
    if (dto.password !== dto.confirmPassword) {
      throw new PasswordMismatchException();
    }

    // 2. Kiểm tra key OTP có tồn tại không (phân biệt hết hạn vs sai mã)
    const otpKeyExists = await this.otpService.hasOtp(email, OtpType.REGISTER);
    if (!otpKeyExists) {
      throw new OtpExpiredException();
    }

    // 3. Verify OTP
    const isOtpValid = await this.otpService.verifyOtp(email, dto.otp, OtpType.REGISTER);
    if (!isOtpValid) {
      throw new InvalidOtpException();
    }

    // 4. Hash password
    const hashedPassword = await this.passwordService.hashPassword(dto.password);

    // 5. Tạo User và lưu Refresh Token trong cùng transaction
    const refreshTime = this.configService.getOrThrow<string>('JWT_REFRESH_EXPIRES_IN');
    const refreshExpiresAt = new Date(Date.now() + ms(refreshTime as StringValue));

    let createdResult: {
      newUser: Awaited<ReturnType<PrismaService['user']['create']>>;
      accessToken: string;
      refreshToken: string;
    };

    try {
      createdResult = await this.prisma.$transaction(async (tx) => {
        const createdUser = await tx.user.create({
          data: {
            email,
            fullName: dto.fullName,
            phone: dto.phone,
            passwordHash: hashedPassword,
            provider: AuthProvider.LOCAL,
            role: Role.USER,
            isActive: true,
          },
        });

        const payload = {
          sub: createdUser.id.toString(),
          email: createdUser.email,
          role: createdUser.role,
        };
        const accessToken = this.jwtService.generateAccessToken(payload);
        const refreshToken = this.jwtService.generateRefreshToken(payload);

        await tx.refreshToken.create({
          data: {
            userId: createdUser.id.toString(),
            tokenHash: this.hashToken(refreshToken),
            expiresAt: refreshExpiresAt,
          },
        });

        return { newUser: createdUser, accessToken, refreshToken };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new EmailAlreadyExistsException();
      }
      throw error;
    }

    const { newUser, accessToken, refreshToken } = createdResult;

    try {
      await this.notificationsService.onUserRegistered({
        id: newUser.id,
        fullName: newUser.fullName,
      });
    } catch {
      // Bỏ qua lỗi thông báo
    }

    return {
      accessToken,
      refreshToken,
      user: this.sanitizeUser(newUser),
    };
  }

  /**
   * Login với email + password.
   */
  async login(
    data: LoginDto,
    meta?: { ip?: string; userAgent?: string },
  ): Promise<IAuthResult> {
    const email = data.email.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({
      where: { email },
      include: {
        branch: {
          select: {
            id: true,
            name: true,
            address: true,
            status: true,
          },
        },
      },
    });
    if (!user || !user.passwordHash) {
      throw new InvalidCredentialsException();
    }

    if (!user.isActive) {
      throw new UnauthorizedException('Tài khoản của bạn đã bị khóa hoặc ngừng hoạt động. Vui lòng liên hệ quản trị viên.');
    }

    const isPasswordValid = await this.passwordService.verifyPassword(
      data.password,
      user.passwordHash,
    );
    if (!isPasswordValid) {
      throw new InvalidCredentialsException();
    }

    const payload = {
      sub: user.id.toString(),
      email: user.email,
      role: user.role,
    };

    const accessToken = this.jwtService.generateAccessToken(payload);
    const refreshToken = this.jwtService.generateRefreshToken(payload);

    await this.saveRefreshToken(user.id.toString(), refreshToken);

    try {
      await this.notificationsService.onUserLogin({
        user: { id: user.id, fullName: user.fullName, role: user.role },
        ip: meta?.ip,
        userAgent: meta?.userAgent,
      });
    } catch {
      // Bỏ qua lỗi thông báo
    }

    return {
      accessToken,
      refreshToken,
      user: this.sanitizeUser(user),
    };
  }

  /**
   * Quên mật khẩu: Yêu cầu gửi mã OTP
   */
  async forgotPassword(dto: ForgotPasswordDto): Promise<ApiResponseDto<null>> {
    const email = dto.email.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({ where: { email } });
    // Giữ cùng một thông báo cho mọi trạng thái tài khoản để tránh dò email
    const genericMessage = 'Nếu email tồn tại, mã OTP đã được gửi.';
    if (!user || !user.isActive) {
      return new ApiResponseDto(true, genericMessage, null);
    }

    const otp = await this.otpService.generateAndSaveOtp(email, OtpType.FORGOT_PASSWORD);

    await this.mailService.sendOtpEmail(email, otp);

    return new ApiResponseDto(true, genericMessage, null);
  }

  /**
   * Quên mật khẩu: Đặt lại mật khẩu mới
   */
  async resetPassword(dto: ResetPasswordDto): Promise<ApiResponseDto<null>> {
    const email = dto.email.trim().toLowerCase();
    const isOtpValid = await this.otpService.verifyOtp(email, dto.otp, OtpType.FORGOT_PASSWORD);
    if (!isOtpValid) {
      throw new InvalidOtpException();
    }

    const hashedPassword = await this.passwordService.hashPassword(dto.newPassword);

    const updatedUser = await this.prisma.$transaction(async (tx) => {
      const existingUser = await tx.user.findUnique({
        where: { email },
        select: { id: true, isActive: true },
      });
      if (!existingUser) {
        throw new NotFoundException('Không tìm thấy tài khoản.');
      }
      if (!existingUser.isActive) {
        throw new UnauthorizedException('Tài khoản của bạn đã bị khóa hoặc ngừng hoạt động.');
      }

      const user = await tx.user.update({
        where: { id: existingUser.id },
        data: { passwordHash: hashedPassword },
        select: { id: true },
      });

      await tx.refreshToken.updateMany({
        where: { userId: user.id },
        data: { revoked: true },
      });

      return user;
    });

    await this.jwtService.revokeUserAccessTokensFromNow(updatedUser.id);
    try {
      await this.notificationsService.onPasswordChanged(updatedUser.id);
    } catch {
      // Bỏ qua lỗi thông báo
    }

    return new ApiResponseDto(true, 'Đặt lại mật khẩu thành công.', null);
  }

  /**
   * Login với Google OAuth
   */
  async googleLogin(req: {
    ip?: string;
    headers?: Record<string, unknown>;
    user?: {
      id?: string | number;
      email?: string;
      firstName?: string;
      lastName?: string;
      picture?: string;
    };
  }): Promise<IAuthResult> {
    if (!req.user) {
      throw new InvalidCredentialsException();
    }
    const { id: providerId, email, firstName, lastName, picture } = req.user;
    if (!email) {
      throw new UnauthorizedException('Không tìm thấy thông tin email từ tài khoản Google');
    }
    const normalizedEmail = email.trim().toLowerCase();

    let user = await this.prisma.user.findUnique({
      where: { email: normalizedEmail },
    });

    if (user && !user.isActive) {
      throw new UnauthorizedException('Tài khoản của bạn đã bị khóa hoặc ngừng hoạt động. Vui lòng liên hệ quản trị viên.');
    }

    let isNewGoogleUser = false;
    if (!user) {
      isNewGoogleUser = true;
      const nameCandidate = [firstName, lastName].filter(Boolean).join(' ').trim();
      const resolvedFullName = nameCandidate.length > 0 ? nameCandidate : normalizedEmail.split('@')[0];

      user = await this.prisma.user.create({
        data: {
          email: normalizedEmail,
          fullName: resolvedFullName,
          avatar: picture ? picture : null,
          provider: AuthProvider.GOOGLE,
          providerId: providerId ? String(providerId) : null,
          role: Role.USER,
          isActive: true,
        },
      });
    } else if (!user.providerId && providerId) {
      // Liên kết providerId nếu tài khoản local trước đó chưa gắn Google ID
      user = await this.prisma.user.update({
        where: { id: user.id },
        data: { providerId: String(providerId) },
      });
    }

    const payload = {
      sub: user.id.toString(),
      email: user.email,
      role: user.role,
    };

    const accessToken = this.jwtService.generateAccessToken(payload);
    const refreshToken = this.jwtService.generateRefreshToken(payload);

    await this.saveRefreshToken(user.id.toString(), refreshToken);

    try {
      const clientIp = req?.ip;
      const userAgent =
        typeof req?.headers?.['user-agent'] === 'string' ? req.headers['user-agent'] : undefined;

      await this.notificationsService.onUserLogin({
        user: { id: user.id, fullName: user.fullName, role: user.role },
        ip: clientIp,
        userAgent,
        isNewGoogleUser,
      });
    } catch {
      // Bỏ qua lỗi thông báo
    }

    return {
      accessToken,
      refreshToken,
      user: this.sanitizeUser(user),
    };
  }

  private sanitizeUser<T extends { passwordHash?: unknown }>(user: T): Omit<T, 'passwordHash'> {
    const clean = { ...user };
    delete clean.passwordHash;
    return clean;
  }

  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  private async saveRefreshToken(userId: string, token: string): Promise<void> {
    const refreshTime = this.configService.getOrThrow<string>('JWT_REFRESH_EXPIRES_IN');
    const expiresAt = new Date(Date.now() + ms(refreshTime as StringValue));

    await this.prisma.refreshToken.create({
      data: {
        userId,
        tokenHash: this.hashToken(token),
        expiresAt,
      },
    });
  }

  async refreshToken(refreshToken: string): Promise<IAuthResult> {
    if (!refreshToken) {
      throw new UnauthorizedException('Refresh token is required');
    }

    try {
      const payload = this.jwtService.verifyRefreshToken(refreshToken);
      const tokenHash = this.hashToken(refreshToken);
      const refreshTime = this.configService.getOrThrow<string>('JWT_REFRESH_EXPIRES_IN');
      const expiresAt = new Date(Date.now() + ms(refreshTime as StringValue));

      let detectedReuse = false;
      const rotationResult = await this.prisma.$transaction(async (tx) => {
        const storedToken = await tx.refreshToken.findFirst({
          where: {
            userId: payload.sub,
            tokenHash,
          },
        });

        if (!storedToken) {
          throw new UnauthorizedException('Invalid refresh token');
        }

        if (storedToken.revoked) {
          detectedReuse = true;
          throw new UnauthorizedException('Refresh token has been revoked. All sessions terminated.');
        }

        if (storedToken.expiresAt < new Date()) {
          throw new UnauthorizedException('Refresh token expired');
        }

        const claimed = await tx.refreshToken.updateMany({
          where: { id: storedToken.id, revoked: false },
          data: { revoked: true },
        });

        if (claimed.count === 0) {
          detectedReuse = true;
          throw new UnauthorizedException('Refresh token has been revoked. All sessions terminated.');
        }

        const user = await tx.user.findUnique({ where: { id: payload.sub } });
        if (!user || !user.isActive) {
          throw new UnauthorizedException('User is not active or not found');
        }

        const newPayload = {
          sub: user.id.toString(),
          email: user.email,
          role: user.role,
        };

        const newAccessToken = this.jwtService.generateAccessToken(newPayload);
        const newRefreshToken = this.jwtService.generateRefreshToken(newPayload);

        await tx.refreshToken.create({
          data: {
            userId: user.id.toString(),
            tokenHash: this.hashToken(newRefreshToken),
            expiresAt,
          },
        });

        return {
          accessToken: newAccessToken,
          refreshToken: newRefreshToken,
          user: this.sanitizeUser(user),
        };
      });

      if (detectedReuse) {
        await this.revokeAllUserTokens(payload.sub);
        await this.jwtService.revokeUserAccessTokensFromNow(payload.sub);
        this.notificationsService.onSessionsRevoked(payload.sub).catch(() => {});
      }

      return rotationResult;
    } catch (e) {
      if (e instanceof UnauthorizedException) {
        if (e.message.includes('All sessions terminated')) {
          try {
            const payload = this.jwtService.verifyRefreshToken(refreshToken);
            await this.revokeAllUserTokens(payload.sub);
            await this.jwtService.revokeUserAccessTokensFromNow(payload.sub);
            this.notificationsService.onSessionsRevoked(payload.sub).catch(() => {});
          } catch {
            // Bỏ qua nếu không verify được payload
          }
        }
        throw e;
      }
      throw new UnauthorizedException('Invalid or expired refresh token');
    }
  }

  async logout(refreshToken?: string, accessToken?: string): Promise<void> {
    if (refreshToken) {
      await this.revokeToken(refreshToken);
    }
    if (accessToken) {
      await this.jwtService.blacklistAccessToken(accessToken);
    }
  }

  async revokeToken(refreshToken: string): Promise<void> {
    if (!refreshToken) return;
    const tokenHash = this.hashToken(refreshToken);
    await this.prisma.refreshToken.updateMany({
      where: { tokenHash },
      data: { revoked: true },
    });
  }

  async revokeAllUserTokens(userId: string): Promise<void> {
    await this.prisma.refreshToken.updateMany({
      where: { userId },
      data: { revoked: true },
    });
    await this.jwtService.revokeUserAccessTokensFromNow(userId);
  }
}
