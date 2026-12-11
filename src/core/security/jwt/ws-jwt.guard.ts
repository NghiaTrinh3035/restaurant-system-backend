import { CanActivate, ExecutionContext, Injectable, Logger } from '@nestjs/common';
import { WsException } from '@nestjs/websockets';
import { Socket } from 'socket.io';
import { AuthJwtService } from './auth-jwt.service';
import { PrismaService } from 'src/prisma/prisma.service';

interface WsSocketData {
  user?: {
    id: string;
    email: string;
    role: string;
    branchId: string | null;
    isActive: boolean;
  };
}

@Injectable()
export class WsJwtGuard implements CanActivate {
  private readonly logger = new Logger(WsJwtGuard.name);

  constructor(
    private readonly authJwtService: AuthJwtService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const client: Socket = context.switchToWs().getClient<Socket>();
    const socketData = client.data as WsSocketData | undefined;

    // Nếu đã xác thực trước đó trong connection handshake
    if (socketData?.user) {
      return true;
    }

    const token = this.extractToken(client);
    if (!token) {
      throw new WsException('Yêu cầu xác thực tài khoản để thực hiện hành động này.');
    }

    try {
      const payload = this.authJwtService.verifyAccessToken(token);
      if (await this.authJwtService.isAccessTokenRevoked(payload)) {
        throw new WsException('Phiên đăng nhập đã hết hiệu lực.');
      }
      const user = await this.prisma.user.findUnique({
        where: { id: payload.sub },
        select: {
          id: true,
          email: true,
          role: true,
          branchId: true,
          isActive: true,
        },
      });

      if (!user || !user.isActive) {
        throw new WsException('Tài khoản không hợp lệ hoặc đã bị khóa.');
      }

      (client.data as WsSocketData).user = user;
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`WS Auth failed: ${message}`);
      throw new WsException('Token xác thực không hợp lệ hoặc đã hết hạn.');
    }
  }

  private extractToken(client: Socket): string | null {
    const authToken = (client.handshake?.auth as { token?: unknown } | undefined)?.token;
    if (typeof authToken === 'string' && authToken.length > 0) {
      return authToken.startsWith('Bearer ') ? authToken.slice(7) : authToken;
    }

    const headerAuth = client.handshake?.headers?.authorization;
    if (headerAuth && typeof headerAuth === 'string') {
      return headerAuth.startsWith('Bearer ') ? headerAuth.slice(7) : headerAuth;
    }

    return null;
  }
}
