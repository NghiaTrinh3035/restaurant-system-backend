import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  InvoiceStatus,
  KitchenItemStatus,
  PaymentProvider,
  PaymentPurpose,
  PaymentStatus,
  Prisma,
  ReservationStatus,
  RestaurantTableStatus,
  Role,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { MailService } from 'src/mail/mail.service';
import { TablesGateway } from 'src/gateway/tables.gateway';
import { PaymentsService } from 'src/modules/payments/services/payments.service';
import { generateTransactionCode } from 'src/modules/payments/helpers/payment-crypto.helper';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';
import { assertBranchAccess } from 'src/core/common/helpers/branch-access.helper';
import { SettleBillDto } from '../dto/settle-bill.dto';
import { ACTIVE_RESERVATION_STATUSES, getReservationTableIds } from '../helpers/reservation.helper';
import {
  RESERVATION_BILL_INCLUDE,
  buildReservationInvoiceMailPayload,
  closeReservationInvoicesInTx,
  computeReservationBillBreakdown,
  recomputeInvoiceTotalsById,
} from '../helpers/reservation-bill.helper';
import { ReservationsService } from './reservations.service';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class ReservationBillingService {
  private readonly logger = new Logger(ReservationBillingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly reservationsService: ReservationsService,
    private readonly paymentsService: PaymentsService,
    private readonly tablesGateway: TablesGateway,
    private readonly mailService: MailService,
  ) {}

  async getReservationBill(id: string, user?: ICurrentUser) {
    const orConditions: Prisma.ReservationWhereInput[] = [{ reservationCode: id }];
    if (UUID_REGEX.test(id)) {
      orConditions.unshift({ id });
    }

    const reservation = await this.prisma.reservation.findFirst({
      where: { OR: orConditions },
      include: RESERVATION_BILL_INCLUDE,
    });

    if (!reservation) {
      throw new NotFoundException('Không tìm thấy thông tin đặt bàn.');
    }

    if (!user || user.role === Role.KITCHEN) {
      throw new ForbiddenException('Bạn không có quyền truy cập hóa đơn đặt bàn này.');
    }

    if (user.role === Role.USER && reservation.userId !== user.id) {
      throw new ForbiddenException('Bạn không có quyền truy cập hóa đơn đặt bàn này.');
    }

    assertBranchAccess(
      user,
      reservation.branchId,
      'Bạn chỉ có quyền truy cập hóa đơn đặt bàn thuộc chi nhánh của mình.',
    );

    const breakdown = computeReservationBillBreakdown(reservation);

    return {
      reservationId: reservation.id,
      reservationCode: reservation.reservationCode,
      status: reservation.status,
      reservationDate: reservation.reservationDate,
      reservationTime: reservation.reservationTime,
      slotDurationMinutes: reservation.slotDurationMinutes,
      customerName: reservation.customerName,
      customerPhone: reservation.customerPhone,
      customerEmail: reservation.customerEmail || reservation.user?.email || null,
      branch: reservation.branch,
      table: reservation.table,
      reservationTables: reservation.reservationTables,
      ...breakdown,
      payments: reservation.payments.map((p) => ({
        ...p,
        amount: Number(p.amount),
      })),
    };
  }

  async settleReservationBill(
    id: string,
    dto: SettleBillDto,
    user: ICurrentUser,
    rawClientIp?: string,
  ) {
    const reservation = await this.reservationsService.getReservationById(id, user);

    assertBranchAccess(
      user,
      reservation.branchId,
      'Bạn chỉ có quyền quyết toán hóa đơn thuộc chi nhánh của mình.',
    );

    if (reservation.status === ReservationStatus.COMPLETED) {
      throw new BadRequestException('Hóa đơn đặt bàn này đã được quyết toán hoàn tất trước đó.');
    }

    if (!ACTIVE_RESERVATION_STATUSES.includes(reservation.status)) {
      throw new BadRequestException('Đơn đặt bàn không ở trạng thái hợp lệ để quyết toán hóa đơn.');
    }

    let bill = await this.getReservationBill(reservation.id, user);

    this.assertUnservedItemsHandled(bill.unservedSummary, dto);

    if (dto.cancelQueuedItems && bill.unservedSummary.queuedCount > 0) {
      await this.cancelQueuedItemsForReservation(reservation.id, reservation.branchId);
      bill = await this.getReservationBill(reservation.id, user);
    }

    if (dto.paymentMethod === PaymentProvider.MOMO || dto.paymentMethod === PaymentProvider.SEPAY) {
      if (bill.remainingAmount <= 0) {
        throw new BadRequestException('Hóa đơn không có số dư cần thanh toán trực tuyến.');
      }

      return this.paymentsService.createPayment(
        {
          provider: dto.paymentMethod,
          purpose: PaymentPurpose.RESERVATION_SETTLEMENT,
          reservationId: reservation.id,
        },
        user,
        rawClientIp,
      );
    }

    const transactionCode = generateTransactionCode('CASH');
    const now = new Date();
    const settledTableIds = getReservationTableIds(reservation);

    let completedReservation: Prisma.ReservationGetPayload<Record<string, never>>;
    let closedInvoices: Awaited<ReturnType<typeof closeReservationInvoicesInTx>>;
    try {
      const txResult = await this.prisma.$transaction(
        async (tx) => {
          const claim = await tx.reservation.updateMany({
            where: {
              id: reservation.id,
              status: { in: ACTIVE_RESERVATION_STATUSES },
            },
            data: { status: ReservationStatus.COMPLETED },
          });
          if (claim.count !== 1) {
            throw new ConflictException('Đơn đặt bàn vừa được quyết toán hoặc thay đổi trạng thái.');
          }

          const lockedReservation = await tx.reservation.findUnique({
            where: { id: reservation.id },
            include: RESERVATION_BILL_INCLUDE,
          });
          if (!lockedReservation) {
            throw new NotFoundException('Không tìm thấy thông tin đặt bàn.');
          }
          const lockedBill = computeReservationBillBreakdown(lockedReservation);

          if (lockedBill.remainingAmount > 0) {
            await tx.paymentTransaction.create({
              data: {
                transactionCode,
                provider: PaymentProvider.CASH,
                purpose: PaymentPurpose.RESERVATION_SETTLEMENT,
                status: PaymentStatus.SUCCESS,
                amount: lockedBill.remainingAmount,
                reservationId: reservation.id,
                userId: reservation.userId ? reservation.userId : null,
                paidAt: now,
                expiresAt: now,
              },
            });
          }

          await tx.paymentTransaction.updateMany({
            where: { reservationId: reservation.id, status: PaymentStatus.PENDING },
            data: { status: PaymentStatus.EXPIRED },
          });

          if (settledTableIds.length > 0) {
            await tx.restaurantTable.updateMany({
              where: { id: { in: settledTableIds } },
              data: { status: RestaurantTableStatus.DIRTY },
            });
          }

          const closedList = await closeReservationInvoicesInTx(
            tx,
            reservation.id,
            'CASH',
            now,
            lockedBill.totalFoodAmount,
          );

          return { completedReservation: lockedReservation, closedInvoices: closedList };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10000,
          timeout: 15000,
        },
      );
      completedReservation = txResult.completedReservation;
      closedInvoices = txResult.closedInvoices;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2034') {
        throw new ConflictException('Hóa đơn đang được xử lý đồng thời, vui lòng thử lại.');
      }
      throw err;
    }

    const updatedBill = await this.getReservationBill(reservation.id, user);

    try {
      this.tablesGateway.notifyReservationUpdated(reservation.branchId, completedReservation);

      for (const tableId of settledTableIds) {
        this.tablesGateway.notifyTableStatusChanged(reservation.branchId, {
          tableId,
          status: RestaurantTableStatus.DIRTY,
        });
      }

      for (const closedInv of closedInvoices) {
        this.tablesGateway.notifyTableInvoiceClosed(closedInv.branchId, closedInv.tableId, {
          invoiceId: closedInv.id,
          invoiceCode: closedInv.invoiceCode,
          finalAmount: closedInv.finalAmount,
        });
      }

      this.tablesGateway.notifyPaymentUpdated(reservation.branchId, {
        transactionCode,
        provider: PaymentProvider.CASH,
        purpose: PaymentPurpose.RESERVATION_SETTLEMENT,
        status: PaymentStatus.SUCCESS,
        amount: bill.remainingAmount,
        reservationId: reservation.id,
      });
    } catch {
      // Bỏ qua lỗi socket
    }

    if (updatedBill.customerEmail) {
      this.mailService
        .sendReservationInvoiceEmail(
          updatedBill.customerEmail,
          buildReservationInvoiceMailPayload({
            customerName: updatedBill.customerName,
            reservationCode: updatedBill.reservationCode,
            reservationDate: reservation.reservationDate,
            reservationTime: updatedBill.reservationTime,
            branch: updatedBill.branch,
            table: updatedBill.table,
            items: updatedBill.items,
            totalFoodAmount: updatedBill.totalFoodAmount,
            depositAmount: updatedBill.depositAmount,
            settlementAmount: bill.remainingAmount,
            provider: PaymentProvider.CASH,
            transactionCode,
          }),
        )
        .catch((err) => {
          this.logger.error('[Mail] Gửi email hóa đơn tiền mặt thất bại:', err);
        });
    }

    return updatedBill;
  }

  private assertUnservedItemsHandled(
    summary: {
      queuedCount: number;
      preparingCount: number;
      readyCount: number;
      totalUnserved: number;
    },
    dto: SettleBillDto,
  ): void {
    const remainingUnserved = dto.cancelQueuedItems
      ? summary.preparingCount + summary.readyCount
      : summary.totalUnserved;

    if (remainingUnserved > 0 && !dto.confirmUnservedItems) {
      throw new BadRequestException(
        `Vẫn còn ${remainingUnserved} món chưa phục vụ ra bàn (chờ bếp: ${summary.queuedCount}, đang nấu: ${summary.preparingCount}, đã xong chờ bưng: ${summary.readyCount}). Vui lòng hủy món chưa làm hoặc xác nhận trước khi quyết toán.`,
      );
    }
  }

  private async cancelQueuedItemsForReservation(
    reservationId: string,
    branchId: string,
  ): Promise<void> {
    const openInvoices = await this.prisma.invoice.findMany({
      where: {
        reservationId,
        status: { in: [InvoiceStatus.OPEN, InvoiceStatus.PAYMENT_PENDING] },
      },
      select: { id: true, tableId: true, discountAmount: true },
    });
    if (openInvoices.length === 0) return;

    const invoiceIds = openInvoices.map((inv) => inv.id);
    await this.prisma.orderItem.updateMany({
      where: {
        batch: { invoiceId: { in: invoiceIds } },
        status: KitchenItemStatus.QUEUED,
      },
      data: {
        status: KitchenItemStatus.CANCELLED,
        cancelledReason: 'Hủy món chưa làm khi quyết toán hóa đơn',
      },
    });

    for (const inv of openInvoices) {
      const updatedInvoice = await recomputeInvoiceTotalsById(this.prisma, inv.id);
      if (!updatedInvoice) continue;
      try {
        this.tablesGateway.notifyTableBillUpdated?.(branchId, inv.tableId, updatedInvoice);
        this.tablesGateway.notifyKitchenItemStatusChanged?.(branchId, inv.tableId, {
          invoiceId: inv.id,
          status: KitchenItemStatus.CANCELLED,
        });
      } catch {
        // Bỏ qua lỗi phát sóng socket nếu có
      }
    }
  }
}
