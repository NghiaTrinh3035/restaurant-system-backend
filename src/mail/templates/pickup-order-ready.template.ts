import { escapeHtml } from '../helpers/html-escape.helper';
import {
  buildBranchDetailRows,
  buildCodeBoxHtml,
  buildDetailTableHtml,
  buildEmailLayout,
  formatEmailCurrency,
} from '../helpers/email-layout.helper';

export interface PickupOrderReadyEmailData {
  customerName: string;
  orderCode: string;
  branchName: string;
  branchAddress?: string | null;
  branchPhone?: string | null;
  pickupTime: string;
  totalAmount: number;
  itemCount: number;
}

export function buildPickupOrderReadyEmailTemplate(data: PickupOrderReadyEmailData): string {
  const customerName = escapeHtml(data.customerName);
  const branchName = escapeHtml(data.branchName);

  const codeBoxHtml = buildCodeBoxHtml({
    backgroundColor: '#f0fdf4',
    borderColor: '#86efac',
    labelColor: '#15803d',
    label: 'Mã nhận hàng tại quầy',
    codeColor: '#16a34a',
    codeFontSize: '32px',
    code: data.orderCode,
    subtitleColor: '#166534',
    subtitleFontSize: '13px',
    subtitleFontWeight: '600',
    subtitleHtml: `Đã thanh toán: ${formatEmailCurrency(Number(data.totalAmount))}`,
  });

  const detailsTableHtml = buildDetailTableHtml(
    [
      ...buildBranchDetailRows({
        branchLabel: 'Chi nhánh lấy món:',
        addressLabel: 'Địa chỉ:',
        phoneLabel: 'Hotline liên hệ:',
        branchName: data.branchName,
        branchAddress: data.branchAddress,
        branchPhone: data.branchPhone,
      }),
      {
        label: 'Khung giờ hẹn lấy:',
        value: data.pickupTime,
        valueStyle: 'color: #16a34a; font-weight: 700;',
      },
    ],
    { marginBottom: '24px' },
  );

  const bodyHtml = `
    <p style="font-size: 15px; color: #334155; margin: 0 0 16px;">
      Xin chào <strong>${customerName}</strong>,
    </p>
    <p style="font-size: 14px; color: #475569; margin: 0 0 24px; line-height: 1.6;">
      Bếp tại chi nhánh <strong>${branchName}</strong> vừa hoàn tất chế biến và đóng gói đơn hàng (${data.itemCount} món). Quý khách có thể ghé quầy mang về của chi nhánh để nhận món ngay bây giờ!
    </p>

    ${codeBoxHtml}
    ${detailsTableHtml}

    <div style="background-color: #fffbeb; border-left: 4px solid #f59e0b; padding: 14px 16px; border-radius: 8px;">
      <h4 style="margin: 0 0 4px; font-size: 13px; font-weight: 700; color: #b45309;">⚠️ Thưởng thức món ăn ngon nhất:</h4>
      <p style="margin: 0; font-size: 12.5px; color: #92400e; line-height: 1.6;">
        Món ăn vừa được chế biến xong và đang được giữ nóng. Quý khách vui lòng ghé quầy mang về của chi nhánh sớm để đảm bảo hương vị thơm ngon và chuẩn vị nhất nhé!
      </p>
    </div>
  `;

  return buildEmailLayout({
    title: 'Món ăn đã sẵn sàng để nhận',
    headerGradient: 'linear-gradient(135deg, #16a34a, #22c55e)',
    headerIcon: '🥡',
    headerIconFontSize: '40px',
    headerTitle: 'Món ăn đã sẵn sàng!',
    headerSubtitle: 'Đơn hàng mang về của quý khách đã hoàn tất chế biến',
    bodyHtml,
    footerSubline: 'Chúc quý khách có một bữa ăn ngon miệng!',
  });
}
