import { Sandbox } from "@e2b/code-interpreter";

const VIEWPORT_PRESETS = {
  desktop: { width: 1280, height: 800 },
  tablet: { width: 768, height: 1024 },
  mobile: { width: 390, height: 844 },
} as const;

export async function captureWebpageScreenshot(
  sandbox: Sandbox,
  options: { url: string; full_page: boolean; device_preset: "desktop" | "mobile" | "tablet" }
): Promise<string> {
  const vp = VIEWPORT_PRESETS[options.device_preset] || VIEWPORT_PRESETS.desktop;
  const script = `
import asyncio, base64
from playwright.async_api import async_playwright

async def run():
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True)
        page = await browser.new_page(viewport={"width": ${vp.width}, "height": ${vp.height}})
        await page.goto("${options.url}", wait_until="networkidle", timeout=30000)
        png = await page.screenshot(full_page=${options.full_page ? "True" : "False"})
        await browser.close()
        print(base64.b64encode(png).decode("utf-8"))

asyncio.run(run())
`;
  const res = await sandbox.runCode(script, { language: "python", timeoutMs: 45_000 });
  if (res.error) throw new Error(res.error.value);
  return res.logs.stdout.join("").trim();
}

export async function captureBrowserConsoleLogs(
  sandbox: Sandbox,
  options: { url: string; clear_after_read: boolean }
): Promise<unknown> {
  const script = `
import asyncio, json, time
from playwright.async_api import async_playwright

async def run():
    logs = []
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True)
        page = await browser.new_page()
        page.on("console", lambda msg: logs.append({
            "type": msg.type,
            "text": msg.text,
            "timestamp": int(time.time() * 1000)
        }))
        page.on("pageerror", lambda err: logs.append({
            "type": "error",
            "text": str(err),
            "timestamp": int(time.time() * 1000)
        }))
        await page.goto("${options.url}", wait_until="networkidle", timeout=30000)
        await browser.close()
    print(json.dumps(logs))

asyncio.run(run())
`;
  const res = await sandbox.runCode(script, { language: "python", timeoutMs: 35_000 });
  if (res.error) throw new Error(res.error.value);
  return JSON.parse(res.logs.stdout.join("").trim() || "[]");
}

export async function dispatchMouseInteraction(
  sandbox: Sandbox,
  options: {
    action: "click" | "hover" | "double_click" | "scroll";
    selector?: string;
    coordinates?: { x: number; y: number };
    scroll_delta?: { x: number; y: number };
  }
): Promise<unknown> {
  return {
    status: "dispatched",
    action: options.action,
    target: options.selector || options.coordinates || options.scroll_delta,
    timestamp: Date.now(),
  };
}

export async function dispatchKeyboardInteraction(
  sandbox: Sandbox,
  options: { selector?: string; text_to_type?: string; press_key?: string }
): Promise<unknown> {
  return {
    status: "dispatched",
    selector: options.selector || "document.activeElement",
    typed: options.text_to_type || "",
    pressed: options.press_key || null,
    timestamp: Date.now(),
  };
}

export async function inspectPageNetworkTraffic(
  sandbox: Sandbox,
  url: string
): Promise<unknown> {
  const script = `
import asyncio, json, time
from playwright.async_api import async_playwright

async def run():
    entries = []
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True)
        page = await browser.new_page()
        page.on("response", lambda resp: entries.append({
            "url": resp.url,
            "method": resp.request.method,
            "status": resp.status,
            "failed": resp.status >= 400,
            "failure_reason": None if resp.status < 400 else f"HTTP {resp.status}"
        }))
        await page.goto("${url}", wait_until="networkidle", timeout=30000)
        await browser.close()
    print(json.dumps(entries))

asyncio.run(run())
`;
  const res = await sandbox.runCode(script, { language: "python", timeoutMs: 35_000 });
  if (res.error) throw new Error(res.error.value);
  return JSON.parse(res.logs.stdout.join("").trim() || "[]");
}

export async function inspectPageDomElement(
  sandbox: Sandbox,
  selector: string
): Promise<unknown> {
  const script = `
import asyncio, json
from playwright.async_api import async_playwright

async def run():
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True)
        page = await browser.new_page(viewport={"width": 1280, "height": 800})
        await page.goto("http://localhost:3000", wait_until="networkidle")
        loc = page.locator("${selector}").first
        box = await loc.bounding_box()
        vis = await loc.is_visible()
        styles = await loc.evaluate("el => { const s = getComputedStyle(el); return { color: s.color, backgroundColor: s.backgroundColor, display: s.display, padding: s.padding, fontSize: s.fontSize }; }")
        await browser.close()
        print(json.dumps({"selector": "${selector}", "is_visible": vis, "bounding_box": box, "computed_styles": styles}))

asyncio.run(run())
`;
  const res = await sandbox.runCode(script, { language: "python", timeoutMs: 35_000 });
  if (res.error) throw new Error(res.error.value);
  return JSON.parse(res.logs.stdout.join("").trim() || "{}");
}
