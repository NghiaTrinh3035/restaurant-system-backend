import {
  ExecutionContext,
  ForbiddenException,
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { RestaurantTableStatus, Role } from '@prisma/client';
import request from 'supertest';
import { JwtAuthGuard } from 'src/core/common/guards/jwt-auth.guard';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';
import { TableLockService } from '../services/table-lock.service';
import { TablesService } from '../services/tables.service';
import { TablesController } from './tables.controller';

const validBranchUuid = '11111111-1111-4111-8111-111111111111';
const validTableUuid = '22222222-2222-4222-8222-222222222222';
const validTypeUuid = '33333333-3333-4333-8333-333333333333';

const usersByToken: Record<string, ICurrentUser> = {
  user: { id: 'u1', email: 'u@foodhub.vn', role: Role.USER, branchId: null },
  staff: { id: 's1', email: 's@foodhub.vn', role: Role.STAFF, branchId: validBranchUuid },
  admin: { id: 'a1', email: 'a@foodhub.vn', role: Role.ADMIN, branchId: null },
};

describe('TablesController (HTTP)', () => {
  let app: INestApplication;
  const tablesService = {
    createTableType: jest.fn(),
    getTableTypes: jest.fn(),
    getTableTypeById: jest.fn(),
    updateTableType: jest.fn(),
    deleteTableType: jest.fn(),
    createRestaurantTable: jest.fn(),
    bulkCreateRestaurantTables: jest.fn(),
    getRestaurantTables: jest.fn(),
    getTableTurnoverStats: jest.fn(),
    bulkCleanTables: jest.fn(),
    getRestaurantTablesByBranch: jest.fn(),
    getRestaurantTableById: jest.fn(),
    updateTableStatus: jest.fn(),
    updateRestaurantTable: jest.fn(),
    deleteRestaurantTable: jest.fn(),
  };
  const tableLockService = {
    searchAvailableTables: jest.fn(),
  };

  const httpServer = () => app.getHttpServer() as Parameters<typeof request>[0];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [TablesController],
      providers: [
        { provide: TablesService, useValue: tablesService },
        { provide: TableLockService, useValue: tableLockService },
      ],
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
    await request(httpServer()).get('/tables').expect(401);
    await request(httpServer()).post('/tables').send({}).expect(401);

    await request(httpServer())
      .post('/tables')
      .set('Authorization', 'Bearer staff')
      .send({ branchId: validBranchUuid, tableTypeId: validTypeUuid, tableNumber: 'B01', floor: 1 })
      .expect(403);

    await request(httpServer())
      .get('/tables')
      .set('Authorization', 'Bearer user')
      .expect(403);

    tablesService.getRestaurantTablesByBranch.mockRejectedValueOnce(
      new ForbiddenException('Sai chi nhánh'),
    );
    await request(httpServer())
      .get(`/tables/branch/${validBranchUuid}`)
      .set('Authorization', 'Bearer staff')
      .expect(403);
  });

  it('returns 400 on invalid UUID or DTO validation failures', async () => {
    await request(httpServer())
      .get('/tables/not-a-uuid')
      .set('Authorization', 'Bearer staff')
      .expect(400);

    await request(httpServer())
      .patch(`/tables/${validTableUuid}/status`)
      .set('Authorization', 'Bearer staff')
      .send({ status: 'UNKNOWN_STATUS' })
      .expect(400);

    await request(httpServer())
      .post('/tables')
      .set('Authorization', 'Bearer admin')
      .send({ branchId: 'bad', floor: 0 })
      .expect(400);
  });

  it('handles 200/201 success paths for admin, staff and public search', async () => {
    tablesService.createRestaurantTable.mockResolvedValue({ id: validTableUuid });
    await request(httpServer())
      .post('/tables')
      .set('Authorization', 'Bearer admin')
      .send({
        branchId: validBranchUuid,
        tableTypeId: validTypeUuid,
        tableNumber: 'F1-01',
        floor: 1,
      })
      .expect(201);

    tablesService.updateTableStatus.mockResolvedValue({
      id: validTableUuid,
      status: RestaurantTableStatus.AVAILABLE,
    });
    await request(httpServer())
      .patch(`/tables/${validTableUuid}/status`)
      .set('Authorization', 'Bearer staff')
      .send({ status: RestaurantTableStatus.AVAILABLE })
      .expect(200);

    tablesService.bulkCleanTables.mockResolvedValue({ count: 2 });
    await request(httpServer())
      .patch(`/tables/branch/${validBranchUuid}/bulk-clean`)
      .set('Authorization', 'Bearer staff')
      .send({ tableIds: [validTableUuid] })
      .expect(200);

    tableLockService.searchAvailableTables.mockResolvedValue([]);
    await request(httpServer())
      .get(
        `/tables/search-available?branchId=${validBranchUuid}&date=2026-12-25&time=18:00&partySize=4`,
      )
      .expect(200);
  });
});
