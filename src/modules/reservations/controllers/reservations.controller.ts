import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { ReservationsService } from '../services/reservations.service';
import { ReservationAvailabilityService } from '../services/reservation-availability.service';
import { ReservationBillingService } from '../services/reservation-billing.service';
import { CreateReservationDto } from '../dto/create-reservation.dto';
import { QueryAvailableSlotsDto } from '../dto/query-available-slots.dto';
import { QueryReservationDto } from '../dto/query-reservation.dto';
import { QueryMyReservationsDto } from '../dto/query-my-reservations.dto';
import { UpdatePreOrdersDto } from '../dto/update-preorders.dto';
import { ResponseMessage } from 'src/core/common/decorators/response-message.decorator';
import { Public } from 'src/core/common/decorators/public.decorator';
import { CurrentUser } from 'src/core/common/decorators/current-user.decorator';
import { JwtAuthGuard } from 'src/core/common/guards/jwt-auth.guard';
import { RolesGuard } from 'src/core/common/guards/roles.guard';
import { Roles } from 'src/core/common/decorators/roles.decorator';
import { Role } from '@prisma/client';
import { UpdateReservationStatusDto } from '../dto/update-reservation-status.dto';
import { SettleBillDto } from '../dto/settle-bill.dto';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';

@ApiTags('Reservations')
@Controller('reservations')
export class ReservationsController {
  constructor(
    private readonly reservationsService: ReservationsService,
    private readonly availabilityService: ReservationAvailabilityService,
    private readonly billingService: ReservationBillingService,
  ) {}

  @Post()
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.CREATED)
  @ResponseMessage('Đặt bàn trực tuyến thành công.')
  async createReservation(
    @Body() dto: CreateReservationDto,
    @Req() req: Request,
    @CurrentUser() user?: ICurrentUser,
  ): Promise<Record<string, unknown>> {
    return this.reservationsService.createReservation(dto, user, req.ip);
  }

  @Get('available-slots')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Lấy danh sách khung giờ phục vụ thành công.')
  async getAvailableSlots(@Query() query: QueryAvailableSlotsDto) {
    return this.availabilityService.getAvailableSlots(query);
  }

  @Get('my-history')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Lấy lịch sử đặt bàn của bạn thành công.')
  async getMyReservations(
    @Query() query: QueryMyReservationsDto,
    @CurrentUser() user: ICurrentUser,
  ) {
    return this.reservationsService.getMyReservations(query, user);
  }

  @Get()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.USER, Role.STAFF, Role.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Lấy danh sách đơn đặt bàn thành công.')
  async getReservations(
    @Query() query: QueryReservationDto,
    @CurrentUser() user: ICurrentUser,
  ) {
    return this.reservationsService.getReservations(query, user);
  }

  @Get(':code/qr.png')
  @Public()
  async getReservationQrPng(
    @Param('code') code: string,
    @Query('sig') sig: string | undefined,
    @Res() res: Response,
  ) {
    const buffer = await this.reservationsService.getReservationQrPng(code, sig);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.status(HttpStatus.OK).send(buffer);
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.USER, Role.STAFF, Role.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Lấy thông tin chi tiết đặt bàn thành công.')
  async getReservationById(
    @Param('id') id: string,
    @CurrentUser() user: ICurrentUser,
  ) {
    return this.reservationsService.getReservationById(id, user);
  }

  @Patch(':id/cancel')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.USER, Role.STAFF, Role.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Hủy đặt bàn thành công.')
  async cancelReservation(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: ICurrentUser,
    @Body('reason') reason?: string,
  ) {
    return this.reservationsService.cancelReservation(id, reason, user);
  }

  @Get(':id/pre-orders')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.USER, Role.STAFF, Role.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Lấy danh sách món ăn đặt trước thành công.')
  async getPreOrders(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: ICurrentUser,
  ) {
    return this.reservationsService.getPreOrders(id, user);
  }

  @Put(':id/pre-orders')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.USER, Role.STAFF, Role.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Cập nhật món ăn đặt trước thành công.')
  async updatePreOrders(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePreOrdersDto,
    @CurrentUser() user: ICurrentUser,
  ) {
    return this.reservationsService.addOrUpdatePreOrders(id, dto.items, user);
  }

  @Patch(':id/status')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.STAFF, Role.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Cập nhật trạng thái đặt bàn thành công.')
  async updateReservationStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateReservationStatusDto,
    @CurrentUser() user: ICurrentUser,
  ) {
    return this.reservationsService.updateReservationStatus(id, dto, user);
  }

  @Post('check-in-qr')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.STAFF, Role.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Check-in khách vào bàn thành công.')
  async checkInQr(
    @Body('reservationCode') reservationCode: string,
    @CurrentUser() user: ICurrentUser,
  ) {
    return this.reservationsService.checkInQr(reservationCode, user);
  }

  @Get(':id/bill')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.USER, Role.STAFF, Role.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Lấy thông tin hóa đơn quyết toán đặt bàn thành công.')
  async getReservationBill(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: ICurrentUser,
  ) {
    return this.billingService.getReservationBill(id, user);
  }

  @Post(':id/settle')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.STAFF, Role.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Quyết toán hóa đơn đặt bàn thành công.')
  async settleReservationBill(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SettleBillDto,
    @Req() req: Request,
    @CurrentUser() user: ICurrentUser,
  ) {
    return this.billingService.settleReservationBill(id, dto, user, req.ip);
  }
}
