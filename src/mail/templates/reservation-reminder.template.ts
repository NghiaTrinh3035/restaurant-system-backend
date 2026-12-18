import { escapeHtml } from '../helpers/html-escape.helper';
import {
  BaseReservationEmailData,
  buildBranchDetailRows,
  buildCtaButtonHtml,
  buildDetailTableHtml,
  buildEmailLayout,
  buildPreOrderedItemsHtml,
  buildReservationQrBoxHtml,
  formatEmailDate,
  formatReservationTableInfo,
} from '../helpers/email-layout.helper';

export interface ReservationReminderEmailData extends BaseReservationEmailData {
  appPublicUrl?: string | null;
}

export function buildReservationReminderEmailTemplate(data: ReservationReminderEmailData): string {
  const formattedDate = escapeHtml(formatEmailDate(data.reservationDate));
  const customerName = escapeHtml(data.customerName);
  const branchName = escapeHtml(data.branchName);
  const reservationTime = escapeHtml(data.reservationTime);
  const tableInfo = formatReservationTableInfo(data.tableName, data.floor);

  const qrBoxHtml = buildReservationQrBoxHtml({
    label: 'Mã đặt bàn & QR Check-in',
    reservationCode: data.reservationCode,
    qrImageUrl: data.qrImageUrl,
    caption: 'Đưa mã QR này tại quầy lễ tân khi đến nhà hàng để check-in ngay',
  });

  const detailsTableHtml = buildDetailTableHtml(
    [
      ...buildBranchDetailRows({
        branchLabel: 'Chi nhánh:',
        addressLabel: 'Địa chỉ chi nhánh:',
        phoneLabel: 'Hotline chi nhánh:',
        branchName: data.branchName,
        branchAddress: data.branchAddress,
        branchPhone: data.branchPhone,
      }),
      {
        label: 'Thời gian hẹn:',
        rawValueHtml: `${reservationTime} · Ngày ${formattedDate}`,
        valueStyle: 'color: #ea580c; font-weight: 700;',
      },
      {
        label: 'Số lượng khách:',
        rawValueHtml: `${data.guestCount} người`,
        valueStyle: 'color: #0f172a; font-weight: 600;',
      },
      {
        label: 'Vị trí bàn:',
        rawValueHtml: tableInfo,
        valueStyle: 'color: #0f172a; font-weight: 600;',
      },
    ],
    { marginBottom: '20px' },
  );

  const ordersHtml = buildPreOrderedItemsHtml('Món ăn đã đặt trước', data.orders);
  const ctaHtml = buildCtaButtonHtml(
    data.appPublicUrl,
    '/profile?tab=reservations',
    'Xem chi tiết lịch đặt bàn',
    '24px',
  );

  const bodyHtml = `
    <p style="font-size: 15px; color: #334155; margin: 0 0 16px;">
      Xin chào <strong>${customerName}</strong>,
    </p>
    <p style="font-size: 14px; color: #475569; margin: 0 0 24px; line-height: 1.6;">
      FoodHub xin nhắc quý khách có lịch hẹn dùng bữa tại <strong>${branchName}</strong> vào lúc <strong style="color: #ea580c;">${reservationTime} hôm nay (${formattedDate})</strong>. Chúng tôi đã sẵn sàng chào đón quý khách!
    </p>

    ${qrBoxHtml}
    ${detailsTableHtml}
    ${ordersHtml}
    ${ctaHtml}

    <div style="background-color: #f0fdf4; border-left: 4px solid #16a34a; padding: 14px 16px; border-radius: 8px; margin-top: 24px;">
      <h4 style="margin: 0 0 6px; font-size: 13px; font-weight: 700; color: #15803d;">💡 Lưu ý trước giờ dùng bữa:</h4>
      <ul style="margin: 0; padding-left: 18px; font-size: 12.5px; color: #166534; line-height: 1.6;">
        <li>Quý khách vui lòng có mặt trước giờ hẹn từ <strong>5 - 10 phút</strong>.</li>
        <li>Bàn sẽ được giữ tối đa <strong>15 phút</strong> so với giờ hẹn.</li>
        <li>Nếu có thay đổi đột xuất về kế hoạch, quý khách vui lòng cập nhật trên website hoặc liên hệ hotline chi nhánh.</li>
      </ul>
    </div>
  `;

  return buildEmailLayout({
    title: 'Nhắc nhở lịch hẹn dùng bữa tại FoodHub',
    headerGradient: 'linear-gradient(135deg, #0284c7, #ea580c)',
    headerTitle: 'FoodHub Restaurant',
    headerSubtitle: '⏰ Nhắc nhở lịch hẹn dùng bữa sắp tới',
    bodyHtml,
    footerSubline: 'Hẹn gặp quý khách tại nhà hàng!',
  });
}
