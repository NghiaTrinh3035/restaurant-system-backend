import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { TablesGateway } from 'src/gateway/tables.gateway';
import { NotificationsService } from 'src/modules/notifications/services/notifications.service';
import { PickupOrdersService } from 'src/modules/pickup-orders/services/pickup-orders.service';
import {
  InvoiceStatus,
  KitchenItemStatus,
  PickupOrderStatus,
  Prisma,
} from '@prisma/client';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';
import {
  assertBranchAccess,
  resolveScopedBranchId,
} from 'src/core/common/helpers/branch-access.helper';
import { QueryKitchenQueueDto } from '../dtos/query-kitchen-queue.dto';
import { UpdateKitchenItemStatusDto } from '../dtos/update-kitchen-item-status.dto';
import { UpdateKitchenBatchStatusDto } from '../dtos/update-kitchen-batch-status.dto';
import { recomputeInvoiceTotalsById } from 'src/modules/reservations/helpers/reservation-bill.helper';

type DineInBatchPayload = Prisma.OrderBatchGetPayload<{
  include: {
    table: { select: { id: true; tableNumber: true; floor: true } };
    invoice: { select: { id: true; invoiceCode: true; customerName: true } };
    items: {
      include: {
        menuItem: { select: { id: true; name: true; imageUrl: true; preparationTime: true } };
      };
    };
  };
}>;

type PickupOrderPayload = Prisma.PickupOrderGetPayload<{
  include: {
    items: {
      include: {
        menuItem: { select: { id: true; name: true; imageUrl: true; preparationTime: true } };
      };
    };
  };
}>;

const ALLOWED_KITCHEN_ITEM_TRANSITIONS: Record<KitchenItemStatus, KitchenItemStatus[]> = {
  [KitchenItemStatus.QUEUED]: [KitchenItemStatus.PREPARING, KitchenItemStatus.CANCELLED],
  [KitchenItemStatus.PREPARING]: [KitchenItemStatus.READY, KitchenItemStatus.CANCELLED],
  [KitchenItemStatus.READY]: [KitchenItemStatus.SERVED, KitchenItemStatus.CANCELLED],
  [KitchenItemStatus.SERVED]: [],
  [KitchenItemStatus.CANCELLED]: [],
};

const KITCHEN_ITEM_SOURCE_STATUSES: Record<KitchenItemStatus, KitchenItemStatus[]> = {
  [KitchenItemStatus.QUEUED]: [],
  [KitchenItemStatus.PREPARING]: [KitchenItemStatus.QUEUED],
  [KitchenItemStatus.READY]: [KitchenItemStatus.PREPARING],
  [KitchenItemStatus.SERVED]: [KitchenItemStatus.READY],
  [KitchenItemStatus.CANCELLED]: [
    KitchenItemStatus.QUEUED,
    KitchenItemStatus.PREPARING,
    KitchenItemStatus.READY,
  ],
};

@Injectable()
export class KitchenService {
  private readonly logger = new Logger(KitchenService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tablesGateway: TablesGateway,
    private readonly pickupOrdersService: PickupOrdersService,
    private readonly notificationsService: NotificationsService,
  ) {}

  /**
   * Lấy danh sách hàng đợi các món ăn của bếp chi nhánh (gồm cả món tại bàn và món mang về)
   */
  async getKitchenQueue(query: QueryKitchenQueueDto, user: ICurrentUser) {
    const branchId = this.resolveBranchId(query.branchId, user);

    // Xây dựng điều kiện lọc trạng thái món tại bàn
    const itemStatusCondition: Prisma.EnumKitchenItemStatusFilter | KitchenItemStatus =
      query.status && query.status !== 'ALL'
        ? query.status
        : { in: [KitchenItemStatus.QUEUED, KitchenItemStatus.PREPARING, KitchenItemStatus.READY] };

    const fetchDineIn = !query.source || query.source === 'ALL' || query.source === 'DINE_IN';
    const fetchPickup = !query.source || query.source === 'ALL' || query.source === 'PICKUP';

    let dineInBatches: DineInBatchPayload[] = [];
    if (fetchDineIn) {
      dineInBatches = await this.prisma.orderBatch.findMany({
        where: {
          branchId,
          invoice: {
            status: { in: [InvoiceStatus.OPEN, InvoiceStatus.PAYMENT_PENDING] },
          },
          items: {
            some: { status: itemStatusCondition },
          },
        },
        include: {
          table: {
            select: { id: true, tableNumber: true, floor: true },
          },
          invoice: {
            select: { id: true, invoiceCode: true, customerName: true },
          },
          items: {
            where: { status: itemStatusCondition },
            include: {
              menuItem: {
                select: { id: true, name: true, imageUrl: true, preparationTime: true },
              },
            },
            orderBy: { createdAt: 'asc' },
          },
        },
        orderBy: { createdAt: 'asc' },
        take: 100,
      });
    }

    let pickupOrders: PickupOrderPayload[] = [];
    if (fetchPickup) {
      // Hiển thị mọi đơn mang về đang hoạt động (kể cả đơn đặt cho ngày mai khi staff đã đẩy bếp)
      pickupOrders = await this.prisma.pickupOrder.findMany({
        where: {
          branchId,
          status: {
            in: [
              PickupOrderStatus.CONFIRMED,
              PickupOrderStatus.PREPARING,
              PickupOrderStatus.READY,
            ],
          },
        },
        include: {
          items: {
            include: {
              menuItem: {
                select: { id: true, name: true, imageUrl: true, preparationTime: true },
              },
            },
          },
        },
        orderBy: [{ pickupDate: 'asc' }, { pickupTime: 'asc' }, { createdAt: 'asc' }],
        take: 100,
      });
    }

    const summary = this.computeQueueSummary(dineInBatches, pickupOrders);

    return {
      branchId,
      summary,
      dineInBatches,
      pickupOrders,
    };
  }

  private computeQueueSummary(
    dineInBatches: DineInBatchPayload[],
    pickupOrders: PickupOrderPayload[],
  ) {
    let queuedCount = 0;
    let preparingCount = 0;
    let readyCount = 0;

    for (const b of dineInBatches) {
      for (const it of b.items) {
        if (it.status === KitchenItemStatus.QUEUED) queuedCount++;
        else if (it.status === KitchenItemStatus.PREPARING) preparingCount++;
        else if (it.status === KitchenItemStatus.READY) readyCount++;
      }
    }

    for (const p of pickupOrders) {
      if (p.status === PickupOrderStatus.CONFIRMED) queuedCount += p.items.length;
      else if (p.status === PickupOrderStatus.PREPARING) preparingCount += p.items.length;
      else if (p.status === PickupOrderStatus.READY) readyCount += p.items.length;
    }

    return {
      queuedCount,
      preparingCount,
      readyCount,
      totalActive: queuedCount + preparingCount + readyCount,
    };
  }

  /**
   * Bếp trưởng / Quản lý bếp cập nhật trạng thái của từng món ăn riêng lẻ
   */
  async updateOrderItemStatus(
    orderItemId: string,
    dto: UpdateKitchenItemStatusDto,
    user: ICurrentUser,
  ) {
    const item = await this.prisma.orderItem.findUnique({
      where: { id: orderItemId },
      include: {
        batch: {
          include: {
            table: true,
            invoice: true,
          },
        },
        menuItem: true,
      },
    });

    if (!item) {
      throw new NotFoundException('Không tìm thấy món ăn trong hàng đợi bếp.');
    }

    assertBranchAccess(
      user,
      item.batch.branchId,
      'Bạn không có quyền thao tác trên bếp của chi nhánh khác.',
    );

    this.assertInvoiceOpenForKitchen(item.batch.invoice?.status, 'trạng thái món');

    if (
      item.status === KitchenItemStatus.CANCELLED ||
      item.status === KitchenItemStatus.SERVED
    ) {
      throw new BadRequestException('Món ăn đã hoàn tất phục vụ hoặc đã hủy, không thể thay đổi trạng thái.');
    }

    if (!ALLOWED_KITCHEN_ITEM_TRANSITIONS[item.status].includes(dto.status)) {
      throw new BadRequestException(
        `Không thể chuyển trạng thái món ăn từ ${item.status} sang ${dto.status}.`,
      );
    }

    const now = new Date();
    const updateData: Prisma.OrderItemUpdateInput = {
      status: dto.status,
    };

    if (dto.status === KitchenItemStatus.PREPARING && !item.preparedAt) {
      updateData.preparedAt = now;
    } else if (dto.status === KitchenItemStatus.READY && !item.readyAt) {
      updateData.readyAt = now;
    } else if (dto.status === KitchenItemStatus.SERVED && !item.servedAt) {
      updateData.servedAt = now;
    } else if (dto.status === KitchenItemStatus.CANCELLED) {
      updateData.cancelledReason = dto.cancelledReason || 'Bếp hủy món';
    }

    const updated = await this.prisma.orderItem.update({
      where: { id: orderItemId },
      data: updateData,
      include: {
        batch: {
          include: {
            table: { select: { id: true, tableNumber: true, floor: true } },
          },
        },
        menuItem: { select: { id: true, name: true, imageUrl: true } },
      },
    });

    await this.syncInvoiceTotalsAfterItemCancel(
      dto.status,
      item.batch.invoiceId,
      item.batch.branchId,
      item.batch.tableId,
    );

    try {
      this.tablesGateway.notifyKitchenItemStatusChanged(
        item.batch.branchId,
        item.batch.tableId,
        updated,
      );
    } catch {
      // Bỏ qua lỗi socket
    }

    if (dto.status === KitchenItemStatus.READY) {
      this.notificationsService
        .onKitchenItemReady({
          branchId: item.batch.branchId,
          tableId: item.batch.tableId,
          tableNumber: updated.batch.table.tableNumber,
          itemName: updated.menuItem.name,
        })
        .catch((err) => {
          this.logger.error('[Notification] Lỗi báo món READY cho staff:', err);
        });
    } else if (dto.status === KitchenItemStatus.CANCELLED) {
      this.notificationsService
        .onKitchenItemCancelled({
          branchId: item.batch.branchId,
          tableId: item.batch.tableId,
          tableNumber: updated.batch.table.tableNumber,
          itemName: updated.menuItem.name,
          reason: dto.cancelledReason || 'Bếp hủy món',
        })
        .catch((err) => {
          this.logger.error('[Notification] Lỗi báo bếp hủy món cho staff:', err);
        });
    }

    return updated;
  }

  /**
   * Bếp trưởng cập nhật nhanh trạng thái cho toàn bộ món trong một đợt gọi món
   */
  async updateOrderBatchStatus(
    batchId: string,
    dto: UpdateKitchenBatchStatusDto,
    user: ICurrentUser,
  ) {
    const batch = await this.prisma.orderBatch.findUnique({
      where: { id: batchId },
      include: {
        items: true,
        table: true,
        invoice: { select: { id: true, status: true } },
      },
    });

    if (!batch) {
      throw new NotFoundException('Không tìm thấy đợt gọi món.');
    }

    assertBranchAccess(
      user,
      batch.branchId,
      'Bạn không có quyền thao tác trên bếp của chi nhánh khác.',
    );

    this.assertInvoiceOpenForKitchen(batch.invoice?.status, 'trạng thái đợt gọi món');

    const sourceStatuses = KITCHEN_ITEM_SOURCE_STATUSES[dto.status];
    const hasEligibleItem = batch.items.some((item) => sourceStatuses.includes(item.status));
    if (sourceStatuses.length === 0 || !hasEligibleItem) {
      throw new BadRequestException(
        `Không có món ăn nào trong đợt ở trạng thái hợp lệ để chuyển sang ${dto.status}.`,
      );
    }

    const now = new Date();
    const updateData: Prisma.OrderItemUpdateManyMutationInput = { status: dto.status };
    if (dto.status === KitchenItemStatus.PREPARING) updateData.preparedAt = now;
    else if (dto.status === KitchenItemStatus.READY) updateData.readyAt = now;
    else if (dto.status === KitchenItemStatus.SERVED) updateData.servedAt = now;

    await this.prisma.orderItem.updateMany({
      where: {
        batchId,
        status: { in: sourceStatuses },
      },
      data: updateData,
    });

    const updatedBatch = await this.prisma.orderBatch.findUnique({
      where: { id: batchId },
      include: {
        table: { select: { id: true, tableNumber: true, floor: true } },
        items: {
          include: {
            menuItem: { select: { id: true, name: true, imageUrl: true } },
          },
        },
      },
    });

    try {
      this.tablesGateway.notifyKitchenItemStatusChanged(
        batch.branchId,
        batch.tableId,
        {
          batchId,
          batchNumber: batch.batchNumber,
          tableId: batch.tableId,
          status: dto.status,
          items: updatedBatch?.items,
        },
      );
    } catch {
      // Bỏ qua lỗi socket
    }

    if (dto.status === KitchenItemStatus.READY) {
      this.notificationsService
        .onKitchenItemReady({
          branchId: batch.branchId,
          tableId: batch.tableId,
          tableNumber: batch.table.tableNumber,
          batchNumber: batch.batchNumber,
        })
        .catch((err) => {
          this.logger.error('[Notification] Lỗi báo cả đợt món READY cho staff:', err);
        });
    }

    return updatedBatch;
  }

  /**
   * Bếp cập nhật trạng thái đơn mang về (Takeaway Order)
   */
  async updatePickupOrderStatus(
    pickupOrderId: string,
    status: PickupOrderStatus,
    user: ICurrentUser,
  ) {
    return this.pickupOrdersService.updatePickupOrderStatus(
      pickupOrderId,
      { status },
      user,
    );
  }

  private async syncInvoiceTotalsAfterItemCancel(
    nextStatus: KitchenItemStatus,
    invoiceId: string | null | undefined,
    branchId: string,
    tableId: string,
  ): Promise<void> {
    if (nextStatus !== KitchenItemStatus.CANCELLED || !invoiceId) return;

    const updatedInvoice = await recomputeInvoiceTotalsById(this.prisma, invoiceId);
    if (!updatedInvoice) return;

    try {
      this.tablesGateway.notifyTableBillUpdated?.(branchId, tableId, updatedInvoice);
    } catch {
      // Bỏ qua lỗi socket
    }
  }

  private assertInvoiceOpenForKitchen(
    invoiceStatus: InvoiceStatus | undefined,
    targetLabel: string,
  ): void {
    if (invoiceStatus === InvoiceStatus.PAID || invoiceStatus === InvoiceStatus.CANCELLED) {
      throw new BadRequestException(
        `Hóa đơn bàn đã đóng hoặc đã thanh toán, không thể cập nhật ${targetLabel}.`,
      );
    }
  }

  private resolveBranchId(queryBranchId?: string, user?: ICurrentUser): string {
    const scopedBranchId = resolveScopedBranchId(
      user,
      queryBranchId,
      'Tài khoản nhân viên/bếp chưa được gán chi nhánh làm việc.',
    );
    if (scopedBranchId) return scopedBranchId;
    throw new BadRequestException(
      'Vui lòng chỉ định branchId chi nhánh cần theo dõi hàng đợi bếp.',
    );
  }
}
