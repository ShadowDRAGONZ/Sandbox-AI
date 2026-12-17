import { Env } from "../mcp/types";
import {
  checkAuthRateLimit,
  clearAuthFailures,
  constantTimeEqual,
  recordAuthFailure,
} from "./security";

export interface AuthCheckResult {
  authorized: boolean;
  statusCode?: number;
  retryAfterSec?: number;
  reason?: string;
}

export async function verifyAuthToken(request: Request, env: Env): Promise<AuthCheckResult> {
  if (!env.AUTH_TOKEN) {
    return {
      authorized: false,
      statusCode: 500,
      reason:
        "Missing AUTH_TOKEN secret in Cloudflare Worker runtime. Configure it in Cloudflare Dashboard -> Settings -> Variables and Secrets.",
    };
  }

  const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
  const rate = checkAuthRateLimit(clientIp);
  if (!rate.allowed) {
    return {
      authorized: false,
      statusCode: 429,
      retryAfterSec: rate.retryAfterSec,
      reason: "Too many failed authentication attempts. Please retry later.",
    };
  }

  const url = new URL(request.url);
  const queryToken = url.searchParams.get("token");
  const authHeader = request.headers.get("Authorization");
  const bearerToken = authHeader?.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length).trim()
    : null;

  // Hỗ trợ cả token truyền trực tiếp trên URL path (ví dụ: /sse/<AUTH_TOKEN>)
  const pathSegments = url.pathname.split("/").filter(Boolean);
  const pathToken = pathSegments.length >= 2 && pathSegments[0] === "sse" ? pathSegments[1] : null;

  const providedToken = bearerToken || queryToken || pathToken;

  if (!providedToken) {
    recordAuthFailure(clientIp);
    return {
      authorized: false,
      statusCode: 401,
      reason: "Missing authentication token. Pass Authorization: Bearer <AUTH_TOKEN> or ?token=<AUTH_TOKEN>.",
    };
  }

  const matched = await constantTimeEqual(providedToken, env.AUTH_TOKEN);
  if (!matched) {
    recordAuthFailure(clientIp);
    return {
      authorized: false,
      statusCode: 401,
      reason: "Invalid authentication token.",
    };
  }

  clearAuthFailures(clientIp);
  return { authorized: true };
}
