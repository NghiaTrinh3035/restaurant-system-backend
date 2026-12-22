import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { TablesGateway } from 'src/gateway/tables.gateway';
import { MailService } from 'src/mail/mail.service';
import { NotificationsService } from 'src/modules/notifications/services/notifications.service';
import { CreatePickupOrderDto } from '../dtos/create-pickup-order.dto';
import { QueryPickupOrderDto } from '../dtos/query-pickup-order.dto';
import { UpdatePickupOrderStatusDto } from '../dtos/update-pickup-order-status.dto';
import { PaginationMetaDto } from 'src/core/dto/api-response.dto';
import { PaginationQueryDto } from 'src/core/dto/pagination-query.dto';
import {
  PaymentProvider,
  PaymentPurpose,
  PaymentStatus,
  PickupOrderStatus,
  Prisma,
  Role,
} from '@prisma/client';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';
import {
  assertBranchAccess,
  resolveScopedBranchId,
} from 'src/core/common/helpers/branch-access.helper';
import { PaymentsService } from 'src/modules/payments/services/payments.service';
import {
  generatePickupCode,
  getLocalNow,
  MIN_PICKUP_LEAD_TIME_MINUTES,
  timeStringToMinutes,
  toDateOnly,
} from '../helpers/pickup-order.helper';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PICKUP_PAYMENT_SUMMARY_INCLUDE = {
  select: {
    id: true,
    transactionCode: true,
    provider: true,
    status: true,
    amount: true,
    paidAt: true,
    refundedAt: true,
    refundReason: true,
  },
  orderBy: { createdAt: 'desc' as const },
} satisfies Prisma.PickupOrder$paymentsArgs;

const PICKUP_LIST_INCLUDE = {
  branch: { select: { id: true, name: true, phone: true, streetAddress: true } },
  items: { include: { menuItem: true } },
  payments: PICKUP_PAYMENT_SUMMARY_INCLUDE,
} satisfies Prisma.PickupOrderInclude;

const PICKUP_DETAIL_INCLUDE = {
  branch: true,
  items: { include: { menuItem: true } },
  payments: PICKUP_PAYMENT_SUMMARY_INCLUDE,
} satisfies Prisma.PickupOrderInclude;

const VALID_PICKUP_TRANSITIONS: Record<PickupOrderStatus, PickupOrderStatus[]> = {
  [PickupOrderStatus.PENDING]: [
    PickupOrderStatus.CONFIRMED,
    PickupOrderStatus.PREPARING,
    PickupOrderStatus.CANCELLED,
  ],
  [PickupOrderStatus.CONFIRMED]: [
    PickupOrderStatus.PREPARING,
    PickupOrderStatus.READY,
    PickupOrderStatus.COMPLETED,
    PickupOrderStatus.CANCELLED,
  ],
  [PickupOrderStatus.PREPARING]: [
    PickupOrderStatus.READY,
    PickupOrderStatus.COMPLETED,
    PickupOrderStatus.CANCELLED,
  ],
  [PickupOrderStatus.READY]: [
    PickupOrderStatus.COMPLETED,
    PickupOrderStatus.CANCELLED,
  ],
  [PickupOrderStatus.COMPLETED]: [],
  [PickupOrderStatus.CANCELLED]: [],
};

@Injectable()
export class PickupOrdersService {
  private readonly logger = new Logger(PickupOrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tablesGateway: TablesGateway,
    private readonly mailService: MailService,
    private readonly paymentsService: PaymentsService,
    private readonly notificationsService: NotificationsService,
  ) {}

  private buildQrPayload(order: {
    orderCode: string;
    branchId: string;
    pickupDate?: Date | string | null;
    pickupTime?: string | null;
    customerPhone?: string | null;
    customerName?: string | null;
  }): string {
    let dateStr = '';
    if (order.pickupDate instanceof Date) {
      dateStr = order.pickupDate.toISOString().split('T')[0];
    } else if (order.pickupDate) {
      dateStr = String(order.pickupDate).split('T')[0];
    }

    return JSON.stringify({
      type: 'PICKUP',
      code: order.orderCode,
      branchId: order.branchId,
      date: dateStr,
      time: order.pickupTime ?? '',
      phone: order.customerPhone ?? '',
      name: order.customerName ?? '',
    });
  }

  private buildOrderLookupWhere(
    identifier: string,
    requireUuidOnly = false,
  ): Prisma.PickupOrderWhereInput {
    const clean = (identifier || '').trim();
    const isUuid = UUID_REGEX.test(clean);
    if (requireUuidOnly) {
      if (!isUuid) {
        throw new BadRequestException('Mã tra cứu đơn hàng không hợp lệ.');
      }
      return { id: clean };
    }
    const orConditions: Prisma.PickupOrderWhereInput[] = [{ orderCode: clean }];
    if (isUuid) {
      orConditions.push({ id: clean });
    }
    return { OR: orConditions };
  }

  private async findPaginatedPickupOrders(
    where: Prisma.PickupOrderWhereInput,
    page: number,
    limit: number,
  ) {
    const skip = (page - 1) * limit;
    const [items, totalItems] = await Promise.all([
      this.prisma.pickupOrder.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ pickupDate: 'desc' }, { pickupTime: 'desc' }],
        include: PICKUP_LIST_INCLUDE,
      }),
      this.prisma.pickupOrder.count({ where }),
    ]);

    return { items, totalItems };
  }

  private async expirePendingAndRefundPayments(
    tx: Prisma.TransactionClient,
    pickupOrderId: string,
    refundReason: string,
  ): Promise<void> {
    await tx.paymentTransaction.updateMany({
      where: { pickupOrderId, status: PaymentStatus.PENDING },
      data: { status: PaymentStatus.EXPIRED },
    });
    await this.paymentsService.markRefunded({ pickupOrderId }, refundReason, tx);
  }

  private buildPickupEmailBaseInfo(order: {
    customerName: string;
    orderCode: string;
    pickupTime: string;
    branch?: { name: string; streetAddress?: string | null; address?: string | null; phone?: string | null } | null;
  }) {
    return {
      customerName: order.customerName,
      orderCode: order.orderCode,
      branchName: order.branch?.name || 'FoodHub Restaurant',
      branchAddress: order.branch?.streetAddress || order.branch?.address || null,
      branchPhone: order.branch?.phone || null,
      pickupTime: order.pickupTime,
    };
  }

  private validatePickupSchedule(
    branch: {
      openingTime: string | null;
      closingTime: string | null;
      operatingHours: Array<{ dayOfWeek: number; isOpen: boolean; openTime: string; closeTime: string }>;
    },
    pickupDate: string,
    pickupTime: string,
  ): Date {
    const orderDate = toDateOnly(pickupDate);
    const now = getLocalNow();
    const today = toDateOnly(now.date);

    if (orderDate.getTime() < today.getTime()) {
      throw new BadRequestException('Không thể đặt món mang về cho ngày trong quá khứ.');
    }

    const dayOfWeek = new Date(pickupDate).getUTCDay();
    const opHour = branch.operatingHours.find((h) => h.dayOfWeek === dayOfWeek);
    const isOpen = opHour ? opHour.isOpen : true;
    const openTime = opHour ? opHour.openTime : branch.openingTime || '08:00';
    const closeTime = opHour ? opHour.closeTime : branch.closingTime || '22:00';

    if (!isOpen) {
      throw new BadRequestException('Chi nhánh không mở cửa phục vụ vào ngày đã chọn.');
    }

    const reqMins = timeStringToMinutes(pickupTime);
    const openMins = timeStringToMinutes(openTime);
    const closeMins = timeStringToMinutes(closeTime);

    if (reqMins < openMins || reqMins > closeMins) {
      throw new BadRequestException(
        `Giờ hẹn lấy (${pickupTime}) nằm ngoài giờ mở cửa của chi nhánh (${openTime} - ${closeTime}).`,
      );
    }

    if (
      orderDate.getTime() === today.getTime() &&
      reqMins < now.minutes + MIN_PICKUP_LEAD_TIME_MINUTES
    ) {
      throw new BadRequestException(
        `Vui lòng đặt trước ít nhất ${MIN_PICKUP_LEAD_TIME_MINUTES} phút so với giờ hẹn ghé lấy món.`,
      );
    }

    return orderDate;
  }

  private async resolvePickupOrderLines(
    branchId: string,
    items: CreatePickupOrderDto['items'],
  ) {
    const itemIds = items.map((i) => i.menuItemId);
    const branchMenuItems = await this.prisma.branchMenuItem.findMany({
      where: {
        branchId,
        menuItemId: { in: itemIds },
        isActive: true,
        isAvailable: true,
        menuItem: { isActive: true },
      },
      include: { menuItem: true },
    });

    const priceMap = new Map<string, { unitPrice: number; name: string }>();
    for (const bmi of branchMenuItems) {
      const price =
        bmi.priceOverride !== null ? Number(bmi.priceOverride) : Number(bmi.menuItem.price);
      priceMap.set(bmi.menuItemId, { unitPrice: price, name: bmi.menuItem.name });
    }

    let totalAmount = 0;
    const orderLines: {
      menuItemId: string;
      quantity: number;
      unitPrice: number;
      subtotal: number;
      note?: string;
    }[] = [];

    for (const item of items) {
      const itemInfo = priceMap.get(item.menuItemId);
      if (!itemInfo) {
        throw new BadRequestException(
          `Món ăn có ID ${item.menuItemId} không kinh doanh hoặc tạm hết hàng tại chi nhánh này.`,
        );
      }
      const subtotal = itemInfo.unitPrice * item.quantity;
      totalAmount += subtotal;
      orderLines.push({
        menuItemId: item.menuItemId,
        quantity: item.quantity,
        unitPrice: itemInfo.unitPrice,
        subtotal,
        note: item.note,
      });
    }

    return { totalAmount, orderLines };
  }

  private async sendPickupOrderConfirmationEmail(
    createdOrder: {
      userId: string | null;
      customerEmail: string | null;
      customerName: string;
      orderCode: string;
      pickupDate: Date | string;
      pickupTime: string;
      totalAmount: unknown;
      specialNotes: string | null;
      branch?: { name: string; streetAddress?: string | null; address?: string | null; phone?: string | null } | null;
      items?: Array<{
        menuItem?: { name: string } | null;
        quantity: number;
        unitPrice: unknown;
        subtotal: unknown;
        note: string | null;
      }>;
    },
    user?: ICurrentUser,
  ): Promise<void> {
    const recipientEmail = createdOrder.customerEmail || user?.email;
    if (!recipientEmail) return;

    const emailAllowed = await this.notificationsService.isEmailCategoryEnabled(
      createdOrder.userId,
      'pickup',
    );
    if (!emailAllowed) return;

    const dateStr =
      createdOrder.pickupDate instanceof Date
        ? createdOrder.pickupDate.toISOString().slice(0, 10)
        : String(createdOrder.pickupDate).slice(0, 10);

    this.mailService
      .sendPickupOrderInvoiceEmail(recipientEmail, {
        ...this.buildPickupEmailBaseInfo(createdOrder),
        pickupDate: dateStr,
        items: (createdOrder.items || []).map((i) => ({
          name: i.menuItem?.name || 'Món ăn',
          quantity: i.quantity,
          unitPrice: Number(i.unitPrice),
          subtotal: Number(i.subtotal),
          note: i.note,
        })),
        totalAmount: Number(createdOrder.totalAmount),
        specialNotes: createdOrder.specialNotes,
      })
      .catch((err) => {
        this.logger.error(`[Mail] Gửi hóa đơn đơn mang về thất bại cho ${recipientEmail}:`, err);
      });
  }

  async createPickupOrder(
    dto: CreatePickupOrderDto,
    user?: ICurrentUser,
    rawClientIp?: string,
  ) {
    const branch = await this.prisma.restaurantBranch.findUnique({
      where: { id: dto.branchId },
      include: { operatingHours: true },
    });

    if (!branch || branch.status !== 'ACTIVE') {
      throw new BadRequestException('Chi nhánh không tồn tại hoặc đang tạm ngưng hoạt động.');
    }

    const orderDate = this.validatePickupSchedule(branch, dto.pickupDate, dto.pickupTime);
    const { totalAmount, orderLines } = await this.resolvePickupOrderLines(dto.branchId, dto.items);

    const orderCode = generatePickupCode(dto.pickupDate);
    const phone = dto.customerPhone.trim();

    const createdOrderId = await this.prisma.$transaction(async (tx) => {
      const order = await tx.pickupOrder.create({
        data: {
          orderCode,
          branchId: dto.branchId,
          userId: user?.id || null,
          customerName: dto.customerName.trim(),
          customerPhone: phone,
          customerEmail: dto.customerEmail?.trim() || null,
          pickupDate: orderDate,
          pickupTime: dto.pickupTime,
          totalAmount,
          specialNotes: dto.specialNotes?.trim() || null,
          status: PickupOrderStatus.PENDING,
          items: { create: orderLines },
        },
        select: { id: true },
      });

      return order.id;
    });

    const createdOrder = await this.prisma.pickupOrder.findUnique({
      where: { id: createdOrderId },
      include: {
        branch: { select: { id: true, name: true, phone: true, streetAddress: true, address: true } },
        items: { include: { menuItem: true } },
      },
    });

    if (!createdOrder) {
      throw new BadRequestException('Không thể khởi tạo đơn hàng mang về.');
    }

    let paymentRes: Awaited<ReturnType<PaymentsService['createPayment']>> | null = null;
    if (dto.paymentProvider) {
      try {
        paymentRes = await this.paymentsService.createPayment(
          {
            provider: dto.paymentProvider,
            purpose: PaymentPurpose.PICKUP_ORDER,
            pickupOrderId: createdOrder.id,
          },
          user,
          rawClientIp,
        );
      } catch (err) {
        await this.prisma.pickupOrder.updateMany({
          where: { id: createdOrder.id, status: PickupOrderStatus.PENDING },
          data: {
            status: PickupOrderStatus.CANCELLED,
            cancelledReason: 'Không thể khởi tạo giao dịch thanh toán trực tuyến.',
          },
        });
        throw err;
      }
    }

    await this.sendPickupOrderConfirmationEmail(createdOrder, user);

    // 2. Phát sóng WebSocket thông báo cho chi nhánh, quản trị viên và khách hàng có đơn mang về mới
    try {
      this.tablesGateway.notifyPickupOrderEvent('pickupOrder:created', createdOrder);
    } catch {
      // Bỏ qua lỗi socket nếu có
    }

    if (!dto.paymentProvider) {
      this.notificationsService.onPickupOrderCreated(createdOrder).catch((err) => {
        this.logger.error(
          `[Notification] Gửi thông báo đơn mang về mới thất bại (${createdOrder.orderCode}):`,
          err,
        );
      });
    }

    if (paymentRes) {
      return {
        ...createdOrder,
        payment: paymentRes,
        payUrl: paymentRes.payUrl,
      };
    }

    return createdOrder;
  }

  async getPickupOrders(query: QueryPickupOrderDto, user?: ICurrentUser) {
    if (!user || user.role === Role.USER || user.role === Role.KITCHEN) {
      throw new ForbiddenException('Bạn không có quyền truy cập danh sách đơn mang về.');
    }

    const where: Prisma.PickupOrderWhereInput = {};
    const scopedBranchId = resolveScopedBranchId(
      user,
      query.branchId,
      'Tài khoản nhân viên chưa được gán chi nhánh làm việc.',
    );
    if (scopedBranchId) {
      where.branchId = scopedBranchId;
    }

    if (query.status) {
      where.status = query.status;
    }

    if (query.search && query.search.trim()) {
      const term = query.search.trim();
      where.OR = [
        { orderCode: { contains: term, mode: 'insensitive' } },
        { customerName: { contains: term, mode: 'insensitive' } },
        { customerPhone: { contains: term, mode: 'insensitive' } },
      ];
    }

    if (query.fromDate || query.toDate) {
      where.pickupDate = {};
      if (query.fromDate) {
        where.pickupDate.gte = toDateOnly(query.fromDate);
      }
      if (query.toDate) {
        where.pickupDate.lte = toDateOnly(query.toDate);
      }
    }

    const page = query.page || 1;
    const limit = query.limit || 10;
    const { items, totalItems } = await this.findPaginatedPickupOrders(where, page, limit);

    return {
      items,
      meta: new PaginationMetaDto(page, limit, totalItems),
    };
  }

  async getMyPickupOrders(user: ICurrentUser, query: PaginationQueryDto) {
    const page = query.page || 1;
    const limit = query.limit || 10;
    const { items, totalItems } = await this.findPaginatedPickupOrders(
      { userId: user.id },
      page,
      limit,
    );

    const enriched = items.map((order) => {
      const qrPayload = this.buildQrPayload(order);

      const canCancel =
        order.status === PickupOrderStatus.PENDING || order.status === PickupOrderStatus.CONFIRMED;

      return {
        ...order,
        qrPayload,
        canCancel,
      };
    });

    return {
      items: enriched,
      meta: new PaginationMetaDto(page, limit, totalItems),
    };
  }

  async getPickupOrderById(id: string, user?: ICurrentUser) {
    const order = await this.prisma.pickupOrder.findFirst({
      where: this.buildOrderLookupWhere(id, !user),
      include: PICKUP_DETAIL_INCLUDE,
    });

    if (!order) {
      throw new NotFoundException('Không tìm thấy thông tin đơn hàng mang về.');
    }

    if (!user) {
      if (order.userId) {
        throw new UnauthorizedException('Vui lòng đăng nhập để xem thông tin đơn hàng này.');
      }
    } else if (user.role === Role.USER) {
      if (order.userId !== user.id) {
        throw new ForbiddenException('Bạn không có quyền xem thông tin đơn hàng này.');
      }
    } else {
      assertBranchAccess(user, order.branchId, 'Bạn không có quyền xem đơn hàng thuộc chi nhánh khác.');
    }

    return {
      ...order,
      qrPayload: this.buildQrPayload(order),
    };
  }

  async cancelPickupOrder(id: string, reason?: string, user?: ICurrentUser) {
    if (!user || user.role === Role.KITCHEN) {
      throw new ForbiddenException('Bạn không có quyền hủy đơn hàng này.');
    }

    const order = await this.getPickupOrderById(id, user);

    if (user.role === Role.USER && order.userId !== user.id) {
      throw new ForbiddenException('Bạn không có quyền hủy đơn hàng này.');
    }

    const cancellableStatuses: PickupOrderStatus[] = [
      PickupOrderStatus.PENDING,
      PickupOrderStatus.CONFIRMED,
      PickupOrderStatus.PREPARING,
    ];
    if (!cancellableStatuses.includes(order.status)) {
      throw new BadRequestException('Không thể hủy đơn hàng ở trạng thái hiện tại.');
    }

    const refundReason =
      reason || (user.role === Role.USER ? 'Khách yêu cầu hủy đơn' : 'Nhà hàng hủy đơn');

    const updated = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.pickupOrder.updateMany({
        where: { id: order.id, status: { in: cancellableStatuses } },
        data: {
          status: PickupOrderStatus.CANCELLED,
          cancelledReason: refundReason,
        },
      });
      if (claim.count !== 1) {
        throw new ConflictException('Trạng thái đơn hàng vừa thay đổi, không thể hủy.');
      }

      await this.expirePendingAndRefundPayments(tx, order.id, refundReason);

      return tx.pickupOrder.findUniqueOrThrow({
        where: { id: order.id },
        include: PICKUP_DETAIL_INCLUDE,
      });
    });

    try {
      this.tablesGateway.notifyPickupOrderEvent('pickupOrder:statusChanged', updated);
    } catch {
      // Bỏ qua lỗi socket
    }

    if (user.role === Role.USER) {
      this.notificationsService
        .onPickupOrderCancelledByCustomer({ ...updated, status: order.status }, refundReason)
        .catch((err) => {
          this.logger.error(
            `[Notification] Gửi cảnh báo khách hủy đơn mang về thất bại (${updated.orderCode}):`,
            err,
          );
        });
    } else {
      this.notificationsService
        .onPickupOrderStatusChanged(updated, order.status)
        .catch((err) => {
          this.logger.error(
            `[Notification] Gửi thông báo hủy đơn mang về thất bại (${updated.orderCode}):`,
            err,
          );
        });
    }

    return updated;
  }

  async updatePickupOrderStatus(
    id: string,
    dto: UpdatePickupOrderStatusDto,
    user: ICurrentUser,
  ) {
    const order = await this.getPickupOrderById(id, user);
    const previousStatus = order.status;

    assertBranchAccess(
      user,
      order.branchId,
      'Bạn chỉ có quyền cập nhật đơn hàng thuộc chi nhánh của mình.',
    );

    if (dto.status === previousStatus) {
      return order;
    }

    if (!VALID_PICKUP_TRANSITIONS[previousStatus].includes(dto.status)) {
      throw new BadRequestException(
        `Không thể chuyển trạng thái đơn mang về từ ${previousStatus} sang ${dto.status}.`,
      );
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.pickupOrder.updateMany({
        where: { id: order.id, status: previousStatus },
        data: {
          status: dto.status,
          ...(dto.status === PickupOrderStatus.CANCELLED && dto.cancelledReason
            ? { cancelledReason: dto.cancelledReason }
            : {}),
        },
      });
      if (claim.count !== 1) {
        throw new ConflictException('Trạng thái đơn hàng vừa được cập nhật đồng thời.');
      }

      if (dto.status === PickupOrderStatus.CANCELLED) {
        await this.expirePendingAndRefundPayments(
          tx,
          order.id,
          dto.cancelledReason || 'Nhà hàng hủy đơn',
        );
      }

      return tx.pickupOrder.findUniqueOrThrow({
        where: { id: order.id },
        include: {
          branch: true,
          items: { include: { menuItem: true } },
          payments: PICKUP_PAYMENT_SUMMARY_INCLUDE,
          user: { select: { email: true, fullName: true } },
        },
      });
    });

    const recipientEmail = updated.customerEmail || updated.user?.email;
    const emailAllowed = recipientEmail
      ? await this.notificationsService.isEmailCategoryEnabled(updated.userId, 'pickup')
      : false;

    // Gửi email thông báo bếp đang làm món / sắp có món (status === PREPARING)
    if (dto.status === PickupOrderStatus.PREPARING && recipientEmail && emailAllowed) {
      const dateStr =
        updated.pickupDate instanceof Date
          ? updated.pickupDate.toISOString().slice(0, 10)
          : String(updated.pickupDate).slice(0, 10);

      this.mailService
        .sendPickupOrderPreparingEmail(recipientEmail, {
          ...this.buildPickupEmailBaseInfo(updated),
          pickupDate: dateStr,
          itemCount: updated.items?.length || 0,
          items: (updated.items || []).map((i) => ({
            name: i.menuItem?.name || 'Món ăn',
            quantity: i.quantity,
          })),
        })
        .catch((err) => {
          this.logger.error(`[Mail] Gửi thông báo bếp đang chuẩn bị món thất bại cho ${recipientEmail}:`, err);
        });
    }

    // Gửi email thông báo món đã sẵn sàng ngay khi bếp/quán cập nhật trạng thái READY
    if (dto.status === PickupOrderStatus.READY && recipientEmail && emailAllowed) {
      this.mailService
        .sendPickupOrderReadyEmail(recipientEmail, {
          ...this.buildPickupEmailBaseInfo(updated),
          totalAmount: Number(updated.totalAmount),
          itemCount: updated.items?.length || 0,
        })
        .catch((err) => {
          this.logger.error(`[Mail] Gửi thông báo món ăn sẵn sàng thất bại cho ${recipientEmail}:`, err);
        });
    }

    try {
      this.tablesGateway.notifyPickupOrderEvent('pickupOrder:statusChanged', updated);
    } catch {
      // Bỏ qua lỗi socket
    }

    this.notificationsService
      .onPickupOrderStatusChanged(updated, previousStatus)
      .catch((err) => {
        this.logger.error(
          `[Notification] Gửi thông báo cập nhật đơn mang về thất bại (${updated.orderCode}):`,
          err,
        );
      });

    return updated;
  }

  async confirmCashPayment(id: string, user: ICurrentUser) {
    const order = await this.getPickupOrderById(id, user);

    assertBranchAccess(
      user,
      order.branchId,
      'Bạn chỉ có quyền xác nhận thu tiền đơn hàng thuộc chi nhánh của mình.',
    );

    if (order.status === PickupOrderStatus.CANCELLED) {
      throw new BadRequestException('Không thể thu tiền cho đơn hàng đã bị hủy.');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const existingSuccess = await tx.paymentTransaction.findFirst({
        where: {
          pickupOrderId: order.id,
          status: PaymentStatus.SUCCESS,
        },
        select: { id: true },
      });
      if (existingSuccess) {
        throw new ConflictException('Đơn hàng này đã được ghi nhận thanh toán trước đó.');
      }

      await tx.paymentTransaction.updateMany({
        where: { pickupOrderId: order.id, status: PaymentStatus.PENDING },
        data: { status: PaymentStatus.EXPIRED },
      });

      const now = new Date();
      await tx.paymentTransaction.create({
        data: {
          transactionCode: `CASH-${order.orderCode}`,
          provider: PaymentProvider.CASH,
          purpose: PaymentPurpose.PICKUP_ORDER,
          status: PaymentStatus.SUCCESS,
          amount: order.totalAmount,
          pickupOrderId: order.id,
          userId: order.userId,
          expiresAt: now,
          paidAt: now,
        },
      });

      return tx.pickupOrder.findUniqueOrThrow({
        where: { id: order.id },
        include: PICKUP_DETAIL_INCLUDE,
      });
    });

    try {
      this.tablesGateway.notifyPickupOrderEvent('pickupOrder:statusChanged', updated);
    } catch {
      // Bỏ qua lỗi socket
    }

    return updated;
  }

  async verifyPickupCode(orderCodeInput: string, user: ICurrentUser) {
    let cleanCode = (orderCodeInput || '').trim();
    try {
      const parsed: unknown = JSON.parse(cleanCode);
      if (typeof parsed === 'object' && parsed !== null && 'code' in parsed) {
        const potentialCode = (parsed as Record<string, unknown>).code;
        if (typeof potentialCode === 'string') {
          cleanCode = potentialCode.trim();
        }
      }
    } catch {
      // Chuỗi bình thường, không phải JSON
    }
    cleanCode = cleanCode.replace(/^["']|["']$/g, '').toUpperCase();

    const order = await this.prisma.pickupOrder.findFirst({
      where: this.buildOrderLookupWhere(cleanCode),
      include: PICKUP_DETAIL_INCLUDE,
    });

    if (!order) {
      throw new NotFoundException(`Không tìm thấy đơn hàng mang về với mã nhận hàng "${cleanCode}".`);
    }

    assertBranchAccess(user, order.branchId, 'Đơn hàng này thuộc chi nhánh khác.');

    if (order.status === PickupOrderStatus.PENDING) {
      const hasUnpaidOnline =
        order.payments.length > 0 &&
        !order.payments.some((p) => p.status === PaymentStatus.SUCCESS);
      if (hasUnpaidOnline) {
        throw new BadRequestException('Đơn hàng chưa hoàn tất thanh toán trực tuyến.');
      }
      await this.updatePickupOrderStatus(
        order.id,
        { status: PickupOrderStatus.CONFIRMED },
        user,
      );
      return this.updatePickupOrderStatus(
        order.id,
        { status: PickupOrderStatus.COMPLETED },
        user,
      );
    }

    if (
      order.status === PickupOrderStatus.READY ||
      order.status === PickupOrderStatus.CONFIRMED ||
      order.status === PickupOrderStatus.PREPARING
    ) {
      return this.updatePickupOrderStatus(
        order.id,
        { status: PickupOrderStatus.COMPLETED },
        user,
      );
    }

    return order;
  }
}
