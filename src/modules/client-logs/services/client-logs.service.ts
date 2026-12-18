import { Injectable, Logger } from '@nestjs/common';
import { CreateClientLogDto } from '../dto/create-client-log.dto';

function toSingleLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ');
}

function formatStackLines(stack: string): string {
  return stack
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => `  | ${line}`)
    .join('\n');
}

@Injectable()
export class ClientLogsService {
  private readonly logger = new Logger('ClientError');

  record(dto: CreateClientLogDto, ip: string | undefined): void {
    const ipText = ip === undefined ? 'undefined' : toSingleLine(ip);
    const summary = `[${dto.source}] ${toSingleLine(dto.message)} | url=${toSingleLine(dto.url)} | ip=${ipText} | ua=${toSingleLine(dto.userAgent)}`;
    if (dto.stack !== undefined && dto.stack.length > 0) {
      this.logger.warn(`${summary}\n${formatStackLines(dto.stack)}`);
      return;
    }
    this.logger.warn(summary);
  }
}
