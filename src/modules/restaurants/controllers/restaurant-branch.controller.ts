import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { RestaurantBranchService } from '../services/restaurant-branch.service';
import { ResponseMessage } from 'src/core/common/decorators/response-message.decorator';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from 'src/core/common/guards/jwt-auth.guard';
import { RolesGuard } from 'src/core/common/guards/roles.guard';
import { CreateRestaurantBranchDto } from '../dto/create-restaurant-branch.dto';
import { Public } from 'src/core/common/decorators/public.decorator';
import { PublicEdgeCache } from 'src/core/common/decorators/public-edge-cache.decorator';
import { Roles } from 'src/core/common/decorators/roles.decorator';
import { UpdateRestaurantBranchDto } from '../dto/update-restaurant-branch.dto';
import { QueryRestaurantBranchDto } from '../dto/query-restaurant-branch.dto';
import { UpdateBranchOperatingHoursDto } from '../dto/branch-operating-hours.dto';
import { CurrentUser } from 'src/core/common/decorators/current-user.decorator';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';

@Controller('/restaurants/branches')
export class RestaurantBranchController {
  constructor(
    private readonly restaurantBranchService: RestaurantBranchService,
  ) {}

  @Get('/locations/provinces')
  @Public()
  @PublicEdgeCache(3600)
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Lấy danh sách Tỉnh/Thành phố thành công.')
  async getProvinces() {
    return this.restaurantBranchService.getProvinces();
  }

  @Get('/locations/provinces/:code/wards')
  @Public()
  @PublicEdgeCache(3600)
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Lấy danh sách Phường/Xã thành công.')
  async getWardsByProvince(@Param('code') code: string) {
    return this.restaurantBranchService.getWardsByProvince(code);
  }

  @Get()
  @Public()
  @PublicEdgeCache(60)
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Lấy danh sách chi nhánh nhà hàng thành công.')
  async getRestaurantBranches(@Query() query: QueryRestaurantBranchDto) {
    return this.restaurantBranchService.getRestaurantBranches(query);
  }

  @Get('/:id')
  @Public()
  @PublicEdgeCache(60)
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Lấy thông tin chi nhánh nhà hàng thành công.')
  async getRestaurantBranch(@Param('id', ParseUUIDPipe) id: string) {
    return this.restaurantBranchService.getRestaurantBranch(id);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @ResponseMessage('Thêm chi nhánh nhà hàng thành công.')
  async createRestaurantBranch(@Body() dto: CreateRestaurantBranchDto) {
    return this.restaurantBranchService.createRestaurantBranch(dto);
  }

  @Patch('/:id')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Cập nhật chi nhánh nhà hàng thành công.')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  async updateRestaurantBranch(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateRestaurantBranchDto,
  ) {
    return this.restaurantBranchService.updateRestaurantBranch(id, dto);
  }

  @Delete('/:id')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Xóa chi nhánh nhà hàng thành công.')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  async deleteRestaurantBranch(@Param('id', ParseUUIDPipe) id: string) {
    return this.restaurantBranchService.deleteRestaurantBranch(id);
  }

  @Get('/:id/operating-hours')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Lấy khung giờ hoạt động chi nhánh thành công.')
  async getOperatingHours(@Param('id', ParseUUIDPipe) id: string) {
    return this.restaurantBranchService.getOperatingHours(id);
  }

  @Put('/:id/operating-hours')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF)
  @ResponseMessage('Cập nhật khung giờ hoạt động chi nhánh thành công.')
  async updateOperatingHours(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateBranchOperatingHoursDto,
    @CurrentUser() user: ICurrentUser,
  ) {
    return this.restaurantBranchService.updateOperatingHours(id, dto, user);
  }

  @Get('/:id/capacity')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF)
  @ResponseMessage('Lấy thống kê sức chứa chi nhánh thành công.')
  async getBranchCapacity(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: ICurrentUser,
  ) {
    return this.restaurantBranchService.getBranchCapacity(id, user);
  }
}
