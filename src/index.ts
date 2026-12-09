import { verifyAuthToken } from "./utils/auth";
import { renderHumanWebPortal } from "./portal/web-portal";
import { createSseResponse, handleJsonRpcMessage } from "./mcp/sse-handler";
import { Env } from "./mcp/types";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const acceptHeader = request.headers.get("Accept") || "";

    // CORS Preflight cho phép Gemini Desktop App kết nối mượt mà
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS, HEAD",
          "Access-Control-Allow-Headers": "*",
          "Access-Control-Max-Age": "86400",
        },
      });
    }

    // Hỗ trợ kiểm tra HEAD request (Gemini Desktop dùng HEAD để xác minh URL tồn tại!)
    if (request.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS, HEAD",
          "Access-Control-Allow-Headers": "*",
          "Content-Type": "text/event-stream",
        },
      });
    }

    // 1. Endpoint kiểm tra trạng thái hoạt động (Healthcheck)
    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({
        status: "ok",
        worker: "gemini-cloud-sandbox",
        environment: env.ENVIRONMENT || "production",
        secretsConfigured: {
          E2B_API_KEY: Boolean(env.E2B_API_KEY),
          AUTH_TOKEN: Boolean(env.AUTH_TOKEN),
          GITHUB_TOKEN: Boolean(env.GITHUB_TOKEN),
          GITHUB_REPO: Boolean(env.GITHUB_REPO),
        },
        heartbeatIntervalSec: 20,
        timestamp: new Date().toISOString(),
      });
    }

    // 2. PHÂN LUỒNG 1 (Human Web Portal):
    // Khi người dùng mở đường dẫn gốc "/" trên trình duyệt (Accept: text/html)
    if (
      url.pathname === "/" &&
      request.method === "GET" &&
      acceptHeader.includes("text/html") &&
      !acceptHeader.includes("text/event-stream")
    ) {
      return new Response(renderHumanWebPortal(url.origin, "gemini-cloud-sandbox", env), {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    // 3. PHÂN LUỒNG 2 (AI MCP Protocol Gateway):
    // Xác thực AUTH_TOKEN từ biến môi trường Cloudflare Secrets (env.AUTH_TOKEN)
    const authResult = verifyAuthToken(request, env);
    if (!authResult.authorized) {
      return Response.json(
        { error: "Unauthorized", message: authResult.reason },
        { status: 401 }
      );
    }

    // A. Tiếp nhận TẤT CẢ các lệnh gọi JSON-RPC (POST đến /sse, /mcp, /messages hoặc /)
    // Hỗ trợ chuẩn Streamable HTTP của Gemini Desktop và MCP 2025/2026
    if (request.method === "POST") {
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
      {
        error: "Not Found",
        dualInterfaceRouting: {
          humanPortal: "GET / (with Accept: text/html)",
          aiSseStream: "GET /sse?token=<CLOUDFLARE_SECRET_AUTH_TOKEN>",
          aiJsonRpc: "POST /messages",
          healthCheck: "GET /health",
        },
      },
      { status: 404 }
    );
  },
};
