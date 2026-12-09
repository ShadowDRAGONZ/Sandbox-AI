# gemini-cloud-sandbox — Cloud Sandbox, Web Testing & GitHub MCP Server

Dự án Cloudflare Workers MCP Server (HTTP/SSE) kết nối **Gemini Desktop App** với **E2B Cloud MicroVM**, **Playwright Chromium** và **GitHub (Fine-grained PAT)**.

## 1. Cách đẩy lên GitHub (Git Push)

Sau khi giải nén gói ZIP này, mở Terminal tại thư mục dự án và chạy:

```bash
git init
git add .
git commit -m "feat: add secure github mcp tools to gemini-cloud-sandbox"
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
- **`GITHUB_TOKEN`** (Chọn loại **Secret**): Nhập **Fine-grained Personal Access Token** từ GitHub (Settings -> Developer settings -> Personal access tokens -> Fine-grained tokens).
  - **Repository access:** Chọn **Only select repositories** (1 hoặc vài repo cần dùng).
  - **Permissions:** Chỉ cần cấp `Contents: Read and write` và `Pull requests: Read and write`.
- **`GITHUB_REPO`** (Chọn loại **Text**, không bắt buộc): Repo mặc định dạng `owner/repo` để AI không cần truyền tên repo mỗi lần gọi tool.
- **`ENVIRONMENT`** (Chọn loại **Text**): `production`

## 4. Danh sách công cụ GitHub được tích hợp

- `github_clone_repo` — Clone repo bằng auth header lúc chạy (không lưu token vào `.git/config`).
- `github_repo_status` — Xem `git status`, `diff --stat` và `git diff`.
- `github_branch_manage` — Liệt kê, tạo hoặc chuyển nhánh (cấm xóa nhánh).
- `github_pull_latest` — Kéo code mới nhất từ `origin`.
- `github_commit_and_push` — Stage, commit và push an toàn (cấm tuyệt đối `--force`).
- `github_git_log` — Xem lịch sử commit gần nhất.
- `github_revert_commit` — Hoàn tác commit an toàn bằng `git revert` (không viết lại lịch sử).
- `github_create_pull_request` — Mở Pull Request qua GitHub REST API.
- `github_list_pull_requests` — Xem danh sách Pull Request hiện có.

## 5. Kết nối vào Gemini Desktop App

Dán đường dẫn sau vào cấu hình MCP Server trên Gemini Desktop:

```
https://gemini-cloud-sandbox.<ten-subdomain-cua-ban>.workers.dev/sse?token=<MAT_KHAU_AUTH_TOKEN_CUA_BAN>
```
