# gemini-cloud-sandbox — Cloud Sandbox, Web Testing, GitHub & Cloudflare Deploy MCP Server

Dự án Cloudflare Workers MCP Server (HTTP/SSE) kết nối **Gemini Desktop App** với **E2B Cloud MicroVM**, **Playwright Chromium**, **GitHub (Fine-grained PAT)** và **Cloudflare Pages / Workers / D1**.

## 1. Cấu hình Biến Môi Trường Bảo Mật (Zero-Code Secrets)

Vào Worker `gemini-cloud-sandbox` trên Cloudflare -> Tab **Settings** -> **Variables and Secrets** -> Nhấn **+ Add**:

- **`E2B_API_KEY`** (**Secret**): API Key từ [e2b.dev](https://e2b.dev).
- **`AUTH_TOKEN`** (**Secret**): Mật khẩu dài ngẫu nhiên (>= 32 ký tự) để bảo vệ cổng MCP.
- **`GITHUB_TOKEN`** (**Secret**): Fine-grained PAT cấp `Contents: Read and write` và `Pull requests: Read and write` cho repo cố định.
- **`CLOUDFLARE_API_TOKEN`** (**Secret**): Custom API Token từ tài khoản Cloudflare phụ, cấp quyền:
  - `Workers Scripts: Edit`
  - `Cloudflare Pages: Edit`
  - `D1: Edit`
  - `Account Settings: Read`
- **`CLOUDFLARE_ACCOUNT_ID`** (**Secret** hoặc **Text**): Account ID (32 ký tự hex) của tài khoản Cloudflare phụ.

## 2. Danh sách công cụ Cloudflare (6 Tools)

- `cf_pages_manage` — Liệt kê, tạo project Cloudflare Pages và xem danh sách deployment / link preview.
- `cf_deploy_pages` — Deploy thư mục tĩnh từ sandbox lên Cloudflare Pages (tự tạo project nếu chưa có).
- `cf_worker_deploy` — Build & deploy Cloudflare Worker qua Wrangler (hỗ trợ `dry_run`, chặn ghi đè `gemini-cloud-sandbox`).
- `cf_worker_manage` — Liệt kê Workers, xem/thêm/xóa Secrets của Worker đích.
- `cf_d1_manage` — Liệt kê, tạo database D1 mới và chạy SQL / migration có tham số (`params`).
- `cf_delete_resource` — Xóa Worker, Pages project hoặc D1 nháp (yêu cầu `confirm: true`, cấm tuyệt đối xóa `gemini-cloud-sandbox`).

## 3. Các lớp bảo mật đã tích hợp

- So sánh `AUTH_TOKEN` hằng thời gian (`SHA-256` + XOR) chống timing attack và giới hạn brute-force theo IP (`429 Too Many Requests`).
- Tự động lọc che toàn bộ secrets (`E2B_API_KEY`, `AUTH_TOKEN`, `GITHUB_TOKEN`, `CLOUDFLARE_API_TOKEN` cả bản gốc lẫn Base64) khỏi mọi kết quả trả về và thông báo lỗi.
- Không lưu token GitHub hay Cloudflare xuống ổ cứng sandbox; chỉ truyền tạm qua biến môi trường hoặc header trong phiên chạy lệnh.
- Chặn cứng ghi đè/xóa chính Worker `gemini-cloud-sandbox`, kiểm tra regex tên tài nguyên, chặn path traversal (`..`) và giới hạn payload POST tối đa 2 MB.
- Đầy đủ HTTP Security Headers (`HSTS`, `CSP`, `X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex`).
