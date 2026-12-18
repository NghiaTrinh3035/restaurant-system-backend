import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { validate, configs } from './config';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './modules/auth/auth.module';
import { UsersModule } from './modules/users/users.module';
import { MenusModule } from './modules/menus/menus.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { ReservationsModule } from './modules/reservations/reservations.module';
import { RestaurantsModule } from './modules/restaurants/restaurants.module';
import { ReviewsModule } from './modules/reviews/reviews.module';
import { TablesModule } from './modules/tables/tables.module';
import { RedisModule } from './redis/redis.module';
import { JwtAuthGuard } from './core/common/guards/jwt-auth.guard';
import { AuthJwtModule } from './core/security/jwt/jwt.module';
import { GatewayModule } from './gateway/gateway.module';
import { PickupOrdersModule } from './modules/pickup-orders/pickup-orders.module';
import { DineInModule } from './modules/dine-in/dine-in.module';
import { KitchenModule } from './modules/kitchen/kitchen.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { UploadsModule } from './modules/uploads/uploads.module';
import { StatisticsModule } from './modules/statistics/statistics.module';
import { HealthModule } from './modules/health/health.module';
import { ClientLogsModule } from './modules/client-logs/client-logs.module';
import { NgrokTunnelService } from './core/ngrok/ngrok-tunnel.service';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      expandVariables: true,
      validate,
      load: configs,
    }),
    ThrottlerModule.forRoot([
      {
        name: 'default',
        ttl: 60000,  // 1 phút
        limit: 100,  // Giới hạn 100 requests / 1 phút cho toàn hệ thống
      },
      {
        name: 'short',
        ttl: 1000,   // 1 giây
        limit: 10,   // Giới hạn 10 requests / 1 giây chống spam click
      },
    ]),
    RedisModule,
    PrismaModule,
    AuthModule,
    UsersModule,
    MenusModule,
    PaymentsModule,
    ReservationsModule,
    RestaurantsModule,
    ReviewsModule,
    TablesModule,
    AuthJwtModule,
    GatewayModule,
    PickupOrdersModule,
    DineInModule,
    KitchenModule,
    NotificationsModule,
    UploadsModule,
    StatisticsModule,
    HealthModule,
    ClientLogsModule,
  ],
  controllers: [],
  providers: [
    NgrokTunnelService,
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
  ],
})
export class AppModule { }
