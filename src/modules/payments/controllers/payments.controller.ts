import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { PaymentProvider, Role } from '@prisma/client';
import type { Request, Response } from 'express';
import { CurrentUser } from 'src/core/common/decorators/current-user.decorator';
import { Public } from 'src/core/common/decorators/public.decorator';
import { ResponseMessage } from 'src/core/common/decorators/response-message.decorator';
import { Roles } from 'src/core/common/decorators/roles.decorator';
import { JwtAuthGuard } from 'src/core/common/guards/jwt-auth.guard';
import { RolesGuard } from 'src/core/common/guards/roles.guard';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';
import { CreatePaymentDto } from '../dto/create-payment.dto';
import { QueryPaymentDto } from '../dto/query-payment.dto';
import type { MomoCallbackRawPayload } from '../services/momo-gateway.service';
import type { SepayIpnPayload } from '../services/sepay-gateway.service';
import { PaymentsService } from '../services/payments.service';

@ApiTags('Payments')
@Controller('payments')
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Post('create')
  @Public()
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Khởi tạo link thanh toán trực tuyến (MoMo/SePay)' })
  @ResponseMessage('Khởi tạo giao dịch thanh toán thành công.')
  async createPayment(
    @Body() dto: CreatePaymentDto,
    @Req() req: Request,
    @CurrentUser() user?: ICurrentUser,
  ) {
    return this.paymentsService.createPayment(dto, user, req.ip);
  }

  @Post('momo/ipn')
  @Public()
  @ApiOperation({ summary: 'Webhook IPN nhận kết quả thanh toán từ MoMo' })
  async handleMomoIpn(@Body() payload: MomoCallbackRawPayload, @Res() res: Response) {
    const result = await this.paymentsService.handleMomoIpn(payload);
    if (!result.accepted) {
      return res.status(HttpStatus.BAD_REQUEST).json({ message: result.reason });
    }
    return res.status(HttpStatus.NO_CONTENT).send();
  }

  @Post('sepay/ipn')
  @Public()
  @ApiOperation({ summary: 'Webhook IPN nhận kết quả thanh toán từ SePay' })
  async handleSepayIpn(
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Body() payload: SepayIpnPayload,
    @Res() res: Response,
  ) {
    const result = await this.paymentsService.handleSepayIpn(headers, payload);
    if (!result.accepted) {
      if (result.reason === 'INVALID_SECRET_KEY') {
        return res.status(HttpStatus.UNAUTHORIZED).json({ error: 'Unauthorized' });
      }
      return res.status(HttpStatus.BAD_REQUEST).json({ success: false, reason: result.reason });
    }
    return res.status(HttpStatus.OK).json({ success: true });
  }

  @Get('momo/verify')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Xác thực chữ ký Return URL khi khách quay về từ MoMo' })
  @ResponseMessage('Xác thực kết quả thanh toán MoMo thành công.')
  async verifyMomoReturn(@Query() query: Record<string, unknown>) {
    return this.paymentsService.verifyReturn(PaymentProvider.MOMO, query);
  }

  @Get('sepay/verify')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Xác thực Return URL khi khách quay về từ SePay' })
  @ResponseMessage('Xác thực kết quả thanh toán SePay thành công.')
  async verifySepayReturn(@Query() query: Record<string, unknown>) {
    return this.paymentsService.verifyReturn(PaymentProvider.SEPAY, query);
  }

  @Get()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.USER, Role.STAFF, Role.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Tra cứu lịch sử giao dịch theo đơn mang về hoặc đơn đặt bàn' })
  @ResponseMessage('Lấy danh sách giao dịch thanh toán thành công.')
  async getPaymentsByTarget(
    @Query() query: QueryPaymentDto,
    @CurrentUser() user: ICurrentUser,
  ) {
    return this.paymentsService.getPaymentsByTarget(query, user);
  }

  @Post(':transactionCode/cancel')
  @Public()
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Hủy giao dịch thanh toán đang chờ (khi khách hủy hoặc cổng báo lỗi)' })
  @ResponseMessage('Đã cập nhật trạng thái hủy giao dịch thanh toán.')
  async cancelPendingPayment(
    @Param('transactionCode') transactionCode: string,
    @CurrentUser() user?: ICurrentUser,
  ) {
    return this.paymentsService.cancelPendingPayment(transactionCode, user);
  }

  @Get(':transactionCode')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Tra cứu chi tiết và trạng thái giao dịch thanh toán' })
  @ResponseMessage('Lấy thông tin giao dịch thanh toán thành công.')
  async getTransactionByCode(
    @Param('transactionCode') transactionCode: string,
    @CurrentUser() user?: ICurrentUser,
  ) {
    return this.paymentsService.getTransactionByCode(transactionCode, user);
  }
}
