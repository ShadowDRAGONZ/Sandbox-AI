# gemini-cloud-sandbox — Cloud Sandbox & Web Testing MCP Server

Dự án Cloudflare Workers MCP Server (HTTP/SSE) kết nối **Gemini Desktop App** với **E2B Cloud MicroVM** và **Playwright Chromium**.

## 1. Cách đẩy lên GitHub (Git Push)

Sau khi giải nén gói ZIP này, mở Terminal tại thư mục dự án và chạy:

```bash
git init
git add .
git commit -m "feat: init gemini-cloud-sandbox mcp server"
git branch -M main
git remote add origin https://github.com/<TEN_GITHUB_CUA_BAN>/gemini-cloud-sandbox.git
git push -u origin main
```

*(Hoặc bạn có thể kéo thả trực tiếp các file trong thư mục này lên giao diện web GitHub -> **Add file** -> **Upload files**).*

## 2. Kết nối Git với Cloudflare Workers (Auto CI/CD)

1. Truy cập [Cloudflare Dashboard](https://dash.cloudflare.com) -> **Compute (Workers & Pages)**.
2. Nhấn **Create application** -> Tab **Workers** -> Nhấn **Connect to Git**.
3. Chọn repository `gemini-cloud-sandbox` vừa tạo trên GitHub và nhấn **Save and Deploy**.

## 3. Cấu hình Biến Môi Trường Bảo Mật (Zero-Code Secrets)

Vào Worker `gemini-cloud-sandbox` trên Cloudflare -> Tab **Settings** -> **Variables and Secrets** -> Nhấn **+ Add**:

- **`E2B_API_KEY`** (Chọn loại **Secret**): Nhập API Key lấy từ [e2b.dev](https://e2b.dev).
- **`AUTH_TOKEN`** (Chọn loại **Secret**): Nhập chuỗi mật khẩu tự chọn để bảo vệ đường dẫn MCP của bạn.
- **`ENVIRONMENT`** (Chọn loại **Text**): `production`

## 4. Kết nối vào Gemini Desktop App

Dán đường dẫn sau vào cấu hình MCP Server trên Gemini Desktop:

```
https://gemini-cloud-sandbox.<ten-subdomain-cua-ban>.workers.dev/sse?token=<MAT_KHAU_AUTH_TOKEN_CUA_BAN>
```
