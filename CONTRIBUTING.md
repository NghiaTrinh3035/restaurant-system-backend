# Hướng dẫn đóng góp (Contributing Guide)

Tài liệu này quy định quy trình làm việc với Git và các tiêu chuẩn mã nguồn bắt buộc của nhóm phát triển **FoodHub Backend**.

## 1. Quy trình nhánh (Branching) & Pull Request

- **Nhánh chính:**
  - `main`: mã nguồn production, chỉ nhận Pull Request từ `dev` (hoặc hotfix khẩn cấp đã kiểm thử).
  - `dev`: nhánh tích hợp chung cho các tính năng và bản sửa lỗi trước khi phát hành.
- **Đặt tên nhánh làm việc** (tách từ `dev`):
  - `feature/<ten-tinh-nang>`: phát triển tính năng mới.
  - `fix/<ten-loi>`: sửa lỗi.
  - `refactor/<pham-vi>`: tái cấu trúc mã nguồn không đổi hành vi nghiệp vụ.
  - `chore/<cong-viec>`: cập nhật cấu hình, CI/CD, tài liệu, công cụ kiểm tra chất lượng.
- **Quy trình Pull Request:**
  - Mở PR từ nhánh công việc vào `dev` (và từ `dev` sang `main` khi phát hành).
  - Mọi PR **bắt buộc có ít nhất 1 approve review chéo** từ thành viên khác trong nhóm trước khi merge.
  - Toàn bộ trạng thái kiểm tra CI (Lint, Test & Coverage, Security & Secret Scan, Build) phải đạt xanh.

## 2. Quy ước Commit (Conventional Commits)

Sử dụng định dạng `<type>(<scope>): <mô tả ngắn gọn>`:

- `feat`: thêm tính năng mới.
- `fix`: sửa lỗi.
- `refactor`: tái cấu trúc mã nguồn.
- `test`: bổ sung hoặc cập nhật test.
- `docs`: cập nhật tài liệu (`README.md`, `CONTRIBUTING.md`, sơ đồ).
- `ci`: thay đổi GitHub Actions, Dockerfile, cấu hình phân tích tĩnh.
- `chore`: cập nhật phụ thuộc, cấu hình dự án.

**Lưu ý:** Không tự ý thêm dòng attribution không thuộc tác giả commit.

## 3. Tiêu chuẩn mã nguồn (Coding Conventions)

- **Linter, Phân tích tĩnh & Format:**
  - Tuân thủ tuyệt đối cấu hình **`ESLint + eslint-plugin-sonarjs` (mức `error` tương ứng Blocker/Critical)** và **`jscpd` (≤ 3%)**; **không sử dụng Prettier**.
  - Không tắt toàn bộ tệp bằng `eslint-disable`. Trường hợp bất khả kháng cần bỏ qua do false positive hoặc ràng buộc kiến trúc, chỉ tắt từng dòng bằng `// eslint-disable-next-line <rule> -- lý do cụ thể` và ghi nhận tại mục bên dưới.
  - **Danh sách luật `sonarjs` đang tắt:** Hiện tại không tắt luật `sonarjs` nào.
  - Mỗi tệp mã nguồn **không vượt quá 1.000 dòng**.
- **Đặt tên:**
  - `PascalCase` cho Class, Interface, Type, Enum, Decorator.
  - `camelCase` cho hàm, phương thức và biến.
- **Type Safety:**
  - Ưu tiên kiểu TypeScript chặt chẽ, **không sử dụng `any`** trong `src/` (không tính tệp kiểm thử `*.spec.ts`).
- **Chất lượng & Độ sạch mã nguồn:**
  - Xóa bỏ toàn bộ mã thừa, hàm, biến và import không sử dụng.
  - Không tạo hàm wrapper vô nghĩa chỉ gọi và trả nguyên vẹn kết quả từ một hàm khác. Chỉ tách helper/wrapper khi có bổ sung logic, chuyển đổi dữ liệu, kiểm soát quyền truy cập hoặc gom khối trùng lặp thực sự.
  - Tỷ lệ trùng lặp mã nguồn toàn bộ `src/` phải giữ **≤ 3%** theo kiểm tra của `jscpd`.
- **Xử lý dữ liệu & Biến môi trường tường minh:**
  - **Không dùng fallback ngầm** cho dữ liệu nghiệp vụ hoặc biến môi trường (ví dụ chuỗi `a || b || giaTriMacDinh` hay `a ?? giaTriMacDinh` để tự suy diễn dữ liệu thiếu).
  - Mọi biến môi trường bắt buộc phải được khai báo và kiểm tra tại `src/config/env.validation.ts`; dữ liệu nghiệp vụ thiếu phải được xử lý tường minh hoặc ném ngoại lệ phù hợp.
- **Giao dịch cơ sở dữ liệu (Transaction):**
  - Mọi thao tác ghi liên quan đến nhiều bảng trong PostgreSQL **bắt buộc sử dụng Prisma transaction** (`this.prisma.$transaction(...)`).
- **Comment:**
  - Viết ngắn gọn, tự nhiên và chỉ giải thích lý do nghiệp vụ/kỹ thuật khi cần thiết; tránh comment dài dòng hoặc mô tả điều hiển nhiên.

## 4. Checklist bắt buộc trước khi mở Pull Request

Chạy đầy đủ các lệnh sau tại thư mục gốc Backend và đảm bảo tất cả đều sạch:

```bash
npm run lint
npm run lint:report
npm run dup
npx jest
npx nest build
git diff
```

- Không còn lỗi ESLint (`eslint-plugin-sonarjs` mức `error`) hoặc lỗi biên dịch TypeScript.
- 100% test pass.
- Tỷ lệ trùng lặp `npm run dup` đạt **≤ 3%**.
- Tự rà soát toàn bộ thay đổi qua `git diff` trước khi gửi review.
