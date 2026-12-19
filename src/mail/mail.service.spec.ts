import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { MailService } from './mail.service';
import * as qrHelper from 'src/modules/reservations/helpers/reservation-qr.helper';

jest.mock('nodemailer', () => ({
  createTransport: jest.fn(),
}));

describe('MailService', () => {
  const sendMailMock = jest.fn();

  const createConfigService = (overrides: Record<string, string | number | undefined> = {}) => {
    const values: Record<string, string | number | undefined> = {
      NODE_ENV: 'development',
      MAIL_HOST: 'smtp.example.com',
      MAIL_PORT: 587,
      MAIL_USER: 'mailer@foodhub.vn',
      MAIL_PASS: 'secret',
      MAIL_FROM: '"FoodHub" <no-reply@foodhub.vn>',
      JWT_ACCESS_SECRET: 'jwt-secret-key',
      BACKEND_PUBLIC_URL: 'https://api.foodhub.vn',
      PAYMENT_CALLBACK_BASE_URL: 'https://callback.foodhub.vn',
      APP_PUBLIC_URL: 'https://foodhub.vn',
      ...overrides,
    };

    return {
      get: jest.fn((key: string) => values[key]),
      getOrThrow: jest.fn((key: string) => {
        const val = values[key];
        if (val === undefined) {
          throw new Error(`Missing config ${key}`);
        }
        return val;
      }),
    } as unknown as ConfigService;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    sendMailMock.mockResolvedValue({ messageId: 'msg-1' });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({
      sendMail: sendMailMock,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sends reservation confirmed email with generated QR URL and inline CID attachment over SMTP', async () => {
    const qrUrl = 'https://callback.foodhub.vn/api/reservations/RES-01/qr.png?sig=abc';
    jest.spyOn(qrHelper, 'buildReservationQrImageUrl').mockReturnValue(qrUrl);
    jest
      .spyOn(qrHelper, 'generateReservationQrPngBuffer')
      .mockResolvedValue(Buffer.from('png-bytes'));

    const service = new MailService(createConfigService());
    await service.sendReservationConfirmedEmail('khach@foodhub.vn', {
      customerName: 'Trần Văn B',
      reservationCode: 'RES-01',
      branchId: 'branch-1',
      branchName: 'FoodHub Q1',
      reservationDate: '2026-12-25',
      reservationTime: '18:00',
      guestCount: 4,
    });

    expect(sendMailMock).toHaveBeenCalledTimes(1);
    const mailArgs = sendMailMock.mock.calls[0] as [
      {
        to: string;
        subject: string;
        html: string;
        attachments?: Array<{ cid?: string; filename: string }>;
      },
    ];
    expect(mailArgs[0].to).toBe('khach@foodhub.vn');
    expect(mailArgs[0].subject).toContain('RES-01');
    expect(mailArgs[0].html).toContain('cid:reservation-qr');
    expect(mailArgs[0].attachments).toHaveLength(1);
    expect(mailArgs[0].attachments?.[0].cid).toBe('reservation-qr');
  });

  it('sends reservation reminder email even when QR PNG generation fails and uses APP_PUBLIC_URL from config', async () => {
    jest
      .spyOn(qrHelper, 'generateReservationQrPngBuffer')
      .mockRejectedValue(new Error('QR render error'));

    const service = new MailService(createConfigService());
    await service.sendReservationReminderEmail('khach@foodhub.vn', {
      customerName: 'Lê Thị C',
      reservationCode: 'RES-02',
      branchName: 'FoodHub Q3',
      reservationDate: '2026-12-25',
      reservationTime: '19:30',
      guestCount: 2,
      qrImageUrl: 'https://cdn.foodhub.vn/qr-02.png',
    });

    expect(sendMailMock).toHaveBeenCalledTimes(1);
    const mailArgs = sendMailMock.mock.calls[0] as [
      {
        to: string;
        subject: string;
        html: string;
        attachments?: unknown[];
      },
    ];
    expect(mailArgs[0].subject).toContain('19:30');
    expect(mailArgs[0].html).toContain('https://foodhub.vn/profile?tab=reservations');
    expect(mailArgs[0].html).toContain('https://cdn.foodhub.vn/qr-02.png');
    expect(mailArgs[0].attachments).toBeUndefined();
  });

  it('rethrows SMTP error when no Google Apps Script fallback URL is configured', async () => {
    sendMailMock.mockRejectedValueOnce(new Error('SMTP connection refused'));
    const service = new MailService(createConfigService({ GOOGLE_APPS_SCRIPT_URL: undefined }));

    await expect(
      service.sendMail({
        to: 'khach@foodhub.vn',
        subject: 'Test',
        html: '<p>Hello</p>',
      }),
    ).rejects.toThrow('SMTP connection refused');
  });
});
