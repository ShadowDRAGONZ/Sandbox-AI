export interface Env {
  /**
   * Được nạp tự động từ Cloudflare Dashboard -> Settings -> Variables and Secrets (Encrypted)
   */
  E2B_API_KEY: string;
  /**
   * Được nạp tự động từ Cloudflare Dashboard -> Settings -> Variables and Secrets (Encrypted)
   */
  AUTH_TOKEN: string;
  /**
   * GitHub Fine-grained Personal Access Token cho luồng Public/Temp (Encrypted Secret)
   */
  GITHUB_TOKEN?: string;
  /**
   * Repo mặc định luồng Public/Temp dạng "owner/repo" (Plaintext Variable hoặc Secret, không bắt buộc)
   */
  GITHUB_REPO?: string;
  /**
   * GitHub Fine-grained Personal Access Token RIÊNG cho luồng Private Project (Encrypted Secret)
   */
  GITHUB_PRIVATE_TOKEN?: string;
  /**
   * Repo Private duy nhất được khóa cứng cho bộ tool private_github_* dạng "owner/repo"
   */
  GITHUB_PRIVATE_REPO?: string;
  /**
   * Tên & email dùng cho git commit (không bắt buộc)
   */
  GITHUB_AUTHOR_NAME?: string;
  GITHUB_AUTHOR_EMAIL?: string;
  /**
   * Cloudflare Custom API Token (Encrypted Secret — dùng tài khoản phụ)
   */
  CLOUDFLARE_API_TOKEN?: string;
  /**
   * Cloudflare Account ID 32 ký tự hex (Encrypted Secret hoặc Plaintext Variable)
   */
  CLOUDFLARE_ACCOUNT_ID?: string;
  ENVIRONMENT?: string;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: {
    name?: string;
    arguments?: Record<string, unknown>;
    [key: string]: unknown;
  };
}

export interface McpToolContentBlock {
  type: "text" | "image";
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface McpToolResult {
  content: McpToolContentBlock[];
  isError?: boolean;
}
