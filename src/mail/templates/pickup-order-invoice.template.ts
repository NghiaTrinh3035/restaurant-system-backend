import { escapeHtml } from '../helpers/html-escape.helper';
import {
  buildBranchDetailRows,
  buildCodeBoxHtml,
  buildDetailTableHtml,
  buildEmailLayout,
  formatEmailCurrency,
  formatEmailDate,
} from '../helpers/email-layout.helper';

export interface PickupOrderInvoiceEmailData {
  customerName: string;
  orderCode: string;
  branchName: string;
  branchAddress?: string | null;
  branchPhone?: string | null;
  pickupDate: string;
  pickupTime: string;
  items: Array<{
    name: string;
    quantity: number;
    unitPrice: number;
    subtotal: number;
    note?: string | null;
  }>;
  totalAmount: number;
  specialNotes?: string | null;
}

export function buildPickupOrderInvoiceEmailTemplate(data: PickupOrderInvoiceEmailData): string {
  const formattedDate = escapeHtml(formatEmailDate(data.pickupDate));
  const customerName = escapeHtml(data.customerName);
  const pickupTime = escapeHtml(data.pickupTime);
  const specialNotes = escapeHtml(data.specialNotes);

  const detailsTableHtml = buildDetailTableHtml(
    [
      ...buildBranchDetailRows({
        branchLabel: 'Chi nhánh lấy món:',
        addressLabel: 'Địa chỉ chi nhánh:',
        phoneLabel: 'Hotline chi nhánh:',
        branchName: data.branchName,
        branchAddress: data.branchAddress,
        branchPhone: data.branchPhone,
      }),
      {
        label: 'Thời gian hẹn lấy:',
        rawValueHtml: `${pickupTime} · Ngày ${formattedDate}`,
        valueStyle: 'color: #ea580c; font-weight: 700;',
      },
      specialNotes
        ? {
            label: 'Ghi chú đơn hàng:',
            rawValueHtml: `"${specialNotes}"`,
            valueStyle: 'color: #475569; font-style: italic;',
          }
        : null,
    ],
    { marginBottom: '24px' },
  );

  const codeBoxHtml = buildCodeBoxHtml({
    backgroundColor: '#fff7ed',
    borderColor: '#fdba74',
    labelColor: '#c2410c',
    label: 'Mã nhận hàng của quý khách',
    codeColor: '#ea580c',
    codeFontSize: '28px',
    codeMarginTop: '4px',
    code: data.orderCode,
    subtitleColor: '#7c2d12',
    subtitleHtml: 'Đọc hoặc xuất trình mã này tại quầy mang về để nhận món',
    padding: '18px 24px',
  });

  const itemRowsHtml = data.items
    .map(
      (item) => `
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 12px 14px; color: #0f172a; font-weight: 500;">
            <div>${escapeHtml(item.name)}</div>
            ${item.note ? `<div style="font-size: 11px; color: #64748b; font-style: italic; margin-top: 2px;">Ghi chú: ${escapeHtml(item.note)}</div>` : ''}
          </td>
          <td style="padding: 12px 8px; text-align: center; color: #475569; font-weight: 600;">x${item.quantity}</td>
          <td style="padding: 12px 8px; text-align: right; color: #64748b;">${formatEmailCurrency(Number(item.unitPrice))}</td>
          <td style="padding: 12px 14px; text-align: right; color: #0f172a; font-weight: 600;">${formatEmailCurrency(Number(item.subtotal))}</td>
        </tr>
      `,
    )
    .join('');

  const bodyHtml = `
    <p style="font-size: 15px; color: #334155; margin: 0 0 16px;">
      Xin chào <strong>${customerName}</strong>,
    </p>
    <p style="font-size: 14px; color: #475569; margin: 0 0 24px; line-height: 1.6;">
      Đơn hàng mang về của quý khách đã được tạo thành công! Nhà bếp chi nhánh sẽ chuẩn bị các món ăn nóng hổi và đóng gói cẩn thận đúng theo lịch hẹn của quý khách.
    </p>

    ${codeBoxHtml}
    ${detailsTableHtml}

    <div style="border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden; margin-bottom: 24px;">
      <div style="background-color: #f8fafc; padding: 12px 16px; border-bottom: 1px solid #e2e8f0; font-weight: 700; color: #334155; font-size: 14px;">
        🧾 Chi tiết hóa đơn món ăn
      </div>
      <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
        <thead>
          <tr style="border-bottom: 1px solid #e2e8f0; color: #64748b; text-align: left; background-color: #ffffff;">
            <th style="padding: 10px 14px; font-weight: 600;">Món ăn</th>
            <th style="padding: 10px 8px; font-weight: 600; text-align: center;">SL</th>
            <th style="padding: 10px 8px; font-weight: 600; text-align: right;">Đơn giá</th>
            <th style="padding: 10px 14px; font-weight: 600; text-align: right;">Thành tiền</th>
          </tr>
        </thead>
        <tbody>
          ${itemRowsHtml}
          <tr style="background-color: #f8fafc; font-weight: 800;">
            <td colspan="3" style="padding: 14px 14px; text-align: right; color: #1e293b; font-size: 14px;">TỔNG TIỀN THANH TOÁN:</td>
            <td style="padding: 14px 14px; text-align: right; color: #ea580c; font-size: 16px;">${formatEmailCurrency(Number(data.totalAmount))}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <div style="background-color: #eff6ff; border-left: 4px solid #3b82f6; padding: 14px 16px; border-radius: 8px;">
      <h4 style="margin: 0 0 6px; font-size: 13px; font-weight: 700; color: #1d4ed8;">🔔 Lời nhắc nhận món:</h4>
      <p style="margin: 0; font-size: 12.5px; color: #1e40af; line-height: 1.6;">
        Khi nhà bếp chuẩn bị xong món ăn, hệ thống sẽ gửi thêm một email thông báo đến quý khách. Quý khách vui lòng ghé quầy mang về của chi nhánh đúng giờ hẹn để nhận món được ngon nhất!
      </p>
    </div>
  `;

  return buildEmailLayout({
    title: 'Hóa đơn & Xác nhận đơn hàng mang về',
    headerGradient: 'linear-gradient(135deg, #ea580c, #f97316)',
    headerTitle: 'FoodHub Restaurant',
    headerSubtitle: 'Hóa đơn & Xác nhận đơn mang về (Takeaway)',
    bodyHtml,
    footerSubline: 'Cảm ơn quý khách đã đặt món tại FoodHub!',
  });
}
