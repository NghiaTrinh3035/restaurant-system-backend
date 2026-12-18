import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  Inject,
  forwardRef,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { REDIS_CLIENT } from 'src/redis/redis.module';
import { acquireRedisLock } from 'src/redis/redis-cache.helper';
import Redis from 'ioredis';
import { TablesGateway } from 'src/gateway/tables.gateway';
import { NotificationsService } from 'src/modules/notifications/services/notifications.service';
import { TableLockService } from './table-lock.service';
import {
  getLocalNow,
  toDateOnly,
} from 'src/modules/reservations/helpers/reservation.helper';
import {
  buildCurrentReservationMap,
  buildNextReservationMap,
  buildTableTurnoverSummary,
  isSeatedReservationExpired,
  mapTablesWithRealtimeMeta,
  resolveSlotDurationMinutes,
  syncTablesStatusInRedis,
} from '../helpers/table-realtime.helper';
import {
  runCheckDirtyTableOverdues,
  runExpireUnpaidReservations,
} from '../helpers/table-maintenance.helper';
import { CreateRestaurantTableDto } from '../dto/restaurant-table.dto';
import { CreateTableTypeDto } from '../dto/table-type.dto';
import { UpdateRestaurantTableDto } from '../dto/update-restaurant-table.dto';
import { UpdateTableTypeDto } from '../dto/update-table-type.dto';
import { BulkCreateRestaurantTableDto } from '../dto/bulk-create-restaurant-table.dto';
import { QueryTableTypeDto } from '../dto/query-table-type.dto';
import { QueryRestaurantTableDto } from '../dto/query-restaurant-table.dto';
import { UpdateTableStatusDto } from '../dto/update-table-status.dto';
import { BulkCleanTablesDto } from '../dto/bulk-clean-tables.dto';
import { ConfigService } from '@nestjs/config';
import { InvoiceStatus, Prisma, ReservationStatus, RestaurantTableStatus } from '@prisma/client';
import { PaginationMetaDto } from 'src/core/dto/api-response.dto';
import { assertBranchAccess, resolveScopedBranchId } from 'src/core/common/helpers/branch-access.helper';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';

@Injectable()
export class TablesService implements OnModuleInit, OnModuleDestroy {
  private static readonly AUTO_EXPIRE_INTERVAL_MS = 60 * 1000;
  // Giữ khóa gần trọn chu kỳ 60s để các instance lệch nhịp không quét DB lặp lại
  private static readonly AUTO_EXPIRE_LOCK_TTL_MS = 55 * 1000;
  private static readonly AUTO_EXPIRE_LOCK_KEY = 'tables:auto-expire:interval-lock';
  private static readonly TURNOVER_EXPIRE_COOLDOWN_MS = 30 * 1000;

  private readonly logger = new Logger(TablesService.name);
  private autoExpireInterval?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS_CLIENT) private readonly redisClient: Redis,
    @Inject(forwardRef(() => TablesGateway))
    private readonly tablesGateway: TablesGateway,
    @Inject(forwardRef(() => TableLockService))
    private readonly tableLockService: TableLockService,
    @Inject(forwardRef(() => NotificationsService))
    private readonly notificationsService: NotificationsService,
    private readonly configService: ConfigService,
  ) {}

  onModuleInit() {
    // Quét ngay 1 lần khi khởi động server để đưa các bàn quá giờ dùng bữa (kể cả ngày cũ) vào hàng chờ dọn
    void this.runScheduledAutoExpire();
    this.autoExpireInterval = setInterval(() => {
      void this.runScheduledAutoExpire();
    }, TablesService.AUTO_EXPIRE_INTERVAL_MS);
  }

  onModuleDestroy() {
    if (this.autoExpireInterval) {
      clearInterval(this.autoExpireInterval);
    }
  }

  async runScheduledAutoExpire(): Promise<void> {
    try {
      const acquired = await this.redisClient.set(
        TablesService.AUTO_EXPIRE_LOCK_KEY,
        process.pid.toString(),
        'PX',
        TablesService.AUTO_EXPIRE_LOCK_TTL_MS,
        'NX',
      );
      if (!acquired) return;
      await this.checkAndAutoExpireSeatedTables();
      await runExpireUnpaidReservations({
        prisma: this.prisma,
        redisClient: this.redisClient,
        tablesGateway: this.tablesGateway,
        notificationsService: this.notificationsService,
        tableLockService: this.tableLockService,
        configService: this.configService,
      });
      await runCheckDirtyTableOverdues({
        prisma: this.prisma,
        redisClient: this.redisClient,
        notificationsService: this.notificationsService,
        configService: this.configService,
      });
    } catch (err) {
      this.logger.warn(
        `Auto-expire seated tables failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async createTableType(dto: CreateTableTypeDto) {
    return this.prisma.tableType.create({ data: dto });
  }

  async getTableTypes(query?: QueryTableTypeDto) {
    const where: Prisma.TableTypeWhereInput = {};

    if (query?.capacity) {
      where.capacity = query.capacity;
    }

    if (query?.search && query.search.trim()) {
      const term = query.search.trim();
      where.OR = [
        { name: { contains: term, mode: 'insensitive' } },
        { description: { contains: term, mode: 'insensitive' } },
      ];
    }

    if (!query || (!query.page && !query.limit && !query.search && !query.capacity)) {
      return this.prisma.tableType.findMany({
        where,
        orderBy: { capacity: 'asc' },
      });
    }

    const page = query.page || 1;
    const limit = query.limit || 10;
    const skip = (page - 1) * limit;

    const [items, totalItems] = await Promise.all([
      this.prisma.tableType.findMany({
        where,
        skip,
        take: limit,
        orderBy: { capacity: 'asc' },
      }),
      this.prisma.tableType.count({ where }),
    ]);

    return {
      items,
      meta: new PaginationMetaDto(page, limit, totalItems),
    };
  }

  async getTableTypeById(id: string) {
    const tableType = await this.prisma.tableType.findUnique({
      where: { id },
    });

    if (!tableType) {
      throw new NotFoundException('Table type not found');
    }

    return tableType;
  }

  async updateTableType(id: string, dto: UpdateTableTypeDto) {
    await this.getTableTypeById(id);

    return this.prisma.tableType.update({
      where: { id },
      data: dto,
    });
  }

  async deleteTableType(id: string) {
    await this.getTableTypeById(id);

    return this.prisma.tableType.delete({
      where: { id },
    });
  }

  async createRestaurantTable(dto: CreateRestaurantTableDto) {
    const branch = await this.prisma.restaurantBranch.findUnique({
      where: { id: dto.branchId },
    });
    if (!branch) {
      throw new NotFoundException('Branch not found');
    }

    const tableType = await this.prisma.tableType.findUnique({
      where: { id: dto.tableTypeId },
    });
    if (!tableType) {
      throw new NotFoundException('Table type not found');
    }

    const existingTable = await this.prisma.restaurantTable.findFirst({
      where: {
        branchId: dto.branchId,
        tableNumber: dto.tableNumber,
      },
    });
    if (existingTable) {
      throw new ConflictException(
        `Table number ${dto.tableNumber} already exists in this branch`,
      );
    }

    try {
      return await this.prisma.restaurantTable.create({
        data: dto,
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException(`Table number ${dto.tableNumber} already exists in this branch`);
      }
      throw error;
    }
  }

  async bulkCreateRestaurantTables(dto: BulkCreateRestaurantTableDto) {
    const branch = await this.prisma.restaurantBranch.findUnique({
      where: { id: dto.branchId },
    });
    if (!branch) {
      throw new NotFoundException('Branch not found');
    }

    const tableType = await this.prisma.tableType.findUnique({
      where: { id: dto.tableTypeId },
    });
    if (!tableType) {
      throw new NotFoundException('Table type not found');
    }

    const start = dto.startNumber || 1;
    const count = dto.quantity;
    const prefix = dto.prefix || `F${dto.floor}-`;

    const tableNumbers: string[] = [];
    for (let i = 0; i < count; i++) {
      const num = (start + i).toString().padStart(2, '0');
      tableNumbers.push(`${prefix}${num}`);
    }

    const existing = await this.prisma.restaurantTable.findMany({
      where: {
        branchId: dto.branchId,
        tableNumber: { in: tableNumbers },
      },
      select: { tableNumber: true },
    });

    if (existing.length > 0) {
      const duplicates = existing.map((t) => t.tableNumber).join(', ');
      throw new ConflictException(
        `Các bàn sau đã tồn tại trong chi nhánh: ${duplicates}`,
      );
    }

    const tablesToCreate = tableNumbers.map((tableNumber) => ({
      tableNumber,
      floor: dto.floor,
status: dto.status,
      note: dto.note && dto.note.trim() ? dto.note.trim() : null,
      branchId: dto.branchId,
      tableTypeId: dto.tableTypeId,
    }));

    try {
      return await this.prisma.restaurantTable.createMany({
        data: tablesToCreate,
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('Một hoặc nhiều mã bàn vừa bị trùng trong chi nhánh.');
      }
      throw error;
    }
  }

  async getRestaurantTables(query?: QueryRestaurantTableDto, user?: ICurrentUser) {
    const where: Prisma.RestaurantTableWhereInput = {
      isActive: true,
    };

    const scopedBranchId = resolveScopedBranchId(user, query?.branchId);
    if (scopedBranchId) {
      where.branchId = scopedBranchId;
    }

    if (query?.tableTypeId) {
      where.tableTypeId = query.tableTypeId;
    }

    if (query?.floor) {
      where.floor = query.floor;
    }

    if (query?.status) {
      where.status = query.status;
    }

    if (query?.search && query.search.trim()) {
      const term = query.search.trim();
      where.OR = [
        { tableNumber: { contains: term, mode: 'insensitive' } },
        { note: { contains: term, mode: 'insensitive' } },
      ];
    }

    if (
      !query ||
      (!query.page &&
        !query.limit &&
        !query.search &&
        !scopedBranchId &&
        !query.tableTypeId &&
        !query.floor &&
        !query.status)
    ) {
      const rawTables = await this.prisma.restaurantTable.findMany({
        where,
        orderBy: [{ floor: 'asc' }, { tableNumber: 'asc' }],
        include: {
          tableType: true,
          branch: { select: { id: true, name: true } },
        },
      });
      return this.enrichTablesWithRealtimeData(rawTables, scopedBranchId);
    }

    const page = query.page || 1;
    const limit = query.limit || 10;
    const skip = (page - 1) * limit;

    const [items, totalItems] = await Promise.all([
      this.prisma.restaurantTable.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ floor: 'asc' }, { tableNumber: 'asc' }],
        include: {
          tableType: true,
          branch: { select: { id: true, name: true } },
        },
      }),
      this.prisma.restaurantTable.count({ where }),
    ]);

    const enrichedItems = await this.enrichTablesWithRealtimeData(items, scopedBranchId);

    return {
      items: enrichedItems,
      meta: new PaginationMetaDto(page, limit, totalItems),
    };
  }

  async getRestaurantTablesByBranch(branchId: string, user?: ICurrentUser) {
    assertBranchAccess(user, branchId, 'Bạn không có quyền xem danh sách bàn của chi nhánh này.');
    const tables = await this.prisma.restaurantTable.findMany({
      where: {
        branchId,
        isActive: true,
      },
      orderBy: [{ floor: 'asc' }, { tableNumber: 'asc' }],
      include: {
        tableType: true,
      },
    });
    return this.enrichTablesWithRealtimeData(tables, branchId);
  }

  async getRestaurantTableById(id: string, user?: ICurrentUser) {
    const table = await this.prisma.restaurantTable.findUnique({
      where: { id },
      include: {
        tableType: true,
        branch: { select: { id: true, name: true } },
      },
    });

    if (!table) {
      throw new NotFoundException('Restaurant table not found');
    }

    assertBranchAccess(user, table.branchId, 'Bạn không có quyền xem thông tin bàn của chi nhánh này.');

    return table;
  }

  async updateRestaurantTable(id: string, dto: UpdateRestaurantTableDto) {
    const table = await this.getRestaurantTableById(id);

    if (dto.branchId && dto.branchId !== table.branchId) {
      const branch = await this.prisma.restaurantBranch.findUnique({
        where: { id: dto.branchId },
      });
      if (!branch) {
        throw new NotFoundException('Branch not found');
      }
    }

    if (dto.tableTypeId && dto.tableTypeId !== table.tableTypeId) {
      const tableType = await this.prisma.tableType.findUnique({
        where: { id: dto.tableTypeId },
      });
      if (!tableType) {
        throw new NotFoundException('Table type not found');
      }
    }

    const targetBranchId = dto.branchId !== undefined ? dto.branchId : table.branchId;
    const targetTableNumber =
      dto.tableNumber !== undefined ? dto.tableNumber : table.tableNumber;

    if (targetBranchId !== table.branchId || targetTableNumber !== table.tableNumber) {
      const existingTable = await this.prisma.restaurantTable.findFirst({
        where: {
          branchId: targetBranchId,
          tableNumber: targetTableNumber,
          id: { not: id },
        },
      });
      if (existingTable) {
        throw new ConflictException(
          `Table number ${targetTableNumber} already exists in this branch`,
        );
      }
    }

    try {
      return await this.prisma.restaurantTable.update({
        where: { id },
        data: dto,
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException(
          `Table number ${targetTableNumber} already exists in this branch`,
        );
      }
      throw error;
    }
  }

  async deleteRestaurantTable(id: string) {
    await this.getRestaurantTableById(id);

    return this.prisma.restaurantTable.update({
      where: { id },
      data: { isActive: false },
    });
  }

  async updateTableStatus(id: string, dto: UpdateTableStatusDto, user?: ICurrentUser) {
    const table = await this.getRestaurantTableById(id);

    assertBranchAccess(user, table.branchId, 'Bạn không có quyền quản lý bàn của chi nhánh này.');

    const dataToUpdate: Prisma.RestaurantTableUpdateInput = {
      status: dto.status,
    };
    if (dto.note !== undefined) {
      dataToUpdate.note = dto.note;
    }

    const updated = await this.prisma.restaurantTable.update({
      where: { id },
      data: dataToUpdate,
      include: {
        tableType: true,
        branch: { select: { id: true, name: true } },
      },
    });

    const dirtySince = await syncTablesStatusInRedis(
      this.redisClient,
      table.branchId,
      [table.id],
      dto.status,
    );

    const result = { ...updated, dirtySince };

    try {
      this.tablesGateway?.notifyTableStatusChanged(table.branchId, result);
    } catch {
      // Bỏ qua lỗi phát sóng socket nếu có
    }

    return result;
  }

  async updateTablesStatusBatch(
    branchId: string,
    tableIds: string[],
    dto: UpdateTableStatusDto,
    user?: ICurrentUser,
    onlyCurrentStatus?: RestaurantTableStatus,
  ): Promise<number> {
    assertBranchAccess(user, branchId, 'Bạn không có quyền quản lý bàn của chi nhánh này.');

    const uniqueIds = Array.from(new Set(tableIds.filter(Boolean)));
    if (uniqueIds.length === 0) {
      return 0;
    }

    const updatedTables = await this.prisma.$transaction(async (tx) => {
      const targetTables = await tx.restaurantTable.findMany({
        where: {
          id: { in: uniqueIds },
          branchId,
          ...(onlyCurrentStatus ? { status: onlyCurrentStatus } : {}),
        },
        select: { id: true, tableNumber: true },
      });

      if (targetTables.length === 0) {
        return [];
      }

      const targetIds = targetTables.map((t) => t.id);
      const dataToUpdate: Prisma.RestaurantTableUpdateManyMutationInput = {
        status: dto.status,
      };
      if (dto.note !== undefined) {
        dataToUpdate.note = dto.note;
      }

      await tx.restaurantTable.updateMany({
        where: { id: { in: targetIds } },
        data: dataToUpdate,
      });

      return targetTables;
    });

    if (updatedTables.length === 0) {
      return 0;
    }

    const targetIds = updatedTables.map((t) => t.id);
    const dirtySince = await syncTablesStatusInRedis(
      this.redisClient,
      branchId,
      targetIds,
      dto.status,
    );

    try {
      for (const table of updatedTables) {
        this.tablesGateway?.notifyTableStatusChanged(branchId, {
          id: table.id,
          tableId: table.id,
          tableNumber: table.tableNumber,
          status: dto.status,
          dirtySince,
        });
      }
    } catch {
      // Bỏ qua lỗi phát sóng socket nếu có
    }

    return targetIds.length;
  }

  async getTableTurnoverStats(branchId: string, user?: ICurrentUser) {
    assertBranchAccess(user, branchId, 'Bạn không có quyền truy cập thông tin chi nhánh này.');

    // Chỉ quét tự động hết hạn bàn theo chu kỳ khóa Redis cho từng chi nhánh để tránh quá tải DB trên GET
    const shouldRunAutoExpire = await acquireRedisLock(
      this.redisClient,
      `tables:auto-expire:turnover:${branchId}`,
      TablesService.TURNOVER_EXPIRE_COOLDOWN_MS,
    );
    if (shouldRunAutoExpire) {
      await this.checkAndAutoExpireSeatedTables(branchId).catch((err) => {
        this.logger.warn(
          `Auto-expire during turnover stats failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }

    const now = getLocalNow();
    const today = toDateOnly(now.date);
    const [tables, dirtyTimes, activeReservations, locks] = await Promise.all([
      this.prisma.restaurantTable.findMany({
        where: {
          branchId,
          isActive: true,
        },
        orderBy: [{ floor: 'asc' }, { tableNumber: 'asc' }],
        include: {
          tableType: true,
        },
      }),
      this.redisClient.hgetall(`table:dirty-times:${branchId}`),
      this.prisma.reservation.findMany({
        where: {
          branchId,
          AND: [
            {
              OR: [
                {
                  reservationDate: today,
                  status: { in: [ReservationStatus.PENDING, ReservationStatus.CONFIRMED] },
                },
                {
                  status: ReservationStatus.SEATED,
                },
              ],
            },
            {
              OR: [{ tableId: { not: null } }, { reservationTables: { some: {} } }],
            },
          ],
        },
        select: {
          id: true,
          reservationCode: true,
          tableId: true,
          reservationTables: { select: { tableId: true } },
          reservationDate: true,
          reservationTime: true,
          slotDurationMinutes: true,
          customerName: true,
          guestCount: true,
          status: true,
        },
        orderBy: [{ reservationDate: 'asc' }, { reservationTime: 'asc' }],
      }),
      this.tableLockService.getActiveLocks(branchId, now.date),
    ]);

    const currentReservationMap = buildCurrentReservationMap(activeReservations, true);
    const nextReservationMap = buildNextReservationMap(activeReservations, now.minutes, true);
    const turnover = buildTableTurnoverSummary(
      tables,
      locks,
      dirtyTimes,
      nextReservationMap,
      currentReservationMap,
    );

    return {
      branchId,
      ...turnover,
    };
  }

  /**
   * Bổ sung dữ liệu realtime (khóa giữ chỗ Redis, đơn đặt hôm nay, thời gian dọn) vào danh sách bàn
   */
  private async enrichTablesWithRealtimeData<
    T extends { id: string; branchId: string; status: RestaurantTableStatus },
  >(tables: T[], branchId?: string) {
    if (!tables || tables.length === 0) return [];

    const now = getLocalNow();
    const today = toDateOnly(now.date);
    const tableIds = tables.map((t) => t.id);

    const branchIds =
      branchId && branchId !== 'ALL'
        ? [branchId]
        : Array.from(new Set<string>(tables.map((t) => t.branchId).filter(Boolean)));

    const [locks, dirtyTimesList, activeReservations] = await Promise.all([
      this.tableLockService.getActiveLocks(branchId, now.date),
      Promise.all(branchIds.map((bId) => this.redisClient.hgetall(`table:dirty-times:${bId}`))),
      this.prisma.reservation.findMany({
        where: {
          AND: [
            {
              OR: [
                {
                  reservationDate: today,
                  status: { in: [ReservationStatus.PENDING, ReservationStatus.CONFIRMED] },
                },
                {
                  status: ReservationStatus.SEATED,
                },
              ],
            },
            {
              OR: [
                { tableId: { in: tableIds } },
                { reservationTables: { some: { tableId: { in: tableIds } } } },
              ],
            },
          ],
        },
        select: {
          id: true,
          reservationCode: true,
          tableId: true,
          reservationTables: { select: { tableId: true } },
          reservationDate: true,
          reservationTime: true,
          slotDurationMinutes: true,
          customerName: true,
          guestCount: true,
          status: true,
        },
        orderBy: [{ reservationDate: 'asc' }, { reservationTime: 'asc' }],
      }),
    ]);

    const dirtyTimesMap = new Map<string, string>();
    dirtyTimesList.forEach((dt) => {
      Object.entries(dt).forEach(([tId, timeStr]) => dirtyTimesMap.set(tId, timeStr));
    });

    const currentReservationMap = buildCurrentReservationMap(activeReservations, true);
    const nextReservationMap = buildNextReservationMap(
      activeReservations,
      now.minutes,
      true,
    );

    return mapTablesWithRealtimeMeta(
      tables,
      locks,
      dirtyTimesMap,
      nextReservationMap,
      currentReservationMap,
    );
  }

  /**
   * Tự động quét các đơn SEATED đã hết thời lượng dùng bữa (bao gồm cả đơn quá hạn từ ngày trước đó):
   * - Chuyển các bàn đang OCCUPIED sang trạng thái DIRTY (Cần dọn dẹp) — KHÔNG tự về AVAILABLE
   * - Hoàn thành đơn đặt bàn (COMPLETED) và chốt/hủy hóa đơn mở gắn với đơn để tránh kẹt sang lượt khách sau.
   */
  async checkAndAutoExpireSeatedTables(branchId?: string): Promise<void> {
    const now = getLocalNow();
    const today = toDateOnly(now.date);

    const seatedReservations = await this.prisma.reservation.findMany({
      where: {
        ...(branchId ? { branchId } : {}),
        reservationDate: { lte: today },
        status: ReservationStatus.SEATED,
        OR: [{ tableId: { not: null } }, { reservationTables: { some: {} } }],
      },
      include: {
        table: true,
        reservationTables: { include: { table: true } },
      },
      orderBy: [{ reservationDate: 'asc' }, { reservationTime: 'asc' }],
      take: 200,
    });

    for (const res of seatedReservations) {
      const targetTables = new Map<
        string,
        { id: string; tableNumber: string; status: RestaurantTableStatus }
      >();
      for (const rt of res.reservationTables) {
        targetTables.set(rt.table.id, {
          id: rt.table.id,
          tableNumber: rt.table.tableNumber,
          status: rt.table.status,
        });
      }
      if (res.table) {
        targetTables.set(res.table.id, {
          id: res.table.id,
          tableNumber: res.table.tableNumber,
          status: res.table.status,
        });
      }
      const resTables = Array.from(targetTables.values());
      if (resTables.length === 0) continue;

      const duration = resolveSlotDurationMinutes(res.slotDurationMinutes);
      if (!isSeatedReservationExpired(res, now)) continue;

      try {
        const occupiedTables = resTables.filter(
          (t) => t.status === RestaurantTableStatus.OCCUPIED,
        );
        const occupiedTableIds = occupiedTables.map((t) => t.id);

        const outcome = await this.prisma.$transaction(async (tx) => {
          const claim = await tx.reservation.updateMany({
            where: {
              id: res.id,
              status: ReservationStatus.SEATED,
            },
            data: { status: ReservationStatus.COMPLETED },
          });
          if (claim.count === 0) return null;

          // Chỉ chuyển các bàn đang có khách (OCCUPIED) sang Cần dọn (DIRTY), không ghi đè bàn đang bảo trì/đã dọn
          if (occupiedTableIds.length > 0) {
            await tx.restaurantTable.updateMany({
              where: {
                id: { in: occupiedTableIds },
                status: RestaurantTableStatus.OCCUPIED,
              },
              data: {
                status: RestaurantTableStatus.DIRTY,
                note: `Hết giờ dùng bữa sau ${duration} phút — cần dọn bàn (${res.reservationCode})`,
              },
            });
          }

          // Đóng các hóa đơn còn mở gắn với đơn đặt bàn này để lượt khách tiếp theo không bị dính hóa đơn cũ
          const openInvoices = await tx.invoice.findMany({
            where: {
              reservationId: res.id,
              status: { in: [InvoiceStatus.OPEN, InvoiceStatus.PAYMENT_PENDING] },
            },
            include: { batches: { select: { id: true } } },
          });

          const closedInvoices: Array<{
            id: string;
            branchId: string;
            tableId: string;
            invoiceCode: string;
            finalAmount: number;
          }> = [];
          const closedAt = new Date();

          for (const inv of openInvoices) {
            const nextInvoiceStatus =
              inv.batches.length > 0 ? InvoiceStatus.PAID : InvoiceStatus.CANCELLED;
            const invClaim = await tx.invoice.updateMany({
              where: {
                id: inv.id,
                status: { in: [InvoiceStatus.OPEN, InvoiceStatus.PAYMENT_PENDING] },
              },
              data: {
                status: nextInvoiceStatus,
                ...(nextInvoiceStatus === InvoiceStatus.PAID && !inv.paymentMethod
                  ? { paymentMethod: 'CASH' }
                  : {}),
                closedAt,
              },
            });
            if (invClaim.count > 0) {
              closedInvoices.push({
                id: inv.id,
                branchId: inv.branchId,
                tableId: inv.tableId,
                invoiceCode: inv.invoiceCode,
                finalAmount: Number(inv.finalAmount),
              });
            }
          }

          const updatedRes = await tx.reservation.findUnique({
            where: { id: res.id },
            include: { branch: true, table: true, orders: { include: { menuItem: true } } },
          });

          return updatedRes ? { updatedRes, closedInvoices } : null;
        });

        if (!outcome) continue;

        const dirtySince = Date.now();
        for (const tbl of occupiedTables) {
          await this.redisClient.hset(
            `table:dirty-times:${res.branchId}`,
            tbl.id,
            dirtySince.toString(),
          );
          await this.redisClient.hdel(`table:occupied-times:${res.branchId}`, tbl.id);

          this.tablesGateway?.notifyTableStatusChanged(res.branchId, {
            id: tbl.id,
            status: RestaurantTableStatus.DIRTY,
            dirtySince,
            tableNumber: tbl.tableNumber,
            note: `Hết giờ dùng bữa — cần dọn bàn (${res.reservationCode})`,
          });
        }

        for (const closedInv of outcome.closedInvoices) {
          this.tablesGateway?.notifyTableInvoiceClosed(closedInv.branchId, closedInv.tableId, {
            invoiceId: closedInv.id,
            invoiceCode: closedInv.invoiceCode,
            finalAmount: closedInv.finalAmount,
          });
        }

        this.tablesGateway?.notifyReservationUpdated(res.branchId, outcome.updatedRes);
        this.notificationsService.onReservationAutoCompleted(outcome.updatedRes).catch((err) => {
          this.logger.warn(
            `[Notification] Gửi thông báo tự động kết thúc bữa ăn thất bại (${res.reservationCode}): ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      } catch (err) {
        this.logger.warn(
          `Failed to auto-expire reservation ${res.reservationCode}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  async bulkCleanTables(
    branchId: string,
    dto: BulkCleanTablesDto,
    user?: ICurrentUser,
  ) {
    assertBranchAccess(user, branchId, 'Bạn không có quyền quản lý bàn của chi nhánh này.');

    const where: Prisma.RestaurantTableWhereInput = {
      branchId,
      isActive: true,
    };

    if (dto.tableIds && dto.tableIds.length > 0) {
      where.id = { in: dto.tableIds };
    } else {
      where.status = RestaurantTableStatus.DIRTY;
    }

    const targetTables = await this.prisma.restaurantTable.findMany({
      where,
      select: { id: true, tableNumber: true },
    });

    if (targetTables.length === 0) {
      return {
        count: 0,
        cleanedTables: [],
        message: 'Không có bàn nào cần dọn dẹp.',
      };
    }

    const targetIds = targetTables.map((t) => t.id);

    await this.prisma.restaurantTable.updateMany({
      where: { id: { in: targetIds } },
      data: {
        status: RestaurantTableStatus.AVAILABLE,
        note: dto.note !== undefined ? dto.note : null,
      },
    });

    await syncTablesStatusInRedis(
      this.redisClient,
      branchId,
      targetIds,
      RestaurantTableStatus.AVAILABLE,
    );

    try {
      for (const table of targetTables) {
        this.tablesGateway?.notifyTableStatusChanged(branchId, {
          id: table.id,
          status: RestaurantTableStatus.AVAILABLE,
          dirtySince: null,
        });
      }
    } catch {
      // Bỏ qua lỗi phát sóng socket nếu có
    }

    return {
      count: targetIds.length,
      cleanedTables: targetTables,
      message: `Đã dọn sạch ${targetIds.length} bàn thành công.`,
    };
  }
}
