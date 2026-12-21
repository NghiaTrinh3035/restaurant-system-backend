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
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { ReviewsService } from '../services/reviews.service';
import { CreateReviewDto } from '../dto/create-review.dto';
import { QueryReviewDto } from '../dto/query-review.dto';
import { ModerateReviewDto } from '../dto/moderate-review.dto';
import { PaginationQueryDto } from 'src/core/dto/pagination-query.dto';
import { Public } from 'src/core/common/decorators/public.decorator';
import { PublicEdgeCache } from 'src/core/common/decorators/public-edge-cache.decorator';
import { CurrentUser } from 'src/core/common/decorators/current-user.decorator';
import { ResponseMessage } from 'src/core/common/decorators/response-message.decorator';
import { ApiResponseDto } from 'src/core/dto/api-response.dto';
import { Roles } from 'src/core/common/decorators/roles.decorator';
import { JwtAuthGuard } from 'src/core/common/guards/jwt-auth.guard';
import { RolesGuard } from 'src/core/common/guards/roles.guard';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';

@ApiTags('Reviews')
@Controller('reviews')
export class ReviewsController {
  constructor(private readonly reviewsService: ReviewsService) {}

  @Post()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.USER, Role.STAFF, Role.KITCHEN, Role.ADMIN)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Khách hàng gửi đánh giá chi nhánh và món ăn sau khi hoàn tất đơn' })
  @ResponseMessage('Gửi đánh giá trải nghiệm thành công.')
  async createReview(
    @CurrentUser() user: ICurrentUser,
    @Body() dto: CreateReviewDto,
  ) {
    return this.reviewsService.createReview(user, dto);
  }

  @Get('my')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Khách hàng xem danh sách đánh giá đã gửi của mình' })
  @ResponseMessage('Lấy danh sách đánh giá của bạn thành công.')
  async getMyReviews(
    @CurrentUser() user: ICurrentUser,
    @Query() query: PaginationQueryDto,
  ) {
    // Bọc ApiResponseDto để TransformInterceptor không bóc riêng items và làm mất reviewedReservations/reviewedPickupOrders
    const data = await this.reviewsService.getMyReviews(user, query);
    return new ApiResponseDto(true, 'Lấy danh sách đánh giá của bạn thành công.', data);
  }

  @Get('branch-summaries')
  @Public()
  @PublicEdgeCache(60)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Lấy điểm đánh giá trung bình và số lượt đánh giá theo từng chi nhánh' })
  @ResponseMessage('Lấy thống kê điểm đánh giá chi nhánh thành công.')
  async getBranchSummaries() {
    return this.reviewsService.getBranchSummaries();
  }

  @Get('branch/:branchId')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Xem danh sách đánh giá công khai và điểm chi tiết theo chi nhánh' })
  @ResponseMessage('Lấy danh sách đánh giá chi nhánh thành công.')
  async getBranchReviews(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Query() query: PaginationQueryDto,
  ) {
    const data = await this.reviewsService.getBranchReviews(branchId, query);
    return new ApiResponseDto(true, 'Lấy danh sách đánh giá chi nhánh thành công.', data);
  }

  @Get('admin')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Quản trị viên xem và lọc toàn bộ đánh giá khách hàng toàn chuỗi' })
  @ResponseMessage('Lấy danh sách quản trị đánh giá thành công.')
  async getAdminReviews(@Query() query: QueryReviewDto) {
    const data = await this.reviewsService.getAdminReviews(query);
    return new ApiResponseDto(true, 'Lấy danh sách quản trị đánh giá thành công.', data);
  }

  @Patch('admin/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Quản trị viên phản hồi hoặc ẩn/hiện đánh giá khách hàng' })
  @ResponseMessage('Cập nhật đánh giá thành công.')
  async moderateReview(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ModerateReviewDto,
  ) {
    return this.reviewsService.moderateReview(id, dto);
  }

  @Delete('admin/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Quản trị viên xóa đánh giá vi phạm' })
  @ResponseMessage('Xóa đánh giá thành công.')
  async deleteReview(@Param('id', ParseUUIDPipe) id: string) {
    return this.reviewsService.deleteReview(id);
  }
}
