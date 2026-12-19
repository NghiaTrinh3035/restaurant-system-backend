import { escapeHtml } from '../helpers/html-escape.helper';
import {
  buildDetailTableHtml,
  buildEmailLayout,
  EmailOrderItem,
  formatEmailCurrency,
  formatEmailDate,
} from '../helpers/email-layout.helper';

export interface ReservationInvoiceEmailData {
  customerName: string;
  reservationCode: string;
  branchName: string;
  branchAddress?: string | null;
  branchPhone?: string | null;
  reservationDate: string;
  reservationTime: string;
  tableName?: string | null;
  floor?: number | null;
  items: EmailOrderItem[];
  totalFoodAmount: number;
  depositAmount: number;
  settlementAmount: number;
  paymentMethod: string;
  transactionCode?: string | null;
}

export function buildReservationInvoiceEmailTemplate(data: ReservationInvoiceEmailData): string {
  const formattedDate = escapeHtml(formatEmailDate(data.reservationDate));
  const customerName = escapeHtml(data.customerName);
  const reservationCode = escapeHtml(data.reservationCode);
  const branchName = escapeHtml(data.branchName);
  const reservationTime = escapeHtml(data.reservationTime);
  const tableName = escapeHtml(data.tableName);
  const floorLabel = data.floor ? `(Tầng ${escapeHtml(data.floor)})` : '';

  const infoTableHtml = buildDetailTableHtml(
    [
      {
        label: 'Mã đặt bàn:',
        rawValueHtml: `#${reservationCode}`,
        valueStyle: 'color: #0f172a; font-weight: 700; font-family: monospace; font-size: 14px;',
      },
      {
        label: 'Chi nhánh:',
        value: data.branchName,
        valueStyle: 'color: #0f172a; font-weight: 600;',
      },
      data.branchAddress
        ? {
            label: 'Địa chỉ:',
            value: data.branchAddress,
            valueStyle: 'color: #334155;',
          }
        : null,
      {
        label: 'Thời gian:',
        rawValueHtml: `${reservationTime} · ${formattedDate}`,
        valueStyle: 'color: #0f172a; font-weight: 600;',
      },
      tableName
        ? {
            label: 'Vị trí bàn:',
            rawValueHtml: `Bàn ${tableName} ${floorLabel}`,
            valueStyle: 'color: #0f172a; font-weight: 600;',
          }
        : null,
      {
        label: 'Hình thức thanh toán:',
        value: data.paymentMethod,
        valueStyle: 'color: #059669; font-weight: 700;',
      },
      data.transactionCode
        ? {
            label: 'Mã giao dịch:',
            value: data.transactionCode,
            valueStyle: 'color: #0f172a; font-family: monospace;',
          }
        : null,
    ],
    {
      fontSize: '13px',
      cellPadding: '6px 0',
      borderBottom: false,
      labelWidth: '40%',
    },
  );

  const itemsHtml = data.items
    .map(
      (item) => `
      <tr style="border-bottom: 1px solid #f1f5f9;">
        <td style="padding: 10px 8px; color: #1e293b; font-weight: 500;">${escapeHtml(item.name)}</td>
        <td style="padding: 10px 8px; color: #475569; text-align: center;">x${item.quantity}</td>
        <td style="padding: 10px 8px; color: #475569; text-align: right;">${formatEmailCurrency(item.unitPrice)}</td>
        <td style="padding: 10px 8px; color: #0f172a; font-weight: 600; text-align: right;">${formatEmailCurrency(item.subtotal)}</td>
      </tr>
    `,
    )
    .join('');

  const bodyHtml = `
    <p style="font-size: 15px; color: #334155; margin: 0 0 16px;">
      Xin chào <strong>${customerName}</strong>,
    </p>
    <p style="font-size: 14px; color: #475569; margin: 0 0 24px; line-height: 1.6;">
      Cảm ơn quý khách đã dùng bữa tại nhà hàng <strong>${branchName}</strong>. Bữa ăn của quý khách đã được quyết toán thành công. Dưới đây là bảng kê chi tiết hóa đơn thanh toán:
    </p>

    <div style="background-color: #f8fafc; border-radius: 12px; padding: 20px; border: 1px solid #e2e8f0; margin-bottom: 24px;">
      ${infoTableHtml}
    </div>

    <h3 style="margin: 0 0 12px; color: #1e293b; font-size: 15px; font-weight: 700;">
      📋 Danh sách món ăn phục vụ:
    </h3>
    <table style="width: 100%; border-collapse: collapse; font-size: 13px; margin-bottom: 20px;">
      <thead>
        <tr style="background-color: #f8fafc; border-bottom: 1px solid #e2e8f0; color: #64748b; text-align: left;">
          <th style="padding: 10px 8px; font-weight: 600;">Món ăn</th>
          <th style="padding: 10px 8px; font-weight: 600; text-align: center;">SL</th>
          <th style="padding: 10px 8px; font-weight: 600; text-align: right;">Đơn giá</th>
          <th style="padding: 10px 8px; font-weight: 600; text-align: right;">Thành tiền</th>
        </tr>
      </thead>
      <tbody>
        ${itemsHtml}
      </tbody>
    </table>

    <div style="background-color: #f0fdf4; border-radius: 12px; padding: 18px 20px; border: 1px solid #bbf7d0; margin-bottom: 24px;">
      <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
        <tr>
          <td style="padding: 4px 0; color: #475569;">Tổng tiền món:</td>
          <td style="padding: 4px 0; color: #0f172a; font-weight: 600; text-align: right;">${formatEmailCurrency(data.totalFoodAmount)}</td>
        </tr>
        ${
          data.depositAmount > 0
            ? `
        <tr>
          <td style="padding: 4px 0; color: #059669;">Tiền cọc đã cấn trừ:</td>
          <td style="padding: 4px 0; color: #059669; font-weight: 600; text-align: right;">- ${formatEmailCurrency(data.depositAmount)}</td>
        </tr>
        `
            : ''
        }
        <tr style="border-top: 1px solid #86efac; font-size: 15px;">
          <td style="padding: 10px 0 4px; color: #166534; font-weight: 800;">Tổng thanh toán quyết toán:</td>
          <td style="padding: 10px 0 4px; color: #166534; font-weight: 800; font-size: 17px; text-align: right;">${formatEmailCurrency(data.settlementAmount)}</td>
        </tr>
      </table>
    </div>

    <p style="font-size: 13px; color: #64748b; margin: 0; line-height: 1.6; text-align: center;">
      Cảm ơn quý khách đã tin tưởng và lựa chọn FoodHub. Chúc quý khách một ngày thật nhiều niềm vui!
    </p>
  `;

  const customFooterHtml = `
    <div style="background-color: #f8fafc; padding: 20px 28px; text-align: center; border-top: 1px solid #e2e8f0; font-size: 12px; color: #94a3b8;">
      <p style="margin: 0 0 6px;">FoodHub Restaurant Management System</p>
      <p style="margin: 0;">Hotline hỗ trợ khách hàng: 1900 xxxx (8:00 - 22:00 hàng ngày)</p>
    </div>
  `;

  return buildEmailLayout({
    title: 'Hóa đơn thanh toán bữa ăn',
    headerGradient: 'linear-gradient(135deg, #059669, #10b981)',
    headerTitle: 'FoodHub Restaurant',
    headerSubtitle: 'Hóa đơn quyết toán bữa ăn tại bàn',
    bodyHtml,
    customFooterHtml,
  });
}
