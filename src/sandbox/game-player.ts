import { Sandbox } from "@e2b/code-interpreter";

const GAME_DAEMON_PORT = 49223;
const GAME_DAEMON_HOST = "127.0.0.1";
const GAME_DAEMON_URL = `http://${GAME_DAEMON_HOST}:${GAME_DAEMON_PORT}`;
const GAME_DAEMON_SCRIPT = "/tmp/_gcs_game_daemon.py";
const GAME_DAEMON_LOG = "/tmp/_gcs_game_daemon.log";

const MAX_ACTIONS_PER_STEP = 20;
const MAX_TOTAL_STEP_MS = 3000;
const MAX_POST_WAIT_MS = 1000;
const MIN_SESSION_SEC = 15;
const MAX_SESSION_SEC = 300;
const LOCAL_SESSION_ID_RE = /^[a-f0-9]{16}$/;
const COMPOSITE_SESSION_ID_RE = /^([a-zA-Z0-9_-]{6,64}):([a-f0-9]{16})$/;

export function parseGameSessionId(sessionId: string): {
  sandboxId?: string;
  localSessionId: string;
  fullSessionId: string;
} {
  const cleaned = sessionId.trim();
  const compositeMatch = COMPOSITE_SESSION_ID_RE.exec(cleaned);
  if (compositeMatch) {
    return {
      sandboxId: compositeMatch[1],
      localSessionId: compositeMatch[2],
      fullSessionId: cleaned,
    };
  }
  if (LOCAL_SESSION_ID_RE.test(cleaned)) {
    return {
      localSessionId: cleaned,
      fullSessionId: cleaned,
    };
  }
  throw new Error(`Invalid session_id format: "${sessionId}"`);
}
const SAFE_KEY_RE = /^[A-Za-z0-9_+\- ]{1,24}$/;

const BLOCKED_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "::1",
  "[::1]",
  "169.254.169.254",
  "169.254.170.2",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "100.100.100.200",
  "fd00:ec2::254",
  "[fd00:ec2::254]",
]);

export type GameAction =
  | { type: "hold"; keys: string[]; hold_ms: number }
  | { type: "press"; key: string; hold_ms?: number }
  | { type: "click"; selector: string }
  | { type: "fill"; selector: string; text: string }
  | { type: "wait"; ms: number };

const GAME_DAEMON_PY = `import base64
import io
import ipaddress
import json
import re
import secrets
import socket
import time
import traceback
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

try:
    from PIL import Image
except Exception:
    Image = None

IDLE_TIMEOUT_SEC = 120
MAX_SESSIONS = 5
MAX_ACTIONS = 20
MAX_TOTAL_STEP_MS = 3000
SAFE_KEY_RE = re.compile(r"^[A-Za-z0-9_+\\- ]{1,24}$")

TELEMETRY_EXPR = "() => (typeof window.__CRIMSON_AI_STATE__ === 'function' ? window.__CRIMSON_AI_STATE__() : null)"
FOCUS_CANVAS_EXPR = """() => {
  const active = document.activeElement;
  if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) return;
  const c = document.querySelector('canvas');
  if (c) {
    if (!c.hasAttribute('tabindex')) c.setAttribute('tabindex', '0');
    c.focus({ preventScroll: true });
  } else if (document.body) {
    document.body.focus();
  }
}"""


def assert_public_https_url(raw_url: str) -> str:
    parsed = urlparse(raw_url)
    if parsed.scheme != "https":
        raise ValueError(f"Only https:// public URLs are allowed (got '{parsed.scheme}')")
    if parsed.username or parsed.password:
        raise ValueError("Blocked URL with embedded credentials")
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise ValueError("Missing hostname in URL")
    if host in ("localhost", "metadata.google.internal", "metadata.goog", "metadata"):
        raise ValueError(f"Blocked internal/metadata host: {host}")

    try:
        addr_infos = socket.getaddrinfo(host, parsed.port or 443, proto=socket.IPPROTO_TCP)
    except socket.gaierror as e:
        raise ValueError(f"DNS resolution failed for {host}: {e}")

    if not addr_infos:
        raise ValueError(f"No IP addresses resolved for {host}")

    for info in addr_infos:
        ip_str = info[4][0]
        ip_obj = ipaddress.ip_address(ip_str)
        if (
            ip_obj.is_private
            or ip_obj.is_loopback
            or ip_obj.is_link_local
            or ip_obj.is_reserved
            or ip_obj.is_multicast
            or ip_obj.is_unspecified
        ):
            raise ValueError(f"Blocked non-public resolved IP {ip_str} for host {host} (SSRF protection)")

    return raw_url


def validate_key(key: str) -> str:
    k = str(key).strip()
    if not SAFE_KEY_RE.match(k):
        raise ValueError(f"Invalid key identifier: '{key}'")
    return k


class GameSession:
    def __init__(self, session_id: str, context, page, max_duration_sec: int):
        now = time.monotonic()
        self.session_id = session_id
        self.context = context
        self.page = page
        self.created_at = now
        self.last_used_at = now
        self.max_duration_sec = max_duration_sec
        self.held_keys = []

    def touch(self):
        self.last_used_at = time.monotonic()

    def is_expired(self, now: float) -> bool:
        return (now - self.created_at) >= self.max_duration_sec or (now - self.last_used_at) >= IDLE_TIMEOUT_SEC

    def release_all_keys(self):
        while self.held_keys:
            k = self.held_keys.pop()
            try:
                self.page.keyboard.up(k)
            except Exception:
                pass

    def close(self):
        self.release_all_keys()
        try:
            self.page.close()
        except Exception:
            pass
        try:
            self.context.close()
        except Exception:
            pass


class GameSessionManager:
    def __init__(self):
        self.pw = sync_playwright().start()
        self.browser = self.pw.chromium.launch(
            headless=True,
            args=[
                "--no-sandbox",
                "--disable-dev-shm-usage",
                "--disable-background-timer-throttling",
                "--disable-renderer-backgrounding",
                "--disable-backgrounding-occluded-windows",
            ],
        )
        self.sessions = {}

    def cleanup_expired(self):
        now = time.monotonic()
        expired_ids = [sid for sid, sess in list(self.sessions.items()) if sess.is_expired(now)]
        for sid in expired_ids:
            sess = self.sessions.pop(sid, None)
            if sess:
                sess.close()

    def open_session(self, payload: dict) -> dict:
        self.cleanup_expired()
        url = assert_public_https_url(payload["url"])

        if len(self.sessions) >= MAX_SESSIONS:
            # Evict oldest idle session
            oldest_sid = min(self.sessions.keys(), key=lambda k: self.sessions[k].last_used_at)
            old = self.sessions.pop(oldest_sid, None)
            if old:
                old.close()

        vp = payload.get("viewport") or {}
        width = max(320, min(1920, int(vp.get("width", 1280))))
        height = max(240, min(1080, int(vp.get("height", 720))))
        max_duration_sec = max(15, min(300, int(payload.get("max_duration_sec", 180))))

        context = self.browser.new_context(viewport={"width": width, "height": height})
        page = context.new_page()
        try:
            try:
                page.goto(url, wait_until="domcontentloaded", timeout=25000)
            except Exception:
                page.goto(url, wait_until="load", timeout=25000)

            # Re-verify final URL after redirects to block open-redirect SSRF
            assert_public_https_url(page.url)
            page.wait_for_timeout(200)

            telemetry = None
            try:
                telemetry = page.evaluate(TELEMETRY_EXPR)
            except Exception:
                telemetry = None

            session_id = secrets.token_hex(8)
            sess = GameSession(session_id, context, page, max_duration_sec)
            self.sessions[session_id] = sess

            return {
                "ok": True,
                "session_id": session_id,
                "url": page.url,
                "title": page.title(),
                "telemetry": telemetry,
            }
        except Exception:
            try:
                page.close()
            except Exception:
                pass
            try:
                context.close()
            except Exception:
                pass
            raise

    def step(self, payload: dict) -> dict:
        self.cleanup_expired()
        session_id = str(payload.get("session_id") or "")
        sess = self.sessions.get(session_id)
        if not sess:
            raise ValueError(f"Unknown or expired session_id: '{session_id}'")

        actions = payload.get("actions") or []
        if not isinstance(actions, list) or len(actions) > MAX_ACTIONS:
            raise ValueError(f"'actions' must be an array of at most {MAX_ACTIONS} steps")

        total_ms = 0
        for act in actions:
            atype = act.get("type")
            if atype == "hold":
                total_ms += int(act.get("hold_ms", 0))
            elif atype == "press":
                total_ms += int(act.get("hold_ms", 60))
            elif atype == "wait":
                total_ms += int(act.get("ms", 0))
        if total_ms > MAX_TOTAL_STEP_MS:
            raise ValueError(f"Total action duration ({total_ms}ms) exceeds {MAX_TOTAL_STEP_MS}ms cap")

        post_wait_ms = max(0, min(1000, int(payload.get("post_wait_ms", 50))))
        include_screenshot = bool(payload.get("include_screenshot", False))

        sess.touch()
        t0 = time.monotonic()
        page = sess.page

        try:
            for act in actions:
                atype = act.get("type")
                if atype == "hold":
                    keys = [validate_key(k) for k in (act.get("keys") or [])]
                    if not keys:
                        raise ValueError("hold action requires non-empty 'keys'")
                    hold_ms = max(10, min(MAX_TOTAL_STEP_MS, int(act.get("hold_ms", 100))))
                    try:
                        page.evaluate(FOCUS_CANVAS_EXPR)
                    except Exception:
                        pass
                    for k in keys:
                        page.keyboard.down(k)
                        sess.held_keys.append(k)
                    page.wait_for_timeout(hold_ms)
                    for k in reversed(keys):
                        page.keyboard.up(k)
                        if k in sess.held_keys:
                            sess.held_keys.remove(k)

                elif atype == "press":
                    k = validate_key(act.get("key", ""))
                    hold_ms = max(10, min(500, int(act.get("hold_ms", 60))))
                    try:
                        page.evaluate(FOCUS_CANVAS_EXPR)
                    except Exception:
                        pass
                    page.keyboard.down(k)
                    sess.held_keys.append(k)
                    page.wait_for_timeout(hold_ms)
                    page.keyboard.up(k)
                    if k in sess.held_keys:
                        sess.held_keys.remove(k)

                elif atype == "click":
                    selector = str(act.get("selector") or "").strip()
                    if not selector:
                        raise ValueError("click action requires 'selector'")
                    page.locator(selector).first.click(timeout=3000)

                elif atype == "fill":
                    selector = str(act.get("selector") or "").strip()
                    text = str(act.get("text") if act.get("text") is not None else "")
                    if not selector:
                        raise ValueError("fill action requires 'selector'")
                    page.locator(selector).first.fill(text[:200], timeout=3000)

                elif atype == "wait":
                    ms = max(1, min(MAX_TOTAL_STEP_MS, int(act.get("ms", 50))))
                    page.wait_for_timeout(ms)

                else:
                    raise ValueError(f"Unsupported action type: '{atype}'")

            if post_wait_ms > 0:
                page.wait_for_timeout(post_wait_ms)
        finally:
            # Always release any held keys if an action errored mid-step
            sess.release_all_keys()

        telemetry = None
        try:
            telemetry = page.evaluate(TELEMETRY_EXPR)
        except Exception:
            telemetry = None

        res = {
            "ok": True,
            "session_id": session_id,
            "elapsed_ms": int((time.monotonic() - t0) * 1000),
            "telemetry": telemetry,
        }

        if include_screenshot:
            raw_jpg = page.screenshot(type="jpeg", quality=55, full_page=False)
            if Image is not None:
                im = Image.open(io.BytesIO(raw_jpg))
                if im.size != (640, 360):
                    im = im.resize((640, 360), Image.Resampling.BILINEAR)
                buf = io.BytesIO()
                im.convert("RGB").save(buf, format="JPEG", quality=55, optimize=True)
                raw_jpg = buf.getvalue()
            res["screenshot_base64"] = base64.b64encode(raw_jpg).decode("ascii")

        sess.touch()
        return res

    def close_session(self, payload: dict) -> dict:
        self.cleanup_expired()
        session_id = str(payload.get("session_id") or "")
        sess = self.sessions.pop(session_id, None)
        if sess:
            sess.close()
        return {"ok": True, "closed": True}


manager = GameSessionManager()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def _send(self, code, obj):
        body = json.dumps(obj, separators=(",", ":")).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        manager.cleanup_expired()
        if self.path == "/health":
            self._send(200, {"status": "ok", "active_sessions": len(manager.sessions)})
        else:
            self._send(404, {"ok": False, "error": "Not found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length).decode("utf-8") if length > 0 else "{}"
        try:
            payload = json.loads(raw)
            routes = {
                "/open": manager.open_session,
                "/step": manager.step,
                "/close": manager.close_session,
            }
            fn = routes.get(self.path)
            if not fn:
                self._send(404, {"ok": False, "error": f"Unknown endpoint: {self.path}"})
                return
            result = fn(payload)
            self._send(200, result)
        except Exception as e:
            self._send(400, {"ok": False, "error": str(e), "trace": traceback.format_exc()[-400:]})


if __name__ == "__main__":
    srv = HTTPServer(("${GAME_DAEMON_HOST}", ${GAME_DAEMON_PORT}), Handler)
    srv.timeout = 5.0
    while True:
        srv.handle_request()
        manager.cleanup_expired()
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

export function validateGameUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid game URL: "${rawUrl}"`);
  }

  if (parsed.protocol !== "https:") {
    throw new Error(
      `Blocked URL protocol "${parsed.protocol}". Only public https:// URLs are allowed for game_open_session.`
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error("Blocked URL containing embedded credentials.");
  }

  const hostLower = parsed.hostname.toLowerCase();
  if (
    BLOCKED_HOSTS.has(hostLower) ||
    hostLower.startsWith("127.") ||
    hostLower.startsWith("10.") ||
    hostLower.startsWith("169.254.") ||
    hostLower.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(hostLower)
  ) {
    throw new Error(`Blocked internal/private/metadata host "${parsed.hostname}" (SSRF protection).`);
  }

  return parsed;
}



function validateStepActions(actions: GameAction[]): void {
  if (actions.length > MAX_ACTIONS_PER_STEP) {
    throw new Error(`Too many actions (${actions.length}); maximum is ${MAX_ACTIONS_PER_STEP} per step.`);
  }
  let totalMs = 0;
  for (const act of actions) {
    if (act.type === "hold") {
      if (!act.keys.length || act.keys.length > 6) {
        throw new Error("hold action requires 1 to 6 keys.");
      }
      for (const k of act.keys) {
        if (!SAFE_KEY_RE.test(k.trim())) {
          throw new Error(`Invalid key "${k}" in hold action.`);
        }
      }
      totalMs += act.hold_ms;
    } else if (act.type === "press") {
      if (!SAFE_KEY_RE.test(act.key.trim())) {
        throw new Error(`Invalid key "${act.key}" in press action.`);
      }
      totalMs += act.hold_ms ?? 60;
    } else if (act.type === "wait") {
      totalMs += act.ms;
    }
  }
  if (totalMs > MAX_TOTAL_STEP_MS) {
    throw new Error(`Total action duration (${totalMs}ms) exceeds ${MAX_TOTAL_STEP_MS}ms limit per step.`);
  }
}

async function isGameDaemonHealthy(sandbox: Sandbox): Promise<boolean> {
  try {
    const res = await sandbox.commands.run(
      `curl -sf --max-time 2 ${GAME_DAEMON_URL}/health || true`,
      { timeoutMs: 5_000 }
    );
    return res.stdout.includes('"status":"ok"') || res.stdout.includes('"status": "ok"');
  } catch {
    return false;
  }
}

async function ensureGameDaemon(sandbox: Sandbox): Promise<void> {
  if (await isGameDaemonHealthy(sandbox)) {
    return;
  }

  const setupCmd = [
    `PY="$(which python3)"`,
    `"$PY" -c "import playwright" 2>/dev/null || "$PY" -m pip install -q playwright`,
    `if [ ! -d "$HOME/.cache/ms-playwright" ] || [ -z "$(ls -A "$HOME/.cache/ms-playwright" 2>/dev/null)" ]; then "$PY" -m playwright install chromium >/dev/null 2>&1; fi`,
    `ldconfig -p 2>/dev/null | grep -q libnspr4.so || sudo "$PY" -m playwright install-deps chromium >/dev/null 2>&1 || true`,
  ].join(" && ");

  await sandbox.commands.run(setupCmd, { timeoutMs: 180_000 });
  await sandbox.files.write(GAME_DAEMON_SCRIPT, GAME_DAEMON_PY);
  await sandbox.commands.run(
    `setsid -f python3 ${GAME_DAEMON_SCRIPT} </dev/null >${GAME_DAEMON_LOG} 2>&1 || nohup python3 ${GAME_DAEMON_SCRIPT} </dev/null >${GAME_DAEMON_LOG} 2>&1 &`,
    { background: true }
  );

  const waitRes = await sandbox.commands.run(
    `for i in $(seq 1 30); do curl -sf --max-time 1 ${GAME_DAEMON_URL}/health && exit 0; sleep 0.5; done; echo "GAME_DAEMON_START_FAILED"; cat ${GAME_DAEMON_LOG} 2>/dev/null || true; exit 1`,
    { timeoutMs: 25_000 }
  );

  if (waitRes.exitCode !== 0 || waitRes.stdout.includes("GAME_DAEMON_START_FAILED")) {
    throw new Error(`Failed to start Playwright game daemon:\n${waitRes.stdout}\n${waitRes.stderr}`);
  }
}

async function callGameDaemon<T>(
  sandbox: Sandbox,
  endpoint: string,
  payload: Record<string, unknown>,
  timeoutMs = 30_000
): Promise<T> {
  await ensureGameDaemon(sandbox);
  const b64 = toBase64Utf8(JSON.stringify(payload));
  const cmd = `printf '%s' '${b64}' | base64 -d | curl -sS --max-time ${Math.ceil(timeoutMs / 1000)} -X POST -H 'Content-Type: application/json' --data-binary @- ${GAME_DAEMON_URL}${endpoint}`;
  const res = await sandbox.commands.run(cmd, { timeoutMs: timeoutMs + 5_000 });

  const raw = res.stdout.trim();
  if (!raw) {
    throw new Error(`Empty response from game daemon (${endpoint}): ${res.stderr}`);
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid JSON from game daemon (${endpoint}): ${raw.slice(0, 300)}`);
  }

  if (parsed.ok !== true) {
    throw new Error(String(parsed.error || `Game daemon error on ${endpoint}`));
  }

  return parsed as T;
}

export async function gameOpenSession(
  sandbox: Sandbox,
  options: {
    url: string;
    viewport?: { width: number; height: number };
    max_duration_sec?: number;
  }
): Promise<Record<string, unknown>> {
  validateGameUrl(options.url);
  const maxDuration = Math.min(
    Math.max(Math.floor(options.max_duration_sec ?? 180), MIN_SESSION_SEC),
    MAX_SESSION_SEC
  );
  const res = await callGameDaemon<Record<string, unknown>>(
    sandbox,
    "/open",
    {
      url: options.url.trim(),
      viewport: options.viewport || { width: 1280, height: 720 },
      max_duration_sec: maxDuration,
    },
    35_000
  );
  const localId = String(res.session_id || "");
  return {
    ...res,
    session_id: sandbox.sandboxId ? `${sandbox.sandboxId}:${localId}` : localId,
  };
}

export async function gameStep(
  sandbox: Sandbox,
  options: {
    session_id: string;
    actions: GameAction[];
    post_wait_ms?: number;
    include_screenshot?: boolean;
  }
): Promise<Record<string, unknown>> {
  const { localSessionId, fullSessionId } = parseGameSessionId(options.session_id);
  validateStepActions(options.actions);
  const postWaitMs = Math.min(Math.max(Math.floor(options.post_wait_ms ?? 50), 0), MAX_POST_WAIT_MS);

  const res = await callGameDaemon<Record<string, unknown>>(
    sandbox,
    "/step",
    {
      session_id: localSessionId,
      actions: options.actions,
      post_wait_ms: postWaitMs,
      include_screenshot: Boolean(options.include_screenshot),
    },
    20_000
  );
  return {
    ...res,
    session_id: fullSessionId,
  };
}

export async function gameCloseSession(
  sandbox: Sandbox,
  options: { session_id: string }
): Promise<Record<string, unknown>> {
  const { localSessionId } = parseGameSessionId(options.session_id);
  return await callGameDaemon<Record<string, unknown>>(
    sandbox,
    "/close",
    { session_id: localSessionId },
    15_000
  );
}
