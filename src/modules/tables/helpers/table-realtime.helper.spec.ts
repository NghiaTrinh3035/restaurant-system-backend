import { ReservationStatus, RestaurantTableStatus } from '@prisma/client';
import {
  buildCurrentReservationMap,
  buildNextReservationMap,
  buildTableTurnoverSummary,
  computeEstimatedEndTime,
  isSeatedReservationExpired,
  mapTablesWithRealtimeMeta,
} from './table-realtime.helper';

describe('table-realtime.helper', () => {
  describe('computeEstimatedEndTime', () => {
    it('adds slotDurationMinutes to reservationTime', () => {
      expect(computeEstimatedEndTime('18:30', 90)).toBe('20:00');
      expect(computeEstimatedEndTime('11:15', 120)).toBe('13:15');
    });

    it('defaults to 90 minutes when slotDurationMinutes is missing or invalid', () => {
      expect(computeEstimatedEndTime('12:00', null)).toBe('13:30');
      expect(computeEstimatedEndTime('12:00', 0)).toBe('13:30');
    });

    it('wraps cleanly past midnight', () => {
      expect(computeEstimatedEndTime('23:00', 90)).toBe('00:30');
    });
  });

  describe('isSeatedReservationExpired', () => {
    it('returns false while same-day reservation is still within slot duration', () => {
      expect(
        isSeatedReservationExpired(
          {
            reservationDate: new Date('2026-12-04T00:00:00.000Z'),
            reservationTime: '11:00',
            slotDurationMinutes: 60,
            updatedAt: new Date('2026-12-04T04:05:00.000Z'), // 11:05 ICT
          },
          { date: '2026-12-04', minutes: 11 * 60 + 50 },
        ),
      ).toBe(false);
    });

    it('returns true when same-day reservation reaches expected end time', () => {
      expect(
        isSeatedReservationExpired(
          {
            reservationDate: new Date('2026-12-04T00:00:00.000Z'),
            reservationTime: '11:00',
            slotDurationMinutes: 60,
            updatedAt: new Date('2026-12-04T04:00:00.000Z'), // 11:00 ICT
          },
          { date: '2026-12-04', minutes: 12 * 60 },
        ),
      ).toBe(true);
    });

    it('handles cross-midnight reservations accurately without premature expiry', () => {
      const lateNightRes = {
        reservationDate: new Date('2026-12-03T00:00:00.000Z'),
        reservationTime: '23:30',
        slotDurationMinutes: 90, // ends 01:00 next day
        updatedAt: new Date('2026-12-03T16:30:00.000Z'), // 23:30 ICT
      };
      expect(
        isSeatedReservationExpired(lateNightRes, { date: '2026-12-04', minutes: 30 }),
      ).toBe(false);
      expect(
        isSeatedReservationExpired(lateNightRes, { date: '2026-12-04', minutes: 60 }),
      ).toBe(true);
    });

    it('expires overdue SEATED reservations from previous days', () => {
      expect(
        isSeatedReservationExpired(
          {
            reservationDate: new Date('2026-11-22T00:00:00.000Z'),
            reservationTime: '17:00',
            slotDurationMinutes: 60,
            updatedAt: new Date('2026-11-22T05:46:42.509Z'),
          },
          { date: '2026-12-04', minutes: 11 * 60 + 35 },
        ),
      ).toBe(true);
    });

    it('returns false for future-date reservations', () => {
      expect(
        isSeatedReservationExpired(
          {
            reservationDate: new Date('2026-12-05T00:00:00.000Z'),
            reservationTime: '10:00',
            slotDurationMinutes: 60,
          },
          { date: '2026-12-04', minutes: 18 * 60 },
        ),
      ).toBe(false);
    });
  });

  describe('buildCurrentReservationMap & buildNextReservationMap', () => {
    const sampleReservations = [
      {
        id: 'res-seated',
        reservationCode: 'RES-20261204-AAAA',
        tableId: 't-1',
        reservationTables: [{ tableId: 't-1' }, { tableId: 't-2' }],
        reservationTime: '11:00',
        slotDurationMinutes: 90,
        customerName: 'Nguyen Van A',
        guestCount: 6,
        status: ReservationStatus.SEATED,
      },
      {
        id: 'res-expired-pending',
        reservationCode: 'RES-20261204-OLD1',
        tableId: 't-3',
        reservationTables: [],
        reservationTime: '09:00',
        slotDurationMinutes: 90,
        customerName: 'Past Guest',
        guestCount: 2,
        status: ReservationStatus.CONFIRMED,
      },
      {
        id: 'res-upcoming',
        reservationCode: 'RES-20261204-BBBB',
        tableId: 't-1',
        reservationTables: [{ tableId: 't-1' }],
        reservationTime: '13:00',
        slotDurationMinutes: 120,
        customerName: 'Tran Thi B',
        guestCount: 4,
        status: ReservationStatus.CONFIRMED,
      },
    ];

    it('maps SEATED reservations to all assigned tables with estimatedEndTime', () => {
      const currentMap = buildCurrentReservationMap(sampleReservations, true);
      expect(currentMap.size).toBe(2);
      expect(currentMap.get('t-1')).toEqual({
        id: 'res-seated',
        reservationCode: 'RES-20261204-AAAA',
        reservationTime: '11:00',
        estimatedEndTime: '12:30',
        slotDurationMinutes: 90,
        customerName: 'Nguyen Van A',
        guestCount: 6,
        status: ReservationStatus.SEATED,
      });
      expect(currentMap.get('t-2')?.estimatedEndTime).toBe('12:30');
    });

    it('maps only non-SEATED reservations whose expected end time is still after nowMinutes', () => {
      // now = 11:30 (690 mins): 09:00 + 90m = 10:30 (excluded), 13:00 + 120m = 15:00 (included)
      const nextMap = buildNextReservationMap(sampleReservations, 11 * 60 + 30, true);
      expect(nextMap.has('t-3')).toBe(false);
      expect(nextMap.get('t-1')).toEqual({
        id: 'res-upcoming',
        reservationCode: 'RES-20261204-BBBB',
        reservationTime: '13:00',
        estimatedEndTime: '15:00',
        slotDurationMinutes: 120,
        customerName: 'Tran Thi B',
        guestCount: 4,
        status: ReservationStatus.CONFIRMED,
      });
    });

    it('attaches both currentReservation and nextReservation in turnover and realtime map', () => {
      const currentMap = buildCurrentReservationMap(sampleReservations, true);
      const nextMap = buildNextReservationMap(sampleReservations, 11 * 60 + 30, true);
      const tables = [
        { id: 't-1', branchId: 'b-1', floor: 1, status: RestaurantTableStatus.OCCUPIED },
        { id: 't-4', branchId: 'b-1', floor: 1, status: RestaurantTableStatus.AVAILABLE },
      ];

      const turnover = buildTableTurnoverSummary(tables, [], {}, nextMap, currentMap);
      expect(turnover.floors[0].tables[0].currentReservation?.reservationTime).toBe('11:00');
      expect(turnover.floors[0].tables[0].currentReservation?.estimatedEndTime).toBe('12:30');
      expect(turnover.floors[0].tables[0].nextReservation?.reservationTime).toBe('13:00');
      expect(turnover.floors[0].tables[0].nextReservation?.estimatedEndTime).toBe('15:00');
      expect(turnover.floors[0].tables[1].currentReservation).toBeNull();
      expect(turnover.floors[0].tables[1].nextReservation).toBeNull();

      const realtime = mapTablesWithRealtimeMeta(tables, [], new Map(), nextMap, currentMap);
      expect(realtime[0].currentReservation?.estimatedEndTime).toBe('12:30');
      expect(realtime[0].nextReservation?.estimatedEndTime).toBe('15:00');
      expect(realtime[1].currentReservation).toBeNull();
    });
  });
});
