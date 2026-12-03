import { Injectable, Inject, NotFoundException, ConflictException } from '@nestjs/common';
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
import { CreateMenuCategoryDto } from '../dto/create-menu-category.dto';
import { UpdateMenuCategoryDto } from '../dto/update-menu-category.dto';
import { QueryMenuCategoriesDto } from '../dto/query-menu-categories.dto';
import { PaginationMetaDto } from '../../../core/dto/api-response.dto';
import { Prisma, Role } from '@prisma/client';
import type { ICurrentUser } from '../../../core/common/interfaces/current-user.interface';

@Injectable()
export class MenuCategoriesService {
  constructor(
    private prisma: PrismaService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  private async invalidateCatalogCaches(): Promise<void> {
    await Promise.all([
      invalidateCacheByPrefix(this.redis, CACHE_PREFIX.MENU_CATEGORIES),
      invalidateCacheByPrefix(this.redis, CACHE_PREFIX.MENU_ITEMS),
      invalidateCacheByPrefix(this.redis, CACHE_PREFIX.PUBLIC_BRANCH_MENU),
    ]);
  }

  async create(createMenuCategoryDto: CreateMenuCategoryDto) {
    const existing = await this.prisma.menuCategory.findUnique({
      where: { name: createMenuCategoryDto.name },
    });
    if (existing) {
      throw new ConflictException('Tên danh mục đã tồn tại');
    }
    try {
      const created = await this.prisma.menuCategory.create({
        data: createMenuCategoryDto,
      });
      await this.invalidateCatalogCaches();
      return created;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('Tên danh mục đã tồn tại');
      }
      throw error;
    }
  }

  async findAll(query?: QueryMenuCategoriesDto, user?: ICurrentUser) {
    const canViewInactive = user?.role === Role.ADMIN || user?.role === Role.STAFF;
    const page = query ? query.page : 1;
    const limit = query ? query.limit : 10;

    const cacheKey = buildStableCacheKey(CACHE_PREFIX.MENU_CATEGORIES, {
      scope: canViewInactive ? 'internal' : 'public',
      isActive: query?.isActive,
      includeInactive: query?.includeInactive,
      search: query?.search?.trim().toLowerCase(),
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

    const where: Prisma.MenuCategoryWhereInput = {};

    if (!canViewInactive) {
      where.isActive = true;
    } else if (query?.isActive !== undefined) {
      where.isActive = query.isActive;
    } else if (!query?.includeInactive) {
      where.isActive = true;
    }

    if (query?.search && query.search.trim()) {
      where.name = {
        contains: query.search.trim(),
        mode: 'insensitive',
      };
    }

    const skip = (page - 1) * limit;

    const [items, totalItems] = await Promise.all([
      this.prisma.menuCategory.findMany({
        where,
        skip,
        take: limit,
        orderBy: { order: 'asc' },
      }),
      this.prisma.menuCategory.count({ where }),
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
    const cacheKey = `${CACHE_PREFIX.MENU_CATEGORIES}detail:${canViewInactive ? 'internal' : 'public'}:${id}`;
    const cached = await getCachedJson<Awaited<ReturnType<PrismaService['menuCategory']['findUnique']>>>(
      this.redis,
      cacheKey,
    );
    if (cached) {
      return cached;
    }

    const category = await this.prisma.menuCategory.findUnique({
      where: { id },
    });
    if (!category || (!canViewInactive && !category.isActive)) {
      throw new NotFoundException('Không tìm thấy danh mục');
    }

    await setCachedJson(
      this.redis,
      cacheKey,
      category,
      CACHE_TTL.MENU_CATALOG_SECONDS,
    );

    return category;
  }

  async update(id: string, updateMenuCategoryDto: UpdateMenuCategoryDto) {
    const current = await this.prisma.menuCategory.findUnique({ where: { id } });
    if (!current) {
      throw new NotFoundException('Không tìm thấy danh mục');
    }

    if (updateMenuCategoryDto.name) {
      const existing = await this.prisma.menuCategory.findFirst({
        where: {
          name: updateMenuCategoryDto.name,
          NOT: { id },
        },
      });
      if (existing) {
        throw new ConflictException('Tên danh mục đã tồn tại');
      }
    }

    try {
      const updated = await this.prisma.menuCategory.update({
        where: { id },
        data: updateMenuCategoryDto,
      });
      await this.invalidateCatalogCaches();
      return updated;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('Tên danh mục đã tồn tại');
      }
      throw error;
    }
  }

  async remove(id: string) {
    const current = await this.prisma.menuCategory.findUnique({ where: { id } });
    if (!current) {
      throw new NotFoundException('Không tìm thấy danh mục');
    }

    const updated = await this.prisma.menuCategory.update({
      where: { id },
      data: { isActive: false },
    });
    await this.invalidateCatalogCaches();
    return updated;
  }
}
