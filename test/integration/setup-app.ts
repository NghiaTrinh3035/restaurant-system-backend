import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test, TestingModule } from '@nestjs/testing';
import { RestaurantBranchStatus, RestaurantTableStatus, Role } from '@prisma/client';
import cookieParser from 'cookie-parser';
import type Redis from 'ioredis';
import { AppModule } from 'src/app.module';
import { GlobalExceptionFilter } from 'src/core/common/filters/global-exception.filter';
import { TransformInterceptor } from 'src/core/common/interceptors/transform.interceptor';
import { AuthJwtService } from 'src/core/security/jwt/auth-jwt.service';
import { MailService } from 'src/mail/mail.service';
import {
  MomoCreatePaymentInput,
  MomoGatewayService,
} from 'src/modules/payments/services/momo-gateway.service';
import {
  SepayCreatePaymentInput,
  SepayGatewayService,
  SepayOrderDetailResult,
} from 'src/modules/payments/services/sepay-gateway.service';
import {
  UploadedImagePayload,
  UploadsService,
} from 'src/modules/uploads/uploads.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { REDIS_CLIENT } from 'src/redis/redis.module';
import {
  assertSafeTestDatabaseUrl,
  assertSafeTestRedisHost,
} from './test-env.guard';

const ALL_TABLES_SQL = [
  'order_items',
  'order_batches',
  'invoices',
  'payment_transactions',
  'pickup_order_items',
  'pickup_orders',
  'reservation_orders',
  'reservation_tables',
  'reviews',
  'reservations',
  'notifications',
  'refresh_tokens',
  'branch_menu_items',
  'menu_items',
  'menu_categories',
  'restaurant_tables',
  'table_types',
  'branch_operating_hours',
  'users',
  'restaurant_branches',
  'wards',
  'provinces',
].join(', ');

export interface IntegrationTestContext {
  app: NestExpressApplication;
  prisma: PrismaService;
  redis: Redis;
  authJwt: AuthJwtService;
  close: () => Promise<void>;
}

export interface SeededIntegrationFixtures {
  branchA: { id: string; name: string };
  branchB: { id: string; name: string };
  tableType4: { id: string };
  tableA1: { id: string; tableNumber: string };
  tableB1: { id: string; tableNumber: string };
  menuItem1: { id: string; name: string; price: number };
  menuItem2: { id: string; name: string; price: number };
  customer1: { id: string; email: string; token: string };
  customer2: { id: string; email: string; token: string };
  staffA: { id: string; email: string; branchId: string; token: string };
  staffB: { id: string; email: string; branchId: string; token: string };
}

class StubMomoGatewayService extends MomoGatewayService {
  constructor(configService: ConfigService) {
    super(configService);
  }

  override createPayment(input: MomoCreatePaymentInput): Promise<string> {
    return Promise.resolve(`https://momo.test/pay/${input.transactionCode}`);
  }
}

class StubSepayGatewayService extends SepayGatewayService {
  constructor(configService: ConfigService) {
    super(configService);
  }

  override createPayment(input: SepayCreatePaymentInput): Promise<string> {
    return Promise.resolve(`https://sepay.test/checkout/${input.transactionCode}`);
  }

  override fetchOrderStatus(): Promise<SepayOrderDetailResult | null> {
    return Promise.resolve(null);
  }
}

function createMailServiceStub(): Pick<
  MailService,
  | 'sendMail'
  | 'sendOtpEmail'
  | 'sendReservationConfirmedEmail'
  | 'sendReservationReminderEmail'
  | 'sendPickupOrderInvoiceEmail'
  | 'sendPickupOrderPreparingEmail'
  | 'sendPickupOrderReminderEmail'
  | 'sendPickupOrderReadyEmail'
  | 'sendReservationInvoiceEmail'
> {
  const noop = (): Promise<void> => Promise.resolve();
  return {
    sendMail: noop,
    sendOtpEmail: noop,
    sendReservationConfirmedEmail: noop,
    sendReservationReminderEmail: noop,
    sendPickupOrderInvoiceEmail: noop,
    sendPickupOrderPreparingEmail: noop,
    sendPickupOrderReminderEmail: noop,
    sendPickupOrderReadyEmail: noop,
    sendReservationInvoiceEmail: noop,
  };
}

function createUploadsServiceStub(): Pick<UploadsService, 'uploadImage'> {
  return {
    uploadImage: (): Promise<UploadedImagePayload> =>
      Promise.resolve({
        url: 'https://cloudinary.test/foodhub-test/sample.png',
        publicId: 'foodhub-test/sample',
        width: 100,
        height: 100,
        format: 'png',
        bytes: 1024,
      }),
  };
}

export async function createIntegrationApp(): Promise<IntegrationTestContext> {
  assertSafeTestDatabaseUrl();
  assertSafeTestRedisHost();
  process.env.TZ = 'Asia/Ho_Chi_Minh';

  const moduleFixture: TestingModule = await Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(MomoGatewayService)
    .useFactory({
      inject: [ConfigService],
      factory: (configService: ConfigService) =>
        new StubMomoGatewayService(configService),
    })
    .overrideProvider(SepayGatewayService)
    .useFactory({
      inject: [ConfigService],
      factory: (configService: ConfigService) =>
        new StubSepayGatewayService(configService),
    })
    .overrideProvider(MailService)
    .useValue(createMailServiceStub())
    .overrideProvider(UploadsService)
    .useValue(createUploadsServiceStub())
    .compile();

  const app = moduleFixture.createNestApplication<NestExpressApplication>();
  app.set('trust proxy', 1);
  app.use(cookieParser());
  app.setGlobalPrefix('api');
  app.useGlobalInterceptors(new TransformInterceptor(app.get(Reflector)));
  app.useGlobalFilters(new GlobalExceptionFilter());
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  await app.listen(0);

  const prisma = app.get(PrismaService);
  const redis = app.get<Redis>(REDIS_CLIENT);
  const authJwt = app.get(AuthJwtService);

  return {
    app,
    prisma,
    redis,
    authJwt,
    close: async () => {
      await app.close();
      if (redis.status !== 'end') {
        await redis.quit();
      }
    },
  };
}

export async function resetTestState(
  prisma: PrismaService,
  redis: Redis,
): Promise<void> {
  assertSafeTestDatabaseUrl();
  assertSafeTestRedisHost();
  await prisma.$executeRawUnsafe(
    `TRUNCATE TABLE ${ALL_TABLES_SQL} RESTART IDENTITY CASCADE`,
  );
  await redis.flushdb();
}

async function createFullDayOperatingHours(
  prisma: PrismaService,
  branchId: string,
): Promise<void> {
  await prisma.branchOperatingHours.createMany({
    data: Array.from({ length: 7 }, (_, dayOfWeek) => ({
      branchId,
      dayOfWeek,
      openTime: '08:00',
      closeTime: '22:00',
      isOpen: true,
    })),
  });
}

export async function seedIntegrationFixtures(
  prisma: PrismaService,
  authJwt: AuthJwtService,
): Promise<SeededIntegrationFixtures> {
  assertSafeTestDatabaseUrl();

  const branchA = await prisma.restaurantBranch.create({
    data: {
      name: 'FoodHub Test Branch A',
      streetAddress: '100 Nguyen Hue',
      phone: '0901000001',
      latitude: 10.7769,
      longitude: 106.7009,
      openingTime: '08:00',
      closingTime: '22:00',
      slotDurationMinutes: 90,
      status: RestaurantBranchStatus.ACTIVE,
    },
    select: { id: true, name: true },
  });

  const branchB = await prisma.restaurantBranch.create({
    data: {
      name: 'FoodHub Test Branch B',
      streetAddress: '200 Le Loi',
      phone: '0901000002',
      latitude: 10.772,
      longitude: 106.698,
      openingTime: '08:00',
      closingTime: '22:00',
      slotDurationMinutes: 90,
      status: RestaurantBranchStatus.ACTIVE,
    },
    select: { id: true, name: true },
  });

  await Promise.all([
    createFullDayOperatingHours(prisma, branchA.id),
    createFullDayOperatingHours(prisma, branchB.id),
  ]);

  const tableType4 = await prisma.tableType.create({
    data: {
      name: 'Standard 4 Seats',
      capacity: 4,
    },
    select: { id: true },
  });

  const tableA1 = await prisma.restaurantTable.create({
    data: {
      branchId: branchA.id,
      tableTypeId: tableType4.id,
      tableNumber: 'A01',
      floor: 1,
      status: RestaurantTableStatus.AVAILABLE,
      isActive: true,
    },
    select: { id: true, tableNumber: true },
  });

  const tableB1 = await prisma.restaurantTable.create({
    data: {
      branchId: branchB.id,
      tableTypeId: tableType4.id,
      tableNumber: 'B01',
      floor: 1,
      status: RestaurantTableStatus.AVAILABLE,
      isActive: true,
    },
    select: { id: true, tableNumber: true },
  });

  const category = await prisma.menuCategory.create({
    data: {
      name: 'Main Dishes',
      isActive: true,
      order: 1,
    },
    select: { id: true },
  });

  const item1Record = await prisma.menuItem.create({
    data: {
      categoryId: category.id,
      name: 'Shaking Beef',
      price: 150000,
      isAvailable: true,
      isActive: true,
    },
    select: { id: true, name: true, price: true },
  });

  const item2Record = await prisma.menuItem.create({
    data: {
      categoryId: category.id,
      name: 'Fresh Orange Juice',
      price: 50000,
      isAvailable: true,
      isActive: true,
    },
    select: { id: true, name: true, price: true },
  });

  await prisma.branchMenuItem.createMany({
    data: [
      {
        branchId: branchA.id,
        menuItemId: item1Record.id,
        isActive: true,
        isAvailable: true,
      },
      {
        branchId: branchA.id,
        menuItemId: item2Record.id,
        isActive: true,
        isAvailable: true,
      },
      {
        branchId: branchB.id,
        menuItemId: item1Record.id,
        isActive: true,
        isAvailable: true,
      },
    ],
  });

  const [customer1, customer2, staffA, staffB] = await Promise.all([
    prisma.user.create({
      data: {
        fullName: 'Customer One',
        email: 'customer1@foodhub.test',
        role: Role.USER,
        isActive: true,
      },
      select: { id: true, email: true, role: true },
    }),
    prisma.user.create({
      data: {
        fullName: 'Customer Two',
        email: 'customer2@foodhub.test',
        role: Role.USER,
        isActive: true,
      },
      select: { id: true, email: true, role: true },
    }),
    prisma.user.create({
      data: {
        fullName: 'Staff Branch A',
        email: 'staffa@foodhub.test',
        role: Role.STAFF,
        branchId: branchA.id,
        isActive: true,
      },
      select: { id: true, email: true, role: true, branchId: true },
    }),
    prisma.user.create({
      data: {
        fullName: 'Staff Branch B',
        email: 'staffb@foodhub.test',
        role: Role.STAFF,
        branchId: branchB.id,
        isActive: true,
      },
      select: { id: true, email: true, role: true, branchId: true },
    }),
  ]);

  const signToken = (user: { id: string; email: string; role: Role }) =>
    authJwt.generateAccessToken({
      sub: user.id,
      email: user.email,
      role: user.role,
    });

  return {
    branchA,
    branchB,
    tableType4,
    tableA1,
    tableB1,
    menuItem1: {
      id: item1Record.id,
      name: item1Record.name,
      price: Number(item1Record.price),
    },
    menuItem2: {
      id: item2Record.id,
      name: item2Record.name,
      price: Number(item2Record.price),
    },
    customer1: { ...customer1, token: signToken(customer1) },
    customer2: { ...customer2, token: signToken(customer2) },
    staffA: {
      id: staffA.id,
      email: staffA.email,
      branchId: branchA.id,
      token: signToken(staffA),
    },
    staffB: {
      id: staffB.id,
      email: staffB.email,
      branchId: branchB.id,
      token: signToken(staffB),
    },
  };
}
