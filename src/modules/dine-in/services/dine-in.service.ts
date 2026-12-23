import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { TablesGateway } from 'src/gateway/tables.gateway';
import { NotificationsService } from 'src/modules/notifications/services/notifications.service';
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
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';
import { assertBranchAccess } from 'src/core/common/helpers/branch-access.helper';
import { CreateOrderBatchDto } from '../dtos/create-order-batch.dto';
import { CheckoutInvoiceDto } from '../dtos/checkout-invoice.dto';
import { OpenTableSessionDto } from '../dtos/open-table-session.dto';
import {
  ACTIVE_INVOICE_INCLUDE,
  ACTIVE_INVOICE_STATUSES,
  INVOICE_DETAIL_INCLUDE,
  INVOICE_WITH_BATCHES_INCLUDE,
  ORDER_BATCH_WITH_ITEMS_INCLUDE,
  buildDineInOrderLines,
  buildSeatedPreOrderItems,
  finalizeKitchenItemsForClosedInvoiceInTx,
  generateInvoiceCode,
  mapDineInMenuItems,
} from '../helpers/dine-in.helper';
import { generateTransactionCode } from 'src/modules/payments/helpers/payment-crypto.helper';
import { computeBatchesFoodTotal } from 'src/modules/reservations/helpers/reservation-bill.helper';

@Injectable()
export class DineInService {
  private readonly logger = new Logger(DineInService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tablesGateway: TablesGateway,
    private readonly notificationsService: NotificationsService,
  ) {}

  private async resolveActiveTable(tableId: string, maintenanceMsg: string, user?: ICurrentUser) {
    const table = await this.prisma.restaurantTable.findUnique({
      where: { id: tableId },
      include: { branch: true },
    });
    if (!table || !table.isActive) {
      throw new NotFoundException('Bàn ăn không tồn tại hoặc đã ngừng hoạt động.');
    }
    if (table.status === RestaurantTableStatus.MAINTENANCE) {
      throw new BadRequestException(maintenanceMsg);
    }
    if (user) {
      assertBranchAccess(user, table.branchId, 'Bạn không có quyền thao tác trên bàn của chi nhánh khác.');
    }
    return table;
  }

  private async findActiveInvoiceByTable(tableId: string) {
    return this.prisma.invoice.findFirst({
      where: {
        tableId,
        status: { in: ACTIVE_INVOICE_STATUSES },
      },
      include: ACTIVE_INVOICE_INCLUDE,
    });
  }

  /**
   * Khách hoặc phục vụ quét QR tại bàn:
   * Trả về thông tin bàn, phiên ăn/hóa đơn hiện hành và danh sách món của chi nhánh.
   */
  async getTableSession(tableId: string) {
    const table = await this.prisma.restaurantTable.findUnique({
      where: { id: tableId },
      include: {
        branch: {
          select: {
            id: true,
            name: true,
            address: true,
            streetAddress: true,
            phone: true,
            status: true,
            openingTime: true,
            closingTime: true,
          },
        },
        tableType: true,
      },
    });

    if (!table || !table.isActive) {
      throw new NotFoundException('Bàn ăn không tồn tại hoặc đã ngừng hoạt động.');
    }
    if (table.status === RestaurantTableStatus.MAINTENANCE) {
      throw new BadRequestException('Bàn ăn hiện đang bảo trì, không thể phục vụ.');
    }

    // 1. Tìm hóa đơn đang mở trên bàn; nếu chưa có nhưng có lượt đặt bàn SEATED -> tự mở hóa đơn & đồng bộ món đặt trước xuống Bếp
    const activeInvoice =
      (await this.findActiveInvoiceByTable(tableId)) ||
      (await this.ensureInvoiceForSeatedReservation(tableId));

    // 3. Lấy thực đơn chi nhánh đang hoạt động
    const branchMenuItems = await this.prisma.branchMenuItem.findMany({
      where: {
        branchId: table.branchId,
        isActive: true,
        isAvailable: true,
        menuItem: { isActive: true },
      },
      include: {
        menuItem: {
          include: { category: true },
        },
      },
      orderBy: {
        menuItem: { name: 'asc' },
      },
    });

    const menu = mapDineInMenuItems(branchMenuItems);

    return {
      table: {
        id: table.id,
        tableNumber: table.tableNumber,
        floor: table.floor,
        status: table.status,
        capacity: table.tableType?.capacity,
        tableTypeName: table.tableType?.name,
        branch: table.branch,
      },
      activeInvoice: activeInvoice || null,
      menu,
    };
  }

  /**
   * Mở phiên ăn mới (Invoice) cho bàn (dành cho khách vãng lai hoặc phục vụ mở bàn chủ động)
   */
  async openTableSession(tableId: string, dto: OpenTableSessionDto, user?: ICurrentUser) {
    const table = await this.resolveActiveTable(
      tableId,
      'Bàn ăn hiện đang bảo trì, không thể mở phiên.',
      user,
    );

    const invoiceCode = generateInvoiceCode();

    let invoice: Awaited<ReturnType<Prisma.TransactionClient['invoice']['create']>>;
    let isNewlyCreated = false;
    try {
      const txResult = await this.prisma.$transaction(
        async (tx) => {
          const existing = await tx.invoice.findFirst({
            where: {
              tableId,
              status: { in: ACTIVE_INVOICE_STATUSES },
            },
          });
          if (existing) {
            return { record: existing, createdNew: false };
          }

          if (dto.reservationId) {
            const validReservation = await tx.reservation.findFirst({
              where: {
                id: dto.reservationId,
                branchId: table.branchId,
                status: { in: [ReservationStatus.CONFIRMED, ReservationStatus.SEATED] },
                OR: [{ tableId }, { reservationTables: { some: { tableId } } }],
              },
              select: { id: true },
            });
            if (!validReservation) {
              throw new BadRequestException('Đơn đặt bàn không hợp lệ hoặc không gắn với bàn này.');
            }
          }

          const created = await tx.invoice.create({
            data: {
              invoiceCode,
              branchId: table.branchId,
              tableId,
              reservationId: dto.reservationId || null,
              userId: user?.id || null,
              customerName: dto.customerName?.trim() || 'Khách tại bàn',
              customerPhone: dto.customerPhone?.trim() || null,
              guestCount: dto.guestCount || 1,
              notes: dto.notes?.trim() || null,
              status: InvoiceStatus.OPEN,
            },
            include: {
              table: true,
              branch: true,
            },
          });

          if (table.status === RestaurantTableStatus.AVAILABLE) {
            await tx.restaurantTable.update({
              where: { id: tableId },
              data: {
                status: RestaurantTableStatus.OCCUPIED,
                note: `Khách ${created.customerName} đang ngồi ăn (${invoiceCode})`,
              },
            });
          }

          return { record: created, createdNew: true };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10000,
          timeout: 15000,
        },
      );
      invoice = txResult.record;
      isNewlyCreated = txResult.createdNew;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2034') {
        throw new ConflictException('Phiên bàn đang được mở đồng thời, vui lòng thử lại.');
      }
      throw err;
    }

    if (isNewlyCreated) {
      try {
        this.tablesGateway.notifyTableStatusChanged(table.branchId, {
          id: table.id,
          status: RestaurantTableStatus.OCCUPIED,
          tableNumber: table.tableNumber,
          note: `Khách ${invoice.customerName} đang ngồi ăn`,
        });
      } catch {
        // Bỏ qua lỗi socket
      }
    }

    return invoice;
  }

  /**
   * Gửi đợt gọi món mới vào bàn (Khách tự gọi qua QR hoặc phục vụ gọi giúp)
   */
  async createOrderBatch(
    tableId: string,
    dto: CreateOrderBatchDto,
    user?: ICurrentUser,
  ) {
    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException('Vui lòng chọn ít nhất 1 món ăn.');
    }

    const table = await this.resolveActiveTable(
      tableId,
      'Bàn ăn hiện đang bảo trì, không thể gọi món.',
      user,
    );

    // Tìm hóa đơn đang mở (ưu tiên hóa đơn gắn với lượt đặt bàn SEATED nếu chưa mở), nếu vẫn chưa có thì tạo phiên vãng lai
    let invoice = await this.prisma.invoice.findFirst({
      where: {
        tableId,
        status: { in: ACTIVE_INVOICE_STATUSES },
      },
    });

    if (!invoice) {
      invoice = await this.ensureInvoiceForSeatedReservation(tableId);
    }

    if (!invoice) {
      invoice = await this.openTableSession(
        tableId,
        {
          customerName: dto.customerName,
          customerPhone: dto.customerPhone,
        },
        user,
      );
    }

    // Kiểm tra tính hợp lệ và lấy giá theo chi nhánh
    const itemIds = dto.items.map((i) => i.menuItemId);
    const branchMenuItems = await this.prisma.branchMenuItem.findMany({
      where: {
        branchId: table.branchId,
        menuItemId: { in: itemIds },
        isActive: true,
        isAvailable: true,
        menuItem: { isActive: true },
      },
      include: { menuItem: true },
    });

    const { batchTotal, orderLines } = buildDineInOrderLines(dto.items, branchMenuItems);

    const orderedByRole = user?.role || Role.USER;

    // Ghi nhận đợt gọi món trong Serializable transaction để tránh trùng batchNumber hoặc ghi vào hóa đơn đã đóng
    const targetInvoiceId = invoice.id;
    let result: {
      batch: Prisma.OrderBatchGetPayload<{ include: typeof ORDER_BATCH_WITH_ITEMS_INCLUDE }> | null;
      updatedInvoice: Prisma.InvoiceGetPayload<Record<string, never>>;
    };
    try {
      result = await this.prisma.$transaction(
        async (tx) => {
          const activeInv = await tx.invoice.findFirst({
            where: { id: targetInvoiceId, status: { in: ACTIVE_INVOICE_STATUSES } },
            select: { id: true },
          });
          if (!activeInv) {
            throw new BadRequestException('Hóa đơn bàn vừa được đóng hoặc thanh toán, không thể gọi thêm món.');
          }

          const maxBatch = await tx.orderBatch.aggregate({
            where: { invoiceId: targetInvoiceId },
            _max: { batchNumber: true },
          });
          const nextBatchNumber = (maxBatch._max.batchNumber ?? 0) + 1;

          const batch = await tx.orderBatch.create({
            data: {
              batchNumber: nextBatchNumber,
              invoiceId: targetInvoiceId,
              branchId: table.branchId,
              tableId,
              orderedByRole,
              note: dto.note?.trim() || null,
            },
          });

          await tx.orderItem.createMany({
            data: orderLines.map((line) => ({
              ...line,
              batchId: batch.id,
              status: KitchenItemStatus.QUEUED,
            })),
          });

          const updatedInvoice = await tx.invoice.update({
            where: { id: targetInvoiceId },
            data: {
              subtotal: { increment: batchTotal },
              finalAmount: { increment: batchTotal },
            },
          });

          if (table.status !== RestaurantTableStatus.OCCUPIED) {
            await tx.restaurantTable.update({
              where: { id: tableId },
              data: { status: RestaurantTableStatus.OCCUPIED },
            });
          }

          const fullBatch = await tx.orderBatch.findUnique({
            where: { id: batch.id },
            include: ORDER_BATCH_WITH_ITEMS_INCLUDE,
          });

          return {
            batch: fullBatch,
            updatedInvoice,
          };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10000,
          timeout: 15000,
        },
      );
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2034') {
        throw new ConflictException('Đợt gọi món đang được xử lý đồng thời, vui lòng thử lại.');
      }
      throw err;
    }

    // Phát sóng WebSocket thời gian thực:
    // 1. Xuống màn hình Bếp chi nhánh
    try {
      this.tablesGateway.notifyKitchenNewBatch(table.branchId, {
        batch: result.batch,
        table: { id: table.id, tableNumber: table.tableNumber, floor: table.floor },
        invoiceId: invoice.id,
      });

      // 2. Tới kênh bàn ăn của khách
      this.tablesGateway.notifyTableOrderBatchCreated(table.branchId, tableId, {
        batch: result.batch,
        invoice: result.updatedInvoice,
      });

      // 3. Tới kênh nhân viên phục vụ chi nhánh
      this.tablesGateway.notifyTableBillUpdated(table.branchId, tableId, result.updatedInvoice);
    } catch {
      // Bỏ qua lỗi socket
    }

    if (result.batch) {
      this.notificationsService
        .onKitchenNewBatch({
          branchId: table.branchId,
          tableId: table.id,
          tableNumber: table.tableNumber,
          batchNumber: result.batch.batchNumber,
          itemCount: result.batch.items?.length || 0,
          invoiceCode: invoice.invoiceCode,
        })
        .catch((err) => {
          this.logger.error('[Notification] Lỗi báo đợt gọi món mới cho bếp:', err);
        });
    }

    return result;
  }

  /**
   * Khách tại bàn bấm nút "Yêu cầu thanh toán"
   */
  async requestPayment(tableId: string) {
    const table = await this.prisma.restaurantTable.findUnique({
      where: { id: tableId },
      include: { branch: true },
    });

    if (!table) {
      throw new NotFoundException('Không tìm thấy bàn ăn.');
    }

    const invoice = await this.prisma.invoice.findFirst({
      where: {
        tableId,
        status: { in: [InvoiceStatus.OPEN, InvoiceStatus.PAYMENT_PENDING] },
      },
      include: {
        reservation: {
          select: { reservationCode: true },
        },
      },
    });

    if (!invoice) {
      throw new BadRequestException('Bàn ăn hiện không có hóa đơn nào đang mở để thanh toán.');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.invoice.updateMany({
        where: {
          id: invoice.id,
          status: { in: ACTIVE_INVOICE_STATUSES },
        },
        data: { status: InvoiceStatus.PAYMENT_PENDING },
      });
      if (claim.count !== 1) {
        throw new BadRequestException('Hóa đơn bàn vừa được đóng hoặc thay đổi trạng thái.');
      }
      return tx.invoice.findUniqueOrThrow({
        where: { id: invoice.id },
        include: INVOICE_WITH_BATCHES_INCLUDE,
      });
    });

    const reservationCode = invoice.reservation?.reservationCode;

    try {
      this.tablesGateway.notifyTablePaymentRequested(table.branchId, tableId, {
        tableId,
        tableNumber: table.tableNumber,
        floor: table.floor,
        invoiceId: invoice.id,
        invoiceCode: invoice.invoiceCode,
        reservationCode,
        finalAmount: Number(updated.finalAmount),
      });
    } catch {
      // Bỏ qua lỗi socket
    }

    this.notificationsService
      .onTablePaymentRequested({
        branchId: table.branchId,
        tableId,
        tableNumber: table.tableNumber,
        invoiceId: invoice.id,
        invoiceCode: invoice.invoiceCode,
        reservationCode,
        finalAmount: Number(updated.finalAmount),
      })
      .catch((err) => {
        this.logger.error('[Notification] Lỗi báo yêu cầu thanh toán bàn cho staff:', err);
      });

    return updated;
  }

  /**
   * Phục vụ/Thu ngân hoàn tất thanh toán hóa đơn bàn ăn:
   * Chốt số tiền, đóng hóa đơn (PAID), chuyển bàn sang Cần dọn dẹp (DIRTY).
   */
  async checkoutInvoice(
    invoiceId: string,
    dto: CheckoutInvoiceDto,
    user: ICurrentUser,
  ) {
    const invoice = await this.prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: {
        table: true,
        reservation: true,
        batches: { include: { items: true } },
      },
    });

    if (!invoice) {
      throw new NotFoundException('Không tìm thấy hóa đơn cần thanh toán.');
    }

    assertBranchAccess(user, invoice.branchId, 'Bạn chỉ có quyền thanh toán hóa đơn của chi nhánh mình.');

    if (invoice.status === InvoiceStatus.PAID || invoice.status === InvoiceStatus.CANCELLED) {
      throw new BadRequestException('Hóa đơn này đã được thanh toán hoặc đã bị hủy trước đó.');
    }

    const discountAmount = dto.discountAmount || 0;
    const now = new Date();

    let updatedInvoice: Prisma.InvoiceGetPayload<{
      include: typeof INVOICE_WITH_BATCHES_INCLUDE;
    }>;
    let updatedReservation: {
      id: string;
      status: ReservationStatus;
      userId: string | null;
    } | null;
    let settlementTx: {
      transactionCode: string;
      provider: PaymentProvider;
      amount: number;
    } | null;
    let finalAmount = 0;

    try {
      const txResult = await this.prisma.$transaction(
        async (tx) => {
          const claim = await tx.invoice.updateMany({
            where: {
              id: invoiceId,
              status: { in: ACTIVE_INVOICE_STATUSES },
            },
            data: { status: InvoiceStatus.PAID },
          });
          if (claim.count !== 1) {
            throw new ConflictException('Hóa đơn này vừa được thanh toán hoặc thay đổi trạng thái.');
          }

          const lockedInvoice = await tx.invoice.findUniqueOrThrow({
            where: { id: invoiceId },
            include: {
              reservation: true,
              batches: { include: { items: true } },
            },
          });

          const subtotal =
            lockedInvoice.batches.length > 0
              ? computeBatchesFoodTotal(lockedInvoice.batches)
              : Number(lockedInvoice.subtotal);
          finalAmount = Math.max(0, subtotal - discountAmount);

          const inv = await tx.invoice.update({
            where: { id: invoiceId },
            data: {
              paymentMethod: dto.paymentMethod,
              subtotal,
              discountAmount,
              finalAmount,
              notes: dto.notes?.trim() || lockedInvoice.notes,
              closedAt: now,
            },
            include: INVOICE_WITH_BATCHES_INCLUDE,
          });

          await finalizeKitchenItemsForClosedInvoiceInTx(tx, invoiceId, InvoiceStatus.PAID, now);

          await tx.restaurantTable.update({
            where: { id: lockedInvoice.tableId },
            data: {
              status: RestaurantTableStatus.DIRTY,
              note: `Khách vừa thanh toán xong (${lockedInvoice.invoiceCode})`,
            },
          });

          let completedReservation: {
            id: string;
            status: ReservationStatus;
            userId: string | null;
          } | null = null;
          let recordedSettlement: {
            transactionCode: string;
            provider: PaymentProvider;
            amount: number;
          } | null = null;

          if (lockedInvoice.reservationId) {
            await tx.paymentTransaction.updateMany({
              where: {
                reservationId: lockedInvoice.reservationId,
                status: PaymentStatus.PENDING,
              },
              data: { status: PaymentStatus.EXPIRED },
            });

            const paidTransactions = await tx.paymentTransaction.findMany({
              where: {
                reservationId: lockedInvoice.reservationId,
                status: PaymentStatus.SUCCESS,
              },
              select: { purpose: true, amount: true },
            });

            const alreadyPaid = paidTransactions.reduce((sum, p) => sum + Number(p.amount), 0);
            const remainingToPay = Math.max(0, finalAmount - alreadyPaid);

            if (remainingToPay > 0) {
              let normalizedProvider: PaymentProvider = PaymentProvider.CASH;
              if (dto.paymentMethod === 'MOMO') {
                normalizedProvider = PaymentProvider.MOMO;
              } else if (dto.paymentMethod === 'SEPAY') {
                normalizedProvider = PaymentProvider.SEPAY;
              }
              const transactionCode = generateTransactionCode(normalizedProvider);

              await tx.paymentTransaction.create({
                data: {
                  transactionCode,
                  provider: normalizedProvider,
                  purpose: PaymentPurpose.RESERVATION_SETTLEMENT,
                  status: PaymentStatus.SUCCESS,
                  amount: remainingToPay,
                  reservationId: lockedInvoice.reservationId,
                  userId: lockedInvoice.reservation?.userId ?? null,
                  paidAt: now,
                  expiresAt: now,
                },
              });
              recordedSettlement = {
                transactionCode,
                provider: normalizedProvider,
                amount: remainingToPay,
              };
            }

            const resClaim = await tx.reservation.updateMany({
              where: {
                id: lockedInvoice.reservationId,
                status: {
                  in: [
                    ReservationStatus.PENDING,
                    ReservationStatus.CONFIRMED,
                    ReservationStatus.SEATED,
                  ],
                },
              },
              data: { status: ReservationStatus.COMPLETED },
            });
            if (resClaim.count > 0) {
              completedReservation = await tx.reservation.findUnique({
                where: { id: lockedInvoice.reservationId },
                select: { id: true, status: true, userId: true },
              });
            }
          }

          return {
            updatedInvoice: inv,
            updatedReservation: completedReservation,
            settlementTx: recordedSettlement,
          };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10000,
          timeout: 15000,
        },
      );
      updatedInvoice = txResult.updatedInvoice;
      updatedReservation = txResult.updatedReservation;
      settlementTx = txResult.settlementTx;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2034') {
        throw new ConflictException('Hóa đơn đang được xử lý đồng thời, vui lòng thử lại.');
      }
      throw err;
    }

    const dirtySince = Date.now();
    try {
      this.tablesGateway.notifyTableStatusChanged(invoice.branchId, {
        id: invoice.tableId,
        status: RestaurantTableStatus.DIRTY,
        dirtySince,
        tableNumber: invoice.table?.tableNumber,
        note: `Khách vừa thanh toán xong (${invoice.invoiceCode})`,
      });

      this.tablesGateway.notifyTableInvoiceClosed(invoice.branchId, invoice.tableId, {
        invoiceId: updatedInvoice.id,
        invoiceCode: updatedInvoice.invoiceCode,
        finalAmount,
      });

      if (updatedReservation && invoice.reservationId) {
        this.tablesGateway.notifyReservationUpdated(invoice.branchId, updatedReservation);
      }

      if (settlementTx && invoice.reservationId) {
        this.tablesGateway.notifyPaymentUpdated(invoice.branchId, {
          transactionCode: settlementTx.transactionCode,
          provider: settlementTx.provider,
          purpose: PaymentPurpose.RESERVATION_SETTLEMENT,
          status: PaymentStatus.SUCCESS,
          amount: settlementTx.amount,
          reservationId: invoice.reservationId,
        });
      }
    } catch {
      // Bỏ qua lỗi socket
    }

    return updatedInvoice;
  }

  async getInvoiceById(invoiceId: string, user?: ICurrentUser) {
    const invoice = await this.prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: INVOICE_DETAIL_INCLUDE,
    });

    if (!invoice) {
      throw new NotFoundException('Không tìm thấy hóa đơn.');
    }

    assertBranchAccess(
      user,
      invoice.branchId,
      'Bạn chỉ có quyền xem hóa đơn thuộc chi nhánh của mình.',
    );

    return invoice;
  }

  /**
   * Đảm bảo bàn đang có lượt khách đặt bàn SEATED đã có Invoice mở và đồng bộ món đặt trước xuống Bếp (Đợt #1).
   * Có thể gọi từ ReservationsService ngay khi nhấn "Vào bàn" hoặc từ DineInService khi quét QR / gọi thêm món.
   */
  async ensureInvoiceForSeatedReservation(tableId: string, reservationId?: string) {
    const existingByTable = await this.findActiveInvoiceByTable(tableId);
    if (existingByTable) {
      return existingByTable;
    }

    const table = await this.prisma.restaurantTable.findUnique({
      where: { id: tableId },
      select: { id: true, branchId: true, tableNumber: true, floor: true, status: true, isActive: true },
    });
    if (!table || !table.isActive || table.status === RestaurantTableStatus.MAINTENANCE) {
      return null;
    }

    const seatedReservation = await this.prisma.reservation.findFirst({
      where: {
        ...(reservationId ? { id: reservationId } : {}),
        branchId: table.branchId,
        status: ReservationStatus.SEATED,
        OR: [{ tableId }, { reservationTables: { some: { tableId } } }],
      },
      orderBy: { updatedAt: 'desc' },
      include: {
        orders: {
          include: { menuItem: true },
        },
      },
    });

    if (!seatedReservation) return null;

    const invoiceCode = generateInvoiceCode();

    const { preOrderSubtotal, preOrderItems } = buildSeatedPreOrderItems(
      seatedReservation.orders || [],
    );

    let invoice: Awaited<ReturnType<DineInService['findActiveInvoiceByTable']>> | null = null;
    let createdBatch: NonNullable<Awaited<ReturnType<DineInService['findActiveInvoiceByTable']>>>['batches'][number] | null = null;
    try {
      const txResult = await this.prisma.$transaction(
        async (tx) => {
          const concurrent = await tx.invoice.findFirst({
            where: {
              tableId,
              status: { in: ACTIVE_INVOICE_STATUSES },
            },
            include: ACTIVE_INVOICE_INCLUDE,
          });
          if (concurrent) {
            return { invoice: concurrent, createdBatch: null };
          }

          const inv = await tx.invoice.create({
            data: {
              invoiceCode,
              branchId: table.branchId,
              tableId: table.id,
              reservationId: seatedReservation.id,
              userId: seatedReservation.userId || null,
              customerName: seatedReservation.customerName,
              customerPhone: seatedReservation.customerPhone,
              guestCount: seatedReservation.guestCount,
              subtotal: preOrderSubtotal,
              finalAmount: preOrderSubtotal,
              status: InvoiceStatus.OPEN,
            },
          });

          let batch1Id: string | null = null;
          if (preOrderItems.length > 0) {
            const batch = await tx.orderBatch.create({
              data: {
                batchNumber: 1,
                invoiceId: inv.id,
                branchId: table.branchId,
                tableId: table.id,
                orderedByRole: Role.USER,
                note: 'Đợt 1 (Món đặt trước)',
              },
            });
            batch1Id = batch.id;

            await tx.orderItem.createMany({
              data: preOrderItems.map((item) => ({
                ...item,
                batchId: batch.id,
                status: KitchenItemStatus.QUEUED,
              })),
            });
          }

          const fullInvoice = await tx.invoice.findUnique({
            where: { id: inv.id },
            include: ACTIVE_INVOICE_INCLUDE,
          });

          const batch1 = batch1Id
            ? fullInvoice?.batches.find((b) => b.id === batch1Id) || null
            : null;

          return { invoice: fullInvoice, createdBatch: batch1 };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10000,
          timeout: 15000,
        },
      );
      invoice = txResult.invoice;
      createdBatch = txResult.createdBatch;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2034') {
        return this.findActiveInvoiceByTable(tableId);
      }
      throw err;
    }

    if (invoice) {
      try {
        if (createdBatch) {
          this.tablesGateway.notifyKitchenNewBatch(table.branchId, {
            batch: createdBatch,
            table: { id: table.id, tableNumber: table.tableNumber, floor: table.floor },
            invoiceId: invoice.id,
          });
          this.tablesGateway.notifyTableOrderBatchCreated(table.branchId, table.id, {
            batch: createdBatch,
            invoice,
          });
        }
        this.tablesGateway.notifyTableBillUpdated(table.branchId, table.id, invoice);
      } catch {
        // Bỏ qua lỗi socket
      }

      if (createdBatch) {
        this.notificationsService
          .onKitchenNewBatch({
            branchId: table.branchId,
            tableId: table.id,
            tableNumber: table.tableNumber,
            batchNumber: createdBatch.batchNumber,
            itemCount: createdBatch.items?.length || 0,
            invoiceCode: invoice.invoiceCode,
          })
          .catch((err) => {
            this.logger.error('[Notification] Lỗi báo món đặt trước xuống bếp:', err);
          });
      }
    }

    return invoice;
  }

  /**
   * Đóng các hóa đơn còn mở gắn với một Reservation khi đơn kết thúc (COMPLETED/CANCELLED/NO_SHOW),
   * tránh kẹt hóa đơn cũ cho lượt khách tiếp theo ngồi cùng bàn.
   */
  async closeOrFinalizeReservationInvoices(
    reservationId: string,
    outcome: 'COMPLETED' | 'CANCELLED',
  ) {
    const closedList = await this.prisma.$transaction(async (tx) => {
      const openInvoices = await tx.invoice.findMany({
        where: {
          reservationId,
          status: { in: ACTIVE_INVOICE_STATUSES },
        },
        include: { batches: { select: { id: true } } },
      });

      const results: Array<{
        id: string;
        branchId: string;
        tableId: string;
        invoiceCode: string;
        finalAmount: number;
      }> = [];
      const now = new Date();

      for (const inv of openInvoices) {
        const nextStatus =
          outcome === 'COMPLETED' && inv.batches.length > 0
            ? InvoiceStatus.PAID
            : InvoiceStatus.CANCELLED;

        const claim = await tx.invoice.updateMany({
          where: { id: inv.id, status: { in: ACTIVE_INVOICE_STATUSES } },
          data: {
            status: nextStatus,
            ...(nextStatus === InvoiceStatus.PAID && !inv.paymentMethod
              ? { paymentMethod: 'CASH' }
              : {}),
            closedAt: now,
          },
        });
        if (claim.count > 0) {
          await finalizeKitchenItemsForClosedInvoiceInTx(tx, inv.id, nextStatus, now);
          results.push({
            id: inv.id,
            branchId: inv.branchId,
            tableId: inv.tableId,
            invoiceCode: inv.invoiceCode,
            finalAmount: Number(inv.finalAmount),
          });
        }
      }

      return results;
    });

    for (const closedInv of closedList) {
      try {
        this.tablesGateway.notifyTableInvoiceClosed(closedInv.branchId, closedInv.tableId, {
          invoiceId: closedInv.id,
          invoiceCode: closedInv.invoiceCode,
          finalAmount: closedInv.finalAmount,
        });
      } catch {
        // Bỏ qua lỗi socket
      }
    }
  }
}
