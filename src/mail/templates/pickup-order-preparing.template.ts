import { escapeHtml } from '../helpers/html-escape.helper';
import {
  buildBranchDetailRows,
  buildCodeBoxHtml,
  buildDetailTableHtml,
  buildEmailLayout,
  formatEmailDate,
} from '../helpers/email-layout.helper';

export interface PickupOrderPreparingEmailData {
  customerName: string;
  orderCode: string;
  branchName: string;
  branchAddress?: string | null;
  branchPhone?: string | null;
  pickupDate: string;
  pickupTime: string;
  itemCount: number;
  items?: Array<{
    name: string;
    quantity: number;
  }>;
}

export function buildPickupOrderPreparingEmailTemplate(
  data: PickupOrderPreparingEmailData,
): string {
  const formattedDate = escapeHtml(formatEmailDate(data.pickupDate));
  const customerName = escapeHtml(data.customerName);
  const branchName = escapeHtml(data.branchName);
  const pickupTime = escapeHtml(data.pickupTime);
  const itemsPreview =
    data.items && data.items.length > 0
      ? data.items
          .map(
            (i) =>
              `<li style="margin: 4px 0; color: #334155;"><strong>${i.quantity}x</strong> ${escapeHtml(i.name)}</li>`,
          )
          .join('')
      : '';

  const codeBoxHtml = buildCodeBoxHtml({
    backgroundColor: '#faf5ff',
    borderColor: '#c084fc',
    labelColor: '#7e22ce',
    label: 'Mã đơn hàng mang về',
    codeColor: '#7c3aed',
    codeFontSize: '28px',
    code: data.orderCode,
    subtitleColor: '#6b21a8',
    subtitleFontSize: '13px',
    subtitleFontWeight: '600',
    subtitleHtml: `Giờ hẹn đến lấy: ${pickupTime} · Ngày ${formattedDate}`,
    padding: '18px 24px',
  });

  const detailsTableHtml = buildDetailTableHtml(
    buildBranchDetailRows({
      branchLabel: 'Chi nhánh:',
      addressLabel: 'Địa chỉ:',
      phoneLabel: 'Hotline chi nhánh:',
      branchName: data.branchName,
      branchAddress: data.branchAddress,
      branchPhone: data.branchPhone,
    }),
    { marginBottom: '20px' },
  );

  const itemsBlockHtml = itemsPreview
    ? `
      <div style="background-color: #f8fafc; border-radius: 12px; padding: 14px 18px; margin-bottom: 20px; border: 1px solid #e2e8f0;">
        <p style="margin: 0 0 8px; font-size: 13px; font-weight: 700; color: #1e293b;">Danh sách món đang chế biến:</p>
        <ul style="margin: 0; padding-left: 18px; font-size: 13px;">
          ${itemsPreview}
        </ul>
      </div>
    `
    : '';

  const bodyHtml = `
    <p style="font-size: 15px; color: #334155; margin: 0 0 16px;">
      Xin chào <strong>${customerName}</strong>,
    </p>
    <p style="font-size: 14px; color: #475569; margin: 0 0 24px; line-height: 1.6;">
      Đầu bếp tại chi nhánh <strong>${branchName}</strong> đã bắt đầu chế biến đơn hàng gồm <strong>${data.itemCount} món</strong> của quý khách. Sắp có món nóng hổi để quý khách ghé lấy theo lịch hẹn!
    </p>

    ${codeBoxHtml}
    ${itemsBlockHtml}
    ${detailsTableHtml}

    <div style="background-color: #f0fdf4; border-left: 4px solid #16a34a; padding: 14px 16px; border-radius: 8px;">
      <p style="margin: 0; font-size: 12.5px; color: #166534; line-height: 1.6;">
        Ngay khi bếp đóng gói hoàn tất, FoodHub sẽ gửi thêm thông báo tức thì và email nhắc quý khách tới nhận món.
      </p>
    </div>
  `;

  return buildEmailLayout({
    title: 'Bếp đang chuẩn bị món mang về cho bạn',
    headerGradient: 'linear-gradient(135deg, #7c3aed, #ea580c)',
    headerIcon: '👨‍🍳',
    headerTitle: 'Bếp đang chuẩn bị món cho bạn!',
    headerTitleFontSize: '23px',
    headerSubtitle: 'Đơn mang về của quý khách đang được chế biến và sắp hoàn tất',
    bodyHtml,
  });
}
