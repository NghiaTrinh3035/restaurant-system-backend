import { Module } from '@nestjs/common';
import { ClientLogsController } from './controllers/client-logs.controller';
import { ClientLogsService } from './services/client-logs.service';

@Module({
  controllers: [ClientLogsController],
  providers: [ClientLogsService],
})
export class ClientLogsModule {}
