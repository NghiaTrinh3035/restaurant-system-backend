import {
  ExecutionContext,
  ForbiddenException,
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { KitchenItemStatus, PickupOrderStatus, Role } from '@prisma/client';
import request from 'supertest';
import { JwtAuthGuard } from 'src/core/common/guards/jwt-auth.guard';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';
import { KitchenService } from '../services/kitchen.service';
import { KitchenController } from './kitchen.controller';

const validItemUuid = '11111111-1111-4111-8111-111111111111';
const validBatchUuid = '22222222-2222-4222-8222-222222222222';
const validPickupUuid = '33333333-3333-4333-8333-333333333333';

const usersByToken: Record<string, ICurrentUser> = {
  user: { id: 'u1', email: 'u@foodhub.vn', role: Role.USER, branchId: null },
  kitchen: { id: 'k1', email: 'k@foodhub.vn', role: Role.KITCHEN, branchId: 'branch-1' },
};

describe('KitchenController (HTTP)', () => {
  let app: INestApplication;
  const kitchenService = {
    getKitchenQueue: jest.fn(),
    updateOrderItemStatus: jest.fn(),
    updateOrderBatchStatus: jest.fn(),
    updatePickupOrderStatus: jest.fn(),
  };

  const httpServer = () => app.getHttpServer() as Parameters<typeof request>[0];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [KitchenController],
      providers: [{ provide: KitchenService, useValue: kitchenService }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          const req = ctx.switchToHttp().getRequest<{
            headers: Record<string, string | undefined>;
            user?: ICurrentUser;
          }>();
          const auth = req.headers.authorization;
          if (!auth) throw new UnauthorizedException();
          const matched = usersByToken[auth.replace(/^Bearer\s+/i, '')];
          if (!matched) throw new UnauthorizedException();
          req.user = matched;
          return true;
        },
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('enforces 401 unauthenticated and 403 forbidden role/branch access', async () => {
    await request(httpServer()).get('/kitchen/queue').expect(401);
    await request(httpServer())
      .get('/kitchen/queue')
      .set('Authorization', 'Bearer user')
      .expect(403);

    kitchenService.updateOrderItemStatus.mockRejectedValueOnce(
      new ForbiddenException('Sai chi nhánh'),
    );
    await request(httpServer())
      .patch(`/kitchen/items/${validItemUuid}/status`)
      .set('Authorization', 'Bearer kitchen')
      .send({ status: KitchenItemStatus.PREPARING })
      .expect(403);
  });

  it('returns 400 on invalid UUID or DTO values', async () => {
    await request(httpServer())
      .patch('/kitchen/items/not-uuid/status')
      .set('Authorization', 'Bearer kitchen')
      .send({ status: KitchenItemStatus.PREPARING })
      .expect(400);

    await request(httpServer())
      .patch(`/kitchen/pickup-orders/${validPickupUuid}/status`)
      .set('Authorization', 'Bearer kitchen')
      .send({ status: PickupOrderStatus.COMPLETED })
      .expect(400);
  });

  it('returns 200 on valid kitchen queue and status endpoints', async () => {
    kitchenService.getKitchenQueue.mockResolvedValue({ branchId: 'branch-1', summary: {} });
    await request(httpServer())
      .get('/kitchen/queue')
      .set('Authorization', 'Bearer kitchen')
      .expect(200);

    kitchenService.updateOrderItemStatus.mockResolvedValue({ status: KitchenItemStatus.READY });
    await request(httpServer())
      .patch(`/kitchen/items/${validItemUuid}/status`)
      .set('Authorization', 'Bearer kitchen')
      .send({ status: KitchenItemStatus.READY })
      .expect(200);

    kitchenService.updateOrderBatchStatus.mockResolvedValue({ id: validBatchUuid });
    await request(httpServer())
      .patch(`/kitchen/batches/${validBatchUuid}/status`)
      .set('Authorization', 'Bearer kitchen')
      .send({ status: KitchenItemStatus.PREPARING })
      .expect(200);

    kitchenService.updatePickupOrderStatus.mockResolvedValue({ status: PickupOrderStatus.READY });
    await request(httpServer())
      .patch(`/kitchen/pickup-orders/${validPickupUuid}/status`)
      .set('Authorization', 'Bearer kitchen')
      .send({ status: PickupOrderStatus.READY })
      .expect(200);
  });
});
