# FoodHub — Restaurant Reservation Management System (Backend)

Dịch vụ Backend cho hệ thống quản lý và đặt bàn nhà hàng **FoodHub**, hỗ trợ đầy đủ luồng nghiệp vụ: đặt bàn trực tuyến, giữ bàn thời gian thực, đặt món mang về (Takeaway), gọi món tại bàn bằng QR (Dine-in), điều phối màn hình Bếp (KDS), thanh toán trực tuyến (MoMo, SePay), thông báo thời gian thực và thống kê vận hành.

## Công nghệ sử dụng

- **Framework:** NestJS 11 (TypeScript)
- **ORM & CSDL:** Prisma 6, PostgreSQL 18 (`postgres:18-alpine`)
- **Cache & Realtime Locking:** Redis 7 (`redis:7-alpine`, `ioredis`)
- **Realtime:** Socket.IO (`@nestjs/websockets`, `@nestjs/platform-socket.io`)
- **Bảo mật & Tiện ích:** JWT (Access/Refresh Token), Google OAuth 2.0, Helmet, Compression, Throttler, Class-Validator, Swagger (OpenAPI)
- **Tích hợp ngoài:** MoMo, SePay, Cloudinary, Nodemailer / Google Apps Script Webhook
- **Hạ tầng triển khai:** Docker (Multi-stage ARM64), Cloudflare Tunnel, Oracle Cloud Infrastructure (OCI A1)

## Cấu trúc thư mục `src/`

```text
src/
├── config/                     # Cấu hình tập trung và validation biến môi trường (env.validation.ts)
├── core/
│   ├── common/
│   │   ├── decorators/         # Custom decorators (@Public, @Roles, @CurrentUser, ...)
│   │   ├── filters/            # GlobalExceptionFilter
│   │   ├── guards/             # JwtAuthGuard, RolesGuard, ...
│   │   ├── helpers/            # Helper phân quyền chi nhánh (branch-access.helper)
│   │   ├── interceptors/       # TransformInterceptor chuẩn hóa response
│   │   └── interfaces/         # ICurrentUser và các kiểu dùng chung
│   ├── dto/                    # ApiResponseDto, PaginationQueryDto, PaginationMetaDto
│   ├── exceptions/             # Các lớp ngoại lệ nghiệp vụ
│   ├── ngrok/                  # Hỗ trợ tunnel callback khi phát triển cục bộ
│   └── security/               # Cấu hình JWT Strategy, Module và WsJwtGuard
├── gateway/                    # TablesGateway (WebSocket realtime cho bàn, bếp, đặt bàn, mang về)
├── mail/
│   ├── helpers/                # Escape HTML/URL chống XSS & layout email dùng chung
│   ├── templates/              # Template HTML email (OTP, xác nhận/nhắc lịch/hóa đơn)
│   ├── mail.module.ts
│   └── mail.service.ts
├── modules/
│   ├── auth/                   # Đăng ký, đăng nhập, OTP, Refresh Token, Google OAuth 2.0
│   ├── client-logs/            # Thu thập log lỗi từ phía Frontend (POST /api/client-logs)
│   ├── dine-in/                # Phiên ăn tại bàn, gọi món QR, hóa đơn tạm tính & quyết toán
│   ├── health/                 # Kiểm tra trạng thái hệ thống, DB, Redis (GET /api/health)
│   ├── kitchen/                # Màn hình bếp (KDS), chuyển trạng thái món theo thời gian thực
│   ├── menus/                  # Danh mục món, món ăn và thực đơn theo từng chi nhánh
│   ├── notifications/          # Thông báo in-app, tùy chọn email, nhắc lịch & cảnh báo tự động
│   ├── payments/               # Thanh toán cọc/quyết toán/đơn mang về qua MoMo & SePay (IPN)
│   ├── pickup-orders/          # Đơn mang về (Takeaway), mã QR nhận món & luồng trạng thái
│   ├── reservations/           # Đặt bàn, kiểm tra bàn trống, QR check-in & thanh toán cọc
│   ├── restaurants/            # Quản lý chi nhánh, giờ mở cửa, khoảng cách Haversine
│   ├── reviews/                # Đánh giá chi nhánh và kiểm duyệt
│   ├── statistics/             # Báo cáo doanh thu, đặt bàn, hiệu suất chi nhánh
│   ├── tables/                 # Loại bàn, sơ đồ bàn, giữ bàn Redis lock & tự động giải phóng bàn
│   ├── uploads/                # Tải ảnh lên Cloudinary
│   └── users/                  # Quản lý khách hàng và nhân sự chi nhánh
├── prisma/                     # PrismaService và PrismaModule (multi-file schema tại prisma/schema/)
├── redis/                      # RedisModule và helper cache/distributed lock
├── app.module.ts               # Root module và Global Guards (Throttler, JWT)
└── main.ts                     # Bootstrap ứng dụng, CORS, Helmet, ValidationPipe, Swagger
```

## Yêu cầu môi trường

- **Node.js:** `24.x` (đồng bộ với image `node:24-alpine` và GitHub Actions)
- **Docker & Docker Compose:** dùng để khởi chạy PostgreSQL 18 và Redis 7 (hoặc toàn bộ stack)

## Biến môi trường

Sao chép tệp mẫu [`.env.example`](.env.example) thành `.env` và điền đầy đủ giá trị. Toàn bộ biến bắt buộc được kiểm tra nghiêm ngặt khi khởi động tại [`src/config/env.validation.ts`](src/config/env.validation.ts) (không dùng fallback ngầm).

| Nhóm biến | Các biến chính | Mục đích |
| --- | --- | --- |
| **Ứng dụng & CORS** | `NODE_ENV`, `PORT`, `APP_PUBLIC_URL`, `BACKEND_PUBLIC_URL`, `CORS_ALLOWED_ORIGINS` | Cổng dịch vụ, URL công khai FE/BE và danh sách origin hợp lệ cho CORS (`credentials: true`) |
| **Database** | `DATABASE_URL`, `SHADOW_DATABASE_URL` (tùy chọn) | Kết nối PostgreSQL 18 cho Prisma |
| **Redis** | `REDIS_HOST`, `REDIS_PORT`, `REDIS_USER`, `REDIS_PASS`, `REDIS_TLS` | Kết nối Redis 7 cho cache, giữ bàn và khóa phân tán |
| **JWT** | `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `JWT_ACCESS_EXPIRES_IN`, `JWT_REFRESH_EXPIRES_IN` | Ký và xác thực Access/Refresh Token và QR check-in |
| **Google OAuth** | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_CALLBACK_URL` | Đăng nhập bằng tài khoản Google |
| **Thanh toán (MoMo & SePay)** | `PAYMENT_CALLBACK_BASE_URL`, `MOMO_PARTNER_CODE`, `MOMO_ACCESS_KEY`, `MOMO_SECRET_KEY`, `MOMO_ENDPOINT`, `SEPAY_MERCHANT_ID`, `SEPAY_SECRET_KEY`, `SEPAY_CHECKOUT_URL`, `SEPAY_API_URL` | Khởi tạo giao dịch và xác thực IPN/Webhook |
| **Cloudinary** | `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`, `CLOUDINARY_FOLDER` | Lưu trữ hình ảnh chi nhánh, món ăn và đánh giá |
| **Email** | `MAIL_HOST`, `MAIL_PORT`, `MAIL_USER`, `MAIL_PASS`, `MAIL_FROM`, `GOOGLE_APPS_SCRIPT_URL` | Gửi email OTP, xác nhận, nhắc lịch và hóa đơn qua SMTP (dev) hoặc Google Apps Script (prod) |
| **Tunnel & Lịch nhắc** | `CMD_NGROK`, `TUNNEL_TOKEN`, `RESERVATION_REMINDER_MINUTES`, `PICKUP_REMINDER_MINUTES`, `PICKUP_OVERDUE_MINUTES`, `TABLE_DIRTY_ALERT_MINUTES` | Tunnel callback/production và cấu hình ngưỡng thời gian nhắc lịch, cảnh báo bàn bẩn |

## Hướng dẫn chạy cục bộ (Local)

1. **Khởi chạy PostgreSQL và Redis bằng Docker Compose** (đảm bảo đã cấu hình `DB_USER`, `DB_PASS`, `DB_NAME`, `REDIS_PASS` trong `.env`):
   ```bash
   docker compose up -d postgres redis
   ```
2. **Cài đặt phụ thuộc và sinh Prisma Client:**
   ```bash
   npm ci
   npx prisma generate
   ```
3. **Đồng bộ schema cơ sở dữ liệu (môi trường phát triển):**
   ```bash
   npx prisma db push
   ```
   > **Lưu ý:** Thư mục `prisma/migrations` hiện đang trống nên môi trường dev và CI test dùng `npx prisma db push` để tạo schema trực tiếp từ `prisma/schema/`. Repository hiện chưa cấu hình script seed tự động trong `package.json`; có thể khởi tạo tài khoản/dữ liệu ban đầu qua API đăng ký hoặc trực tiếp bằng `npx prisma studio`.
4. **Chạy server ở chế độ phát triển:**
   ```bash
   npm run start:dev
   ```

## Lệnh kiểm tra chất lượng mã nguồn

| Mục đích | Lệnh |
| --- | --- |
| Kiểm tra phân tích tĩnh (`ESLint + eslint-plugin-sonarjs` mức `error`) | `npm run lint` |
| Xuất báo cáo HTML phân tích tĩnh (`reports/eslint.html`) | `npm run lint:report` |
| Kiểm tra trùng lặp mã nguồn (`jscpd`, ngưỡng ≤ 3%) | `npm run dup` |
| Chạy unit test | `npm test` |
| Chạy unit test kèm báo cáo coverage (`text-summary`, `lcov`, `json-summary`, `html`; ngưỡng tối thiểu 70% line cho 6 module cốt lõi) | `npm run test:cov` |
| Chạy integration test với PostgreSQL 18 và Redis 7 thật (bắt buộc DB cục bộ tên kết thúc bằng `_test`) | `npm run test:int` |
| Build kiểm tra TypeScript / NestJS | `npm run build` |
| Kiểm tra lỗ hổng phụ thuộc production | `npm audit --omit=dev` |

### Integration test & Load test (k6)

- **Integration test (`test/integration/`):** Khởi động `AppModule` thật kết nối PostgreSQL 18 và Redis 7 cục bộ (chỉ stub các cổng ngoài như MoMo, SePay HTTP, Mail và Cloudinary). Script `test-env.guard.ts` sẽ từ chối chạy ngay lập tức nếu `DATABASE_URL` không trỏ về `localhost`/`127.0.0.1` hoặc tên database không kết thúc bằng `_test`.
- **Load test (`test/load/`):** Chỉ chạy cục bộ hoặc qua workflow thủ công [`.github/workflows/load-test.yml`](.github/workflows/load-test.yml) — **tuyệt đối không chạy vào môi trường production** (cả `read.js` và `reservation.js` đều có kiểm tra chặn `BASE_URL` không phải `localhost`/`127.0.0.1`).
  ```bash
  mkdir -p test/load/results
  npx prisma db push --skip-generate
  npx ts-node --compiler-options '{"module":"commonjs"}' test/load/seed-load-data.ts
  k6 run test/load/read.js
  k6 run test/load/reservation.js
  ```

## Tài liệu API & Endpoint giám sát

- **Swagger UI:** `GET /api/docs` *(chỉ kích hoạt khi `NODE_ENV !== 'production'`)*
- **Health Check:** `GET /api/health` — kiểm tra kết nối PostgreSQL, Redis và trạng thái sẵn sàng của container (được `HEALTHCHECK` trong Dockerfile và bước xác minh sau deploy sử dụng)
- **Client Error Logs:** `POST /api/client-logs` — tiếp nhận báo lỗi runtime từ Frontend để theo dõi tập trung trong log hệ thống

## Quy trình CI/CD & Sơ đồ triển khai

Pipeline tại [`.github/workflows/backend-deploy.yml`](.github/workflows/backend-deploy.yml) tự động chạy khi mở Pull Request vào `dev`/`main` và triển khai khi push lên `main`:

1. **Lint:** kiểm tra phân tích tĩnh bằng **`ESLint + eslint-plugin-sonarjs` (mức `error` tương ứng Blocker/Critical)** qua `npm run lint` và tỷ lệ trùng lặp mã nguồn bằng **`jscpd` (≤ 3%)** qua `npm run dup`; đồng thời xuất báo cáo HTML (`npm run lint:report`, `npx jscpd src --reporters html --output reports/jscpd`) và tải lên artifact `backend-static-analysis-report` (lưu trữ 14 ngày).
2. **Test & Coverage:** chạy `npm run test:cov` (kiểm tra ngưỡng tối thiểu 70% line cho `auth`, `tables`, `reservations`, `payments`, `dine-in`, `kitchen`), xuất `lcov`, `json-summary`, `html` và tải artifact `backend-coverage-report` (lưu trữ 14 ngày).
3. **Integration Test:** khởi chạy service `postgres:18-alpine` và `redis:7-alpine`, đẩy schema bằng `npx prisma db push --skip-generate` và chạy `npm run test:int` kiểm tra đồng thời giữ bàn Redis, đặt bàn giao dịch PostgreSQL, idempotency IPN, luồng thanh toán và phân quyền chéo chi nhánh.
4. **Security & Secret Scan:** quét secret lịch sử Git bằng Gitleaks (`v8.21.2`, có cache binary) và kiểm tra `npm audit --omit=dev --audit-level=critical` (tải artifact `backend-npm-audit`, lưu trữ 14 ngày).
5. **Build:** biên dịch ứng dụng NestJS sau khi toàn bộ các cổng chất lượng và integration test đạt yêu cầu.
6. **Docker Build & Deploy (OCI A1):** build image `linux/arm64` qua QEMU/Buildx, đẩy lên GHCR, đồng bộ `docker-compose.yml` lên máy chủ OCI A1 qua SSH, kiểm tra container `healthy` và tự động rollback về image trước đó nếu bản mới không ổn định, sau cùng xác minh endpoint công khai qua Cloudflare Tunnel.

![Sơ đồ triển khai](docs/deployment.png)

## Đóng góp mã nguồn

Vui lòng đọc kỹ quy ước mã nguồn, đặt tên nhánh, commit và quy trình review tại [`CONTRIBUTING.md`](CONTRIBUTING.md) trước khi mở Pull Request.
