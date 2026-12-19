import {
  buildBranchDetailRows,
  buildCodeBoxHtml,
  buildCtaButtonHtml,
  buildDetailTableHtml,
  buildEmailLayout,
  buildPreOrderedItemsHtml,
  buildReservationQrBoxHtml,
  formatEmailCurrency,
  formatEmailDate,
  formatReservationTableInfo,
} from './email-layout.helper';
import { escapeHtml, escapeSafeHttpUrl } from './html-escape.helper';
import { buildPickupOrderInvoiceEmailTemplate } from '../templates/pickup-order-invoice.template';
import { buildPickupOrderPreparingEmailTemplate } from '../templates/pickup-order-preparing.template';
import { buildPickupOrderReadyEmailTemplate } from '../templates/pickup-order-ready.template';
import { buildPickupOrderReminderEmailTemplate } from '../templates/pickup-order-reminder.template';
import { buildReservationConfirmedEmailTemplate } from '../templates/reservation-confirmed.template';
import { buildReservationInvoiceEmailTemplate } from '../templates/reservation-invoice.template';
import { buildReservationReminderEmailTemplate } from '../templates/reservation-reminder.template';

describe('Email Layout Helpers & Templates', () => {
  describe('html-escape & layout primitives', () => {
    it('escapes HTML special characters and validates HTTP(S) URLs', () => {
      expect(escapeHtml('<script>"alert(\'&1\')"</script>')).toBe(
        '&lt;script&gt;&quot;alert(&#39;&amp;1&#39;)&quot;&lt;/script&gt;',
      );
      expect(escapeHtml(null)).toBe('');
      expect(escapeHtml(123)).toBe('123');
      expect(escapeSafeHttpUrl('https://foodhub.vn/test?a=1&b=2')).toBe(
        'https://foodhub.vn/test?a=1&amp;b=2',
      );
      expect(escapeSafeHttpUrl('javascript:alert(1)')).toBe('');
      expect(escapeSafeHttpUrl(null)).toBe('');
    });

    it('formats VND currency, dates, and table info accurately', () => {
      expect(formatEmailCurrency(150000)).toContain('150.000');
      expect(formatEmailDate('2026-12-25')).toBe('25/12/2026');
      expect(formatEmailDate('')).toBe('');
      expect(formatEmailDate('25/12/2026')).toBe('25/12/2026');

      expect(formatReservationTableInfo(null, null)).toBe(
        'Nhà hàng sẽ sắp xếp khi quý khách đến',
      );
      expect(formatReservationTableInfo('A01', null)).toBe('Bàn A01');
      expect(formatReservationTableInfo('VIP<1>', 2)).toBe('Bàn VIP&lt;1&gt; · Tầng 2');
    });

    it('builds layout shell with default and custom footer variants', () => {
      const standard = buildEmailLayout({
        title: 'Tiêu đề <test>',
        headerGradient: 'linear-gradient(135deg, #ea580c, #f97316)',
        headerIcon: '🍽️',
        headerIconFontSize: '40px',
        headerTitle: 'FoodHub',
        headerTitleFontSize: '23px',
        headerSubtitle: 'Phụ đề',
        bodyHtml: '<p>Nội dung</p>',
        footerSubline: 'Cảm ơn quý khách!',
      });
      expect(standard).toContain('<title>Tiêu đề &lt;test&gt;</title>');
      expect(standard).toContain('🍽️');
      expect(standard).toContain('Cảm ơn quý khách!');

      const custom = buildEmailLayout({
        title: 'Custom',
        headerGradient: '#000',
        headerTitle: 'FoodHub',
        headerSubtitle: 'Sub',
        bodyHtml: '<p>Body</p>',
        customFooterHtml: '<footer>Custom Footer</footer>',
      });
      expect(custom).toContain('<footer>Custom Footer</footer>');
      expect(custom).not.toContain('Email này được gửi tự động');
    });

    it('builds detail tables, branch rows, code boxes, QR boxes, pre-orders, and CTA buttons', () => {
      const branchRows = buildBranchDetailRows({
        branchLabel: 'Chi nhánh:',
        addressLabel: 'Địa chỉ:',
        phoneLabel: 'Hotline:',
        branchName: 'FoodHub Q1',
        branchAddress: '123 Lê Lợi',
        branchPhone: '0901234567',
      });
      expect(branchRows.filter(Boolean)).toHaveLength(3);

      const minimalBranchRows = buildBranchDetailRows({
        branchLabel: 'Chi nhánh:',
        addressLabel: 'Địa chỉ:',
        phoneLabel: 'Hotline:',
        branchName: 'FoodHub Q1',
      });
      expect(minimalBranchRows.filter(Boolean)).toHaveLength(1);

      const tableHtml = buildDetailTableHtml(
        [
          ...branchRows,
          null,
          { label: 'Raw:', rawValueHtml: '<strong>OK</strong>' },
        ],
        { borderBottom: false, marginBottom: '16px', cellPadding: '6px 0' },
      );
      expect(tableHtml).toContain('FoodHub Q1');
      expect(tableHtml).toContain('<strong>OK</strong>');
      expect(tableHtml).not.toContain('border-bottom: 1px solid #f1f5f9');

      const codeBox = buildCodeBoxHtml({
        backgroundColor: '#fff',
        borderColor: '#ccc',
        labelColor: '#111',
        label: 'Code',
        codeColor: '#222',
        codeFontSize: '24px',
        code: 'PU-001',
        subtitleColor: '#333',
        subtitleFontWeight: '600',
        subtitleHtml: 'Sub',
      });
      expect(codeBox).toContain('PU-001');
      expect(codeBox).toContain('font-weight: 600;');

      const qrWithValidUrl = buildReservationQrBoxHtml({
        label: 'QR',
        reservationCode: 'RES-01',
        qrImageUrl: 'https://cdn.foodhub.vn/qr.png',
        caption: 'Quét tại quầy',
      });
      expect(qrWithValidUrl).toContain('src="https://cdn.foodhub.vn/qr.png"');

      const qrWithoutUrl = buildReservationQrBoxHtml({
        label: 'QR',
        reservationCode: 'RES-01',
        qrImageUrl: 'javascript:alert(1)',
        caption: 'Quét tại quầy',
      });
      expect(qrWithoutUrl).not.toContain('<img');

      expect(buildPreOrderedItemsHtml('Món đặt trước', [])).toBe('');
      const ordersHtml = buildPreOrderedItemsHtml('Món đặt trước', [
        { name: 'Bò <b>Nướng</b>', quantity: 2, unitPrice: 120000, subtotal: 240000 },
      ]);
      expect(ordersHtml).toContain('Bò &lt;b&gt;Nướng&lt;/b&gt;');
      expect(ordersHtml).toContain('240.000');

      expect(buildCtaButtonHtml(null, '/profile', 'Xem')).toBe('');
      expect(buildCtaButtonHtml('javascript:alert(1)', '/profile', 'Xem')).toBe('');
      const cta = buildCtaButtonHtml('https://foodhub.vn///', '/profile?tab=reservations', 'Xem ngay');
      expect(cta).toContain('href="https://foodhub.vn/profile?tab=reservations"');
      expect(cta).toContain('Xem ngay');
    });
  });

  describe('Email templates', () => {
    it('renders pickup order invoice template with optional fields and XSS escaping', () => {
      const fullHtml = buildPickupOrderInvoiceEmailTemplate({
        customerName: '<script>Khách</script>',
        orderCode: 'PU-20261225-AB12',
        branchName: 'FoodHub Q1',
        branchAddress: '123 Lê Lợi',
        branchPhone: '0909123456',
        pickupDate: '2026-12-25',
        pickupTime: '18:30',
        items: [
          { name: 'Phở Bò', quantity: 2, unitPrice: 65000, subtotal: 130000, note: 'Không hành' },
          { name: 'Trà Đá', quantity: 1, unitPrice: 10000, subtotal: 10000 },
        ],
        totalAmount: 140000,
        specialNotes: 'Đóng gói riêng nước dùng',
      });
      expect(fullHtml).toContain('&lt;script&gt;Khách&lt;/script&gt;');
      expect(fullHtml).toContain('PU-20261225-AB12');
      expect(fullHtml).toContain('Không hành');
      expect(fullHtml).toContain('Đóng gói riêng nước dùng');

      const minimalHtml = buildPickupOrderInvoiceEmailTemplate({
        customerName: 'An',
        orderCode: 'PU-02',
        branchName: 'FoodHub Q2',
        pickupDate: '2026-12-25',
        pickupTime: '12:00',
        items: [{ name: 'Cơm Tấm', quantity: 1, unitPrice: 50000, subtotal: 50000 }],
        totalAmount: 50000,
      });
      expect(minimalHtml).not.toContain('Ghi chú đơn hàng:');
    });

    it('renders pickup order preparing, ready, and reminder templates', () => {
      const preparingWithItems = buildPickupOrderPreparingEmailTemplate({
        customerName: 'Bình',
        orderCode: 'PU-03',
        branchName: 'FoodHub Q1',
        branchAddress: '123 Lê Lợi',
        branchPhone: '0909123456',
        pickupDate: '2026-12-25',
        pickupTime: '19:00',
        itemCount: 2,
        items: [{ name: 'Gỏi Cuốn', quantity: 2 }],
      });
      expect(preparingWithItems).toContain('Danh sách món đang chế biến:');
      expect(preparingWithItems).toContain('Gỏi Cuốn');

      const preparingNoItems = buildPickupOrderPreparingEmailTemplate({
        customerName: 'Bình',
        orderCode: 'PU-03',
        branchName: 'FoodHub Q1',
        pickupDate: '2026-12-25',
        pickupTime: '19:00',
        itemCount: 1,
      });
      expect(preparingNoItems).not.toContain('Danh sách món đang chế biến:');

      const readyHtml = buildPickupOrderReadyEmailTemplate({
        customerName: 'Cường',
        orderCode: 'PU-04',
        branchName: 'FoodHub Q3',
        branchAddress: '45 Nguyễn Đình Chiểu',
        branchPhone: '0911222333',
        pickupTime: '19:30',
        totalAmount: 200000,
        itemCount: 3,
      });
      expect(readyHtml).toContain('Món ăn đã sẵn sàng!');
      expect(readyHtml).toContain('200.000');

      const reminderHtml = buildPickupOrderReminderEmailTemplate({
        customerName: 'Dũng',
        orderCode: 'PU-05',
        branchName: 'FoodHub Q3',
        pickupDate: '2026-12-25',
        pickupTime: '20:00',
        totalAmount: 180000,
        itemCount: 2,
        appPublicUrl: 'https://foodhub.hcmute.id.vn/',
      });
      expect(reminderHtml).toContain('https://foodhub.hcmute.id.vn/profile?tab=pickup-orders');
    });

    it('renders reservation confirmed, reminder, and invoice templates', () => {
      const confirmedFull = buildReservationConfirmedEmailTemplate({
        customerName: 'Lan',
        reservationCode: 'RES-100',
        branchName: 'FoodHub Q1',
        branchAddress: '123 Lê Lợi',
        branchPhone: '0909123456',
        reservationDate: '2026-12-25',
        reservationTime: '18:00',
        guestCount: 4,
        tableName: 'B02',
        floor: 2,
        specialNotes: 'Ghế trẻ em',
        qrImageUrl: 'https://api.foodhub.vn/qr/RES-100',
        orders: [{ name: 'Lẩu Thái', quantity: 1, unitPrice: 350000, subtotal: 350000 }],
      });
      expect(confirmedFull).toContain('RES-100');
      expect(confirmedFull).toContain('Bàn B02 · Tầng 2');
      expect(confirmedFull).toContain('Ghế trẻ em');
      expect(confirmedFull).toContain('Lẩu Thái');

      const confirmedMinimal = buildReservationConfirmedEmailTemplate({
        customerName: 'Lan',
        reservationCode: 'RES-101',
        branchName: 'FoodHub Q1',
        reservationDate: '2026-12-25',
        reservationTime: '18:00',
        guestCount: 2,
      });
      expect(confirmedMinimal).toContain('Nhà hàng sẽ sắp xếp khi quý khách đến');
      expect(confirmedMinimal).not.toContain('Ghi chú đặc biệt:');

      const reminderHtml = buildReservationReminderEmailTemplate({
        customerName: 'Mai',
        reservationCode: 'RES-102',
        branchName: 'FoodHub Q1',
        reservationDate: '2026-12-25',
        reservationTime: '19:00',
        guestCount: 3,
        appPublicUrl: 'https://foodhub.hcmute.id.vn',
      });
      expect(reminderHtml).toContain('Xem chi tiết lịch đặt bàn');
      expect(reminderHtml).toContain('https://foodhub.hcmute.id.vn/profile?tab=reservations');

      const invoiceWithDeposit = buildReservationInvoiceEmailTemplate({
        customerName: 'Nam',
        reservationCode: 'RES-103',
        branchName: 'FoodHub Q1',
        branchAddress: '123 Lê Lợi',
        reservationDate: '2026-12-25',
        reservationTime: '20:00',
        tableName: 'C01',
        floor: 1,
        items: [{ name: 'Bò Bít Tết', quantity: 2, unitPrice: 250000, subtotal: 500000 }],
        totalFoodAmount: 500000,
        depositAmount: 100000,
        settlementAmount: 400000,
        paymentMethod: 'MOMO',
        transactionCode: 'MM-999',
      });
      expect(invoiceWithDeposit).toContain('Tiền cọc đã cấn trừ:');
      expect(invoiceWithDeposit).toContain('MM-999');
      expect(invoiceWithDeposit).toContain('Bàn C01 (Tầng 1)');

      const invoiceNoDeposit = buildReservationInvoiceEmailTemplate({
        customerName: 'Nam',
        reservationCode: 'RES-104',
        branchName: 'FoodHub Q1',
        reservationDate: '2026-12-25',
        reservationTime: '20:00',
        items: [{ name: 'Trà Sữa', quantity: 1, unitPrice: 40000, subtotal: 40000 }],
        totalFoodAmount: 40000,
        depositAmount: 0,
        settlementAmount: 40000,
        paymentMethod: 'CASH',
      });
      expect(invoiceNoDeposit).not.toContain('Tiền cọc đã cấn trừ:');
      expect(invoiceNoDeposit).not.toContain('Mã giao dịch:');
    });
  });
});
