import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayInit,
  OnGatewayConnection,
  OnGatewayDisconnect,
  ConnectedSocket,
  MessageBody,
} from '@nestjs/websockets';
import { Logger, Inject, forwardRef } from '@nestjs/common';
import { Server, Socket } from 'socket.io';
import { Role } from '@prisma/client';
import { TableLockService } from 'src/modules/tables/services/table-lock.service';
import { AuthJwtService } from 'src/core/security/jwt/auth-jwt.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { BranchJoinDto, TableLockDto } from './dto/table-lock.dto';

interface SocketAuthUser {
  id: string;
  email: string;
  role: Role;
  branchId: string | null;
  isActive: boolean;
}

interface TypedSocketData {
  user?: SocketAuthUser | null;
}

const isAllowedWsOrigin = (origin: string | undefined): boolean => {
  if (!origin) return true;
  const allowedOrigins = (process.env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return allowedOrigins.includes(origin);
};

@WebSocketGateway({
  cors: {
    origin: (origin, callback) => {
      if (isAllowedWsOrigin(origin)) {
        callback(null, true);
      } else {
        callback(new Error('Origin not allowed by WebSocket CORS'));
      }
    },
    credentials: true,
  },
})
export class TablesGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  private readonly logger = new Logger(TablesGateway.name);

  @WebSocketServer()
  server: Server;

  constructor(
    @Inject(forwardRef(() => TableLockService))
    private readonly tableLockService: TableLockService,
    private readonly authJwtService: AuthJwtService,
    private readonly prisma: PrismaService,
  ) {}

  afterInit() {
    this.logger.log('WebSocket Gateway Initialized (Socket.IO)');
  }

  async handleConnection(client: Socket) {
    const socketData = client.data as TypedSocketData;
    const token = this.extractToken(client);
    if (token) {
      try {
        const payload = this.authJwtService.verifyAccessToken(token);
        const user = await this.authJwtService.resolveActiveUser(payload, (id) =>
          this.prisma.user.findUnique({
            where: { id },
            select: {
              id: true,
              email: true,
              role: true,
              branchId: true,
              isActive: true,
            },
          }),
        );

        if (user) {
          await client.join(`user:${user.id}`);
          if (user.role === Role.ADMIN) {
            await client.join('admin:all');
          }
          socketData.user = user;
          this.logger.log(`Client authenticated: ${client.id} (User: ${user.email}, Role: ${user.role})`);
        } else {
          socketData.user = null;
        }
      } catch {
        socketData.user = null;
        this.logger.debug(`Client connected as Guest (Invalid token): ${client.id}`);
      }
    } else {
      socketData.user = null;
      this.logger.log(`Client connected as Guest: ${client.id}`);
    }
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`Client disconnected: ${client.id}`);
  }

  private extractToken(client: Socket): string | null {
    const authToken: unknown = client.handshake?.auth?.token;
    if (authToken && typeof authToken === 'string') {
      return authToken.startsWith('Bearer ') ? authToken.slice(7) : authToken;
    }

    const headerAuth = client.handshake?.headers?.authorization;
    if (headerAuth && typeof headerAuth === 'string') {
      return headerAuth.startsWith('Bearer ') ? headerAuth.slice(7) : headerAuth;
    }

    // Đăng nhập lưu accessToken trong httpOnly cookie (giống JwtStrategy cho REST)
    const cookieHeader = client.handshake?.headers?.cookie;
    if (cookieHeader && typeof cookieHeader === 'string') {
      const accessCookie = cookieHeader
        .split(';')
        .map((part) => part.trim())
        .find((part) => part.startsWith('accessToken='));
      if (accessCookie) {
        return decodeURIComponent(accessCookie.slice('accessToken='.length));
      }
    }

    return null;
  }

  private isBranchStaffUser(user: SocketAuthUser | null | undefined, branchId: string): boolean {
    if (!user) return false;
    if (user.role === Role.ADMIN) return true;
    return (
      (user.role === Role.STAFF || user.role === Role.KITCHEN) &&
      Boolean(user.branchId) &&
      user.branchId === branchId
    );
  }

  /**
   * Tham gia vào Room theo chi nhánh: `branch:{branchId}`
   */
  @SubscribeMessage('branch:join')
  async handleJoinBranch(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: BranchJoinDto,
  ) {
    if (!dto || !dto.branchId) {
      client.emit('error', { message: 'branchId là bắt buộc khi tham gia room' });
      return;
    }

    const room = `branch:${dto.branchId}`;
    await client.join(room);

    const user = (client.data as TypedSocketData | undefined)?.user;
    if (this.isBranchStaffUser(user, dto.branchId)) {
      await client.join(`branch-staff:${dto.branchId}`);
    }

    this.logger.log(`Client ${client.id} joined room ${room}`);

    client.emit('branch:joined', {
      branchId: dto.branchId,
      room,
      message: `Đã kết nối vào phòng chi nhánh thành công.`,
    });
  }

  /**
   * Rời khỏi Room theo chi nhánh
   */
  @SubscribeMessage('branch:leave')
  async handleLeaveBranch(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: BranchJoinDto,
  ) {
    if (!dto || !dto.branchId) return;

    const room = `branch:${dto.branchId}`;
    await client.leave(room);
    await client.leave(`branch-staff:${dto.branchId}`);
    this.logger.log(`Client ${client.id} left room ${room}`);

    client.emit('branch:left', {
      branchId: dto.branchId,
      room,
    });
  }

  /**
   * Màn hình Bếp tham gia vào Room bếp chi nhánh: `kitchen:branch:{branchId}`
   */
  @SubscribeMessage('kitchen:join')
  async handleJoinKitchen(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: { branchId: string },
  ) {
    if (!dto || !dto.branchId) {
      client.emit('error', { message: 'branchId là bắt buộc khi tham gia room bếp' });
      return;
    }

    const user = (client.data as TypedSocketData | undefined)?.user;
    if (!this.isBranchStaffUser(user, dto.branchId)) {
      client.emit('error', { message: 'Bạn không có quyền truy cập kênh bếp của chi nhánh này.' });
      return;
    }

    const room = `kitchen:branch:${dto.branchId}`;
    await client.join(room);
    this.logger.log(`Kitchen client ${client.id} joined room ${room}`);

    client.emit('kitchen:joined', {
      branchId: dto.branchId,
      room,
      message: 'Đã kết nối vào màn hình bếp chi nhánh thành công.',
    });
  }

  /**
   * Màn hình Bếp rời khỏi Room bếp chi nhánh
   */
  @SubscribeMessage('kitchen:leave')
  async handleLeaveKitchen(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: { branchId: string },
  ) {
    if (!dto || !dto.branchId) return;

    const room = `kitchen:branch:${dto.branchId}`;
    await client.leave(room);
    this.logger.log(`Kitchen client ${client.id} left room ${room}`);

    client.emit('kitchen:left', {
      branchId: dto.branchId,
      room,
    });
  }

  /**
   * Khách hàng quét QR hoặc phục vụ tham gia vào Room riêng của bàn ăn: `table:{tableId}`
   */
  @SubscribeMessage('table:join')
  async handleJoinTable(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: { tableId: string },
  ) {
    if (!dto || !dto.tableId) {
      client.emit('error', { message: 'tableId là bắt buộc khi tham gia room bàn' });
      return;
    }

    const room = `table:${dto.tableId}`;
    await client.join(room);
    this.logger.log(`Table client ${client.id} joined room ${room}`);

    client.emit('table:joined', {
      tableId: dto.tableId,
      room,
      message: 'Đã kết nối vào kênh bàn ăn thành công.',
    });
  }

  /**
   * Rời khỏi Room bàn ăn
   */
  @SubscribeMessage('table:leave')
  async handleLeaveTable(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: { tableId: string },
  ) {
    if (!dto || !dto.tableId) return;

    const room = `table:${dto.tableId}`;
    await client.leave(room);
    this.logger.log(`Table client ${client.id} left room ${room}`);

    client.emit('table:left', {
      tableId: dto.tableId,
      room,
    });
  }

  /**
   * Giữ bàn tạm thời (Table Lock) cho một khung giờ - Khách hàng chọn bàn trong lúc đặt chỗ
   */
  @SubscribeMessage('table:lock')
  async handleTableLock(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: TableLockDto,
  ) {
    // 1. Kiểm tra xác thực người dùng & dữ liệu đầu vào
    const user = (client.data as TypedSocketData | undefined)?.user;
    if (!user) {
      client.emit('table:lock_failed', {
        tableId: dto?.tableId,
        branchId: dto?.branchId,
        reason: 'Vui lòng đăng nhập tài khoản để thực hiện giữ bàn.',
      });
      return;
    }

    const invalidReason = await this.validateLockDto(dto);
    if (invalidReason) {
      client.emit('table:lock_failed', { tableId: dto?.tableId, branchId: dto?.branchId, reason: invalidReason });
      return;
    }

    // 2. Gọi service thực hiện atomic Redis lock theo khung giờ (mặc định 600s = 10 phút)
    const result = await this.tableLockService.lockTable(
      dto,
      { id: user.id, email: user.email },
      600,
    );

    const room = `branch:${dto.branchId}`;

    // Các bàn ở khung giờ cũ của người dùng (nếu đổi khung giờ/chi nhánh) đã được nhả
    if (result.releasedLocks && result.releasedLocks.length > 0) {
      for (const releasedLock of result.releasedLocks) {
        this.server.to(room).emit('table:released', releasedLock);
      }
    }

    if (!result.success) {
      client.emit('table:lock_failed', {
        tableId: dto.tableId,
        branchId: dto.branchId,
        reason: result.reason,
      });
      return;
    }

    // 3. Phát sự kiện ẩn danh PII tới phòng chi nhánh công khai và đầy đủ hơn cho chủ sở hữu/nội bộ
    const publicLockInfo = { ...result.lockInfo } as Record<string, unknown>;
    delete publicLockInfo.userEmail;
    this.server.to(room).emit('table:locked', publicLockInfo);

    // 4. Phản hồi xác nhận thành công riêng cho client yêu cầu
    client.emit('table:lock_success', result.lockInfo);

    this.logger.log(
      `Table ${dto.tableId} (${dto.date} ${dto.time}) in branch ${dto.branchId} locked by user ${user.email}`,
    );
  }

  /**
   * Hủy giữ bàn (Table Release) - Khách hàng đổi ý hoặc đổi khung giờ
   */
  @SubscribeMessage('table:release')
  async handleTableRelease(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: TableLockDto,
  ) {
    const user = (client.data as TypedSocketData | undefined)?.user;
    if (!user) {
      client.emit('table:release_failed', {
        tableId: dto?.tableId,
        branchId: dto?.branchId,
        reason: 'Vui lòng đăng nhập tài khoản để thực hiện mở khóa bàn.',
      });
      return;
    }

    const invalidReason = await this.validateLockDto(dto);
    if (invalidReason) {
      client.emit('table:release_failed', { tableId: dto?.tableId, branchId: dto?.branchId, reason: invalidReason });
      return;
    }

    const result = await this.tableLockService.releaseTable(dto, { id: user.id, role: user.role });

    if (!result.success) {
      client.emit('table:release_failed', {
        tableId: dto.tableId,
        branchId: dto.branchId,
        reason: result.reason,
      });
      return;
    }

    const room = `branch:${dto.branchId}`;
    const payload = { tableId: dto.tableId, branchId: dto.branchId, date: dto.date, time: dto.time };

    // Broadcast cho toàn phòng chi nhánh biết bàn đã được thả
    this.server.to(room).emit('table:released', payload);
    client.emit('table:release_success', payload);

    this.logger.log(
      `Table ${dto.tableId} (${dto.date} ${dto.time}) in branch ${dto.branchId} released by user ${user.email}`,
    );
  }

  /**
   * Phát sự kiện bàn đã được đặt thành công (khóa tạm chuyển thành đơn đặt bàn)
   */
  notifyTableReserved(payload: { branchId: string; tableId: string; date: string; time: string }) {
    const room = `branch:${payload.branchId}`;
    this.server.to(room).emit('table:released', payload);
    this.server.to(room).emit('table:reserved', payload);
  }

  /**
   * Phát sự kiện nhiều bàn đã được đặt thành công (đơn ghép nhiều bàn)
   */
  notifyTablesReserved(payload: { branchId: string; tableIds: string[]; date: string; time: string }) {
    for (const tableId of payload.tableIds) {
      this.notifyTableReserved({
        branchId: payload.branchId,
        tableId,
        date: payload.date,
        time: payload.time,
      });
    }
  }

  /**
   * Phát sự kiện nhiều bàn được giải phóng khóa (thanh toán bị hủy, lỗi hoặc hết hạn)
   */
  notifyTablesReleased(payload: { branchId: string; tableIds: string[]; date: string; time: string }) {
    const room = `branch:${payload.branchId}`;
    for (const tableId of payload.tableIds) {
      this.server.to(room).emit('table:released', {
        branchId: payload.branchId,
        tableId,
        date: payload.date,
        time: payload.time,
      });
    }
  }

  // WebSocket không đi qua ValidationPipe toàn cục nên validate thủ công
  private async validateLockDto(dto: TableLockDto): Promise<string | null> {
    const errors = await validate(plainToInstance(TableLockDto, dto ?? {}));
    if (errors.length === 0) return null;
    return Object.values(errors[0].constraints ?? {})[0] ?? 'Dữ liệu giữ bàn không hợp lệ.';
  }

  /**
   * Helper method phát sự kiện thay đổi trạng thái bàn (ẩn PII ở room công khai, giữ đầy đủ cho nội bộ)
   */
  notifyTableStatusChanged(
    branchId: string,
    tableData: {
      id?: string;
      tableId?: string;
      status?: unknown;
      tableNumber?: unknown;
      note?: string | null;
      dirtySince?: number | null;
    },
  ) {
    this.server.to(`branch-staff:${branchId}`).emit('table:status_changed', tableData);
    this.server.to(`branch:${branchId}`).emit('table:status_changed', {
      id: tableData.id ?? tableData.tableId,
      tableId: tableData.tableId ?? tableData.id,
      status: tableData.status,
      tableNumber: tableData.tableNumber,
    });
  }

  /**
   * Phát sự kiện đơn đặt bàn chỉ tới nhân sự chi nhánh và chủ đơn (không phát PII ra phòng công khai)
   */
  private emitReservationEvent<T extends { userId?: string | null }>(
    event: string,
    branchId: string,
    reservation: T,
  ) {
    let target = this.server.to(`branch-staff:${branchId}`).to('admin:all');
    if (reservation.userId) {
      target = target.to(`user:${reservation.userId}`);
    }
    target.emit(event, reservation);
  }

  /**
   * Phát sự kiện có đơn đặt bàn mới tới màn hình quản lý chi nhánh và tài khoản đặt
   */
  notifyReservationCreated<T extends { userId?: string | null }>(branchId: string, reservation: T) {
    this.emitReservationEvent('reservation:created', branchId, reservation);
  }

  /**
   * Phát sự kiện đơn đặt bàn được cập nhật trạng thái tới chi nhánh và khách hàng sở hữu
   */
  notifyReservationUpdated<T extends { userId?: string | null }>(branchId: string, reservation: T) {
    this.emitReservationEvent('reservation:updated', branchId, reservation);
  }

  /**
   * Phát sự kiện đợt gọi món mới gửi xuống màn hình Bếp chi nhánh
   */
  notifyKitchenNewBatch(branchId: string, batchData: unknown) {
    const kitchenRoom = `kitchen:branch:${branchId}`;
    this.server.to(kitchenRoom).emit('kitchen:new_batch', batchData);
  }

  /**
   * Phát sự kiện cập nhật trạng thái món ăn từ Bếp (QUEUED -> PREPARING -> READY -> SERVED)
   */
  notifyKitchenItemStatusChanged(branchId: string, tableId: string, itemData: unknown) {
    const kitchenRoom = `kitchen:branch:${branchId}`;
    const branchStaffRoom = `branch-staff:${branchId}`;
    const tableRoom = `table:${tableId}`;

    this.server.to(kitchenRoom).emit('kitchen:item_updated', itemData);
    this.server.to(branchStaffRoom).emit('kitchen:item_updated', itemData);
    if (tableId) {
      this.server.to(tableRoom).emit('table:item_status_changed', itemData);
    }
  }

  /**
   * Phát sự kiện bàn vừa gửi thêm đợt món mới
   */
  notifyTableOrderBatchCreated(branchId: string, tableId: string, data: unknown) {
    const branchStaffRoom = `branch-staff:${branchId}`;
    const tableRoom = `table:${tableId}`;

    this.server.to(branchStaffRoom).emit('table:batch_created', data);
    this.server.to(tableRoom).emit('table:batch_created', data);
  }

  /**
   * Phát sự kiện hóa đơn tạm tính của bàn được cập nhật
   */
  notifyTableBillUpdated(branchId: string, tableId: string, invoiceData: unknown) {
    const branchStaffRoom = `branch-staff:${branchId}`;
    const tableRoom = `table:${tableId}`;

    this.server.to(branchStaffRoom).emit('table:bill_updated', invoiceData);
    this.server.to(tableRoom).emit('table:bill_updated', invoiceData);
  }

  /**
   * Phát sự kiện khách tại bàn nhấn yêu cầu thanh toán
   */
  notifyTablePaymentRequested(branchId: string, tableId: string, data: unknown) {
    const branchStaffRoom = `branch-staff:${branchId}`;
    const tableRoom = `table:${tableId}`;

    this.server.to(branchStaffRoom).emit('table:payment_requested', data);
    this.server.to(tableRoom).emit('table:payment_requested', data);
  }

  /**
   * Quản trị viên tham gia phòng nhận sự kiện toàn hệ thống
   */
  @SubscribeMessage('admin:join')
  async handleJoinAdmin(@ConnectedSocket() client: Socket) {
    const user = (client.data as TypedSocketData | undefined)?.user;
    if (user?.role !== Role.ADMIN) {
      return;
    }
    await client.join('admin:all');
    client.emit('admin:joined', { room: 'admin:all' });
  }

  /**
   * Quản trị viên rời phòng nhận sự kiện toàn hệ thống
   */
  @SubscribeMessage('admin:leave')
  async handleLeaveAdmin(@ConnectedSocket() client: Socket) {
    await client.leave('admin:all');
  }

  /**
   * Phát sự kiện hóa đơn bàn đã thanh toán xong
   */
  notifyTableInvoiceClosed(branchId: string, tableId: string, data: unknown) {
    const branchStaffRoom = `branch-staff:${branchId}`;
    const kitchenRoom = `kitchen:branch:${branchId}`;
    const tableRoom = `table:${tableId}`;

    this.server.to(branchStaffRoom).emit('table:invoice_closed', data);
    this.server.to(kitchenRoom).emit('table:invoice_closed', data);
    this.server.to(tableRoom).emit('table:invoice_closed', data);
  }

  /**
   * Phát sóng sự kiện đơn mang về tới nhân sự chi nhánh, quản trị viên và chủ đơn;
   * chỉ phát trạng thái tối giản không PII ra room công khai cho trang theo dõi đơn.
   */
  notifyPickupOrderEvent(
    event: 'pickupOrder:created' | 'pickupOrder:statusChanged',
    order: { branchId: string; userId?: string | null; id?: string; orderCode?: string; status?: unknown },
  ) {
    if (!this.server) return;
    let emitter = this.server.to(`branch-staff:${order.branchId}`).to('admin:all');
    if (order.userId) {
      emitter = emitter.to(`user:${order.userId}`);
    }
    emitter.emit(event, order);

    if (event === 'pickupOrder:statusChanged') {
      this.server.to(`branch:${order.branchId}`).emit('pickupOrder:statusChanged', {
        id: order.id,
        orderCode: order.orderCode,
        status: order.status,
      });
    }
  }

  /**
   * Phát sự kiện cập nhật trạng thái thanh toán theo chi nhánh
   */
  notifyPaymentUpdated(branchId: string, paymentData: unknown) {
    const room = `branch:${branchId}`;
    this.server.to(room).emit('payment:updated', paymentData);
  }

  /**
   * Phát thông báo thời gian thực tới kênh cá nhân đã xác thực của người dùng (`user:{userId}`)
   */
  notifyUser(userId: string, notification: unknown) {
    if (!this.server || !userId) return;
    this.server.to(`user:${userId}`).emit('notification:new', notification);
  }
}
