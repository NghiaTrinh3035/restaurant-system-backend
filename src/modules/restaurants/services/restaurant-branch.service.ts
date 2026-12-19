import {
  Injectable,
  Inject,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import type Redis from 'ioredis';
import { PrismaService } from 'src/prisma/prisma.service';
import { REDIS_CLIENT } from 'src/redis/redis.module';
import {
  CACHE_PREFIX,
  CACHE_TTL,
  buildStableCacheKey,
  getCachedJson,
  invalidateCacheByPrefix,
  invalidateCacheKeys,
  setCachedJson,
} from 'src/redis/redis-cache.helper';
import { CreateRestaurantBranchDto } from '../dto/create-restaurant-branch.dto';
import { UpdateRestaurantBranchDto } from '../dto/update-restaurant-branch.dto';
import { QueryRestaurantBranchDto } from '../dto/query-restaurant-branch.dto';
import { UpdateBranchOperatingHoursDto } from '../dto/branch-operating-hours.dto';
import { PaginationMetaDto } from 'src/core/dto/api-response.dto';
import { RestaurantBranch, RestaurantBranchStatus, Prisma, Role } from '@prisma/client';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';
import { enrichBranchWithStatus } from '../helpers/branch-calculator.helper';

type BranchWithHoursAndLocation = Prisma.RestaurantBranchGetPayload<{
  include: {
    province: true;
    ward: true;
    operatingHours: true;
  };
}>;

export interface OperatingHoursResponse {
  branchId: string;
  branchName: string;
  openingTime: string | null;
  closingTime: string | null;
  slotDurationMinutes: number;
  dailyHours: Array<{
    branchId: string;
    dayOfWeek: number;
    openTime: string;
    closeTime: string;
    isOpen: boolean;
  }>;
}

@Injectable()
export class RestaurantBranchService {
  constructor(
    private readonly prismaService: PrismaService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  private validateTimeRange(open: string, close: string, label: string) {
    if (open >= close) {
      throw new BadRequestException(`${label}: Giờ mở cửa (${open}) phải trước giờ đóng cửa (${close}).`);
    }
  }

  private async invalidateBranchCaches(branchId?: string): Promise<void> {
    const tasks: Array<Promise<void>> = [
      invalidateCacheByPrefix(this.redis, CACHE_PREFIX.BRANCHES),
    ];
    if (branchId) {
      tasks.push(invalidateCacheKeys(this.redis, [`${CACHE_PREFIX.BRANCH_HOURS}${branchId}`]));
      tasks.push(invalidateCacheByPrefix(this.redis, `${CACHE_PREFIX.PUBLIC_BRANCH_MENU}${branchId}:`));
    } else {
      tasks.push(invalidateCacheByPrefix(this.redis, CACHE_PREFIX.BRANCH_HOURS));
      tasks.push(invalidateCacheByPrefix(this.redis, CACHE_PREFIX.PUBLIC_BRANCH_MENU));
    }
    await Promise.all(tasks);
  }

  private async assertStaffBranchAccessIfNeeded(
    branchId: string,
    user?: ICurrentUser,
  ): Promise<void> {
    if (!user || user.role !== Role.STAFF) {
      return;
    }

    const staffBranchId =
      user.branchId !== undefined
        ? user.branchId
        : (
            await this.prismaService.user.findUnique({
              where: { id: user.id },
              select: { branchId: true },
            })
          )?.branchId;

    if (!staffBranchId || staffBranchId !== branchId) {
      throw new ForbiddenException('Bạn không có quyền quản lý thông tin của chi nhánh này.');
    }
  }

  async getRestaurantBranch(id: string) {
    const cacheKey = `${CACHE_PREFIX.BRANCHES}detail:${id}`;
    let restaurantBranch = await getCachedJson<BranchWithHoursAndLocation>(this.redis, cacheKey);

    if (!restaurantBranch) {
      restaurantBranch = await this.prismaService.restaurantBranch.findUnique({
        where: { id },
        include: {
          province: true,
          ward: true,
          operatingHours: {
            orderBy: { dayOfWeek: 'asc' },
          },
        },
      });

      if (!restaurantBranch) {
        throw new NotFoundException('Restaurant branch not found');
      }

      await setCachedJson(
        this.redis,
        cacheKey,
        restaurantBranch,
        CACHE_TTL.BRANCH_LIST_SECONDS,
      );
    }

    return enrichBranchWithStatus(restaurantBranch);
  }

  private buildBranchWhereInput(
    query?: QueryRestaurantBranchDto,
  ): Prisma.RestaurantBranchWhereInput {
    const where: Prisma.RestaurantBranchWhereInput = {};

    if (query?.status) {
      where.status = query.status;
    }

    if (query?.provinceCode) {
      where.provinceCode = query.provinceCode;
    }

    if (query?.wardCode) {
      where.wardCode = query.wardCode;
    }

    if (query?.search?.trim()) {
      const term = query.search.trim();
      where.OR = [
        { name: { contains: term, mode: 'insensitive' } },
        { streetAddress: { contains: term, mode: 'insensitive' } },
        { phone: { contains: term, mode: 'insensitive' } },
      ];
    }

    return where;
  }

  private async getCachedBranchList(
    cacheKey: string,
    where: Prisma.RestaurantBranchWhereInput,
  ): Promise<BranchWithHoursAndLocation[]> {
    const cached = await getCachedJson<BranchWithHoursAndLocation[]>(this.redis, cacheKey);
    if (cached) {
      return cached;
    }

    const branches = await this.prismaService.restaurantBranch.findMany({
      where,
      orderBy: { name: 'asc' },
      include: {
        province: true,
        ward: true,
        operatingHours: {
          orderBy: { dayOfWeek: 'asc' },
        },
      },
    });
    await setCachedJson(this.redis, cacheKey, branches, CACHE_TTL.BRANCH_LIST_SECONDS);
    return branches;
  }

  private async getBranchesWithDynamicFilter(
    query: QueryRestaurantBranchDto,
    where: Prisma.RestaurantBranchWhereInput,
  ) {
    const rawCacheKey = buildStableCacheKey(`${CACHE_PREFIX.BRANCHES}raw:`, {
      status: query.status,
      provinceCode: query.provinceCode,
      wardCode: query.wardCode,
      search: query.search?.trim().toLowerCase(),
    });

    const allBranches = await this.getCachedBranchList(rawCacheKey, where);
    let enriched = allBranches.map((b) =>
      enrichBranchWithStatus(b, query.lat, query.lng),
    );

    if (query.isOpenNow !== undefined) {
      enriched = enriched.filter((b) => b.isOpenNow === query.isOpenNow);
    }

    if (query.lat !== undefined && query.lng !== undefined) {
      enriched.sort((a, b) => (a.distanceKm ?? 999999) - (b.distanceKm ?? 999999));
    }

    if (!query.page && !query.limit) {
      return enriched;
    }

    const page = query.page || 1;
    const limit = query.limit || 10;
    const totalItems = enriched.length;
    const items = enriched.slice((page - 1) * limit, page * limit);

    return {
      items,
      meta: new PaginationMetaDto(page, limit, totalItems),
    };
  }

  private isUnfilteredBranchQuery(query?: QueryRestaurantBranchDto): boolean {
    if (!query) {
      return true;
    }
    return (
      !query.page &&
      !query.limit &&
      !query.search &&
      !query.status &&
      !query.provinceCode &&
      !query.wardCode
    );
  }

  async getRestaurantBranches(query?: QueryRestaurantBranchDto) {
    const where = this.buildBranchWhereInput(query);

    const hasDynamicFilterOrSort =
      query?.isOpenNow !== undefined ||
      (query?.lat !== undefined && query?.lng !== undefined);

    if (hasDynamicFilterOrSort && query) {
      return this.getBranchesWithDynamicFilter(query, where);
    }

    if (this.isUnfilteredBranchQuery(query)) {
      const allKey = `${CACHE_PREFIX.BRANCHES}raw:all`;
      const branches = await this.getCachedBranchList(allKey, where);
      return branches.map((b) => enrichBranchWithStatus(b));
    }

    const activeQuery = query as QueryRestaurantBranchDto;
    const page = activeQuery.page || 1;
    const limit = activeQuery.limit || 10;
    const skip = (page - 1) * limit;

    const pageCacheKey = buildStableCacheKey(`${CACHE_PREFIX.BRANCHES}page:`, {
      status: activeQuery.status,
      provinceCode: activeQuery.provinceCode,
      wardCode: activeQuery.wardCode,
      search: activeQuery.search?.trim().toLowerCase(),
      page,
      limit,
    });

    const cachedPage = await getCachedJson<{
      items: BranchWithHoursAndLocation[];
      totalItems: number;
    }>(this.redis, pageCacheKey);

    let items: BranchWithHoursAndLocation[];
    let totalItems: number;

    if (cachedPage) {
      items = cachedPage.items;
      totalItems = cachedPage.totalItems;
    } else {
      const [dbItems, dbTotal] = await Promise.all([
        this.prismaService.restaurantBranch.findMany({
          where,
          skip,
          take: limit,
          orderBy: { name: 'asc' },
          include: {
            province: true,
            ward: true,
            operatingHours: {
              orderBy: { dayOfWeek: 'asc' },
            },
          },
        }),
        this.prismaService.restaurantBranch.count({ where }),
      ]);
      items = dbItems;
      totalItems = dbTotal;
      await setCachedJson(
        this.redis,
        pageCacheKey,
        { items, totalItems },
        CACHE_TTL.BRANCH_LIST_SECONDS,
      );
    }

    return {
      items: items.map((b) => enrichBranchWithStatus(b)),
      meta: new PaginationMetaDto(page, limit, totalItems),
    };
  }

  async createRestaurantBranch(dto: CreateRestaurantBranchDto): Promise<RestaurantBranch> {
    const { address, ...rest } = dto;
    const branch = await this.prismaService.$transaction(async (tx) => {
      const createdBranch = await tx.restaurantBranch.create({
        data: {
          ...rest,
          provinceCode: address.provinceCode,
          wardCode: address.wardCode,
          streetAddress: address.detail,
        },
      });

      const defaultHours: Prisma.BranchOperatingHoursCreateManyInput[] = [];
      for (let day = 0; day <= 6; day++) {
        defaultHours.push({
          branchId: createdBranch.id,
          dayOfWeek: day,
          openTime: createdBranch.openingTime || '08:00',
          closeTime: createdBranch.closingTime || '22:00',
          isOpen: true,
        });
      }

      await tx.branchOperatingHours.createMany({
        data: defaultHours,
        skipDuplicates: true,
      });

      const activeMenuItems = await tx.menuItem.findMany({
        where: { isActive: true },
        select: { id: true },
      });
      if (activeMenuItems.length > 0) {
        await tx.branchMenuItem.createMany({
          data: activeMenuItems.map((item) => ({
            branchId: createdBranch.id,
            menuItemId: item.id,
            isAvailable: true,
            isActive: true,
          })),
          skipDuplicates: true,
        });
      }

      return createdBranch;
    });

    await this.invalidateBranchCaches(branch.id);
    return branch;
  }

  async updateRestaurantBranch(
    id: string,
    dto: UpdateRestaurantBranchDto,
  ): Promise<RestaurantBranch> {
    const existing = await this.prismaService.restaurantBranch.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException('Restaurant branch not found');
    }

    const { address, ...rest } = dto;
    const dataToUpdate: Prisma.RestaurantBranchUpdateInput = { ...rest };
    if (address) {
      dataToUpdate.province = { connect: { code: address.provinceCode } };
      dataToUpdate.ward = { connect: { code: address.wardCode } };
      dataToUpdate.streetAddress = address.detail;
    }

    const updated = await this.prismaService.restaurantBranch.update({
      where: { id },
      data: dataToUpdate,
    });

    await this.invalidateBranchCaches(id);
    return updated;
  }

  async deleteRestaurantBranch(id: string): Promise<RestaurantBranch> {
    const existing = await this.prismaService.restaurantBranch.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException('Restaurant branch not found');
    }

    const updated = await this.prismaService.restaurantBranch.update({
      where: { id },
      data: {
        status: RestaurantBranchStatus.INACTIVE,
      },
    });

    await this.invalidateBranchCaches(id);
    return updated;
  }

  async getProvinces() {
    const cacheKey = `${CACHE_PREFIX.LOCATIONS}provinces`;
    const cached = await getCachedJson<Awaited<ReturnType<PrismaService['province']['findMany']>>>(
      this.redis,
      cacheKey,
    );
    if (cached) {
      return cached;
    }

    const provinces = await this.prismaService.province.findMany({
      orderBy: { name: 'asc' },
    });
    await setCachedJson(this.redis, cacheKey, provinces, CACHE_TTL.LOCATIONS_SECONDS);
    return provinces;
  }

  async getWardsByProvince(provinceCode: string) {
    const cacheKey = `${CACHE_PREFIX.LOCATIONS}wards:${provinceCode}`;
    const cached = await getCachedJson<Awaited<ReturnType<PrismaService['ward']['findMany']>>>(
      this.redis,
      cacheKey,
    );
    if (cached) {
      return cached;
    }

    const wards = await this.prismaService.ward.findMany({
      where: { provinceCode },
      orderBy: { name: 'asc' },
    });
    await setCachedJson(this.redis, cacheKey, wards, CACHE_TTL.LOCATIONS_SECONDS);
    return wards;
  }

  async validateBranchAccess(branchId: string, user?: ICurrentUser) {
    const branch = await this.prismaService.restaurantBranch.findUnique({
      where: { id: branchId },
    });

    if (!branch) {
      throw new NotFoundException('Không tìm thấy chi nhánh.');
    }

    await this.assertStaffBranchAccessIfNeeded(branchId, user);

    return branch;
  }

  async getOperatingHours(branchId: string, user?: ICurrentUser): Promise<OperatingHoursResponse> {
    await this.assertStaffBranchAccessIfNeeded(branchId, user);

    const cacheKey = `${CACHE_PREFIX.BRANCH_HOURS}${branchId}`;
    const cached = await getCachedJson<OperatingHoursResponse>(this.redis, cacheKey);
    if (cached) {
      return cached;
    }

    const fullBranch = await this.prismaService.restaurantBranch.findUnique({
      where: { id: branchId },
      include: {
        operatingHours: {
          orderBy: { dayOfWeek: 'asc' },
        },
      },
    });

    if (!fullBranch) {
      throw new NotFoundException('Không tìm thấy chi nhánh.');
    }

    // Dựng giờ mở cửa mặc định trong bộ nhớ nếu chi nhánh cũ chưa được seed đủ 7 ngày (không ghi DB trên GET).
    const existingHoursByDay = new Map(
      fullBranch.operatingHours.map((h) => [h.dayOfWeek, h]),
    );
    const dailyHours: OperatingHoursResponse['dailyHours'] = [];
    for (let day = 0; day <= 6; day++) {
      const existing = existingHoursByDay.get(day);
      if (existing) {
        dailyHours.push(existing);
      } else {
        dailyHours.push({
          branchId,
          dayOfWeek: day,
          openTime: fullBranch.openingTime || '08:00',
          closeTime: fullBranch.closingTime || '22:00',
          isOpen: true,
        });
      }
    }

    const result: OperatingHoursResponse = {
      branchId: fullBranch.id,
      branchName: fullBranch.name,
      openingTime: fullBranch.openingTime,
      closingTime: fullBranch.closingTime,
      slotDurationMinutes: fullBranch.slotDurationMinutes,
      dailyHours,
    };

    await setCachedJson(this.redis, cacheKey, result, CACHE_TTL.BRANCH_HOURS_SECONDS);
    return result;
  }

  async updateOperatingHours(
    branchId: string,
    dto: UpdateBranchOperatingHoursDto,
    user: ICurrentUser,
  ) {
    await this.validateBranchAccess(branchId, user);

    if (dto.openingTime && dto.closingTime) {
      this.validateTimeRange(dto.openingTime, dto.closingTime, 'Khung giờ mặc định');
    }

    if (dto.dailyHours && Array.isArray(dto.dailyHours)) {
      for (const day of dto.dailyHours) {
        if (day.isOpen && day.openTime && day.closeTime) {
          this.validateTimeRange(day.openTime, day.closeTime, `Thứ/Ngày ${day.dayOfWeek}`);
        }
      }
    }

    const updateData: Prisma.RestaurantBranchUpdateInput = {};
    if (dto.openingTime !== undefined) updateData.openingTime = dto.openingTime;
    if (dto.closingTime !== undefined) updateData.closingTime = dto.closingTime;
    if (dto.slotDurationMinutes !== undefined) updateData.slotDurationMinutes = dto.slotDurationMinutes;

    await this.prismaService.$transaction(async (tx) => {
      if (Object.keys(updateData).length > 0) {
        await tx.restaurantBranch.update({
          where: { id: branchId },
          data: updateData,
        });
      }

      if (dto.dailyHours && Array.isArray(dto.dailyHours)) {
        for (const day of dto.dailyHours) {
          await tx.branchOperatingHours.upsert({
            where: {
              branchId_dayOfWeek: {
                branchId,
                dayOfWeek: day.dayOfWeek,
              },
            },
            create: {
              branchId,
              dayOfWeek: day.dayOfWeek,
              openTime: day.openTime,
              closeTime: day.closeTime,
              isOpen: day.isOpen,
            },
            update: {
              openTime: day.openTime,
              closeTime: day.closeTime,
              isOpen: day.isOpen,
            },
          });
        }
      }
    });

    await this.invalidateBranchCaches(branchId);
    return this.getOperatingHours(branchId);
  }

  async getBranchCapacity(branchId: string, user?: ICurrentUser) {
    const branch = await this.validateBranchAccess(branchId, user);

    const tables = await this.prismaService.restaurantTable.findMany({
      where: {
        branchId,
        isActive: true,
      },
      include: {
        tableType: true,
      },
      orderBy: [
        { floor: 'asc' },
        { tableNumber: 'asc' },
      ],
    });

    const totalTables = tables.length;
    let totalSeats = 0;

    const typeMap = new Map<
      string,
      { id: string; name: string; capacity: number; tableCount: number; totalSeats: number }
    >();

    for (const t of tables) {
      if (!t.tableType) continue;
      const cap = t.tableType.capacity;
      totalSeats += cap;

      let existing = typeMap.get(t.tableTypeId);
      if (!existing) {
        existing = {
          id: t.tableTypeId,
          name: t.tableType.name,
          capacity: cap,
          tableCount: 0,
          totalSeats: 0,
        };
        typeMap.set(t.tableTypeId, existing);
      }
      existing.tableCount += 1;
      existing.totalSeats += cap;
    }

    const byTableType = Array.from(typeMap.values()).sort((a, b) => a.capacity - b.capacity);

    return {
      branchId: branch.id,
      branchName: branch.name,
      openingTime: branch.openingTime,
      closingTime: branch.closingTime,
      slotDurationMinutes: branch.slotDurationMinutes,
      totalTables,
      totalSeats,
      byTableType,
    };
  }
}
