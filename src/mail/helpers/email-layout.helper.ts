import { escapeHtml, escapeSafeHttpUrl } from './html-escape.helper';

export interface EmailDetailRow {
  label: string;
  value?: string;
  rawValueHtml?: string;
  valueStyle?: string;
}

export interface EmailOrderItem {
  name: string;
  quantity: number;
  unitPrice: number;
  subtotal: number;
}

export interface BaseReservationEmailData {
  customerName: string;
  reservationCode: string;
  branchId?: string | null;
  branchName: string;
  branchAddress?: string | null;
  branchPhone?: string | null;
  reservationDate: string;
  reservationTime: string;
  guestCount: number;
  tableName?: string | null;
  floor?: number | null;
  specialNotes?: string | null;
  qrImageUrl?: string | null;
  orders?: EmailOrderItem[];
}

export interface EmailLayoutOptions {
  title: string;
  headerGradient: string;
  headerIcon?: string;
  headerIconFontSize?: string;
  headerTitle: string;
  headerTitleFontSize?: string;
  headerSubtitle: string;
  bodyHtml: string;
  footerSubline?: string;
  customFooterHtml?: string;
}

export interface CodeBoxOptions {
  backgroundColor: string;
  borderColor: string;
  labelColor: string;
  label: string;
  codeColor: string;
  codeFontSize: string;
  codeMarginTop?: string;
  code: string;
  subtitleColor: string;
  subtitleFontSize?: string;
  subtitleFontWeight?: string;
  subtitleHtml: string;
  padding?: string;
  extraHtml?: string;
}

export function formatEmailCurrency(amount: number): string {
  return new Intl.NumberFormat('vi-VN', { style: 'currency', currency: 'VND' }).format(amount);
}

export function formatEmailDate(dateStr: string): string {
  if (!dateStr) return '';
  const parts = dateStr.split('-');
  if (parts.length === 3) {
    return `${parts[2]}/${parts[1]}/${parts[0]}`;
  }
  return dateStr;
}

export function formatReservationTableInfo(
  tableName?: string | null,
  floor?: number | null,
): string {
  if (!tableName) {
    return 'Nhà hàng sẽ sắp xếp khi quý khách đến';
  }
  const floorSuffix = floor ? ` · Tầng ${escapeHtml(floor)}` : '';
  return `Bàn ${escapeHtml(tableName)}${floorSuffix}`;
}

export function buildEmailLayout(options: EmailLayoutOptions): string {
  const iconHtml = options.headerIcon
    ? `<div style="font-size: ${options.headerIconFontSize || '38px'}; margin-bottom: 8px;">${options.headerIcon}</div>`
    : '';
  const footerHtml =
    options.customFooterHtml ||
    `
      <div style="background-color: #f8fafc; border-top: 1px solid #e2e8f0; padding: 24px 28px; text-align: center; color: #94a3b8; font-size: 12px;">
        <p style="margin: 0 0 6px; font-weight: 600; color: #64748b;">Hệ thống nhà hàng FoodHub</p>
        ${options.footerSubline ? `<p style="margin: 0 0 8px;">${options.footerSubline}</p>` : ''}
        <p style="margin: 0; font-size: 11px;">Email này được gửi tự động từ hệ thống. Quý khách vui lòng không phản hồi trực tiếp email này.</p>
      </div>
    `;

  return `
<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(options.title)}</title>
</head>
<body style="margin: 0; padding: 0; background-color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; line-height: 1.5;">
  <div style="width: 100%; background-color: #f1f5f9; padding: 40px 12px; box-sizing: border-box;">
    <div style="max-width: 600px; margin: 0 auto; background-color: #ffffff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.06); border: 1px solid #e2e8f0;">
      <div style="background: ${options.headerGradient}; padding: 36px 28px; text-align: center; color: #ffffff;">
        ${iconHtml}
        <h1 style="margin: 0; font-size: ${options.headerTitleFontSize || '24px'}; font-weight: 800; letter-spacing: -0.5px;">${options.headerTitle}</h1>
        <p style="margin: 8px 0 0; font-size: 14px; opacity: 0.95;">${options.headerSubtitle}</p>
      </div>

      <div style="padding: 32px 28px;">
        ${options.bodyHtml}
      </div>

      ${footerHtml}
    </div>
  </div>
</body>
</html>
  `.trim();
}

export function buildDetailTableHtml(
  rows: Array<EmailDetailRow | null | undefined>,
  options?: {
    fontSize?: string;
    marginBottom?: string;
    cellPadding?: string;
    borderBottom?: boolean;
    labelWidth?: string;
  },
): string {
  const fontSize = options?.fontSize || '14px';
  const marginBottom = options?.marginBottom;
  const cellPadding = options?.cellPadding || '10px 0';
  const borderBottom = options?.borderBottom ?? true;
  const labelWidth = options?.labelWidth || '38%';
  const validRows = rows.filter((row): row is EmailDetailRow => Boolean(row));

  const rowsHtml = validRows
    .map((row, index) => {
      const valueHtml = row.rawValueHtml !== undefined ? row.rawValueHtml : escapeHtml(row.value);
      const rowStyle = borderBottom ? ' style="border-bottom: 1px solid #f1f5f9;"' : '';
      const widthStyle = index === 0 ? ` width: ${labelWidth};` : '';
      const valueStyle = row.valueStyle || 'color: #0f172a;';
      return `
        <tr${rowStyle}>
          <td style="padding: ${cellPadding}; color: #64748b;${widthStyle}">${escapeHtml(row.label)}</td>
          <td style="padding: ${cellPadding}; ${valueStyle}">${valueHtml}</td>
        </tr>
      `;
    })
    .join('');

  const marginRule = marginBottom ? ` margin-bottom: ${marginBottom};` : '';
  return `
    <table style="width: 100%; border-collapse: collapse; font-size: ${fontSize};${marginRule}">
      ${rowsHtml}
    </table>
  `;
}

export function buildBranchDetailRows(params: {
  branchLabel: string;
  addressLabel: string;
  phoneLabel: string;
  branchName: string;
  branchAddress?: string | null;
  branchPhone?: string | null;
}): Array<EmailDetailRow | null> {
  return [
    {
      label: params.branchLabel,
      value: params.branchName,
      valueStyle: 'color: #0f172a; font-weight: 600;',
    },
    params.branchAddress
      ? {
          label: params.addressLabel,
          value: params.branchAddress,
          valueStyle: 'color: #0f172a;',
        }
      : null,
    params.branchPhone
      ? {
          label: params.phoneLabel,
          value: params.branchPhone,
          valueStyle: 'color: #0f172a; font-weight: 600;',
        }
      : null,
  ];
}

export function buildCodeBoxHtml(options: CodeBoxOptions): string {
  const safeCode = escapeHtml(options.code);
  const subtitleWeight = options.subtitleFontWeight
    ? ` font-weight: ${options.subtitleFontWeight};`
    : '';
  return `
    <div style="background-color: ${options.backgroundColor}; border: 2px dashed ${options.borderColor}; border-radius: 12px; padding: ${options.padding || '20px 24px'}; text-align: center; margin-bottom: 24px;">
      <span style="font-size: 12px; text-transform: uppercase; color: ${options.labelColor}; font-weight: 700; letter-spacing: 1px;">${escapeHtml(options.label)}</span>
      <div style="font-size: ${options.codeFontSize}; font-weight: 900; color: ${options.codeColor}; font-family: monospace; letter-spacing: 2px; margin-top: ${options.codeMarginTop || '6px'};">
        ${safeCode}
      </div>
      ${options.extraHtml || ''}
      <p style="margin: 6px 0 0; font-size: ${options.subtitleFontSize || '12px'}; color: ${options.subtitleColor};${subtitleWeight}">
        ${options.subtitleHtml}
      </p>
    </div>
  `;
}

export function buildReservationQrBoxHtml(params: {
  label: string;
  reservationCode: string;
  qrImageUrl?: string | null;
  caption: string;
}): string {
  const safeCode = escapeHtml(params.reservationCode);
  const safeQrUrl = escapeSafeHttpUrl(params.qrImageUrl);
  const qrHtml = safeQrUrl
    ? `
      <div style="margin: 16px auto 10px; display: inline-block; background-color: #ffffff; padding: 12px; border-radius: 12px; border: 1px solid #fed7aa; box-shadow: 0 2px 8px rgba(234, 88, 12, 0.08);">
        <img src="${safeQrUrl}" alt="Mã QR Check-in ${safeCode}" width="180" height="180" style="display: block; width: 180px; height: 180px; border: 0;" />
      </div>
    `
    : '';

  return buildCodeBoxHtml({
    backgroundColor: '#fff7ed',
    borderColor: '#fdba74',
    labelColor: '#c2410c',
    label: params.label,
    codeColor: '#ea580c',
    codeFontSize: '26px',
    codeMarginTop: '4px',
    code: params.reservationCode,
    subtitleColor: '#7c2d12',
    subtitleFontSize: '12px',
    subtitleHtml: escapeHtml(params.caption),
    extraHtml: qrHtml,
  });
}

export function buildPreOrderedItemsHtml(
  headingPrefix: string,
  orders?: EmailOrderItem[],
): string {
  if (!orders || orders.length === 0) {
    return '';
  }

  const totalOrderAmount = orders.reduce((sum, item) => sum + Number(item.subtotal), 0);

  return `
    <div style="margin-top: 24px; border-top: 1px dashed #e2e8f0;">
      <h3 style="margin: 16px 0 12px; color: #1e293b; font-size: 15px; font-weight: 700;">
        📋 ${escapeHtml(headingPrefix)} (${orders.length} món):
      </h3>
      <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
        <thead>
          <tr style="background-color: #f8fafc; border-bottom: 1px solid #e2e8f0; color: #64748b; text-align: left;">
            <th style="padding: 10px 8px; font-weight: 600;">Món ăn</th>
            <th style="padding: 10px 8px; font-weight: 600; text-align: center;">SL</th>
            <th style="padding: 10px 8px; font-weight: 600; text-align: right;">Đơn giá</th>
            <th style="padding: 10px 8px; font-weight: 600; text-align: right;">Thành tiền</th>
          </tr>
        </thead>
        <tbody>
          ${orders
            .map(
              (item) => `
            <tr style="border-bottom: 1px solid #f1f5f9;">
              <td style="padding: 10px 8px; color: #1e293b; font-weight: 500;">${escapeHtml(item.name)}</td>
              <td style="padding: 10px 8px; text-align: center; color: #475569;">x${item.quantity}</td>
              <td style="padding: 10px 8px; text-align: right; color: #64748b;">${formatEmailCurrency(Number(item.unitPrice))}</td>
              <td style="padding: 10px 8px; text-align: right; color: #0f172a; font-weight: 600;">${formatEmailCurrency(Number(item.subtotal))}</td>
            </tr>
          `,
            )
            .join('')}
          <tr style="background-color: #f8fafc; font-weight: 700;">
            <td colspan="3" style="padding: 12px 8px; text-align: right; color: #334155;">Tổng tiền món đặt trước:</td>
            <td style="padding: 12px 8px; text-align: right; color: #ea580c; font-size: 14px;">${formatEmailCurrency(totalOrderAmount)}</td>
          </tr>
        </tbody>
      </table>
    </div>
  `;
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

export function buildCtaButtonHtml(
  appPublicUrl: string | null | undefined,
  path: string,
  label: string,
  marginTop = '20px',
): string {
  const safeUrl = appPublicUrl
    ? escapeSafeHttpUrl(`${trimTrailingSlashes(appPublicUrl)}${path}`)
    : '';
  if (!safeUrl) {
    return '';
  }

  return `
    <div style="text-align: center; margin-top: ${marginTop};">
      <a href="${safeUrl}" style="display: inline-block; background-color: #ea580c; color: #ffffff; text-decoration: none; font-weight: 700; font-size: 14px; padding: 12px 24px; border-radius: 10px;">
        ${escapeHtml(label)}
      </a>
    </div>
  `;
}
