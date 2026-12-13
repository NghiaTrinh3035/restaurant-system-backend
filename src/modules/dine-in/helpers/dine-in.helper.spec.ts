import { BadRequestException } from '@nestjs/common';
import { buildDineInOrderLines } from './dine-in.helper';
import {
  generatePickupCode,
  minutesToTimeString,
  timeStringToMinutes,
  toDateOnly,
} from '../../pickup-orders/helpers/pickup-order.helper';
import {
  generateDailyTimeSlots,
  getReservationTableIds,
} from '../../reservations/helpers/reservation.helper';

describe('Dine-In, Pickup & Reservation Helpers', () => {
  it('computes dine-in batch totals using branch priceOverride when present', () => {
    const result = buildDineInOrderLines(
      [
        { menuItemId: 'm1', quantity: 2, note: ' Ít cay ' },
        { menuItemId: 'm2', quantity: 1 },
      ],
      [
        {
          menuItemId: 'm1',
          priceOverride: 55000,
          menuItem: { name: 'Phở Bò', price: 60000 },
        },
        {
          menuItemId: 'm2',
          priceOverride: null,
          menuItem: { name: 'Trà Đá', price: 10000 },
        },
      ],
    );

    expect(result.batchTotal).toBe(120000);
    expect(result.orderLines[0]).toEqual({
      menuItemId: 'm1',
      quantity: 2,
      unitPrice: 55000,
      subtotal: 110000,
      note: 'Ít cay',
    });
  });

  it('rejects out-of-stock or inactive branch menu item', () => {
    expect(() =>
      buildDineInOrderLines([{ menuItemId: 'missing', quantity: 1 }], []),
    ).toThrow(BadRequestException);
  });

  it('generates valid pickup codes, UTC date-only dates and daily time slots', () => {
    expect(generatePickupCode('2026-12-12')).toMatch(/^PU-20261212-[A-Z0-9]{4}$/);
    expect(timeStringToMinutes('18:30')).toBe(1110);
    expect(minutesToTimeString(1110)).toBe('18:30');
    expect(toDateOnly('2026-12-12').toISOString()).toBe('2026-12-12T00:00:00.000Z');

    const slots = generateDailyTimeSlots('09:00', '12:00', 90, 30);
    expect(slots).toEqual(['09:00', '09:30', '10:00', '10:30']);
    expect(generateDailyTimeSlots('22:00', '23:00', 90, 30)).toEqual([]);

    expect(
      getReservationTableIds({
        tableId: 't1',
        reservationTables: [{ tableId: 't1' }, { tableId: 't2' }],
      }),
    ).toEqual(['t1', 't2']);
  });
});
