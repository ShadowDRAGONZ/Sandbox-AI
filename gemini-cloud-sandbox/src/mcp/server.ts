import { z } from "zod";
import { Env, McpToolResult } from "./types";
import { E2BSandboxManager } from "../sandbox/e2b-client";
import {
  captureWebpageScreenshot,
  captureBrowserConsoleLogs,
  dispatchMouseInteraction,
  dispatchKeyboardInteraction,
  inspectPageNetworkTraffic,
  inspectPageDomElement,
} from "../sandbox/web-tester";

const ExecuteCodeSchema = z.object({
  code: z.string().min(1).describe("Source code to execute inside the isolated E2B sandbox"),
  language: z.enum(["python", "javascript"]).default("python").describe("Target runtime language"),
});

const ExecuteShellCommandSchema = z.object({
  command: z.string().min(1).describe("Linux Bash command to execute (e.g., 'pip install pandas')"),
  timeout_seconds: z.number().int().min(1).max(300).default(60).describe("Max execution timeout in seconds"),
});

const WriteSandboxFileSchema = z.object({
  path: z.string().min(1).describe("File path inside sandbox, e.g., '/workspace/index.html'"),
  content: z.string().describe("Full UTF-8 text content to write to the file"),
});

const ReadSandboxFileSchema = z.object({
  path: z.string().min(1).describe("Target file path to read from the sandbox filesystem"),
});

const StartPreviewServerSchema = z.object({
  command: z.string().min(1).describe("Server command, e.g., 'python3 -m http.server 3000'"),
  port: z.number().int().min(1024).max(65535).default(3000).describe("Listening TCP port"),
});

const CapturePageScreenshotSchema = z.object({
  url: z.string().url().describe("Target URL to capture (e.g., 'http://localhost:3000')"),
  full_page: z.boolean().default(true).describe("Capture full scrollable page"),
  device_preset: z.enum(["desktop", "mobile", "tablet"]).default("desktop").describe("Viewport preset"),
});

const CaptureConsoleLogsSchema = z.object({
  url: z.string().url().describe("Target URL to collect browser console logs from"),
  clear_after_read: z.boolean().default(true).describe("Clear console buffer after reading"),
});

const DispatchMouseActionSchema = z.object({
  action: z.enum(["click", "hover", "double_click", "scroll"]).describe("Mouse interaction type"),
  selector: z.string().optional().describe("CSS selector of target element"),
  coordinates: z.object({ x: z.number(), y: z.number() }).optional().describe("Direct click coordinates"),
  scroll_delta: z.object({ x: z.number(), y: z.number() }).optional().describe("Scroll wheel delta"),
  url: z.string().url().optional().describe("Optional URL to open before performing the mouse action"),
});

const DispatchKeyboardActionSchema = z.object({
  selector: z.string().optional().describe("CSS selector of input/textarea to focus"),
  text_to_type: z.string().optional().describe("Text string to type into the focused field"),
  press_key: z.string().optional().describe("Special key to press, e.g., 'Enter', 'Escape', 'Tab'"),
  url: z.string().url().optional().describe("Optional URL to open before performing the keyboard action"),
});

const InspectNetworkTrafficSchema = z.object({
  url: z.string().url().describe("Target URL to monitor Fetch/XHR/Assets network requests"),
});

const InspectDomElementSchema = z.object({
  selector: z.string().min(1).describe("CSS selector of the DOM element to inspect"),
  url: z.string().url().optional().describe("Optional URL to open before inspecting the element"),
});

export function listMcpTools() {
  return [
    {
      name: "execute_code",
      description:
        "Execute Python or Node.js code directly in an isolated sandbox. Use when testing algorithms, processing data, or verifying logic.",
      inputSchema: {
        type: "object",
        properties: {
          code: { type: "string", description: "Code snippet to execute" },
          language: { type: "string", enum: ["python", "javascript"], default: "python" },
        },
        required: ["code"],
      },
    },
    {
      name: "execute_shell_command",
      description:
        "Run a Linux Bash command in the sandbox. Use to install packages via pip/npm, inspect system files, or fetch resources via curl/wget.",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: "Terminal command to run" },
          timeout_seconds: { type: "number", default: 60, description: "Max timeout in seconds" },
        },
        required: ["command"],
      },
    },
    {
      name: "write_sandbox_file",
      description:
        "Create or overwrite a file in the sandbox workspace. Use to create project source files (HTML, CSS, JS, Python).",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Target file path in sandbox" },
          content: { type: "string", description: "UTF-8 file content" },
        },
        required: ["path", "content"],
      },
    },
    {
      name: "read_sandbox_file",
      description:
        "Read the content of a file in the sandbox workspace. Use to inspect source code or generated output files.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path to read" },
        },
        required: ["path"],
      },
    },
    {
      name: "reset_sandbox_environment",
      description:
        "Wipe the current sandbox environment and initialize a fresh virtual machine. Use when starting an independent task.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "start_preview_server",
      description:
        "Launch a background HTTP server in the sandbox to serve test web pages. Call this BEFORE running UI tests or capturing screenshots.",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: "Command to start server" },
          port: { type: "number", default: 3000, description: "Internal port number" },
        },
        required: ["command"],
      },
    },
    {
      name: "capture_page_screenshot",
      description:
        "Control Chromium to visit a URL and capture a real PNG screenshot. Returns the image so you can visually inspect layout, colors, and UI completeness.",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", description: "Target URL, e.g., http://localhost:3000" },
          full_page: { type: "boolean", default: true },
          device_preset: { type: "string", enum: ["desktop", "mobile", "tablet"], default: "desktop" },
        },
        required: ["url"],
      },
    },
    {
      name: "capture_console_logs",
      description:
        "Collect all browser Console logs (uncaught JS errors, warnings, console.log, console.error). Call right after opening a page to check for frontend crashes.",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", description: "Webpage URL to monitor logs" },
          clear_after_read: { type: "boolean", default: true },
        },
        required: ["url"],
      },
    },
    {
      name: "dispatch_mouse_action",
      description:
        "Simulate user mouse interactions on the webpage (click, hover, double_click, scroll).",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["click", "hover", "double_click", "scroll"] },
          selector: { type: "string", description: "Optional CSS selector" },
          coordinates: {
            type: "object",
            properties: { x: { type: "number" }, y: { type: "number" } },
          },
          scroll_delta: {
            type: "object",
            properties: { x: { type: "number" }, y: { type: "number" } },
          },
          url: { type: "string", description: "Optional URL to open before the action" },
        },
        required: ["action"],
      },
    },
    {
      name: "dispatch_keyboard_action",
      description:
        "Simulate user keyboard typing into inputs/textareas or pressing special keys (Enter, Escape, Tab, Backspace).",
      inputSchema: {
        type: "object",
        properties: {
          selector: { type: "string", description: "CSS selector of input to focus" },
          text_to_type: { type: "string", description: "Text string to type" },
          press_key: { type: "string", description: "Special key name, e.g., Enter" },
          url: { type: "string", description: "Optional URL to open before the action" },
        },
      },
    },
    {
      name: "inspect_network_traffic",
      description:
        "Monitor and analyze all network requests (Fetch/XHR/API/Assets) of a webpage to detect 404, 500, or CORS failures.",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", description: "URL to inspect network traffic" },
        },
        required: ["url"],
      },
    },
    {
      name: "inspect_dom_element",
      description:
        "Inspect detailed properties of an HTML element (bounding box dimensions, computed CSS styles, visibility, and class list).",
      inputSchema: {
        type: "object",
        properties: {
          selector: { type: "string", description: "CSS selector of target element" },
          url: { type: "string", description: "Optional URL to open before inspecting" },
        },
        required: ["selector"],
      },
    },
  ];
}

export async function executeMcpTool(
  toolName: string,
  rawArgs: Record<string, unknown>,
  env: Env
): Promise<McpToolResult> {
  try {
    // Khóa E2B_API_KEY được đọc trực tiếp từ Cloudflare Encrypted Secrets (env.E2B_API_KEY)
    const sandbox = await E2BSandboxManager.getOrCreate(env.E2B_API_KEY);

    switch (toolName) {
      case "execute_code": {
        const { code, language } = ExecuteCodeSchema.parse(rawArgs);
        const start = Date.now();
        const execution = await sandbox.runCode(code, { language, timeoutMs: 60_000 });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  stdout: execution.logs.stdout.join("\n"),
                  stderr: execution.logs.stderr.join("\n"),
                  execution_time_ms: Date.now() - start,
                },
                null,
                2
              ),
            },
          ],
          isError: Boolean(execution.error),
        };
      }

      case "execute_shell_command": {
        const { command, timeout_seconds } = ExecuteShellCommandSchema.parse(rawArgs);
        const proc = await sandbox.commands.run(command, { timeoutMs: timeout_seconds * 1000 });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  output: (proc.stdout + "\n" + proc.stderr).trim(),
                  exit_code: proc.exitCode,
                },
                null,
                2
              ),
            },
          ],
          isError: proc.exitCode !== 0,
        };
      }

      case "write_sandbox_file": {
        const { path, content } = WriteSandboxFileSchema.parse(rawArgs);
        await sandbox.files.write(path, content);
        const bytes = new TextEncoder().encode(content).byteLength;
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ success: true, path, bytes_written: bytes }, null, 2),
            },
          ],
        };
      }

      case "read_sandbox_file": {
        const { path } = ReadSandboxFileSchema.parse(rawArgs);
        const content = await sandbox.files.read(path);
        const size = new TextEncoder().encode(content).byteLength;
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ path, content, size }, null, 2),
            },
          ],
        };
      }

      case "reset_sandbox_environment": {
        await E2BSandboxManager.reset(env.E2B_API_KEY);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ status: "cleared", timestamp: new Date().toISOString() }, null, 2),
            },
          ],
        };
      }

      case "start_preview_server": {
        const { command, port } = StartPreviewServerSchema.parse(rawArgs);
        await sandbox.commands.run(command, { background: true });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { status: "running", port, local_url: `http://localhost:${port}` },
                null,
                2
              ),
            },
          ],
        };
      }

      case "capture_page_screenshot": {
        const params = CapturePageScreenshotSchema.parse(rawArgs);
        const base64Png = await captureWebpageScreenshot(sandbox, params);
        return {
          content: [
            {
              type: "image",
              mimeType: "image/png",
              data: base64Png,
            },
          ],
        };
      }

      case "capture_console_logs": {
        const params = CaptureConsoleLogsSchema.parse(rawArgs);
        const logs = await captureBrowserConsoleLogs(sandbox, params);
        return {
          content: [{ type: "text", text: JSON.stringify(logs, null, 2) }],
        };
      }

      case "dispatch_mouse_action": {
        const params = DispatchMouseActionSchema.parse(rawArgs);
        const res = await dispatchMouseInteraction(sandbox, params);
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      }

      case "dispatch_keyboard_action": {
        const params = DispatchKeyboardActionSchema.parse(rawArgs);
        const res = await dispatchKeyboardInteraction(sandbox, params);
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      }

      case "inspect_network_traffic": {
        const params = InspectNetworkTrafficSchema.parse(rawArgs);
        const traffic = await inspectPageNetworkTraffic(sandbox, params.url);
        return {
          content: [{ type: "text", text: JSON.stringify(traffic, null, 2) }],
        };
      }

      case "inspect_dom_element": {
        const params = InspectDomElementSchema.parse(rawArgs);
        const domInfo = await inspectPageDomElement(sandbox, params.selector, params.url);
        return {
          content: [{ type: "text", text: JSON.stringify(domInfo, null, 2) }],
        };
      }

      default:
        return {
          content: [{ type: "text", text: `Unknown MCP tool: ${toolName}` }],
          isError: true,
        };
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      content: [
        {
          type: "text",
          text: `Tool "${toolName}" failed: ${message}`,
        },
      ],
      isError: true,
    };
  }
}