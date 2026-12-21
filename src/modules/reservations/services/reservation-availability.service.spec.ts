import { BadRequestException, NotFoundException } from '@nestjs/common';
import { RestaurantBranchStatus, RestaurantTableStatus } from '@prisma/client';
import {
  BranchContext,
  BranchTable,
  ReservationAvailabilityService,
} from './reservation-availability.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { addDaysToDateString, getLocalNow, toDateOnly } from '../helpers/reservation.helper';

const futureDate = addDaysToDateString(getLocalNow().date, 3);
const futureDayOfWeek = toDateOnly(futureDate).getUTCDay();

function makeTable(id: string, capacity: number): BranchTable {
  return {
    id,
    branchId: 'branch-1',
    tableTypeId: `tt-${capacity}`,
    tableNumber: id.toUpperCase(),
    floor: 1,
    isActive: true,
    status: RestaurantTableStatus.AVAILABLE,
    positionX: null,
    positionY: null,
    note: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    tableType: {
      id: `tt-${capacity}`,
      name: `Bàn ${capacity}`,
      capacity,
      description: null,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  } as unknown as BranchTable;
}

function makeBranch(overrides: Partial<BranchContext> = {}): BranchContext {
  return {
    id: 'branch-1',
    name: 'FoodHub Q1',
    phone: '0909000111',
    status: RestaurantBranchStatus.ACTIVE,
    openingTime: '09:00',
    closingTime: '22:00',
    slotDurationMinutes: 90,
    operatingHours: [],
    tables: [makeTable('t1', 4), makeTable('t2', 4)],
    ...overrides,
  } as unknown as BranchContext;
}

describe('ReservationAvailabilityService', () => {
  const prisma = {
    restaurantBranch: { findUnique: jest.fn() },
    reservation: { findMany: jest.fn() },
  };
  let service: ReservationAvailabilityService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new ReservationAvailabilityService(prisma as unknown as PrismaService);
  });

  describe('getBranchContext', () => {
    it('throws NotFoundException when branch is missing or inactive', async () => {
      prisma.restaurantBranch.findUnique.mockResolvedValueOnce(null);
      await expect(service.getBranchContext('missing')).rejects.toThrow(NotFoundException);

      prisma.restaurantBranch.findUnique.mockResolvedValueOnce(
        makeBranch({ status: RestaurantBranchStatus.INACTIVE }),
      );
      await expect(service.getBranchContext('branch-1')).rejects.toThrow(NotFoundException);
    });
  });

  describe('validateBookingTime', () => {
    it('rejects past dates, dates beyond max advance window, and closed holiday/day', () => {
      const now = getLocalNow();
      const branch = makeBranch({
        operatingHours: [
          {
            id: 'oh-1',
            branchId: 'branch-1',
            dayOfWeek: futureDayOfWeek,
            isOpen: false,
            openTime: '09:00',
            closeTime: '22:00',
          },
        ] as unknown as BranchContext['operatingHours'],
      });

      expect(() =>
        service.validateBookingTime(branch, addDaysToDateString(now.date, -1), '12:00'),
      ).toThrow(BadRequestException);
      expect(() =>
        service.validateBookingTime(branch, addDaysToDateString(now.date, 30), '12:00'),
      ).toThrow(BadRequestException);
      expect(() => service.validateBookingTime(branch, futureDate, '12:00')).toThrow(
        'không mở cửa',
      );
    });

    it('rejects closed hours and off-step booking times', () => {
      const branch = makeBranch();
      expect(() => service.validateBookingTime(branch, futureDate, '08:00')).toThrow(
        BadRequestException,
      );
      expect(() => service.validateBookingTime(branch, futureDate, '21:00')).toThrow(
        BadRequestException,
      );
      expect(() => service.validateBookingTime(branch, futureDate, '12:15')).toThrow(
        'khung giờ gợi ý',
      );
    });

    it('accepts valid slot within operating hours', () => {
      const branch = makeBranch();
      const window = service.validateBookingTime(branch, futureDate, '18:00', 120);
      expect(window).toEqual({
        isOpen: true,
        openTime: '09:00',
        closeTime: '22:00',
        slotDuration: 120,
      });
    });
  });

  describe('filterOverlapping & countRemainingTables', () => {
    it('treats two adjacent slots as non-overlapping and overlapping slots as conflicting', () => {
      const existing = [
        {
          id: 'r1',
          tableId: 't1',
          reservationTables: [{ tableId: 't1' }],
          userId: 'u1',
          customerPhone: '0901111222',
          guestCount: 4,
          reservationTime: '18:00',
          slotDurationMinutes: 90,
        },
      ];

      // 19:30 starts exactly when 18:00 + 90m ends -> adjacent, no overlap
      expect(service.filterOverlapping(existing, 19 * 60 + 30, 90)).toHaveLength(0);
      // 19:00 overlaps 18:00-19:30
      expect(service.filterOverlapping(existing, 19 * 60, 90)).toHaveLength(1);
    });

    it('counts remaining tables including unassigned and combinable groups', () => {
      const tables = [makeTable('t1', 4), makeTable('t2', 4)];
      const reservations = [
        {
          id: 'r1',
          tableId: 't1',
          reservationTables: [{ tableId: 't1' }],
          userId: 'u1',
          customerPhone: '0901111222',
          guestCount: 4,
          reservationTime: '18:00',
          slotDurationMinutes: 90,
        },
        {
          id: 'r2',
          tableId: null,
          reservationTables: [],
          userId: 'u2',
          customerPhone: '0903333444',
          guestCount: 2,
          reservationTime: '18:00',
          slotDurationMinutes: 90,
        },
      ];

      expect(service.countRemainingTables(tables, reservations, 4, 18 * 60, 90)).toBe(0);
      expect(service.countRemainingTables(tables, [], 6, 18 * 60, 90)).toBe(1);
    });
  });

  describe('getAvailableSlots', () => {
    it('returns empty slots for closed day, out-of-range date, or excessive guest count', async () => {
      prisma.restaurantBranch.findUnique.mockResolvedValueOnce(
        makeBranch({
          operatingHours: [
            {
              id: 'oh-1',
              branchId: 'branch-1',
              dayOfWeek: futureDayOfWeek,
              isOpen: false,
              openTime: '09:00',
              closeTime: '22:00',
            },
          ] as unknown as BranchContext['operatingHours'],
        }),
      );
      const closed = await service.getAvailableSlots({
        branchId: 'branch-1',
        date: futureDate,
        guestCount: 2,
      });
      expect(closed.slots).toEqual([]);

      prisma.restaurantBranch.findUnique.mockResolvedValueOnce(makeBranch());
      const outOfRange = await service.getAvailableSlots({
        branchId: 'branch-1',
        date: addDaysToDateString(getLocalNow().date, 40),
        guestCount: 2,
      });
      expect(outOfRange.slots).toEqual([]);

      prisma.restaurantBranch.findUnique.mockResolvedValueOnce(makeBranch());
      const tooManyGuests = await service.getAvailableSlots({
        branchId: 'branch-1',
        date: futureDate,
        guestCount: 30,
      });
      expect(tooManyGuests.slots).toEqual([]);
    });

    it('calculates remaining table availability across open time slots', async () => {
      prisma.restaurantBranch.findUnique.mockResolvedValue(
        makeBranch({ openingTime: '17:00', closingTime: '21:00', slotDurationMinutes: 90 }),
      );
      prisma.reservation.findMany.mockResolvedValue([
        {
          id: 'r1',
          tableId: 't1',
          reservationTables: [{ tableId: 't1' }],
          userId: 'u1',
          customerPhone: '0901111222',
          guestCount: 4,
          reservationTime: '18:00',
          slotDurationMinutes: 90,
        },
      ]);

      const res = await service.getAvailableSlots({
        branchId: 'branch-1',
        date: futureDate,
        guestCount: 4,
      });

      const slot1700 = res.slots.find((s) => s.time === '17:00');
      const slot1930 = res.slots.find((s) => s.time === '19:30');
      expect(slot1700).toEqual({ time: '17:00', isAvailable: true, remainingTables: 1 });
      expect(slot1930).toEqual({ time: '19:30', isAvailable: true, remainingTables: 2 });
    });

    it('excludes currently OCCUPIED tables from near-now slots today while keeping later slots', async () => {
      jest.useFakeTimers();
      try {
        jest.setSystemTime(new Date('2026-12-21T05:00:00.000Z')); // 12:00 VN
        const occupiedTable = { ...makeTable('t1', 4), status: RestaurantTableStatus.OCCUPIED };
        prisma.restaurantBranch.findUnique.mockResolvedValue(
          makeBranch({
            openingTime: '09:00',
            closingTime: '22:00',
            slotDurationMinutes: 90,
            tables: [occupiedTable, makeTable('t2', 4)],
          }),
        );
        prisma.reservation.findMany.mockResolvedValue([]);

        const res = await service.getAvailableSlots({
          branchId: 'branch-1',
          date: '2026-12-21',
          guestCount: 4,
        });

        const nearSlot = res.slots.find((s) => s.time === '13:00');
        const laterSlot = res.slots.find((s) => s.time === '14:00');
        expect(nearSlot).toEqual({ time: '13:00', isAvailable: true, remainingTables: 1 });
        expect(laterSlot).toEqual({ time: '14:00', isAvailable: true, remainingTables: 2 });
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
