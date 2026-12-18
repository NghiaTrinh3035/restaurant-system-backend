import { NotificationType, ReservationStatus } from '@prisma/client';
import {
  buildCustomerPaymentFailedNotification,
  buildCustomerPaymentRefundedNotification,
  buildCustomerReservationCancelledNotification,
  buildCustomerReservationConfirmedNotification,
  buildCustomerReservationNoShowNotification,
  buildCustomerReservationReminderNotification,
  buildStaffReservationCancelledNotification,
  buildStaffReservationCreatedNotification,
  ReservationNotificationSource,
} from './notification-templates';

describe('Notification Templates Helpers', () => {
  const baseReservation: ReservationNotificationSource = {
    id: 'res-1',
    reservationCode: 'RES-20261225-01',
    branchId: 'branch-1',
    userId: 'user-1',
    customerName: 'Nguyễn Văn A',
    customerPhone: '0901234567',
    guestCount: 4,
    reservationDate: new Date('2026-12-25T00:00:00.000Z'),
    reservationTime: '18:30',
    status: ReservationStatus.PENDING,
    branch: { name: 'FoodHub Quận 1' },
    table: { tableNumber: 'A01', floor: 1 },
  };

  it('builds staff reservation created and cancelled payloads', () => {
    const created = buildStaffReservationCreatedNotification(baseReservation);
    expect(created.type).toBe(NotificationType.RESERVATION_CREATED);
    expect(created.body).toContain('(Bàn A01)');
    expect(created.link).toBe('/staff/reservations?code=RES-20261225-01');
    expect(created.data).toMatchObject({
      reservationId: 'res-1',
      reservationDate: '2026-12-25',
      tableName: 'A01',
    });

    const createdNoTable = buildStaffReservationCreatedNotification({
      ...baseReservation,
      table: null,
      reservationDate: '2026-12-25',
    });
    expect(createdNoTable.data).toMatchObject({ tableName: null });

    const cancelled = buildStaffReservationCancelledNotification(baseReservation, 'Đổi kế hoạch');
    expect(cancelled.type).toBe(NotificationType.RESERVATION_CANCELLED_BY_CUSTOMER);
    expect(cancelled.body).toContain('— Lý do: Đổi kế hoạch');
    expect(cancelled.data).toMatchObject({
      status: ReservationStatus.CANCELLED,
      reason: 'Đổi kế hoạch',
    });

    const cancelledNoReason = buildStaffReservationCancelledNotification({
      ...baseReservation,
      cancelledReason: null,
    });
    expect(cancelledNoReason.body).not.toContain('Lý do:');
  });

  it('builds customer reservation confirmed, cancelled, no-show, and reminder payloads', () => {
    const confirmed = buildCustomerReservationConfirmedNotification(baseReservation);
    expect(confirmed.type).toBe(NotificationType.RESERVATION_CONFIRMED);
    expect(confirmed.body).toContain('FoodHub Quận 1 tại Bàn A01');
    expect(confirmed.link).toBe('/profile?tab=reservations&code=RES-20261225-01');
    expect(confirmed.data).toMatchObject({
      branchName: 'FoodHub Quận 1',
      guestCount: 4,
      tableName: 'A01',
      status: ReservationStatus.CONFIRMED,
    });

    const cancelled = buildCustomerReservationCancelledNotification(
      { ...baseReservation, branch: null, cancelledReason: 'Hết bàn' },
    );
    expect(cancelled.type).toBe(NotificationType.RESERVATION_CANCELLED);
    expect(cancelled.body).toContain('FoodHub Restaurant');
    expect(cancelled.body).toContain('(Hết bàn)');
    expect(cancelled.data).toMatchObject({ reason: 'Hết bàn' });

    const noShow = buildCustomerReservationNoShowNotification(baseReservation);
    expect(noShow.type).toBe(NotificationType.RESERVATION_NO_SHOW);
    expect(noShow.data).toMatchObject({ status: ReservationStatus.NO_SHOW });

    const reminder = buildCustomerReservationReminderNotification({
      ...baseReservation,
      status: ReservationStatus.CONFIRMED,
    });
    expect(reminder.type).toBe(NotificationType.RESERVATION_REMINDER);
    expect(reminder.data).toMatchObject({
      guestCount: 4,
      status: ReservationStatus.CONFIRMED,
    });
  });

  it('builds payment failed and refunded notifications for both reservation and pickup targets', () => {
    const pickupFailed = buildCustomerPaymentFailedNotification({
      branchId: 'branch-1',
      transactionCode: 'TX-01',
      amount: 120000,
      targetCode: 'PU-01',
      targetType: 'PICKUP',
    });
    expect(pickupFailed.type).toBe(NotificationType.PAYMENT_FAILED);
    expect(pickupFailed.link).toBe('/profile?tab=pickup-orders&code=PU-01');
    expect(pickupFailed.body).toContain('đơn mang về PU-01');

    const reservationFailed = buildCustomerPaymentFailedNotification({
      transactionCode: 'TX-02',
      amount: 200000,
      targetType: 'RESERVATION',
      reason: 'Thẻ không đủ số dư',
    });
    expect(reservationFailed.link).toBe('/profile?tab=reservations');
    expect(reservationFailed.body).toBe('Thẻ không đủ số dư');

    const pickupRefunded = buildCustomerPaymentRefundedNotification({
      branchId: 'branch-1',
      amount: 120000,
      targetCode: 'PU-01',
      targetType: 'PICKUP',
      reason: 'Khách hủy đơn',
    });
    expect(pickupRefunded.type).toBe(NotificationType.PAYMENT_REFUNDED);
    expect(pickupRefunded.link).toBe('/profile?tab=pickup-orders&code=PU-01');
    expect(pickupRefunded.body).toContain('đơn mang về PU-01');
    expect(pickupRefunded.body).toContain('(Khách hủy đơn)');

    const reservationRefunded = buildCustomerPaymentRefundedNotification({
      amount: 200000,
      targetType: 'RESERVATION',
    });
    expect(reservationRefunded.link).toBe('/profile?tab=reservations');
    expect(reservationRefunded.body).toContain('đơn đặt bàn');
  });
});
