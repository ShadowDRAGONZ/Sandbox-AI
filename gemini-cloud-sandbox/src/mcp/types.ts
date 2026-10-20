export interface Env {
  /**
   * Được nạp tự động từ Cloudflare Dashboard -> Settings -> Variables and Secrets (Encrypted)
   */
  E2B_API_KEY: string;
  /**
   * Được nạp tự động từ Cloudflare Dashboard -> Settings -> Variables and Secrets (Encrypted)
   */
  AUTH_TOKEN: string;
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
