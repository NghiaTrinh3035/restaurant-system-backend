import { Injectable, NotFoundException, ConflictException } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { CreateMenuCategoryDto } from '../dto/create-menu-category.dto';
import { UpdateMenuCategoryDto } from '../dto/update-menu-category.dto';
import { QueryMenuCategoriesDto } from '../dto/query-menu-categories.dto';
import { PaginationMetaDto } from '../../../core/dto/api-response.dto';
import { Prisma, Role } from '@prisma/client';
import type { ICurrentUser } from '../../../core/common/interfaces/current-user.interface';

@Injectable()
export class MenuCategoriesService {
  constructor(private prisma: PrismaService) {}

  async create(createMenuCategoryDto: CreateMenuCategoryDto) {
    const existing = await this.prisma.menuCategory.findUnique({
      where: { name: createMenuCategoryDto.name },
    });
    if (existing) {
      throw new ConflictException('Tên danh mục đã tồn tại');
    }
    try {
      return await this.prisma.menuCategory.create({
        data: createMenuCategoryDto,
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('Tên danh mục đã tồn tại');
      }
      throw error;
    }
  }

  async findAll(query?: QueryMenuCategoriesDto, user?: ICurrentUser) {
    const canViewInactive = user?.role === Role.ADMIN || user?.role === Role.STAFF;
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

    const page = query ? query.page : 1;
    const limit = query ? query.limit : 10;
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

    return {
      items,
      meta,
    };
  }

  async findOne(id: string, user?: ICurrentUser) {
    const canViewInactive = user?.role === Role.ADMIN || user?.role === Role.STAFF;
    const category = await this.prisma.menuCategory.findUnique({
      where: { id },
    });
    if (!category || (!canViewInactive && !category.isActive)) {
      throw new NotFoundException('Không tìm thấy danh mục');
    }
    return category;
  }

  async update(id: string, updateMenuCategoryDto: UpdateMenuCategoryDto) {
    await this.findOne(id, { id: '', email: '', role: Role.ADMIN });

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
      return await this.prisma.menuCategory.update({
        where: { id },
        data: updateMenuCategoryDto,
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('Tên danh mục đã tồn tại');
      }
      throw error;
    }
  }

  async remove(id: string) {
    await this.findOne(id, { id: '', email: '', role: Role.ADMIN });
    return this.prisma.menuCategory.update({
      where: { id },
      data: { isActive: false },
    });
  }
}
