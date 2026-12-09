import { Env } from "../mcp/types";

export interface AuthCheckResult {
  authorized: boolean;
  reason?: string;
}

export function verifyAuthToken(request: Request, env: Env): AuthCheckResult {
  if (!env.AUTH_TOKEN) {
    return {
      authorized: false,
      reason:
        "Missing AUTH_TOKEN secret in Cloudflare Worker runtime. Configure it in Cloudflare Dashboard -> Settings -> Variables and Secrets.",
    };
  }

  const url = new URL(request.url);
  const queryToken = url.searchParams.get("token");
  const authHeader = request.headers.get("Authorization");
  const bearerToken = authHeader?.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length).trim()
    : null;

  // Hỗ trợ cả token truyền trực tiếp trên URL path (ví dụ: /sse/MEOBEO2026)
  const pathSegments = url.pathname.split("/").filter(Boolean);
  const pathToken = pathSegments.length >= 2 ? pathSegments[1] : null;

  const providedToken = queryToken || bearerToken || pathToken;

  if (!providedToken) {
    return {
      authorized: false,
      reason: "Missing authentication token. Append ?token=<AUTH_TOKEN> to the /sse URL.",
    };
  }

  if (providedToken !== env.AUTH_TOKEN) {
    return {
      authorized: false,
      reason: "Invalid authentication token.",
    };
  }

  return { authorized: true };
}
