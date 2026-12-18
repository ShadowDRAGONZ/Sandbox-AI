import { Sandbox } from "@e2b/code-interpreter";

const DAEMON_PORT = 49222;
const DAEMON_HOST = "127.0.0.1";
const DAEMON_URL = `http://${DAEMON_HOST}:${DAEMON_PORT}`;
const DAEMON_SCRIPT_PATH = "/tmp/_gcs_browser_daemon.py";
const DAEMON_LOG_PATH = "/tmp/_gcs_browser_daemon.log";

const BROWSER_DAEMON_PY = `import base64
import json
import time
import traceback
from http.server import BaseHTTPRequestHandler, HTTPServer
from playwright.sync_api import sync_playwright

VIEWPORT_PRESETS = {
    "desktop": {"width": 1280, "height": 800},
    "tablet": {"width": 768, "height": 1024},
    "mobile": {"width": 390, "height": 844},
}


class BrowserSession:
    def __init__(self):
        self.pw = sync_playwright().start()
        self.browser = self.pw.chromium.launch(
            headless=True,
            args=["--no-sandbox", "--disable-dev-shm-usage"],
        )
        self.context = self.browser.new_context(viewport=VIEWPORT_PRESETS["desktop"])
        self.page = self.context.new_page()
        self.console_logs = []
        self.network_entries = []
        self.current_url = None
        self._attach_listeners()

    def _attach_listeners(self):
        def on_console(msg):
            self.console_logs.append({
                "type": msg.type,
                "text": msg.text,
                "timestamp": int(time.time() * 1000),
            })

        def on_pageerror(err):
            self.console_logs.append({
                "type": "error",
                "text": str(err),
                "timestamp": int(time.time() * 1000),
            })

        def on_response(resp):
            self.network_entries.append({
                "url": resp.url,
                "method": resp.request.method,
                "resource_type": resp.request.resource_type,
                "status": resp.status,
                "failed": resp.status >= 400,
                "failure_reason": None if resp.status < 400 else f"HTTP {resp.status}",
            })

        def on_requestfailed(req):
            failure = req.failure
            reason = failure if isinstance(failure, str) else str(failure or "Request failed")
            self.network_entries.append({
                "url": req.url,
                "method": req.method,
                "resource_type": req.resource_type,
                "status": 0,
                "failed": True,
                "failure_reason": reason,
            })

        self.page.on("console", on_console)
        self.page.on("pageerror", on_pageerror)
        self.page.on("response", on_response)
        self.page.on("requestfailed", on_requestfailed)

    def goto(self, url, reset_logs=False, reset_network=False):
        if reset_logs:
            self.console_logs.clear()
        if reset_network:
            self.network_entries.clear()
        try:
            self.page.goto(url, wait_until="networkidle", timeout=30000)
        except Exception:
            self.page.goto(url, wait_until="load", timeout=30000)
        self.current_url = self.page.url

    def ensure_page(self, url=None):
        if url:
            if url != self.current_url:
                self.goto(url)
        elif not self.current_url or self.page.url == "about:blank":
            self.goto("http://localhost:3000")

    def screenshot(self, payload):
        vp = VIEWPORT_PRESETS.get(
            payload.get("device_preset", "desktop"), VIEWPORT_PRESETS["desktop"]
        )
        self.page.set_viewport_size(vp)
        url = payload.get("url")
        if url:
            self.goto(url)
        png = self.page.screenshot(full_page=bool(payload.get("full_page", True)))
        return {
            "base64_png": base64.b64encode(png).decode("utf-8"),
            "url": self.page.url,
            "title": self.page.title(),
        }

    def console(self, payload):
        url = payload.get("url")
        if url:
            self.goto(url, reset_logs=True)
        logs = list(self.console_logs)
        if payload.get("clear_after_read", True):
            self.console_logs.clear()
        return logs

    def network(self, payload):
        url = payload["url"]
        self.goto(url, reset_network=True)
        return list(self.network_entries)

    def dom(self, payload):
        self.ensure_page(payload.get("url"))
        selector = payload["selector"]
        loc = self.page.locator(selector).first
        loc.wait_for(state="attached", timeout=10000)
        box = loc.bounding_box()
        vis = loc.is_visible()
        info = loc.evaluate(
            """el => {
                const s = getComputedStyle(el);
                return {
                    tag_name: el.tagName.toLowerCase(),
                    text_content: (el.textContent || "").trim().slice(0, 500),
                    class_list: Array.from(el.classList),
                    attributes: {
                        id: el.id || null,
                        href: el.getAttribute("href"),
                        type: el.getAttribute("type")
                    },
                    computed_styles: {
                        color: s.color,
                        backgroundColor: s.backgroundColor,
                        display: s.display,
                        position: s.position,
                        padding: s.padding,
                        margin: s.margin,
                        fontSize: s.fontSize,
                        fontFamily: s.fontFamily,
                        opacity: s.opacity,
                        zIndex: s.zIndex
                    }
                };
            }"""
        )
        return {
            "selector": selector,
            "url": self.page.url,
            "is_visible": vis,
            "bounding_box": box,
            **info,
        }

    def mouse(self, payload):
        self.ensure_page(payload.get("url"))
        action = payload["action"]
        selector = payload.get("selector")
        coords = payload.get("coordinates")
        delta = payload.get("scroll_delta")
        before_logs = len(self.console_logs)

        if action == "click":
            if selector:
                self.page.locator(selector).first.click(timeout=10000)
            elif coords:
                self.page.mouse.click(float(coords["x"]), float(coords["y"]))
            else:
                raise ValueError("click requires either selector or coordinates")
        elif action == "double_click":
            if selector:
                self.page.locator(selector).first.dblclick(timeout=10000)
            elif coords:
                self.page.mouse.dblclick(float(coords["x"]), float(coords["y"]))
            else:
                raise ValueError("double_click requires either selector or coordinates")
        elif action == "hover":
            if selector:
                self.page.locator(selector).first.hover(timeout=10000)
            elif coords:
                self.page.mouse.move(float(coords["x"]), float(coords["y"]))
            else:
                raise ValueError("hover requires either selector or coordinates")
        elif action == "scroll":
            dx = float(delta["x"]) if delta and "x" in delta else 0.0
            dy = float(delta["y"]) if delta and "y" in delta else 300.0
            if selector:
                loc = self.page.locator(selector).first
                loc.scroll_into_view_if_needed(timeout=10000)
                box = loc.bounding_box()
                if box:
                    self.page.mouse.move(
                        box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
                    )
            elif coords:
                self.page.mouse.move(float(coords["x"]), float(coords["y"]))
            self.page.mouse.wheel(dx, dy)
        else:
            raise ValueError(f"Unsupported mouse action: {action}")

        self.page.wait_for_timeout(150)
        self.current_url = self.page.url
        return {
            "status": "dispatched",
            "action": action,
            "target": selector or coords or delta,
            "current_url": self.page.url,
            "title": self.page.title(),
            "new_console_logs": self.console_logs[before_logs:],
            "timestamp": int(time.time() * 1000),
        }

    def keyboard(self, payload):
        self.ensure_page(payload.get("url"))
        selector = payload.get("selector")
        text_to_type = payload.get("text_to_type")
        press_key = payload.get("press_key")
        before_logs = len(self.console_logs)

        if not selector and text_to_type is None and not press_key:
            raise ValueError("Provide at least one of selector, text_to_type, or press_key")

        loc = None
        if selector:
            loc = self.page.locator(selector).first
            loc.click(timeout=10000)
        if text_to_type:
            self.page.keyboard.type(str(text_to_type))
        if press_key:
            self.page.keyboard.press(str(press_key))

        self.page.wait_for_timeout(150)
        current_value = None
        if loc is not None:
            try:
                current_value = loc.input_value(timeout=1000)
            except Exception:
                current_value = None
        self.current_url = self.page.url
        return {
            "status": "dispatched",
            "selector": selector or "document.activeElement",
            "typed": text_to_type or "",
            "pressed": press_key or None,
            "current_value": current_value,
            "current_url": self.page.url,
            "new_console_logs": self.console_logs[before_logs:],
            "timestamp": int(time.time() * 1000),
        }


session = BrowserSession()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def _send(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self._send(200, {"status": "ok", "current_url": session.current_url})
        else:
            self._send(404, {"error": "Not found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length).decode("utf-8") if length > 0 else "{}"
        try:
            payload = json.loads(raw)
            routes = {
                "/screenshot": session.screenshot,
                "/console": session.console,
                "/network": session.network,
                "/dom": session.dom,
                "/mouse": session.mouse,
                "/keyboard": session.keyboard,
            }
            fn = routes.get(self.path)
            if not fn:
                self._send(404, {"error": f"Unknown endpoint: {self.path}"})
                return
            result = fn(payload)
            self._send(200, {"ok": True, "data": result})
        except Exception as e:
            self._send(500, {"ok": False, "error": str(e), "trace": traceback.format_exc()})


if __name__ == "__main__":
    HTTPServer(("${DAEMON_HOST}", ${DAEMON_PORT}), Handler).serve_forever()
`;

function toBase64Utf8(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function isDaemonHealthy(sandbox: Sandbox): Promise<boolean> {
  try {
    const res = await sandbox.commands.run(
      `curl -sf --max-time 2 ${DAEMON_URL}/health || true`,
      { timeoutMs: 5_000 }
    );
    return res.stdout.includes('"status": "ok"') || res.stdout.includes('"status":"ok"');
  } catch {
    return false;
  }
}

async function ensureBrowserDaemon(sandbox: Sandbox): Promise<void> {
  if (await isDaemonHealthy(sandbox)) {
    return;
  }

  // Ensure Playwright + Chromium + OS shared libraries are installed
  const setupCmd = [
    `PY="$(which python3)"`,
    `"$PY" -c "import playwright" 2>/dev/null || "$PY" -m pip install -q playwright`,
    `if [ ! -d "$HOME/.cache/ms-playwright" ] || [ -z "$(ls -A "$HOME/.cache/ms-playwright" 2>/dev/null)" ]; then "$PY" -m playwright install chromium >/dev/null 2>&1; fi`,
    `ldconfig -p 2>/dev/null | grep -q libnspr4.so || sudo "$PY" -m playwright install-deps chromium >/dev/null 2>&1 || true`,
  ].join(" && ");

  await sandbox.commands.run(setupCmd, { timeoutMs: 180_000 });

  // Write and launch persistent single-threaded Playwright daemon (avoids IPython asyncio loop conflicts)
  await sandbox.files.write(DAEMON_SCRIPT_PATH, BROWSER_DAEMON_PY);
  await sandbox.commands.run(
    `nohup python3 ${DAEMON_SCRIPT_PATH} >${DAEMON_LOG_PATH} 2>&1 &`,
    { background: true }
  );

  // Wait for daemon readiness
  const waitRes = await sandbox.commands.run(
    `for i in $(seq 1 30); do curl -sf --max-time 1 ${DAEMON_URL}/health && exit 0; sleep 0.5; done; echo "DAEMON_START_FAILED"; cat ${DAEMON_LOG_PATH} 2>/dev/null || true; exit 1`,
    { timeoutMs: 25_000 }
  );

  if (waitRes.exitCode !== 0 || waitRes.stdout.includes("DAEMON_START_FAILED")) {
    throw new Error(`Failed to start Playwright browser daemon:\n${waitRes.stdout}\n${waitRes.stderr}`);
  }
}

async function callDaemon<T>(
  sandbox: Sandbox,
  endpoint: string,
  payload: Record<string, unknown>,
  timeoutMs = 45_000
): Promise<T> {
  await ensureBrowserDaemon(sandbox);
  const b64 = toBase64Utf8(JSON.stringify(payload));
  const cmd = `printf '%s' '${b64}' | base64 -d | curl -sS --max-time ${Math.ceil(timeoutMs / 1000)} -X POST -H 'Content-Type: application/json' --data-binary @- ${DAEMON_URL}${endpoint}`;
  const res = await sandbox.commands.run(cmd, { timeoutMs: timeoutMs + 5_000 });

  const raw = res.stdout.trim();
  if (!raw) {
    throw new Error(`Empty response from browser daemon (${endpoint}): ${res.stderr}`);
  }

  let parsed: { ok?: boolean; data?: T; error?: string };
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid JSON from browser daemon (${endpoint}): ${raw.slice(0, 300)}`);
  }

  if (!parsed.ok) {
    throw new Error(parsed.error || `Browser daemon error on ${endpoint}`);
  }

  return parsed.data as T;
}

const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024; // 10 MB cap
const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "169.254.170.2",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "100.100.100.200",
  "fd00:ec2::254",
  "[fd00:ec2::254]",
]);
const SENSITIVE_QUERY_KEY_PATTERN =
  /^(token|access_token|id_token|refresh_token|api[_-]?key|key|secret|password|passwd|pwd|auth|authorization|jwt|session|session_id|sid|cookie|sig|signature|code)$/i;

export interface ScreenshotCaptureResult {
  base64_png: string;
  url: string;
  safe_url: string;
  host_slug: string;
  title: string;
  size_bytes: number;
}

export function validateScreenshotTargetUrl(
  rawUrl: string,
  uploadToPublicRepo: boolean
): { parsed: URL; safeUrl: string; hostSlug: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid target URL: "${rawUrl}"`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Blocked URL protocol "${parsed.protocol}". Only http:// and https:// URLs are allowed for screenshots.`
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error(
      "Blocked URL containing embedded credentials (username/password). Remove credentials from the URL before capturing."
    );
  }

  const hostLower = parsed.hostname.toLowerCase();
  if (BLOCKED_METADATA_HOSTS.has(hostLower) || hostLower.startsWith("169.254.")) {
    throw new Error(`Blocked cloud metadata / link-local target host: "${parsed.hostname}" (SSRF protection).`);
  }

  if (uploadToPublicRepo) {
    for (const key of parsed.searchParams.keys()) {
      if (SENSITIVE_QUERY_KEY_PATTERN.test(key)) {
        throw new Error(
          `Blocked public GitHub screenshot upload: URL query parameter "${key}" looks sensitive. Set upload_to_github=false to capture without uploading to a public repository.`
        );
      }
    }
  }

  const safeUrl = `${parsed.origin}${parsed.pathname}`;
  const hostSlug =
    hostLower
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "page";

  return { parsed, safeUrl, hostSlug };
}

export async function captureWebpageScreenshot(
  sandbox: Sandbox,
  options: {
    url: string;
    full_page: boolean;
    device_preset: "desktop" | "mobile" | "tablet";
    upload_to_github?: boolean;
  }
): Promise<ScreenshotCaptureResult> {
  const { safeUrl, hostSlug } = validateScreenshotTargetUrl(
    options.url,
    options.upload_to_github !== false
  );

  const data = await callDaemon<{ base64_png: string; url?: string; title?: string }>(
    sandbox,
    "/screenshot",
    {
      url: options.url,
      full_page: options.full_page,
      device_preset: options.device_preset,
    },
    45_000
  );

  const cleanB64 = (data.base64_png || "").replace(/\s+/g, "");
  if (!cleanB64.startsWith("iVBORw0KGgo")) {
    throw new Error("Captured screenshot failed PNG header verification.");
  }

  const padding = cleanB64.endsWith("==") ? 2 : cleanB64.endsWith("=") ? 1 : 0;
  const sizeBytes = Math.floor((cleanB64.length * 3) / 4) - padding;
  if (sizeBytes <= 0 || sizeBytes > MAX_SCREENSHOT_BYTES) {
    throw new Error(
      `Captured screenshot size (${sizeBytes} bytes) is outside allowed limit (max ${MAX_SCREENSHOT_BYTES} bytes).`
    );
  }

  let finalSafeUrl = safeUrl;
  if (data.url) {
    try {
      const finalParsed = new URL(data.url);
      finalSafeUrl = `${finalParsed.origin}${finalParsed.pathname}`;
    } catch {
      finalSafeUrl = safeUrl;
    }
  }

  return {
    base64_png: cleanB64,
    url: data.url || options.url,
    safe_url: finalSafeUrl,
    host_slug: hostSlug,
    title: data.title || "",
    size_bytes: sizeBytes,
  };
}

export async function captureBrowserConsoleLogs(
  sandbox: Sandbox,
  options: { url: string; clear_after_read: boolean }
): Promise<unknown> {
  return await callDaemon<unknown>(sandbox, "/console", options, 35_000);
}

export async function dispatchMouseInteraction(
  sandbox: Sandbox,
  options: {
    action: "click" | "hover" | "double_click" | "scroll";
    selector?: string;
    coordinates?: { x: number; y: number };
    scroll_delta?: { x: number; y: number };
    url?: string;
  }
): Promise<unknown> {
  return await callDaemon<unknown>(sandbox, "/mouse", options, 25_000);
}

export async function dispatchKeyboardInteraction(
  sandbox: Sandbox,
  options: {
    selector?: string;
    text_to_type?: string;
    press_key?: string;
    url?: string;
  }
): Promise<unknown> {
  return await callDaemon<unknown>(sandbox, "/keyboard", options, 25_000);
}

export async function inspectPageNetworkTraffic(
  sandbox: Sandbox,
  url: string
): Promise<unknown> {
  return await callDaemon<unknown>(sandbox, "/network", { url }, 35_000);
}

export async function inspectPageDomElement(
  sandbox: Sandbox,
  selector: string,
  url?: string
): Promise<unknown> {
  return await callDaemon<unknown>(sandbox, "/dom", { selector, url }, 35_000);
}
