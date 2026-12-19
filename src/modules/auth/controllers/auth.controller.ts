import { Body, Controller, HttpCode, HttpStatus, Post, Get, Req, UseGuards, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Role } from '@prisma/client';
import { Throttle } from '@nestjs/throttler';
import { AuthService } from '../services/auth.service';
import { AuthCookieService } from '../services/auth-cookie.service';
import { RegisterDto } from '../dtos/register.dto';
import { LoginDto } from '../dtos/login.dto';
import { RequestRegisterOtpDto } from '../dtos/request-register-otp.dto';
import { ResendOtpDto } from '../dtos/resend-otp.dto';
import { ForgotPasswordDto } from '../dtos/forgot-password.dto';
import { ResetPasswordDto } from '../dtos/reset-password.dto';
import { Public } from 'src/core/common/decorators/public.decorator';
import { ResponseMessage } from 'src/core/common/decorators/response-message.decorator';
import { GoogleAuthGuard } from 'src/core/common/guards/google-auth.guard';
import { ConfigService } from '@nestjs/config';
import { trimTrailingSlashes } from 'src/core/common/helpers/url.helper';

const GOOGLE_ROLE_LANDING_PATHS: Record<Role, string> = {
  [Role.ADMIN]: '/admin',
  [Role.STAFF]: '/staff',
  [Role.KITCHEN]: '/kitchen',
  [Role.USER]: '/',
};

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly authCookieService: AuthCookieService,
    private readonly configService: ConfigService,
  ) { }

  @Public()
  @Throttle({ default: { limit: 3, ttl: 60000 } }) // Tối đa 3 lần yêu cầu OTP / 1 phút
  @ResponseMessage('OTP đã được gửi thành công')
  @Post('register/request-otp')
  @HttpCode(HttpStatus.OK)
  async requestOtp(@Body() body: RequestRegisterOtpDto) {
    return this.authService.requestOtp(body);
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60000 } }) // Tối đa 5 lần đăng ký / 1 phút
  @ResponseMessage('Đăng ký thành công')
  @Post('register')
  @HttpCode(HttpStatus.CREATED)
  async register(
    @Body() body: RegisterDto,
    @Res({ passthrough: true }) res: Response
  ) {
    const result = await this.authService.register(body);
    this.authCookieService.setAuthCookies(res, result.accessToken, result.refreshToken);
    return { user: result.user };
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60000 } }) // Tối đa 5 lần đăng nhập / 1 phút
  @ResponseMessage('Đăng nhập thành công')
  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(
    @Body() body: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response
  ) {
    const clientIp = req.ip;
    const userAgent =
      typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined;

    const result = await this.authService.login(body, { ip: clientIp, userAgent });
    this.authCookieService.setAuthCookies(res, result.accessToken, result.refreshToken);
    return { user: result.user };
  }

  @Public()
  @Throttle({ default: { limit: 20, ttl: 60000 } }) // Giới hạn 20 lần xoay vòng token / 1 phút
  @ResponseMessage('Cấp lại token thành công')
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response
  ) {
    const cookies = req.cookies as Record<string, unknown> | undefined;
    const oldRefreshToken = typeof cookies?.refreshToken === 'string' ? cookies.refreshToken : '';
    const result = await this.authService.refreshToken(oldRefreshToken);
    this.authCookieService.setAuthCookies(res, result.accessToken, result.refreshToken);
    return { user: result.user };
  }

  @Public()
  @Throttle({ default: { limit: 3, ttl: 60000 } }) // Tối đa 3 lần yêu cầu quên mật khẩu / 1 phút
  @ResponseMessage('Yêu cầu đặt lại mật khẩu thành công')
  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  async forgotPassword(@Body() body: ForgotPasswordDto) {
    return this.authService.forgotPassword(body);
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60000 } }) // Tối đa 5 lần đặt lại mật khẩu / 1 phút
  @ResponseMessage('Đặt lại mật khẩu thành công')
  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  async resetPassword(@Body() body: ResetPasswordDto) {
    return this.authService.resetPassword(body);
  }

  @Public()
  @Throttle({ default: { limit: 3, ttl: 60000 } }) // Tối đa 3 lần gửi lại OTP / 1 phút
  @ResponseMessage('OTP mới đã được gửi thành công')
  @Post('resend-otp')
  @HttpCode(HttpStatus.OK)
  async resendOtp(@Body() body: ResendOtpDto) {
    return this.authService.resendOtp(body);
  }

  @ResponseMessage('Đăng xuất thành công')
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  async logout(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response
  ) {
    const cookies = req.cookies as Record<string, unknown> | undefined;
    const oldRefreshToken =
      typeof cookies?.refreshToken === 'string' ? cookies.refreshToken : undefined;
    const authHeader = req.headers.authorization;
    const bearerToken =
      typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : undefined;
    const cookieAccessToken =
      typeof cookies?.accessToken === 'string' ? cookies.accessToken : undefined;
    const accessToken = bearerToken || cookieAccessToken;

    await this.authService.logout(oldRefreshToken, accessToken);

    this.authCookieService.clearAuthCookies(res);
    return null;
  }

  @Public()
  @Get('google')
  @UseGuards(GoogleAuthGuard)
  async googleAuth() {
    // Guard sẽ chuyển hướng sang trang đăng nhập Google
  }

  @Public()
  @Get('google/callback')
  @UseGuards(GoogleAuthGuard)
  async googleAuthRedirect(@Req() req: Request, @Res() res: Response) {
    const result = await this.authService.googleLogin(req);
    this.authCookieService.setAuthCookies(res, result.accessToken, result.refreshToken);

    const frontendUrl = trimTrailingSlashes(this.configService.getOrThrow<string>('APP_PUBLIC_URL'));
    const userRole = result.user.role;
    const landingPath =
      typeof userRole === 'string' && Object.prototype.hasOwnProperty.call(GOOGLE_ROLE_LANDING_PATHS, userRole)
        ? GOOGLE_ROLE_LANDING_PATHS[userRole as Role]
        : '/';
    return res.redirect(`${frontendUrl}${landingPath}`);
  }
}
