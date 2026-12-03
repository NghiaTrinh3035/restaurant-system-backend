import { Module } from '@nestjs/common';
import { AuthJwtModule } from 'src/core/security/jwt/jwt.module';
import { NotificationsModule } from 'src/modules/notifications/notifications.module';
import { UsersController } from './controllers/users.controller';
import { UsersService } from './services/users.service';

@Module({
  imports: [NotificationsModule, AuthJwtModule],
  controllers: [UsersController],
  providers: [UsersService],
  exports: [UsersService],
})
export class UsersModule {}
