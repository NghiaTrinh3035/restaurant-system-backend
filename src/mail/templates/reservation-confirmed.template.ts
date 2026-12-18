import { escapeHtml } from '../helpers/html-escape.helper';
import {
  BaseReservationEmailData,
  buildBranchDetailRows,
  buildDetailTableHtml,
  buildEmailLayout,
  buildPreOrderedItemsHtml,
  buildReservationQrBoxHtml,
  formatEmailDate,
  formatReservationTableInfo,
} from '../helpers/email-layout.helper';

export type ReservationConfirmedEmailData = BaseReservationEmailData;

export function buildReservationConfirmedEmailTemplate(data: ReservationConfirmedEmailData): string {
  const formattedDate = escapeHtml(formatEmailDate(data.reservationDate));
  const customerName = escapeHtml(data.customerName);
  const reservationTime = escapeHtml(data.reservationTime);
  const specialNotes = escapeHtml(data.specialNotes);
  const tableInfo = formatReservationTableInfo(data.tableName, data.floor);

  const qrBoxHtml = buildReservationQrBoxHtml({
    label: 'Mã đặt bàn & QR Check-in của quý khách',
    reservationCode: data.reservationCode,
    qrImageUrl: data.qrImageUrl,
    caption:
      'Vui lòng đưa mã QR hoặc mã đặt bàn này cho nhân viên lễ tân khi tới chi nhánh để nhận bàn nhanh chóng',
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
        label: 'Thời gian dùng bữa:',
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
      specialNotes
        ? {
            label: 'Ghi chú đặc biệt:',
            rawValueHtml: `"${specialNotes}"`,
            valueStyle: 'color: #475569; font-style: italic;',
          }
        : null,
    ],
    { marginBottom: '20px' },
  );

  const ordersHtml = buildPreOrderedItemsHtml('Món ăn đặt trước', data.orders);

  const bodyHtml = `
    <p style="font-size: 15px; color: #334155; margin: 0 0 16px;">
      Xin chào <strong>${customerName}</strong>,
    </p>
    <p style="font-size: 14px; color: #475569; margin: 0 0 24px; line-height: 1.6;">
      Yêu cầu đặt bàn của quý khách đã được nhân viên nhà hàng <strong>xác nhận thành công</strong>. Dưới đây là thông tin chi tiết về lịch hẹn:
    </p>

    ${qrBoxHtml}
    ${detailsTableHtml}
    ${ordersHtml}

    <div style="background-color: #f0fdf4; border-left: 4px solid #16a34a; padding: 14px 16px; border-radius: 8px; margin-top: 24px;">
      <h4 style="margin: 0 0 6px; font-size: 13px; font-weight: 700; color: #15803d;">💡 Lưu ý quan trọng khi đến nhà hàng:</h4>
      <ul style="margin: 0; padding-left: 18px; font-size: 12.5px; color: #166534; line-height: 1.6;">
        <li>Quý khách vui lòng có mặt trước giờ hẹn từ <strong>5 - 10 phút</strong>.</li>
        <li>Bàn sẽ được giữ tối đa <strong>15 phút</strong> so với giờ hẹn. Sau thời gian này nếu quý khách chưa đến, bàn có thể được tự động giải phóng.</li>
        <li>Nếu có thay đổi về thời gian hoặc số lượng khách, xin vui lòng liên hệ sớm hotline chi nhánh để được hỗ trợ tốt nhất.</li>
      </ul>
    </div>
  `;

  return buildEmailLayout({
    title: 'Xác nhận đặt bàn thành công',
    headerGradient: 'linear-gradient(135deg, #ea580c, #f97316)',
    headerTitle: 'FoodHub Restaurant',
    headerSubtitle: 'Xác nhận đặt bàn thành công',
    bodyHtml,
    footerSubline: 'Cảm ơn quý khách đã tin tưởng và đồng hành cùng FoodHub!',
  });
}
