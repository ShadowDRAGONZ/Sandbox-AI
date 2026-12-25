import { Env } from "../mcp/types";

const AUTH_WINDOW_MS = 5 * 60 * 1000;
const AUTH_MAX_FAILURES = 20;
const failedAuthTracker = new Map<string, { count: number; resetAt: number }>();

/**
 * Constant-time string comparison using SHA-256 digests so neither content nor length leaks via timing.
 */
export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

/**
 * Lightweight per-IP failed-authentication rate limiter (defends against AUTH_TOKEN brute-force).
 */
export function checkAuthRateLimit(ip: string): { allowed: boolean; retryAfterSec?: number } {
  const now = Date.now();
  const entry = failedAuthTracker.get(ip);
  if (!entry || now >= entry.resetAt) {
    if (entry) failedAuthTracker.delete(ip);
    return { allowed: true };
  }
  if (entry.count >= AUTH_MAX_FAILURES) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }
  return { allowed: true };
}

export function recordAuthFailure(ip: string): void {
  const now = Date.now();
  const entry = failedAuthTracker.get(ip);
  if (!entry || now >= entry.resetAt) {
    failedAuthTracker.set(ip, { count: 1, resetAt: now + AUTH_WINDOW_MS });
  } else {
    entry.count += 1;
  }
  // Prevent unbounded Map growth
  if (failedAuthTracker.size > 2000) {
    for (const [key, val] of failedAuthTracker.entries()) {
      if (now >= val.resetAt) failedAuthTracker.delete(key);
    }
  }
}

export function clearAuthFailures(ip: string): void {
  failedAuthTracker.delete(ip);
}

/**
 * Scrubs all configured Cloudflare Worker secrets (raw and base64-encoded forms) from any text output.
 */
export function redactSecrets(input: string, env: Env): string {
  if (!input) return "";
  let out = input;
  const secrets = [
    env.E2B_API_KEY,
    env.AUTH_TOKEN,
    env.GITHUB_TOKEN,
    env.GITHUB_PRIVATE_TOKEN,
    env.CLOUDFLARE_API_TOKEN,
  ]
    .map((s) => s?.trim())
    .filter((s): s is string => Boolean(s && s.length >= 6));

  for (const secret of secrets) {
    out = out.split(secret).join("[REDACTED]");
    try {
      const b64 = btoa(secret);
      if (b64.length >= 8) {
        out = out.split(b64).join("[REDACTED]");
      }
      const gitBasic = btoa(`x-access-token:${secret}`);
      if (gitBasic.length >= 8) {
        out = out.split(gitBasic).join("[REDACTED]");
      }
    } catch {
      // Ignore non-Latin1 secret encoding edge cases
    }
  }
  return out;
}

/**
 * Standard defensive HTTP security headers for HTML portal and JSON API responses.
 */
export function applySecurityHeaders(
  headers: Record<string, string> = {},
  options: { isHtml?: boolean } = {}
): Record<string, string> {
  const base: Record<string, string> = {
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    "X-Robots-Tag": "noindex, nofollow",
    ...headers,
  };

  if (options.isHtml) {
    base["Content-Security-Policy"] =
      "default-src 'self'; script-src 'self' https://cdn.tailwindcss.com 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self';";
  }

  return base;
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
