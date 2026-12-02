# HƯỚNG DẪN TRIỂN KHAI MÁY CHỦ NỘI BỘ (ON-PREMISE)
## Hệ thống Quản lý & Gửi Email Lấy Ý Kiến Phản Hồi (Đảm bảo chất lượng)

Tài liệu này hướng dẫn cài đặt, cấu hình bảo mật, vận hành Background Email Worker và sao lưu/phục hồi hệ thống trên máy chủ nội bộ của trường đại học.

---

## 1. Yêu cầu môi trường

- **Node.js**: >= 22.x (hỗ trợ sẵn `node:sqlite` tích hợp, không cần biên dịch native addon)
- **Hệ điều hành**: Ubuntu 22.04+ / Debian 12+ hoặc Docker Engine 24+
- **Reverse Proxy**: Nginx (khuyến nghị HTTPS qua chứng chỉ TLS nội bộ hoặc Let's Encrypt)
- **CSDL tùy chọn**: SQLite nội bộ (mặc định tại `.data/app.db`) hoặc PostgreSQL 15+ / MySQL 8+

---

## 2. Cấu hình biến môi trường (`.env`)

Sao chép `.env.example` thành `.env` và thiết lập các khóa bảo mật:

```bash
cp .env.example .env
```

Các biến quan trọng:
- `APP_URL`: Tên miền công khai (vd: `https://khaosat.university.edu.vn`) dùng cho Tracking Pixel và Microsoft OAuth Redirect URI.
- `EMAIL_VAULT_SECRET`: Chuỗi bí mật >= 32 ký tự để mã hóa AES-256-GCM cho thông tin SMTP / OAuth / DB password.
- `ADMIN_INIT_USERNAME` / `ADMIN_INIT_PASSWORD` *(tùy chọn)*: Nếu bỏ trống, hệ thống sẽ hiển thị màn hình **Khởi tạo Quản trị viên đầu tiên** ngay lần mở web đầu tiên.
- `EMBEDDED_WORKER`: Đặt `false` khi chạy tách tiến trình Worker độc lập (`worker.ts`), hoặc `true` nếu chạy gộp chung tiến trình Web Server.

> **Lưu ý bảo mật**: Tuyệt đối không đưa tệp `.env` hoặc thư mục `.data/` vào Git.

---

## 3. Triển khai nhanh bằng Docker Compose (Khuyến nghị)

```bash
docker compose up -d --build
```

Mặc định Docker Compose khởi chạy 2 container:
1. `qa-email-survey-web` (port `3000`, `EMBEDDED_WORKER=false`)
2. `qa-email-survey-worker` (`npx tsx worker.ts`) dùng chung volume `.data`

Nếu muốn kèm PostgreSQL container:
```bash
docker compose --profile postgres up -d --build
```

---

## 4. Triển khai trực tiếp trên Linux + Systemd + Nginx

```bash
npm ci
npm run build
```

1. Cấu hình Nginx Reverse Proxy dựa theo mẫu `deploy/nginx.conf.example`.
2. Khởi chạy Web Server (vd với `EMBEDDED_WORKER=false` nếu chạy Worker riêng):
   ```bash
   PORT=3000 EMBEDDED_WORKER=false npx tsx server.ts
   ```
3. Cài đặt dịch vụ nền Background Worker (`deploy/email-survey-worker.service`):
   ```bash
   sudo cp deploy/email-survey-worker.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now email-survey-worker
   sudo journalctl -u email-survey-worker -f
   ```

---

## 5. Quy trình khởi tạo lần đầu & Phân quyền (RBAC)

1. Truy cập ứng dụng qua trình duyệt (`https://khaosat.university.edu.vn`).
2. Nếu chưa có tài khoản Admin nào, màn hình **Khởi tạo Quản trị viên đầu tiên** xuất hiện. Nhập tên đăng nhập, email công vụ, mật khẩu (>= 8 ký tự).
3. Sau khi đăng nhập:
   - Vào **Quản trị hệ thống → Cấu hình Server & Database**: Kiểm tra tên miền, múi giờ `Asia/Ho_Chi_Minh`, kết nối CSDL (SQLite/PostgreSQL/MySQL), nhấn **KIỂM TRA KẾT NỐI** và **KHỞI TẠO CƠ SỞ DỮ LIỆU** nếu cần.
   - Vào **Quản trị hệ thống → Quản lý tài khoản & Phân quyền**: Tạo tài khoản cho cán bộ/chuyên viên, chọn vai trò (`admin`, `manager`, `staff` hoặc tự tạo vai trò), gán phạm vi dữ liệu (`all`, `department`, `own`) và bật tùy chọn bắt buộc đổi mật khẩu ở lần đăng nhập đầu tiên.

---

## 6. Cơ chế an toàn Worker & Xử lý trạng thái `Unknown`

- **Single-Active Worker Lease**: Chỉ một tiến trình Worker được giữ khóa thuê hoạt động tại một thời điểm (chống gửi trùng email khi có nhiều instance).
- **Chống gửi trùng sau crash/restart**: Nếu server hoặc worker bị ngắt đột ngột giữa lúc đang gửi một email (`processing`), khi khởi động lại hệ thống tự động chuyển mục đó sang trạng thái **`Unknown (Cần đối chiếu)`** thay vì tự động gửi lại.
- **Đối chiếu thủ công**: Tại menu **Theo dõi tình trạng email**, Admin kiểm tra hộp thư đã gửi (Sent folder) rồi chọn:
  - **Xác nhận đã gửi** (nếu email thực tế đã đi)
  - **Gửi lại** (nếu email chưa được gửi, đưa về hàng đợi `retry`)

---

## 7. Sao lưu & Phục hồi dữ liệu

- Vào **Quản trị hệ thống → Sao lưu & Phục hồi** để tạo snapshot JSON trên máy chủ (lưu trong `.data/backups/`) và tải về lưu trữ ngoại tuyến.
- Bản sao lưu tự động loại bỏ mật khẩu nhạy cảm (SMTP password, OAuth Client Secret, password hash).
- Khi phục hồi từ bản sao lưu có sẵn hoặc tệp JSON tải lên, hệ thống luôn kiểm tra cấu trúc manifest và yêu cầu hộp thoại xác nhận trước khi ghi đè.
