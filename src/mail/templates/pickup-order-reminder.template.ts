import { escapeHtml } from '../helpers/html-escape.helper';
import {
  buildBranchDetailRows,
  buildCodeBoxHtml,
  buildCtaButtonHtml,
  buildDetailTableHtml,
  buildEmailLayout,
  formatEmailCurrency,
  formatEmailDate,
} from '../helpers/email-layout.helper';

export interface PickupOrderReminderEmailData {
  customerName: string;
  orderCode: string;
  branchName: string;
  branchAddress?: string | null;
  branchPhone?: string | null;
  pickupDate: string;
  pickupTime: string;
  totalAmount: number;
  itemCount: number;
  appPublicUrl?: string | null;
}

export function buildPickupOrderReminderEmailTemplate(
  data: PickupOrderReminderEmailData,
): string {
  const formattedDate = escapeHtml(formatEmailDate(data.pickupDate));
  const customerName = escapeHtml(data.customerName);
  const branchName = escapeHtml(data.branchName);
  const pickupTime = escapeHtml(data.pickupTime);

  const codeBoxHtml = buildCodeBoxHtml({
    backgroundColor: '#fff7ed',
    borderColor: '#fdba74',
    labelColor: '#c2410c',
    label: 'Mã nhận hàng tại quầy',
    codeColor: '#ea580c',
    codeFontSize: '30px',
    code: data.orderCode,
    subtitleColor: '#9a3412',
    subtitleFontSize: '13px',
    subtitleFontWeight: '600',
    subtitleHtml: `Tổng giá trị đơn: ${formatEmailCurrency(Number(data.totalAmount))}`,
  });

  const detailsTableHtml = buildDetailTableHtml(
    buildBranchDetailRows({
      branchLabel: 'Chi nhánh lấy món:',
      addressLabel: 'Địa chỉ:',
      phoneLabel: 'Hotline chi nhánh:',
      branchName: data.branchName,
      branchAddress: data.branchAddress,
      branchPhone: data.branchPhone,
    }),
    { marginBottom: '20px' },
  );

  const ctaHtml = buildCtaButtonHtml(
    data.appPublicUrl,
    '/profile?tab=pickup-orders',
    'Xem mã QR nhận món',
    '20px',
  );

  const bodyHtml = `
    <p style="font-size: 15px; color: #334155; margin: 0 0 16px;">
      Xin chào <strong>${customerName}</strong>,
    </p>
    <p style="font-size: 14px; color: #475569; margin: 0 0 24px; line-height: 1.6;">
      Quý khách có lịch hẹn đến nhận đơn hàng mang về (${data.itemCount} món) tại chi nhánh <strong>${branchName}</strong> vào lúc <strong style="color: #ea580c;">${pickupTime} ngày ${formattedDate}</strong>.
    </p>

    ${codeBoxHtml}
    ${detailsTableHtml}
    ${ctaHtml}
  `;

  return buildEmailLayout({
    title: 'Nhắc lịch hẹn đến lấy món mang về',
    headerGradient: 'linear-gradient(135deg, #f59e0b, #ea580c)',
    headerIcon: '⏰',
    headerTitle: 'Sắp đến giờ ghé lấy món!',
    headerTitleFontSize: '23px',
    headerSubtitle: 'FoodHub nhắc lịch hẹn nhận đơn mang về tại chi nhánh',
    bodyHtml,
  });
}
