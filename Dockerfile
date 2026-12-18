# Stage 1: Build môi trường
FROM node:24-alpine AS builder

WORKDIR /usr/src/app

# Copy các file cấu hình package
COPY package*.json ./
COPY prisma ./prisma/

# Cài đặt tất cả dependencies (bao gồm cả devDependencies để build)
RUN npm ci

# Khởi tạo Prisma Client (đặt trước COPY . . để tận dụng Docker layer cache khi chỉ sửa code TS)
RUN npx prisma generate

# Copy toàn bộ source code
COPY . .

# Build ứng dụng NestJS
RUN npm run build

# Stage 2: Môi trường Production thu gọn
FROM node:24-alpine AS production

WORKDIR /usr/src/app

# Copy các file cấu hình package
COPY package*.json ./
COPY prisma ./prisma/

# Chỉ cài đặt dependencies cần thiết cho production
RUN npm ci --omit=dev

# Khởi tạo Prisma Client cho production
RUN npx prisma generate

# Copy thư mục dist từ builder stage sang
COPY --from=builder /usr/src/app/dist ./dist

# Đặt biến môi trường mặc định là production
ENV NODE_ENV=production

# PORT được nạp từ .env lúc chạy container; 3000 là cổng dùng trên OCI A1
EXPOSE 3000

# Docker đánh dấu container unhealthy nếu /api/health lỗi 3 lần liên tiếp; pipeline dựa vào trạng thái này để rollback
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + process.env.PORT + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Lệnh khởi chạy
CMD ["node", "dist/main"]
