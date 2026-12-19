import { Injectable, Inject, NotFoundException, BadRequestException } from '@nestjs/common';
import type Redis from 'ioredis';
import { PrismaService } from '../../../prisma/prisma.service';
import { REDIS_CLIENT } from '../../../redis/redis.module';
import {
  CACHE_PREFIX,
  CACHE_TTL,
  buildStableCacheKey,
  getCachedJson,
  invalidateCacheByPrefix,
  setCachedJson,
} from '../../../redis/redis-cache.helper';
import { CreateMenuItemDto } from '../dto/create-menu-item.dto';
import { UpdateMenuItemDto } from '../dto/update-menu-item.dto';
import { QueryMenuItemsDto } from '../dto/query-menu-items.dto';
import { PaginationMetaDto } from '../../../core/dto/api-response.dto';
import { Prisma, Role } from '@prisma/client';
import type { ICurrentUser } from '../../../core/common/interfaces/current-user.interface';

@Injectable()
export class MenuItemsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  private async invalidateMenuCaches(): Promise<void> {
    await Promise.all([
      invalidateCacheByPrefix(this.redis, CACHE_PREFIX.MENU_ITEMS),
      invalidateCacheByPrefix(this.redis, CACHE_PREFIX.PUBLIC_BRANCH_MENU),
    ]);
  }

  async create(dto: CreateMenuItemDto) {
    const category = await this.prisma.menuCategory.findUnique({
      where: { id: dto.categoryId },
    });
    if (!category) {
      throw new BadRequestException('Danh mục món ăn không tồn tại.');
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const item = await tx.menuItem.create({
        data: {
          name: dto.name,
          description: dto.description,
          price: new Prisma.Decimal(dto.price),
          originalPrice:
            typeof dto.originalPrice === 'number'
              ? new Prisma.Decimal(dto.originalPrice)
              : null,
          imageUrl: dto.imageUrl,
          isFeatured: dto.isFeatured,
          preparationTime: dto.preparationTime,
          isActive: dto.isActive,
          categoryId: dto.categoryId,
        },
        include: {
          category: true,
        },
      });

      // Tự động gán món mới vào danh sách món của tất cả các chi nhánh hiện có
      const branches = await tx.restaurantBranch.findMany({ select: { id: true } });
      if (branches.length > 0) {
        await tx.branchMenuItem.createMany({
          data: branches.map((b) => ({
            branchId: b.id,
            menuItemId: item.id,
            isAvailable: true,
            isActive: true,
          })),
          skipDuplicates: true,
        });
      }

      return item;
    });

    await this.invalidateMenuCaches();
    return created;
  }

  async findAll(query: QueryMenuItemsDto, user?: ICurrentUser) {
    const canViewInactive = user?.role === Role.ADMIN || user?.role === Role.STAFF;
    const page = query.page;
    const limit = query.limit;

    const cacheKey = buildStableCacheKey(CACHE_PREFIX.MENU_ITEMS, {
      scope: canViewInactive ? 'internal' : 'public',
      includeInactive: query.includeInactive,
      categoryId: query.categoryId,
      isFeatured: query.isFeatured,
      search: query.search?.trim().toLowerCase(),
      page,
      limit,
    });

    const cached = await getCachedJson<{ items: unknown[]; meta: PaginationMetaDto }>(
      this.redis,
      cacheKey,
    );
    if (cached) {
      return cached;
    }

    const where: Prisma.MenuItemWhereInput = {};

    if (!canViewInactive || !query.includeInactive) {
      where.isActive = true;
    }

    if (query.categoryId) {
      where.categoryId = query.categoryId;
    }

    if (query.isFeatured !== undefined) {
      where.isFeatured = query.isFeatured;
    }

    if (query.search) {
      where.OR = [
        { name: { contains: query.search, mode: 'insensitive' } },
        { description: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const skip = (page - 1) * limit;

    const [items, totalItems] = await Promise.all([
      this.prisma.menuItem.findMany({
        where,
        skip,
        take: limit,
        include: {
          category: true,
        },
        orderBy: [
          { category: { order: 'asc' } },
          { createdAt: 'desc' },
        ],
      }),
      this.prisma.menuItem.count({ where }),
    ]);

    const meta = new PaginationMetaDto(page, limit, totalItems);
    const result = { items, meta };

    await setCachedJson(
      this.redis,
      cacheKey,
      result,
      CACHE_TTL.MENU_CATALOG_SECONDS,
    );

    return result;
  }

  async findOne(id: string, user?: ICurrentUser) {
    const canViewInactive = user?.role === Role.ADMIN || user?.role === Role.STAFF;
    const cacheKey = `${CACHE_PREFIX.MENU_ITEMS}detail:${canViewInactive ? 'internal' : 'public'}:${id}`;
    const cached = await getCachedJson<Awaited<ReturnType<PrismaService['menuItem']['findUnique']>>>(
      this.redis,
      cacheKey,
    );
    if (cached) {
      return cached;
    }

    const item = await this.prisma.menuItem.findUnique({
      where: { id },
      include: {
        category: true,
      },
    });
    if (!item || (!canViewInactive && !item.isActive)) {
      throw new NotFoundException('Không tìm thấy món ăn.');
    }

    await setCachedJson(
      this.redis,
      cacheKey,
      item,
      CACHE_TTL.MENU_CATALOG_SECONDS,
    );

    return item;
  }

  async update(id: string, dto: UpdateMenuItemDto) {
    const existing = await this.prisma.menuItem.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException('Không tìm thấy món ăn.');
    }

    if (dto.categoryId) {
      const category = await this.prisma.menuCategory.findUnique({
        where: { id: dto.categoryId },
      });
      if (!category) {
        throw new BadRequestException('Danh mục món ăn không tồn tại.');
      }
    }

    const data: Prisma.MenuItemUpdateInput = {};
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.description !== undefined) data.description = dto.description;
    if (dto.price !== undefined) data.price = new Prisma.Decimal(dto.price);
    if (dto.originalPrice !== undefined) {
      data.originalPrice =
        typeof dto.originalPrice === 'number' ? new Prisma.Decimal(dto.originalPrice) : null;
    }
    if (dto.imageUrl !== undefined) data.imageUrl = dto.imageUrl;
    if (dto.isFeatured !== undefined) data.isFeatured = dto.isFeatured;
    if (dto.preparationTime !== undefined) data.preparationTime = dto.preparationTime;
    if (dto.isActive !== undefined) data.isActive = dto.isActive;
    if (dto.categoryId !== undefined) {
      data.category = { connect: { id: dto.categoryId } };
    }

    const updated = await this.prisma.menuItem.update({
      where: { id },
      data,
      include: {
        category: true,
      },
    });
    await this.invalidateMenuCaches();
    return updated;
  }

  async remove(id: string) {
    const existing = await this.prisma.menuItem.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException('Không tìm thấy món ăn.');
    }

    const updated = await this.prisma.menuItem.update({
      where: { id },
      data: { isActive: false },
    });
    await this.invalidateMenuCaches();
    return updated;
  }
}
