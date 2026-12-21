import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from 'src/prisma/prisma.service';
import { CreateReservationDto, PreOrderItemDto } from '../dto/create-reservation.dto';
import { QueryReservationDto } from '../dto/query-reservation.dto';
import { QueryMyReservationsDto, ReservationTimeline } from '../dto/query-my-reservations.dto';
import { PaginationMetaDto } from 'src/core/dto/api-response.dto';
import {
  PaymentPurpose,
  PaymentStatus,
  ReservationStatus,
  Prisma,
  Role,
} from '@prisma/client';
import { TablesService } from 'src/modules/tables/services/tables.service';
import { UpdateReservationStatusDto } from '../dto/update-reservation-status.dto';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';
import {
  assertBranchAccess,
  resolveScopedBranchId,
} from 'src/core/common/helpers/branch-access.helper';
import { TableLockService } from 'src/modules/tables/services/table-lock.service';
import { TablesGateway } from 'src/gateway/tables.gateway';
import { PaymentsService } from 'src/modules/payments/services/payments.service';
import {
  ACTIVE_RESERVATION_STATUSES,
  MAX_RESERVATION_TABLES,
  VALID_RESERVATION_TRANSITIONS,
  generateReservationCode,
  getLocalNow,
  getReservationTableIds,
  hasReservationStarted,
  toDateOnly,
  timeStringToMinutes,
} from '../helpers/reservation.helper';
import { ReservationAvailabilityService } from './reservation-availability.service';

import { MailService } from 'src/mail/mail.service';
import { DineInService } from 'src/modules/dine-in/services/dine-in.service';
import { NotificationsService } from 'src/modules/notifications/services/notifications.service';
import { Logger } from '@nestjs/common';
import {
  RESERVATION_FULL_INCLUDE,
  RESERVATION_LIST_INCLUDE,
  RESERVATION_WITH_USER_INCLUDE,
  enrichMyReservationItem,
} from '../helpers/reservation-bill.helper';
import {
  cancelStaleAwaitingReservationsInTx,
  dispatchReservationStatusSideEffects,
  extractAssignTableIds,
  extractRequestedTableIds,
  validateAssignedTablesInTx,
  validateSelectedTablesForBooking,
} from '../helpers/reservation-lifecycle.helper';
import {
  generateReservationQrPngBuffer,
  verifyReservationQrSignature,
} from '../helpers/reservation-qr.helper';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const EDITABLE_STATUSES: ReservationStatus[] = [ReservationStatus.PENDING, ReservationStatus.CONFIRMED];
const ORDER_ALLOWED_STATUSES: ReservationStatus[] = [
  ReservationStatus.PENDING,
  ReservationStatus.CONFIRMED,
];

@Injectable()
export class ReservationsService {
  private readonly logger = new Logger(ReservationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly availability: ReservationAvailabilityService,
    private readonly tableLockService: TableLockService,
    private readonly tablesGateway: TablesGateway,
    private readonly tablesService: TablesService,
    private readonly mailService: MailService,
    private readonly dineInService: DineInService,
    private readonly paymentsService: PaymentsService,
    private readonly notificationsService: NotificationsService,
    private readonly configService: ConfigService,
  ) {}

  async createReservation(
    dto: CreateReservationDto,
    user?: ICurrentUser,
    rawClientIp?: string,
  ) {
    const branch = await this.availability.getBranchContext(dto.branchId);
    const window = this.availability.validateBookingTime(
      branch,
      dto.reservationDate,
      dto.reservationTime,
      dto.durationMinutes,
    );
    const reqMins = timeStringToMinutes(dto.reservationTime);
    const maxCombinableCapacity = branch.tables
      .map((t) => t.tableType.capacity)
      .sort((a, b) => b - a)
      .slice(0, MAX_RESERVATION_TABLES)
      .reduce((sum, cap) => sum + cap, 0);

    if (maxCombinableCapacity < dto.guestCount) {
      throw new BadRequestException(
        `Chi nhánh không đủ bàn phù hợp cho ${dto.guestCount} khách (ghép tối đa ${MAX_RESERVATION_TABLES} bàn). Vui lòng liên hệ hotline ${branch.phone} để đặt tiệc.`,
      );
    }

    const requestedTableIds = extractRequestedTableIds(dto);
    const selectedTables = await validateSelectedTablesForBooking(
      branch.tables,
      requestedTableIds,
      dto,
      user,
      this.tableLockService,
    );

    const preOrderLines = await this.resolvePreOrderLines(dto.branchId, dto.preOrders);
    const requiresOnlineDeposit = Boolean(dto.paymentProvider && preOrderLines.length > 0);
    const initialStatus = requiresOnlineDeposit
      ? ReservationStatus.AWAITING_PAYMENT
      : ReservationStatus.PENDING;
    const reservationCode = generateReservationCode(dto.reservationDate);
    const phone = dto.customerPhone.trim();

    let createdId: string;
    try {
      createdId = await this.prisma.$transaction(
        async (tx) => {
          if (user) {
            await cancelStaleAwaitingReservationsInTx(tx, dto.branchId, user.id);
          }

          const reservations = await this.availability.getActiveReservations(dto.branchId, dto.reservationDate, tx);
          const overlapping = this.availability.filterOverlapping(reservations, reqMins, window.slotDuration);

          if (overlapping.some((r) => r.customerPhone === phone || (user && r.userId === user.id))) {
            throw new BadRequestException('Bạn đã có một đơn đặt bàn trùng khung giờ này tại chi nhánh.');
          }

          this.assertBookingSlotCapacity(
            branch.tables,
            selectedTables,
            reservations,
            overlapping,
            dto.guestCount,
            reqMins,
            window.slotDuration,
          );

          const primaryTable = selectedTables[0];
          const reservation = await tx.reservation.create({
            data: {
              reservationCode,
              branchId: dto.branchId,
              userId: user?.id || null,
              tableId: primaryTable ? primaryTable.id : null,
              tableTypeId: primaryTable ? primaryTable.tableTypeId : (dto.tableTypeId ?? null),
              customerName: dto.customerName.trim(),
              customerPhone: phone,
              customerEmail: dto.customerEmail,
              guestCount: dto.guestCount,
              reservationDate: toDateOnly(dto.reservationDate),
              reservationTime: dto.reservationTime,
              slotDurationMinutes: window.slotDuration,
              specialNotes: dto.specialNotes,
              status: initialStatus,
              ...(selectedTables.length > 0
                ? { reservationTables: { create: selectedTables.map((t) => ({ tableId: t.id })) } }
                : {}),
              ...(preOrderLines.length > 0 ? { orders: { create: preOrderLines } } : {}),
            },
            select: { id: true },
          });

          return reservation.id;
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10000,
          timeout: 15000,
        },
      );
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2034') {
        throw new ConflictException('Khung giờ vừa có người đặt, vui lòng thử lại.');
      }
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2028') {
        throw new ConflictException('Hệ thống đang xử lý nhiều yêu cầu đặt bàn, vui lòng thử lại sau giây lát.');
      }
      throw err;
    }

    const created = await this.prisma.reservation.findUnique({
      where: { id: createdId },
      include: RESERVATION_FULL_INCLUDE,
    });

    if (!created) {
      throw new BadRequestException('Không thể hoàn tất tạo đơn đặt bàn.');
    }

    // Đặt cọc online: giữ bàn ở trạng thái khóa tạm 15 phút cho tới khi cổng thanh toán xác nhận
    if (requiresOnlineDeposit && dto.paymentProvider) {
      return this.initiateOnlineDepositForReservation(created, dto, requestedTableIds, user, rawClientIp);
    }

    await this.dispatchCreatedReservationSideEffects(dto, created, requestedTableIds, user);

    return created;
  }

  private async dispatchCreatedReservationSideEffects(
    dto: CreateReservationDto,
    created: Prisma.ReservationGetPayload<{ include: typeof RESERVATION_FULL_INCLUDE }>,
    requestedTableIds: string[],
    user?: ICurrentUser,
  ): Promise<void> {
    if (requestedTableIds.length > 0 && user) {
      await this.tableLockService.consumeSlotLocks(
        dto.branchId,
        requestedTableIds,
        dto.reservationDate,
        dto.reservationTime,
        user.id,
      );
      this.tablesGateway.notifyTablesReserved({
        branchId: dto.branchId,
        tableIds: requestedTableIds,
        date: dto.reservationDate,
        time: dto.reservationTime,
      });
    }

    try {
      this.tablesGateway.notifyReservationCreated(dto.branchId, created);
    } catch {
      // Bỏ qua lỗi socket nếu có
    }

    this.notificationsService.onReservationCreated(created).catch((err) => {
      this.logger.error(
        `[Notification] Gửi cảnh báo đặt bàn mới cho nhân viên thất bại (${created.reservationCode}):`,
        err,
      );
    });
  }

  private assertBookingSlotCapacity(
    branchTables: Parameters<ReservationAvailabilityService['countRemainingTables']>[0],
    selectedTables: Array<{ id: string; tableNumber: string }>,
    reservations: Parameters<ReservationAvailabilityService['countRemainingTables']>[1],
    overlapping: Parameters<ReservationAvailabilityService['countRemainingTables']>[1],
    guestCount: number,
    reqMins: number,
    slotDuration: number,
  ): void {
    if (selectedTables.length > 0) {
      for (const table of selectedTables) {
        if (overlapping.some((r) => getReservationTableIds(r).includes(table.id))) {
          throw new BadRequestException(`Bàn ${table.tableNumber} đã được đặt trong khung giờ này.`);
        }
      }
      return;
    }

    if (
      this.availability.countRemainingTables(
        branchTables,
        reservations,
        guestCount,
        reqMins,
        slotDuration,
      ) <= 0
    ) {
      throw new BadRequestException('Khung giờ này đã kín bàn phù hợp. Vui lòng chọn khung giờ khác.');
    }
  }

  private async initiateOnlineDepositForReservation<T extends { id: string }>(
    created: T,
    dto: CreateReservationDto,
    requestedTableIds: string[],
    user?: ICurrentUser,
    rawClientIp?: string,
  ) {
    let paymentRes: Awaited<ReturnType<PaymentsService['createPayment']>>;
    try {
      paymentRes = await this.paymentsService.createPayment(
        {
          provider: dto.paymentProvider!,
          purpose: PaymentPurpose.RESERVATION_DEPOSIT,
          reservationId: created.id,
        },
        user,
        rawClientIp,
      );
    } catch (err) {
      await this.prisma.reservation.updateMany({
        where: { id: created.id, status: ReservationStatus.AWAITING_PAYMENT },
        data: {
          status: ReservationStatus.CANCELLED,
          cancelledReason: 'Không thể khởi tạo giao dịch thanh toán cọc.',
        },
      });
      throw err;
    }

    if (requestedTableIds.length > 0 && user) {
      await this.tableLockService.extendSlotLocks(
        dto.branchId,
        requestedTableIds,
        dto.reservationDate,
        dto.reservationTime,
        user.id,
        900,
      );
    }

    return {
      ...created,
      payment: paymentRes,
      payUrl: paymentRes.payUrl,
    };
  }

  /**
   * Chuẩn hóa danh sách món gọi trước theo thực đơn & giá riêng của chi nhánh
   */
  private async resolvePreOrderLines(branchId: string, items?: PreOrderItemDto[]) {
    if (!items || items.length === 0) return [];

    const branchMenuItems = await this.prisma.branchMenuItem.findMany({
      where: {
        branchId,
        menuItemId: { in: items.map((i) => i.menuItemId) },
        isActive: true,
        isAvailable: true,
        menuItem: { isActive: true },
      },
      include: { menuItem: true },
    });

    const priceMap = new Map<string, number>();
    for (const bmi of branchMenuItems) {
      const price = bmi.priceOverride !== null ? Number(bmi.priceOverride) : Number(bmi.menuItem.price);
      priceMap.set(bmi.menuItemId, price);
    }

    return items.map((item) => {
      const unitPrice = priceMap.get(item.menuItemId);
      if (unitPrice === undefined) {
        throw new BadRequestException('Món ăn không tồn tại hoặc tạm ngưng phục vụ tại chi nhánh này.');
      }
      return { menuItemId: item.menuItemId, quantity: item.quantity, unitPrice, note: item.note };
    });
  }

  async getReservations(query: QueryReservationDto, user?: ICurrentUser) {
    if (!user || user.role === Role.KITCHEN) {
      throw new ForbiddenException('Bạn không có quyền truy cập danh sách đặt bàn.');
    }

    const where: Prisma.ReservationWhereInput = {};

    if (user.role === Role.USER) {
      where.userId = user.id;
    } else {
      const scopedBranchId = resolveScopedBranchId(
        user,
        query.branchId,
        'Tài khoản nhân viên chưa được gán chi nhánh làm việc.',
      );
      if (scopedBranchId) {
        where.branchId = scopedBranchId;
      }
    }

    if (query.status) {
      where.status = query.status;
    } else {
      where.status = { not: ReservationStatus.AWAITING_PAYMENT };
    }

    if (query.search && query.search.trim()) {
      const term = query.search.trim();
      where.OR = [
        { reservationCode: { contains: term, mode: 'insensitive' } },
        { customerName: { contains: term, mode: 'insensitive' } },
        { customerPhone: { contains: term, mode: 'insensitive' } },
      ];
    }

    if (query.fromDate || query.toDate) {
      where.reservationDate = {};
      if (query.fromDate) {
        where.reservationDate.gte = new Date(`${query.fromDate}T00:00:00.000Z`);
      }
      if (query.toDate) {
        where.reservationDate.lte = new Date(`${query.toDate}T23:59:59.999Z`);
      }
    }

    const page = query.page || 1;
    const limit = query.limit || 10;
    const skip = (page - 1) * limit;

    const [items, totalItems] = await Promise.all([
      this.prisma.reservation.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ reservationDate: 'desc' }, { reservationTime: 'desc' }],
        include: RESERVATION_LIST_INCLUDE,
      }),
      this.prisma.reservation.count({ where }),
    ]);

    return {
      items,
      meta: new PaginationMetaDto(page, limit, totalItems),
    };
  }

  async getMyReservations(query: QueryMyReservationsDto, user: ICurrentUser) {
    const where: Prisma.ReservationWhereInput = {
      userId: user.id,
    };

    const todayStart = toDateOnly(getLocalNow().date);

    let orderBy: Prisma.ReservationOrderByWithRelationInput[] = [
      { reservationDate: 'desc' },
      { reservationTime: 'desc' },
    ];

    if (query.timeline === ReservationTimeline.UPCOMING) {
      where.OR = [
        {
          status: { in: [ReservationStatus.PENDING, ReservationStatus.CONFIRMED] },
          reservationDate: { gte: todayStart },
        },
        { status: ReservationStatus.SEATED },
      ];
      orderBy = [{ reservationDate: 'asc' }, { reservationTime: 'asc' }];
    } else if (query.timeline === ReservationTimeline.PAST) {
      where.OR = [
        { status: { in: [ReservationStatus.COMPLETED, ReservationStatus.CANCELLED, ReservationStatus.NO_SHOW] } },
        {
          reservationDate: { lt: todayStart },
          status: { notIn: [ReservationStatus.SEATED, ReservationStatus.AWAITING_PAYMENT] },
        },
      ];
      orderBy = [{ reservationDate: 'desc' }, { reservationTime: 'desc' }];
    }

    const page = query.page || 1;
    const limit = query.limit || 10;
    const skip = (page - 1) * limit;

    const [items, totalItems] = await Promise.all([
      this.prisma.reservation.findMany({
        where,
        skip,
        take: limit,
        orderBy,
        include: RESERVATION_LIST_INCLUDE,
      }),
      this.prisma.reservation.count({ where }),
    ]);

    const qrConfig = {
      secret: this.configService.getOrThrow<string>('JWT_ACCESS_SECRET'),
      backendPublicUrl: this.configService.get<string>('BACKEND_PUBLIC_URL'),
      paymentCallbackBaseUrl: this.configService.get<string>('PAYMENT_CALLBACK_BASE_URL'),
    };
    const enrichedItems = items.map((r) => enrichMyReservationItem(r, EDITABLE_STATUSES, qrConfig));

    return {
      items: enrichedItems,
      meta: new PaginationMetaDto(page, limit, totalItems),
    };
  }

  async getReservationById(id: string, user?: ICurrentUser) {
    const orConditions: Prisma.ReservationWhereInput[] = [{ reservationCode: id }];
    if (UUID_REGEX.test(id)) {
      orConditions.unshift({ id });
    }

    const reservation = await this.prisma.reservation.findFirst({
      where: {
        OR: orConditions,
      },
      include: {
        ...RESERVATION_LIST_INCLUDE,
        branch: true,
      },
    });

    if (!reservation) {
      throw new NotFoundException('Không tìm thấy thông tin đặt bàn.');
    }

    if (!user || user.role === Role.KITCHEN) {
      throw new ForbiddenException('Bạn không có quyền truy cập thông tin đặt bàn này.');
    }

    if (user.role === Role.USER && reservation.userId !== user.id) {
      throw new ForbiddenException('Bạn không có quyền truy cập thông tin đặt bàn này.');
    }

    assertBranchAccess(
      user,
      reservation.branchId,
      'Bạn chỉ có quyền truy cập thông tin đặt bàn thuộc chi nhánh của mình.',
    );

    return reservation;
  }

  async cancelReservation(id: string, reason: string | undefined, user: ICurrentUser) {
    const reservation = await this.getReservationById(id, user);
    const isCustomer = user.role === Role.USER;

    if (!EDITABLE_STATUSES.includes(reservation.status)) {
      throw new BadRequestException('Chỉ có thể hủy đơn đang chờ xác nhận hoặc đã xác nhận.');
    }
    if (isCustomer && hasReservationStarted(reservation.reservationDate, reservation.reservationTime)) {
      throw new BadRequestException('Đã đến giờ hẹn, không thể hủy trực tuyến. Vui lòng liên hệ nhà hàng.');
    }

    const refundReason =
      reason || (isCustomer ? 'Khách hàng yêu cầu hủy đặt bàn.' : 'Nhà hàng hủy đặt bàn.');

    const updated = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.reservation.updateMany({
        where: { id: reservation.id, status: { in: EDITABLE_STATUSES } },
        data: {
          status: ReservationStatus.CANCELLED,
          cancelledReason: refundReason,
        },
      });
      if (claim.count !== 1) {
        throw new BadRequestException('Trạng thái đơn đặt bàn đã thay đổi, không thể hủy.');
      }

      await tx.paymentTransaction.updateMany({
        where: { reservationId: reservation.id, status: PaymentStatus.PENDING },
        data: { status: PaymentStatus.EXPIRED },
      });
      await this.paymentsService.markRefunded({ reservationId: reservation.id }, refundReason, tx);

      const refreshed = await tx.reservation.findUnique({
        where: { id: reservation.id },
        include: RESERVATION_LIST_INCLUDE,
      });
      if (!refreshed) {
        throw new NotFoundException('Không tìm thấy thông tin đặt bàn.');
      }
      return refreshed;
    });

    try {
      this.tablesGateway.notifyReservationUpdated(reservation.branchId, updated);
    } catch {
      // Bỏ qua lỗi socket nếu có
    }

    if (isCustomer) {
      this.notificationsService
        .onReservationCancelledByCustomer(updated, refundReason)
        .catch((err) => {
          this.logger.error(
            `[Notification] Gửi cảnh báo khách hủy đặt bàn cho nhân viên thất bại (${updated.reservationCode}):`,
            err,
          );
        });
    } else {
      this.notificationsService
        .onReservationCancelledByStaff(updated, refundReason)
        .catch((err) => {
          this.logger.error(
            `[Notification] Gửi thông báo nhà hàng hủy đặt bàn cho khách thất bại (${updated.reservationCode}):`,
            err,
          );
        });
    }

    return updated;
  }

  async getPreOrders(reservationId: string, user?: ICurrentUser) {
    const reservation = await this.getReservationById(reservationId, user);
    let totalEstimatedPrice = 0;
    const orders = (reservation.orders || []).map((o) => {
      const price = Number(o.unitPrice);
      totalEstimatedPrice += price * o.quantity;
      return {
        ...o,
        unitPrice: price,
        subtotal: price * o.quantity,
      };
    });

    return {
      reservationId: reservation.id,
      reservationCode: reservation.reservationCode,
      branchId: reservation.branchId,
      branchName: reservation.branch?.name,
      orders,
      totalEstimatedPrice,
    };
  }

  async addOrUpdatePreOrders(
    reservationId: string,
    items: PreOrderItemDto[],
    user?: ICurrentUser,
  ) {
    const reservation = await this.getReservationById(reservationId, user);

    if (reservation.status === ReservationStatus.SEATED) {
      throw new BadRequestException(
        'Khách đã nhận bàn, vui lòng gọi thêm món theo đợt tại bàn để chuyển thẳng xuống nhà bếp.',
      );
    }

    if (!ORDER_ALLOWED_STATUSES.includes(reservation.status)) {
      throw new BadRequestException('Đơn đặt bàn đã kết thúc hoặc đã bị hủy, không thể gọi thêm món.');
    }

    if (
      (reservation.status === ReservationStatus.PENDING || reservation.status === ReservationStatus.CONFIRMED) &&
      hasReservationStarted(reservation.reservationDate, reservation.reservationTime)
    ) {
      throw new BadRequestException('Đã qua giờ hẹn đặt bàn, vui lòng liên hệ nhà hàng để hỗ trợ.');
    }

    const paidDeposit = await this.prisma.paymentTransaction.findFirst({
      where: {
        reservationId: reservation.id,
        purpose: PaymentPurpose.RESERVATION_DEPOSIT,
        status: PaymentStatus.SUCCESS,
      },
      select: { id: true },
    });
    if (paidDeposit) {
      throw new BadRequestException(
        'Đơn đặt bàn đã thanh toán cọc món trước, không thể thay đổi danh sách món.',
      );
    }

    const lines = await this.resolvePreOrderLines(reservation.branchId, items);

    await this.prisma.$transaction(async (tx) => {
      await tx.reservationOrder.deleteMany({ where: { reservationId: reservation.id } });
      if (lines.length > 0) {
        await tx.reservationOrder.createMany({
          data: lines.map((line) => ({ ...line, reservationId: reservation.id })),
        });
      }
    });

    const updatedPreOrders = await this.getPreOrders(reservation.id, user);

    try {
      const fullUpdated = await this.prisma.reservation.findUnique({
        where: { id: reservation.id },
        include: {
          branch: true,
          table: true,
          orders: { include: { menuItem: true } },
        },
      });
      if (fullUpdated) {
        this.tablesGateway.notifyReservationUpdated(reservation.branchId, fullUpdated);
        if (!user || user.role === Role.USER) {
          this.notificationsService
            .onReservationPreOrderUpdated(fullUpdated, lines.length)
            .catch(() => {});
        }
      }
    } catch {
      // Bỏ qua lỗi socket nếu có
    }

    return updatedPreOrders;
  }

  async updateReservationStatus(
    id: string,
    dto: UpdateReservationStatusDto,
    user: ICurrentUser,
  ) {
    const reservation = await this.getReservationById(id, user);

    if (dto.status !== reservation.status) {
      const allowedNext = VALID_RESERVATION_TRANSITIONS[reservation.status];
      if (!allowedNext.includes(dto.status)) {
        throw new BadRequestException(
          `Không thể chuyển trạng thái đặt bàn từ ${reservation.status} sang ${dto.status}.`,
        );
      }
    } else if (!ACTIVE_RESERVATION_STATUSES.includes(reservation.status)) {
      throw new BadRequestException('Đơn đặt bàn đã kết thúc hoặc đang chờ thanh toán, không thể cập nhật.');
    }

    const requestedAssignIds = extractAssignTableIds(dto);

    const targetTableIds = requestedAssignIds ?? getReservationTableIds(reservation);
    const primaryTableId = targetTableIds[0] ?? null;

    let updated: Prisma.ReservationGetPayload<{
      include: typeof RESERVATION_WITH_USER_INCLUDE;
    }>;
    try {
      updated = await this.prisma.$transaction(
        async (tx) => {
          if (requestedAssignIds) {
            await validateAssignedTablesInTx(tx, this.availability, reservation, requestedAssignIds);
          }

          const claim = await tx.reservation.updateMany({
            where: { id: reservation.id, status: reservation.status },
            data: { status: dto.status },
          });
          if (claim.count !== 1) {
            throw new ConflictException('Trạng thái đơn đặt bàn vừa được cập nhật bởi thao tác khác.');
          }

          const result = await tx.reservation.update({
            where: { id: reservation.id },
            data: {
              ...(requestedAssignIds
                ? {
                    tableId: primaryTableId,
                    reservationTables: {
                      deleteMany: {},
                      create: requestedAssignIds.map((tableId) => ({ tableId })),
                    },
                  }
                : {}),
              ...(dto.status === ReservationStatus.CANCELLED && dto.note
                ? { cancelledReason: dto.note }
                : {}),
            },
            include: RESERVATION_WITH_USER_INCLUDE,
          });

          if (dto.status === ReservationStatus.CANCELLED || dto.status === ReservationStatus.NO_SHOW) {
            await tx.paymentTransaction.updateMany({
              where: { reservationId: reservation.id, status: PaymentStatus.PENDING },
              data: { status: PaymentStatus.EXPIRED },
            });
          }

          if (dto.status === ReservationStatus.CANCELLED) {
            await this.paymentsService.markRefunded(
              { reservationId: reservation.id },
              dto.note || 'Nhà hàng hủy đặt bàn',
              tx,
            );
          }

          return result;
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10000,
          timeout: 15000,
        },
      );
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2034') {
        throw new ConflictException('Dữ liệu bàn đang có thay đổi đồng thời, vui lòng thử lại.');
      }
      throw err;
    }

    await dispatchReservationStatusSideEffects(
      {
        notificationsService: this.notificationsService,
        mailService: this.mailService,
        tablesService: this.tablesService,
        dineInService: this.dineInService,
        tablesGateway: this.tablesGateway,
        logger: this.logger,
      },
      {
        previousStatus: reservation.status,
        branchId: reservation.branchId,
        customerName: reservation.customerName,
        reservationCode: reservation.reservationCode,
        dto,
        updated,
        targetTableIds,
        primaryTableId,
        user,
      },
    );

    return updated;
  }

  async checkInQr(reservationCode: string, user: ICurrentUser) {
    const reservation = await this.prisma.reservation.findUnique({
      where: { reservationCode },
    });
    if (!reservation) {
      throw new NotFoundException('Không tìm thấy thông tin đặt bàn với mã này.');
    }
    if (
      reservation.status !== ReservationStatus.PENDING &&
      reservation.status !== ReservationStatus.CONFIRMED
    ) {
      throw new BadRequestException('Đơn đặt bàn không ở trạng thái hợp lệ để check-in.');
    }
    return this.updateReservationStatus(
      reservation.id,
      { status: ReservationStatus.SEATED, note: 'Khách đã quét mã QR check-in tại quầy' },
      user,
    );
  }

  /**
   * Trả về ảnh PNG mã QR Check-in của đơn đặt bàn sau khi kiểm tra chữ ký HMAC hợp lệ.
   */
  async getReservationQrPng(reservationCode: string, sig?: string): Promise<Buffer> {
    const secret = this.configService.getOrThrow<string>('JWT_ACCESS_SECRET');
    if (!verifyReservationQrSignature(reservationCode, sig, secret)) {
      throw new ForbiddenException('Chữ ký mã QR không hợp lệ.');
    }

    const reservation = await this.prisma.reservation.findUnique({
      where: { reservationCode },
      select: { reservationCode: true, branchId: true },
    });

    if (!reservation) {
      throw new NotFoundException('Không tìm thấy thông tin đặt bàn.');
    }

    return generateReservationQrPngBuffer({
      reservationCode: reservation.reservationCode,
      branchId: reservation.branchId,
    });
  }
}
