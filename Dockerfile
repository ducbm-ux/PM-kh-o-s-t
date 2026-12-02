FROM node:22-slim

WORKDIR /app

# Cài đặt dependencies
COPY package.json package-lock.json* ./
RUN npm ci

# Sao chép mã nguồn và build giao diện Vite
COPY . .
RUN npm run build

# Tạo thư mục dữ liệu nội bộ (SQLite + Vault + Backup)
RUN mkdir -p /app/.data/backups

ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

# Mặc định chạy Web Server; dịch vụ Worker chạy với lệnh: npx tsx worker.ts
CMD ["npx", "tsx", "server.ts"]
