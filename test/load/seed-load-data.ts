import { writeFileSync } from 'fs';
import { join } from 'path';
import {
  PrismaClient,
  RestaurantBranchStatus,
  RestaurantTableStatus,
  Role,
} from '@prisma/client';
import { assertSafeTestDatabaseUrl } from '../integration/test-env.guard';

const LOAD_BRANCH_ID = '10000000-0000-4000-8000-000000000001';
const LOAD_TABLE_TYPE_ID = '10000000-0000-4000-8000-000000000002';
const LOAD_CATEGORY_ID = '10000000-0000-4000-8000-000000000003';
const LOAD_USER_ID = '10000000-0000-4000-8000-000000000004';
const TABLE_COUNT = 100;
const SLOT_DAYS = 14;
const SLOT_TIMES = ['09:00', '11:00', '13:00', '15:00', '17:00', '19:00'];

function formatVietnamDate(offsetDays: number): string {
  const target = new Date(Date.now() + offsetDays * 86_400_000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(target);
  const get = (type: string): string =>
    parts.find((p) => p.type === type)?.value ?? '01';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

async function seedLoadData(): Promise<void> {
  assertSafeTestDatabaseUrl();

  const prisma = new PrismaClient();
  try {
    await prisma.$connect();

    await prisma.reservation.deleteMany({ where: { branchId: LOAD_BRANCH_ID } });
    await prisma.branchMenuItem.deleteMany({ where: { branchId: LOAD_BRANCH_ID } });
    await prisma.branchOperatingHours.deleteMany({
      where: { branchId: LOAD_BRANCH_ID },
    });

    await prisma.restaurantBranch.upsert({
      where: { id: LOAD_BRANCH_ID },
      update: {
        status: RestaurantBranchStatus.ACTIVE,
        openingTime: '08:00',
        closingTime: '22:00',
        slotDurationMinutes: 90,
      },
      create: {
        id: LOAD_BRANCH_ID,
        name: 'FoodHub Load Test Branch',
        streetAddress: '1 Load Test Street',
        phone: '0900000000',
        latitude: 10.7769,
        longitude: 106.7009,
        openingTime: '08:00',
        closingTime: '22:00',
        slotDurationMinutes: 90,
        status: RestaurantBranchStatus.ACTIVE,
      },
    });

    await prisma.branchOperatingHours.createMany({
      data: Array.from({ length: 7 }, (_, dayOfWeek) => ({
        branchId: LOAD_BRANCH_ID,
        dayOfWeek,
        openTime: '08:00',
        closeTime: '22:00',
        isOpen: true,
      })),
    });

    await prisma.tableType.upsert({
      where: { id: LOAD_TABLE_TYPE_ID },
      update: { capacity: 4 },
      create: {
        id: LOAD_TABLE_TYPE_ID,
        name: 'Load Test 4 Seats',
        capacity: 4,
      },
    });

    const tableIds: string[] = [];
    for (let i = 1; i <= TABLE_COUNT; i++) {
      const tableId = `10000000-0000-4000-8100-${String(i).padStart(12, '0')}`;
      tableIds.push(tableId);
      await prisma.restaurantTable.upsert({
        where: { id: tableId },
        update: {
          status: RestaurantTableStatus.AVAILABLE,
          isActive: true,
        },
        create: {
          id: tableId,
          branchId: LOAD_BRANCH_ID,
          tableTypeId: LOAD_TABLE_TYPE_ID,
          tableNumber: `L${String(i).padStart(3, '0')}`,
          floor: Math.ceil(i / 25),
          status: RestaurantTableStatus.AVAILABLE,
          isActive: true,
        },
      });
    }

    await prisma.menuCategory.upsert({
      where: { id: LOAD_CATEGORY_ID },
      update: { isActive: true },
      create: {
        id: LOAD_CATEGORY_ID,
        name: 'Load Test Category',
        isActive: true,
        order: 1,
      },
    });

    const menuItems = [
      { idx: 1, name: 'Load Beef Dish', price: 150000 },
      { idx: 2, name: 'Load Chicken Dish', price: 120000 },
      { idx: 3, name: 'Load Seafood Hotpot', price: 280000 },
      { idx: 4, name: 'Load Salad', price: 80000 },
      { idx: 5, name: 'Load Tea', price: 45000 },
    ];
    const menuItemIds: string[] = [];
    for (const item of menuItems) {
      const itemId = `10000000-0000-4000-8200-${String(item.idx).padStart(12, '0')}`;
      menuItemIds.push(itemId);
      await prisma.menuItem.upsert({
        where: { id: itemId },
        update: { isActive: true, isAvailable: true },
        create: {
          id: itemId,
          categoryId: LOAD_CATEGORY_ID,
          name: item.name,
          price: item.price,
          isActive: true,
          isAvailable: true,
        },
      });
      await prisma.branchMenuItem.create({
        data: {
          branchId: LOAD_BRANCH_ID,
          menuItemId: itemId,
          isActive: true,
          isAvailable: true,
        },
      });
    }

    await prisma.user.upsert({
      where: { id: LOAD_USER_ID },
      update: { isActive: true },
      create: {
        id: LOAD_USER_ID,
        fullName: 'Load Test Customer',
        email: 'loadtest@foodhub.test',
        role: Role.USER,
        isActive: true,
      },
    });

    const dates = Array.from({ length: SLOT_DAYS }, (_, idx) =>
      formatVietnamDate(idx + 1),
    );
    const outPath =
      process.env.LOAD_SEED_OUT && process.env.LOAD_SEED_OUT.trim() !== ''
        ? process.env.LOAD_SEED_OUT.trim()
        : join(__dirname, 'load-seed.json');

    const manifest = {
      branchId: LOAD_BRANCH_ID,
      tableIds,
      menuItemIds,
      userId: LOAD_USER_ID,
      dates,
      times: SLOT_TIMES,
    };

    writeFileSync(outPath, JSON.stringify(manifest, null, 2), 'utf8');
    console.log(
      `Seeded load test data: branch=${LOAD_BRANCH_ID}, tables=${tableIds.length}, dates=${dates.length}, out=${outPath}`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

void seedLoadData().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
