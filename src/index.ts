import { verifyAuthToken } from "./utils/auth";
import { applySecurityHeaders } from "./utils/security";
import { renderHumanWebPortal } from "./portal/web-portal";
import { createSseResponse, handleJsonRpcMessage } from "./mcp/sse-handler";
import { Env } from "./mcp/types";

const MAX_POST_BODY_BYTES = 2 * 1024 * 1024; // 2 MB cap on JSON-RPC payloads

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const acceptHeader = request.headers.get("Accept") || "";

    // CORS Preflight cho phép Gemini Desktop App kết nối mượt mà
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: applySecurityHeaders({
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS, HEAD",
          "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept",
          "Access-Control-Max-Age": "86400",
        }),
      });
    }

    // Hỗ trợ kiểm tra HEAD request
    if (request.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: applySecurityHeaders({
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS, HEAD",
          "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept",
          "Content-Type": "text/event-stream",
        }),
      });
    }

    // 1. Endpoint kiểm tra trạng thái hoạt động (Healthcheck)
    // Không tiết lộ cấu hình secret cho request chưa xác thực (chống reconnaissance)
    if (url.pathname === "/health" && request.method === "GET") {
      const authProbe = await verifyAuthToken(request, env);
      const payload: Record<string, unknown> = {
        status: "ok",
        worker: "gemini-cloud-sandbox",
        timestamp: new Date().toISOString(),
      };
      if (authProbe.authorized) {
        payload.environment = env.ENVIRONMENT || "production";
        payload.heartbeatIntervalSec = 20;
        payload.secretsConfigured = {
          E2B_API_KEY: Boolean(env.E2B_API_KEY),
          AUTH_TOKEN: Boolean(env.AUTH_TOKEN),
          GITHUB_TOKEN: Boolean(env.GITHUB_TOKEN),
          GITHUB_REPO: Boolean(env.GITHUB_REPO),
          GITHUB_PRIVATE_TOKEN: Boolean(env.GITHUB_PRIVATE_TOKEN),
          GITHUB_PRIVATE_REPO: Boolean(env.GITHUB_PRIVATE_REPO),
          CLOUDFLARE_API_TOKEN: Boolean(env.CLOUDFLARE_API_TOKEN),
          CLOUDFLARE_ACCOUNT_ID: Boolean(env.CLOUDFLARE_ACCOUNT_ID),
        };
      }
      return Response.json(payload, {
        headers: applySecurityHeaders({ "Cache-Control": "no-store" }),
      });
    }

    // 2. PHÂN LUỒNG 1 (Human Web Portal):
    if (
      url.pathname === "/" &&
      request.method === "GET" &&
      acceptHeader.includes("text/html") &&
      !acceptHeader.includes("text/event-stream")
    ) {
      return new Response(renderHumanWebPortal(url.origin, "gemini-cloud-sandbox", env), {
        status: 200,
        headers: applySecurityHeaders(
          {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          },
          { isHtml: true }
        ),
      });
    }

    // 3. PHÂN LUỒNG 2 (AI MCP Protocol Gateway):
    const authResult = await verifyAuthToken(request, env);
    if (!authResult.authorized) {
      const headers: Record<string, string> = { "Cache-Control": "no-store" };
      if (authResult.retryAfterSec) {
        headers["Retry-After"] = String(authResult.retryAfterSec);
      }
      return Response.json(
        { error: authResult.statusCode === 429 ? "Too Many Requests" : "Unauthorized", message: authResult.reason },
        {
          status: authResult.statusCode || 401,
          headers: applySecurityHeaders(headers),
        }
      );
    }

    // A. Tiếp nhận các lệnh gọi JSON-RPC (POST) kèm giới hạn kích thước body 2MB
    if (request.method === "POST") {
      const contentLength = Number(request.headers.get("Content-Length") || "0");
      if (contentLength > MAX_POST_BODY_BYTES) {
        return Response.json(
          { error: "Payload Too Large", message: "Request body exceeds 2 MB limit." },
          { status: 413, headers: applySecurityHeaders() }
        );
      }
      return handleJsonRpcMessage(request, env);
    }

    // B. Mở kênh truyền luồng Server-Sent Events (GET /sse, /sse/:token, /mcp hoặc /)
    const isSsePath =
      url.pathname === "/sse" ||
      url.pathname.startsWith("/sse/") ||
      url.pathname === "/mcp" ||
      (url.pathname === "/" && !acceptHeader.includes("text/html"));

    if (isSsePath && request.method === "GET") {
      return createSseResponse(request, env, ctx, 20);
    }

    return Response.json(
      { error: "Not Found" },
      { status: 404, headers: applySecurityHeaders() }
    );
  },
};
