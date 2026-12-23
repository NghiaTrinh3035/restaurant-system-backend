import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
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
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';
import { TablesGateway } from 'src/gateway/tables.gateway';
import { NotificationsService } from 'src/modules/notifications/services/notifications.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { DineInService } from './dine-in.service';

const staffUser: ICurrentUser = {
  id: 'staff-1',
  email: 'staff@foodhub.vn',
  role: Role.STAFF,
  branchId: 'branch-1',
};

const otherBranchStaff: ICurrentUser = {
  id: 'staff-2',
  email: 'staff2@foodhub.vn',
  role: Role.STAFF,
  branchId: 'branch-2',
};

function makeTable(overrides: Record<string, unknown> = {}) {
  return {
    id: 'table-1',
    branchId: 'branch-1',
    tableNumber: 'B01',
    floor: 1,
    isActive: true,
    status: RestaurantTableStatus.AVAILABLE,
    tableType: { capacity: 4, name: 'Bàn 4' },
    branch: { id: 'branch-1', name: 'FoodHub Q1' },
    ...overrides,
  };
}

function createHarness() {
  const tx = {
    invoice: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    reservation: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    restaurantTable: {
      update: jest.fn().mockResolvedValue({}),
    },
    orderBatch: {
      aggregate: jest.fn().mockResolvedValue({ _max: { batchNumber: 0 } }),
      create: jest.fn().mockResolvedValue({ id: 'batch-1', batchNumber: 1 }),
      findUnique: jest.fn(),
    },
    orderItem: {
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    paymentTransaction: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({ id: 'pay-1' }),
    },
  };

  const prisma = {
    $transaction: jest.fn((cb: (client: typeof tx) => unknown) => Promise.resolve(cb(tx))),
    restaurantTable: {
      findUnique: jest.fn().mockResolvedValue(makeTable()),
    },
    invoice: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn(),
    },
    branchMenuItem: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    reservation: {
      findFirst: jest.fn().mockResolvedValue(null),
    },
  };

  const tablesGateway = {
    notifyTableStatusChanged: jest.fn(),
    notifyKitchenNewBatch: jest.fn(),
    notifyTableOrderBatchCreated: jest.fn(),
    notifyTableBillUpdated: jest.fn(),
    notifyTablePaymentRequested: jest.fn(),
    notifyTableInvoiceClosed: jest.fn(),
    notifyReservationUpdated: jest.fn(),
    notifyPaymentUpdated: jest.fn(),
  };

  const notificationsService = {
    onKitchenNewBatch: jest.fn().mockResolvedValue(undefined),
    onTablePaymentRequested: jest.fn().mockResolvedValue(undefined),
  };

  const service = new DineInService(
    prisma as unknown as PrismaService,
    tablesGateway as unknown as TablesGateway,
    notificationsService as unknown as NotificationsService,
  );

  return { service, prisma, tx, tablesGateway, notificationsService };
}

describe('DineInService', () => {
  describe('getTableSession and openTableSession', () => {
    it('loads table session, menu items, and blocks missing or maintenance tables', async () => {
      const h = createHarness();
      h.prisma.restaurantTable.findUnique.mockResolvedValueOnce(null);
      await expect(h.service.getTableSession('missing')).rejects.toThrow(NotFoundException);

      h.prisma.restaurantTable.findUnique.mockResolvedValueOnce(
        makeTable({ status: RestaurantTableStatus.MAINTENANCE }),
      );
      await expect(h.service.getTableSession('table-1')).rejects.toThrow(BadRequestException);

      h.prisma.invoice.findFirst.mockResolvedValueOnce({ id: 'inv-1', status: InvoiceStatus.OPEN });
      h.prisma.branchMenuItem.findMany.mockResolvedValueOnce([
        {
          menuItemId: 'm1',
          priceOverride: 55000,
          menuItem: {
            id: 'm1',
            name: 'Phở Bò',
            description: 'Ngon',
            imageUrl: null,
            price: 60000,
            preparationTime: 10,
            category: { id: 'c1', name: 'Món nước' },
          },
        },
      ]);
      const session = await h.service.getTableSession('table-1');
      expect(session.activeInvoice?.id).toBe('inv-1');
      expect(session.menu).toHaveLength(1);
    });

    it('opens a new OPEN invoice, marks AVAILABLE table OCCUPIED, and notifies gateway', async () => {
      const h = createHarness();
      const createdInv = {
        id: 'inv-1',
        invoiceCode: 'INV-001',
        branchId: 'branch-1',
        tableId: 'table-1',
        customerName: 'Khách A',
        status: InvoiceStatus.OPEN,
      };
      h.tx.invoice.create.mockResolvedValueOnce(createdInv);

      const res = await h.service.openTableSession(
        'table-1',
        { customerName: 'Khách A', guestCount: 3 },
        staffUser,
      );
      expect(res.id).toBe('inv-1');
      expect(h.tx.restaurantTable.update).toHaveBeenCalledTimes(1);
      expect(h.tablesGateway.notifyTableStatusChanged).toHaveBeenCalledTimes(1);
    });

    it('reuses existing active invoice, rejects invalid reservation, cross-branch staff, and P2034', async () => {
      const h = createHarness();
      await expect(
        h.service.openTableSession('table-1', { customerName: 'A' }, otherBranchStaff),
      ).rejects.toThrow(ForbiddenException);

      h.tx.invoice.findFirst.mockResolvedValueOnce({ id: 'inv-existing', status: InvoiceStatus.OPEN });
      const reused = await h.service.openTableSession('table-1', {}, staffUser);
      expect(reused.id).toBe('inv-existing');
      expect(h.tablesGateway.notifyTableStatusChanged).not.toHaveBeenCalled();

      h.tx.invoice.findFirst.mockResolvedValueOnce(null);
      h.tx.reservation.findFirst.mockResolvedValueOnce(null);
      await expect(
        h.service.openTableSession('table-1', { reservationId: 'res-invalid' }, staffUser),
      ).rejects.toThrow(BadRequestException);

      h.prisma.$transaction.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('conflict', {
          code: 'P2034',
          clientVersion: '6.19.3',
        }),
      );
      await expect(h.service.openTableSession('table-1', {}, staffUser)).rejects.toThrow(
        ConflictException,
      );
    });
  });

  describe('createOrderBatch', () => {
    it('rejects empty items and rejects ordering when invoice is already closed in transaction', async () => {
      const h = createHarness();
      await expect(h.service.createOrderBatch('table-1', { items: [] }, staffUser)).rejects.toThrow(
        BadRequestException,
      );

      h.prisma.invoice.findFirst.mockResolvedValueOnce({
        id: 'inv-1',
        invoiceCode: 'INV-001',
        status: InvoiceStatus.OPEN,
      });
      h.prisma.branchMenuItem.findMany.mockResolvedValueOnce([
        {
          menuItemId: 'm1',
          priceOverride: null,
          menuItem: { name: 'Bún Chả', price: 70000 },
        },
      ]);
      // Invoice closed concurrently before tx reads it
      h.tx.invoice.findFirst.mockResolvedValueOnce(null);

      await expect(
        h.service.createOrderBatch(
          'table-1',
          { items: [{ menuItemId: 'm1', quantity: 2 }] },
          staffUser,
        ),
      ).rejects.toThrow('vừa được đóng hoặc thanh toán');
    });

    it('creates an order batch, queues kitchen items, increments invoice total, and notifies kitchen', async () => {
      const h = createHarness();
      h.prisma.invoice.findFirst.mockResolvedValueOnce({
        id: 'inv-1',
        invoiceCode: 'INV-001',
        status: InvoiceStatus.OPEN,
      });
      h.prisma.branchMenuItem.findMany.mockResolvedValueOnce([
        {
          menuItemId: 'm1',
          priceOverride: 80000,
          menuItem: { name: 'Cơm Tấm', price: 90000 },
        },
      ]);
      h.tx.invoice.findFirst.mockResolvedValueOnce({ id: 'inv-1' });
      h.tx.orderBatch.aggregate.mockResolvedValueOnce({ _max: { batchNumber: 1 } });
      h.tx.orderBatch.create.mockResolvedValueOnce({ id: 'batch-2', batchNumber: 2 });
      h.tx.orderBatch.findUnique.mockResolvedValueOnce({
        id: 'batch-2',
        batchNumber: 2,
        items: [{ id: 'oi-1', status: KitchenItemStatus.QUEUED }],
      });
      h.tx.invoice.update.mockResolvedValueOnce({
        id: 'inv-1',
        subtotal: new Prisma.Decimal(160000),
        finalAmount: new Prisma.Decimal(160000),
      });

      const res = await h.service.createOrderBatch(
        'table-1',
        { items: [{ menuItemId: 'm1', quantity: 2 }] },
        staffUser,
      );

      expect(res.batch?.batchNumber).toBe(2);
      expect(h.tx.orderItem.createMany).toHaveBeenCalledTimes(1);
      expect(h.tablesGateway.notifyKitchenNewBatch).toHaveBeenCalledTimes(1);
      expect(h.notificationsService.onKitchenNewBatch).toHaveBeenCalledTimes(1);
    });
  });

  describe('requestPayment, checkoutInvoice and getInvoiceById', () => {
    it('moves active invoice to PAYMENT_PENDING on requestPayment and rejects when no open invoice', async () => {
      const h = createHarness();
      h.prisma.invoice.findFirst.mockResolvedValueOnce(null);
      await expect(h.service.requestPayment('table-1')).rejects.toThrow(BadRequestException);

      h.prisma.invoice.findFirst.mockResolvedValueOnce({
        id: 'inv-1',
        invoiceCode: 'INV-001',
        status: InvoiceStatus.OPEN,
        reservation: { reservationCode: 'RES-20261221-ABCD' },
      });
      h.tx.invoice.findUniqueOrThrow.mockResolvedValueOnce({
        id: 'inv-1',
        invoiceCode: 'INV-001',
        status: InvoiceStatus.PAYMENT_PENDING,
        finalAmount: new Prisma.Decimal(200000),
      });

      const res = await h.service.requestPayment('table-1');
      expect(res.status).toBe(InvoiceStatus.PAYMENT_PENDING);
      expect(h.tablesGateway.notifyTablePaymentRequested).toHaveBeenCalledWith(
        'branch-1',
        'table-1',
        expect.objectContaining({
          reservationCode: 'RES-20261221-ABCD',
        }),
      );
      expect(h.notificationsService.onTablePaymentRequested).toHaveBeenCalledWith(
        expect.objectContaining({
          reservationCode: 'RES-20261221-ABCD',
        }),
      );
    });

    it('settles invoice, creates remaining settlement payment, marks table DIRTY and completes reservation', async () => {
      const h = createHarness();
      const activeInvoice = {
        id: 'inv-1',
        invoiceCode: 'INV-001',
        branchId: 'branch-1',
        tableId: 'table-1',
        reservationId: 'res-1',
        subtotal: new Prisma.Decimal(400000),
        discountAmount: new Prisma.Decimal(0),
        notes: null,
        status: InvoiceStatus.OPEN,
        table: { tableNumber: 'B01' },
        reservation: { id: 'res-1', userId: 'user-1' },
        batches: [
          {
            items: [
              {
                unitPrice: 200000,
                quantity: 2,
                subtotal: 400000,
                status: KitchenItemStatus.SERVED,
              },
            ],
          },
        ],
      };
      h.prisma.invoice.findUnique.mockResolvedValueOnce(activeInvoice);
      h.tx.invoice.findUniqueOrThrow.mockResolvedValueOnce(activeInvoice);
      h.tx.invoice.update.mockResolvedValueOnce({
        ...activeInvoice,
        status: InvoiceStatus.PAID,
        finalAmount: new Prisma.Decimal(350000),
      });
      h.tx.paymentTransaction.findMany.mockResolvedValueOnce([
        { purpose: PaymentPurpose.RESERVATION_DEPOSIT, amount: new Prisma.Decimal(100000) },
      ]);
      h.tx.reservation.findUnique.mockResolvedValueOnce({
        id: 'res-1',
        status: ReservationStatus.COMPLETED,
        userId: 'user-1',
      });

      const res = await h.service.checkoutInvoice(
        'inv-1',
        { paymentMethod: PaymentProvider.MOMO, discountAmount: 50000 },
        staffUser,
      );

      expect(res.status).toBe(InvoiceStatus.PAID);
      const createPayCall = h.tx.paymentTransaction.create.mock.calls[0] as [
        { data: { provider: PaymentProvider; amount: number; status: PaymentStatus } },
      ];
      expect(createPayCall[0].data).toMatchObject({
        provider: PaymentProvider.MOMO,
        amount: 250000,
        status: PaymentStatus.SUCCESS,
      });
      const tableUpdateCall = h.tx.restaurantTable.update.mock.calls[0] as [
        { where: { id: string }; data: { status: RestaurantTableStatus } },
      ];
      expect(tableUpdateCall[0].where).toEqual({ id: 'table-1' });
      expect(tableUpdateCall[0].data.status).toBe(RestaurantTableStatus.DIRTY);
      expect(h.tablesGateway.notifyTableInvoiceClosed).toHaveBeenCalledTimes(1);
    });

    it('blocks checkoutInvoice for cross-branch staff, already paid invoices, and getInvoiceById checks', async () => {
      const h = createHarness();
      h.prisma.invoice.findUnique.mockResolvedValueOnce({
        id: 'inv-1',
        branchId: 'branch-1',
        status: InvoiceStatus.OPEN,
      });
      await expect(
        h.service.checkoutInvoice('inv-1', { paymentMethod: 'CASH' }, otherBranchStaff),
      ).rejects.toThrow(ForbiddenException);

      h.prisma.invoice.findUnique.mockResolvedValueOnce({
        id: 'inv-1',
        branchId: 'branch-1',
        status: InvoiceStatus.PAID,
      });
      await expect(
        h.service.checkoutInvoice('inv-1', { paymentMethod: 'CASH' }, staffUser),
      ).rejects.toThrow(BadRequestException);

      h.prisma.invoice.findUnique.mockResolvedValueOnce(null);
      await expect(h.service.getInvoiceById('missing', staffUser)).rejects.toThrow(
        NotFoundException,
      );

      h.prisma.invoice.findUnique.mockResolvedValueOnce({ id: 'inv-1', branchId: 'branch-2' });
      await expect(h.service.getInvoiceById('inv-1', staffUser)).rejects.toThrow(
        ForbiddenException,
      );
    });
  });

  describe('ensureInvoiceForSeatedReservation (DEF-02)', () => {
    it('DEF-02: opens an OPEN invoice with pre-ordered items sent to kitchen once and does not duplicate on second call', async () => {
      const h = createHarness();
      const createdInvoice = {
        id: 'inv-seated-1',
        invoiceCode: 'INV-DEF02',
        branchId: 'branch-1',
        tableId: 'table-1',
        reservationId: 'res-1',
        status: InvoiceStatus.OPEN,
        batches: [
          {
            id: 'batch-1',
            batchNumber: 1,
            items: [{ id: 'oi-1', menuItemId: 'm1', quantity: 2, status: KitchenItemStatus.QUEUED }],
          },
        ],
      };

      // First call: no existing invoice -> creates invoice + batch 1 with pre-ordered items
      h.prisma.invoice.findFirst.mockResolvedValueOnce(null);
      h.prisma.reservation.findFirst.mockResolvedValueOnce({
        id: 'res-1',
        userId: 'user-1',
        customerName: 'Nguyen Van A',
        customerPhone: '0901234567',
        guestCount: 4,
        orders: [
          {
            menuItemId: 'm1',
            quantity: 2,
            unitPrice: 120000,
            note: 'Ít cay',
            menuItem: { name: 'Lẩu Thái' },
          },
        ],
      });
      h.tx.invoice.findFirst.mockResolvedValueOnce(null);
      h.tx.invoice.create.mockResolvedValueOnce({ id: 'inv-seated-1', status: InvoiceStatus.OPEN });
      h.tx.invoice.findUnique.mockResolvedValueOnce(createdInvoice);

      const first = await h.service.ensureInvoiceForSeatedReservation('table-1', 'res-1');
      expect(first?.id).toBe('inv-seated-1');
      expect(first?.status).toBe(InvoiceStatus.OPEN);
      expect(h.tx.invoice.create).toHaveBeenCalledTimes(1);
      expect(h.tx.orderBatch.create).toHaveBeenCalledTimes(1);
      expect(h.tx.orderItem.createMany).toHaveBeenCalledTimes(1);
      expect(h.tablesGateway.notifyKitchenNewBatch).toHaveBeenCalledTimes(1);

      // Second call: active invoice already exists -> returns it without creating duplicate invoice or batch
      h.prisma.invoice.findFirst.mockResolvedValueOnce(createdInvoice);

      const second = await h.service.ensureInvoiceForSeatedReservation('table-1', 'res-1');
      expect(second?.id).toBe('inv-seated-1');
      expect(h.tx.invoice.create).toHaveBeenCalledTimes(1);
      expect(h.tx.orderBatch.create).toHaveBeenCalledTimes(1);
      expect(h.tablesGateway.notifyKitchenNewBatch).toHaveBeenCalledTimes(1);
    });
  });

  describe('closeOrFinalizeReservationInvoices', () => {
    it('finalizes invoices with batches as PAID on COMPLETED and empty/cancelled invoices as CANCELLED', async () => {
      const h = createHarness();
      h.tx.invoice.findMany.mockResolvedValueOnce([
        {
          id: 'inv-1',
          branchId: 'branch-1',
          tableId: 'table-1',
          invoiceCode: 'INV-1',
          finalAmount: new Prisma.Decimal(200000),
          paymentMethod: null,
          batches: [{ id: 'b1' }],
        },
        {
          id: 'inv-2',
          branchId: 'branch-1',
          tableId: 'table-2',
          invoiceCode: 'INV-2',
          finalAmount: new Prisma.Decimal(0),
          paymentMethod: null,
          batches: [],
        },
      ]);

      await h.service.closeOrFinalizeReservationInvoices('res-1', 'COMPLETED');
      expect(h.tx.invoice.updateMany).toHaveBeenCalledTimes(2);
      const firstCall = h.tx.invoice.updateMany.mock.calls[0] as [
        { data: { status: InvoiceStatus; paymentMethod?: string } },
      ];
      const secondCall = h.tx.invoice.updateMany.mock.calls[1] as [
        { data: { status: InvoiceStatus } },
      ];
      expect(firstCall[0].data.status).toBe(InvoiceStatus.PAID);
      expect(firstCall[0].data.paymentMethod).toBe('CASH');
      expect(secondCall[0].data.status).toBe(InvoiceStatus.CANCELLED);
      expect(h.tx.orderItem.updateMany).toHaveBeenCalledTimes(2);
      const firstKitchenFinalize = h.tx.orderItem.updateMany.mock.calls[0] as [
        {
          where: { batch: { invoiceId: string }; status: { in: KitchenItemStatus[] } };
          data: { status: KitchenItemStatus; servedAt?: Date };
        },
      ];
      const secondKitchenFinalize = h.tx.orderItem.updateMany.mock.calls[1] as [
        {
          where: { batch: { invoiceId: string }; status: { in: KitchenItemStatus[] } };
          data: { status: KitchenItemStatus; cancelledReason?: string };
        },
      ];
      expect(firstKitchenFinalize[0].where).toEqual({
        batch: { invoiceId: 'inv-1' },
        status: {
          in: [KitchenItemStatus.QUEUED, KitchenItemStatus.PREPARING, KitchenItemStatus.READY],
        },
      });
      expect(firstKitchenFinalize[0].data.status).toBe(KitchenItemStatus.SERVED);
      expect(firstKitchenFinalize[0].data.servedAt).toBeInstanceOf(Date);
      expect(secondKitchenFinalize[0].where).toEqual({
        batch: { invoiceId: 'inv-2' },
        status: {
          in: [KitchenItemStatus.QUEUED, KitchenItemStatus.PREPARING, KitchenItemStatus.READY],
        },
      });
      expect(secondKitchenFinalize[0].data.status).toBe(KitchenItemStatus.CANCELLED);
      expect(h.tablesGateway.notifyTableInvoiceClosed).toHaveBeenCalledTimes(2);
    });
  });
});
