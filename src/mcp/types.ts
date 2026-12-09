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
   * GitHub Fine-grained Personal Access Token (Encrypted Secret)
   * Khuyến nghị chỉ cấp quyền cho 1 hoặc vài repo cụ thể (Contents + Pull requests: Read & Write)
   */
  GITHUB_TOKEN?: string;
  /**
   * Repo mặc định dạng "owner/repo" (Plaintext Variable hoặc Secret, không bắt buộc)
   */
  GITHUB_REPO?: string;
  /**
   * Tên & email dùng cho git commit (không bắt buộc)
   */
  GITHUB_AUTHOR_NAME?: string;
  GITHUB_AUTHOR_EMAIL?: string;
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
