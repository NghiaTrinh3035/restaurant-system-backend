import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { Transporter } from 'nodemailer';
import { buildOtpEmailTemplate } from './templates/otp.template';
import {
  buildReservationConfirmedEmailTemplate,
  ReservationConfirmedEmailData,
} from './templates/reservation-confirmed.template';
import {
  buildPickupOrderInvoiceEmailTemplate,
  PickupOrderInvoiceEmailData,
} from './templates/pickup-order-invoice.template';
import {
  buildPickupOrderReadyEmailTemplate,
  PickupOrderReadyEmailData,
} from './templates/pickup-order-ready.template';
import {
  buildPickupOrderPreparingEmailTemplate,
  PickupOrderPreparingEmailData,
} from './templates/pickup-order-preparing.template';
import {
  buildPickupOrderReminderEmailTemplate,
  PickupOrderReminderEmailData,
} from './templates/pickup-order-reminder.template';
import {
  buildReservationInvoiceEmailTemplate,
  ReservationInvoiceEmailData,
} from './templates/reservation-invoice.template';
import {
  buildReservationReminderEmailTemplate,
  ReservationReminderEmailData,
} from './templates/reservation-reminder.template';
import {
  buildReservationQrImageUrl,
  generateReservationQrPngBuffer,
} from 'src/modules/reservations/helpers/reservation-qr.helper';

export interface SendMailOptions {
  to: string;
  subject: string;
  html: string;
  smtpHtml?: string;
  attachments?: Array<{
    filename: string;
    content: Buffer;
    cid?: string;
    contentType?: string;
  }>;
  type?: string;
  data?: Record<string, any>;
  senderName?: string;
}

@Injectable()
export class MailService {
  private readonly transporter: Transporter;
  private readonly logger = new Logger(MailService.name);

  constructor(private readonly configService: ConfigService) {
    this.transporter = nodemailer.createTransport({
      host: this.configService.get<string>('MAIL_HOST'),
      port: this.configService.get<number>('MAIL_PORT'),
      secure: false, // STARTTLS on port 587
      auth: {
        user: this.configService.get<string>('MAIL_USER'),
        pass: this.configService.get<string>('MAIL_PASS'),
      },
    });
  }

  /**
   * Phương thức điều phối gửi email tập trung cho toàn bộ ứng dụng:
   * - Nếu NODE_ENV === 'development': gửi qua SMTP Nodemailer trực tiếp.
   * - Nếu NODE_ENV !== 'development' (Production / Staging / Render): gửi qua Google Apps Script Webhook.
   *   (Backend tự sinh HTML chuẩn và gửi sang GAS để GmailApp phát đi -> đảm bảo 100% đồng nhất giao diện).
   * - Nếu chạy ở dev nhưng SMTP lỗi: tự động kích hoạt fallback sang GAS nếu có cấu hình GOOGLE_APPS_SCRIPT_URL.
   */
  async sendMail(options: SendMailOptions): Promise<void> {
    const isDev = this.configService.get<string>('NODE_ENV') === 'development';
    const gasUrl = this.configService.get<string>('GOOGLE_APPS_SCRIPT_URL');
    const type = options.type !== undefined ? options.type : 'CUSTOM';

    // 1. Production / Non-development: Gửi qua Google Apps Script Webhook
    if (!isDev && gasUrl) {
      this.logger.log(`[Production/Render] Gửi email [${type}] tới ${options.to} qua Google Apps Script Webhook...`);
      await this.sendViaGoogleAppsScript(options, gasUrl);
      return;
    }

    // 2. Development: Gửi qua SMTP Nodemailer
    try {
      const from = this.configService.getOrThrow<string>('MAIL_FROM');
      await this.transporter.sendMail({
        from,
        to: options.to,
        subject: options.subject,
        html: options.smtpHtml || options.html,
        ...(options.attachments ? { attachments: options.attachments } : {}),
      });
      this.logger.log(`[Development] Đã gửi email [${type}] thành công tới ${options.to} qua SMTP`);
    } catch (error: any) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.logger.error(`Lỗi gửi mail qua SMTP tới ${options.to}: ${errorMessage}`);

      // Fallback: Nếu SMTP thất bại và có cấu hình GAS URL, chuyển hướng dự phòng sang GAS
      if (gasUrl) {
        this.logger.warn(`[Fallback] Kích hoạt phương thức dự phòng gửi email [${type}] tới ${options.to} qua Google Apps Script...`);
        try {
          await this.sendViaGoogleAppsScript(options, gasUrl);
          return;
        } catch (gasError) {
          this.logger.error(`[Fallback Error] Cả SMTP và Google Apps Script đều thất bại cho ${options.to}`, gasError);
        }
      }

      throw error;
    }
  }

  /**
   * Gửi request tới Google Apps Script Webhook
   */
  private async sendViaGoogleAppsScript(options: SendMailOptions, gasUrl: string): Promise<void> {
    const type = options.type !== undefined ? options.type : 'CUSTOM';
    try {
      const mailFrom = this.configService.get<string>('MAIL_FROM');
      let senderName = options.senderName;
      if (!senderName && mailFrom) {
        senderName = mailFrom.replace(/<.*>/, '').replace(/"/g, '').trim();
      }

      const payload = {
        to: options.to,
        subject: options.subject,
        html: options.html,
        ...(senderName ? { senderName } : {}),
      };

      const response = await fetch(gasUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });

      if (!response.ok) {
        throw new Error(`Google Apps Script trả về mã HTTP ${response.status}: ${response.statusText}`);
      }

      const rawResult = (await response.json().catch(async () => {
        const text = await response.text();
        return { message: text };
      })) as Record<string, unknown> | null;

      if (rawResult && rawResult.success === false) {
        const errDetail =
          typeof rawResult.message === 'string' ? rawResult.message : 'Lỗi không xác định từ GAS';
        throw new Error(`Google Apps Script báo lỗi: ${errDetail}`);
      }

      this.logger.log(`Đã gửi email [${type}] thành công tới ${options.to} qua Google Apps Script Webhook!`);
    } catch (error) {
      this.logger.error(`Lỗi khi gọi Google Apps Script Webhook cho ${options.to}:`, error);
      throw error;
    }
  }

  /**
   * Gửi email OTP xác thực tài khoản / quên mật khẩu.
   */
  async sendOtpEmail(to: string, otp: string): Promise<void> {
    const subject = '🔐 Mã xác thực OTP — Restaurant Reservation System';
    const html = buildOtpEmailTemplate(otp);

    await this.sendMail({
      to,
      subject,
      html,
      type: 'OTP',
      data: { otp },
    });
  }

  /**
   * Gửi email xác nhận đặt bàn khi nhân viên duyệt đơn (CONFIRMED) kèm mã QR Check-in.
   */
  async sendReservationConfirmedEmail(
    to: string,
    data: ReservationConfirmedEmailData,
  ): Promise<void> {
    const qrSecret = this.configService.getOrThrow<string>('JWT_ACCESS_SECRET');
    const backendPublicUrl = this.configService.getOrThrow<string>('BACKEND_PUBLIC_URL');
    const paymentCallbackBaseUrl = this.configService.getOrThrow<string>('PAYMENT_CALLBACK_BASE_URL');
    const qrImageUrl =
      data.qrImageUrl ||
      buildReservationQrImageUrl({
        reservationCode: data.reservationCode,
        secret: qrSecret,
        backendPublicUrl,
        paymentCallbackBaseUrl,
      });
    const enrichedData: ReservationConfirmedEmailData = {
      ...data,
      qrImageUrl,
    };
    const subject = `🍽️ Xác nhận đặt bàn thành công [${data.reservationCode}] — FoodHub`;
    const html = buildReservationConfirmedEmailTemplate(enrichedData);
    const qrBuffer = await generateReservationQrPngBuffer({
      reservationCode: data.reservationCode,
      branchId: data.branchId || '',
    }).catch(() => null);

    await this.sendMail({
      to,
      subject,
      html,
      ...(qrBuffer && qrImageUrl
        ? {
            smtpHtml: html.replace(qrImageUrl, 'cid:reservation-qr'),
            attachments: [
              {
                filename: `qr-checkin-${data.reservationCode}.png`,
                content: qrBuffer,
                cid: 'reservation-qr',
                contentType: 'image/png',
              },
            ],
          }
        : {}),
      type: 'RESERVATION_CONFIRMED',
      data: { reservationCode: data.reservationCode, qrImageUrl },
    });
  }

  /**
   * Gửi email nhắc nhở trước giờ hẹn dùng bữa tại nhà hàng kèm mã QR Check-in.
   */
  async sendReservationReminderEmail(
    to: string,
    data: ReservationReminderEmailData,
  ): Promise<void> {
    const qrSecret = this.configService.getOrThrow<string>('JWT_ACCESS_SECRET');
    const backendPublicUrl = this.configService.getOrThrow<string>('BACKEND_PUBLIC_URL');
    const paymentCallbackBaseUrl = this.configService.getOrThrow<string>('PAYMENT_CALLBACK_BASE_URL');
    const qrImageUrl =
      data.qrImageUrl ||
      buildReservationQrImageUrl({
        reservationCode: data.reservationCode,
        secret: qrSecret,
        backendPublicUrl,
        paymentCallbackBaseUrl,
      });
    const appPublicUrl =
      data.appPublicUrl ?? this.configService.get<string>('APP_PUBLIC_URL') ?? null;
    const enrichedData: ReservationReminderEmailData = {
      ...data,
      qrImageUrl,
      appPublicUrl,
    };
    const subject = `⏰ Nhắc lịch hẹn dùng bữa lúc ${data.reservationTime} hôm nay [${data.reservationCode}] — FoodHub`;
    const html = buildReservationReminderEmailTemplate(enrichedData);
    const qrBuffer = await generateReservationQrPngBuffer({
      reservationCode: data.reservationCode,
      branchId: data.branchId || '',
    }).catch(() => null);

    await this.sendMail({
      to,
      subject,
      html,
      ...(qrBuffer && qrImageUrl
        ? {
            smtpHtml: html.replace(qrImageUrl, 'cid:reservation-qr'),
            attachments: [
              {
                filename: `qr-checkin-${data.reservationCode}.png`,
                content: qrBuffer,
                cid: 'reservation-qr',
                contentType: 'image/png',
              },
            ],
          }
        : {}),
      type: 'RESERVATION_REMINDER',
      data: { reservationCode: data.reservationCode, qrImageUrl },
    });
  }

  /**
   * Gửi email hóa đơn & xác nhận đơn mang về khi khách đặt và thanh toán thành công.
   */
  async sendPickupOrderInvoiceEmail(
    to: string,
    data: PickupOrderInvoiceEmailData,
  ): Promise<void> {
    const subject = `🧾 Hóa đơn & Xác nhận đơn mang về [${data.orderCode}] — FoodHub`;
    const html = buildPickupOrderInvoiceEmailTemplate(data);

    await this.sendMail({
      to,
      subject,
      html,
      type: 'PICKUP_ORDER_INVOICE',
      data: { orderCode: data.orderCode },
    });
  }

  /**
   * Gửi email thông báo bếp đang chế biến & sắp có món (PREPARING) cho đơn mang về.
   */
  async sendPickupOrderPreparingEmail(
    to: string,
    data: PickupOrderPreparingEmailData,
  ): Promise<void> {
    const subject = `👨‍🍳 Bếp đang chuẩn bị món cho đơn [${data.orderCode}] — FoodHub`;
    const html = buildPickupOrderPreparingEmailTemplate(data);

    await this.sendMail({
      to,
      subject,
      html,
      type: 'PICKUP_ORDER_PREPARING',
      data: { orderCode: data.orderCode },
    });
  }

  /**
   * Gửi email nhắc nhở trước 30 phút giờ hẹn đến lấy đơn mang về.
   */
  async sendPickupOrderReminderEmail(
    to: string,
    data: PickupOrderReminderEmailData,
  ): Promise<void> {
    const appPublicUrl =
      data.appPublicUrl ?? this.configService.get<string>('APP_PUBLIC_URL') ?? null;
    const subject = `⏰ Sắp đến giờ nhận món lúc ${data.pickupTime} [${data.orderCode}] — FoodHub`;
    const html = buildPickupOrderReminderEmailTemplate({ ...data, appPublicUrl });

    await this.sendMail({
      to,
      subject,
      html,
      type: 'PICKUP_ORDER_REMINDER',
      data: { orderCode: data.orderCode },
    });
  }

  /**
   * Gửi email thông báo món ăn đã được nhà bếp chuẩn bị xong (READY) chờ khách đến nhận.
   */
  async sendPickupOrderReadyEmail(
    to: string,
    data: PickupOrderReadyEmailData,
  ): Promise<void> {
    const subject = `🥡 Món ăn đã sẵn sàng để lấy! [${data.orderCode}] — FoodHub`;
    const html = buildPickupOrderReadyEmailTemplate(data);

    await this.sendMail({
      to,
      subject,
      html,
      type: 'PICKUP_ORDER_READY',
      data: { orderCode: data.orderCode },
    });
  }

  /**
   * Gửi email hóa đơn quyết toán bàn khi bữa ăn hoàn tất.
   */
  async sendReservationInvoiceEmail(
    to: string,
    data: ReservationInvoiceEmailData,
  ): Promise<void> {
    const subject = `🧾 Hóa đơn thanh toán bữa ăn [${data.reservationCode}] — FoodHub`;
    const html = buildReservationInvoiceEmailTemplate(data);

    await this.sendMail({
      to,
      subject,
      html,
      type: 'RESERVATION_INVOICE',
      data: { reservationCode: data.reservationCode },
    });
  }
}
