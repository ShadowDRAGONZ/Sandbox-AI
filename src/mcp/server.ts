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
import {
  githubCloneRepo,
  githubRepoStatus,
  githubBranchManage,
  githubPullLatest,
  githubCommitAndPush,
  githubGitLog,
  githubRevertCommit,
  githubCreatePullRequest,
  githubListPullRequests,
  githubReadFile,
  githubUploadFiles,
  githubUploadScreenshot,
  createPrivateGitHubContext,
} from "../sandbox/github-client";
import {
  cfPagesManage,
  cfDeployPages,
  cfWorkerDeploy,
  cfWorkerManage,
  cfD1Manage,
  cfDeleteResource,
  cfPagesUploadFiles,
  cfWorkerUploadCode,
} from "../sandbox/cloudflare-client";
import { runYtDlpMedia } from "../sandbox/media-downloader";
import { runFfmpegMedia } from "../sandbox/ffmpeg-tool";
import { gameOpenSession, gameStep, gameCloseSession, parseGameSessionId } from "../sandbox/game-player";
import { redactSecrets } from "../utils/security";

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
  url: z.string().url().describe("Target HTTP/HTTPS URL to capture (e.g., 'http://localhost:3000')"),
  full_page: z.boolean().default(true).describe("Capture full scrollable page"),
  device_preset: z.enum(["desktop", "mobile", "tablet"]).default("desktop").describe("Viewport preset"),
  upload_to_github: z
    .boolean()
    .default(true)
    .describe(
      "PUBLIC REPO WARNING: Uploads PNG to a dedicated branch ('screenshots') on a PUBLIC GitHub repo and returns raw_url. Set false for sensitive/private/authenticated pages."
    ),
  branch: z
    .string()
    .default("screenshots")
    .describe("Dedicated GitHub branch for screenshots (default: 'screenshots', isolated orphan branch)"),
  filename: z
    .string()
    .optional()
    .describe("Optional safe PNG filename (auto-generated with timestamp if omitted)"),
  repo: z
    .string()
    .optional()
    .describe("Optional GitHub repo 'owner/repo' (defaults to GITHUB_REPO)"),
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

const GitHubCloneRepoSchema = z.object({
  repo: z.string().optional().describe("Repository in 'owner/repo' format or GitHub URL (defaults to GITHUB_REPO env)"),
  branch: z.string().optional().describe("Optional branch name to clone or checkout"),
  target_dir: z.string().optional().describe("Optional destination directory inside sandbox (defaults to /home/user/repos/<repo>)"),
  depth: z.number().int().min(1).max(1000).optional().describe("Optional shallow clone depth"),
});

const GitHubRepoStatusSchema = z.object({
  repo_dir: z.string().optional().describe("Local path of cloned repo inside sandbox"),
  repo: z.string().optional().describe("Repository name 'owner/repo' (used to locate default repo_dir)"),
  include_diff: z.boolean().default(false).describe("Include full git diff output (truncated at 20k chars)"),
});

const GitHubBranchManageSchema = z.object({
  action: z.enum(["list", "create", "checkout"]).describe("Branch operation to perform (deleting branches is disabled)"),
  branch: z.string().optional().describe("Target branch name for create or checkout"),
  base_branch: z.string().optional().describe("Optional base branch when creating a new branch"),
  repo_dir: z.string().optional().describe("Local path of cloned repo inside sandbox"),
  repo: z.string().optional().describe("Repository name 'owner/repo'"),
});

const GitHubPullLatestSchema = z.object({
  repo_dir: z.string().optional().describe("Local path of cloned repo inside sandbox"),
  repo: z.string().optional().describe("Repository name 'owner/repo'"),
  branch: z.string().optional().describe("Optional remote branch to pull"),
});

const GitHubCommitAndPushSchema = z.object({
  message: z.string().min(1).describe("Clear commit message describing the changes"),
  files: z.array(z.string().min(1)).optional().describe("Specific relative file paths to stage (defaults to all changes)"),
  branch: z.string().optional().describe("Target branch to push (defaults to current branch; force-push is strictly disabled)"),
  repo_dir: z.string().optional().describe("Local path of cloned repo inside sandbox"),
  repo: z.string().optional().describe("Repository name 'owner/repo'"),
});

const GitHubGitLogSchema = z.object({
  limit: z.number().int().min(1).max(50).default(10).describe("Number of recent commits to display"),
  branch: z.string().optional().describe("Optional branch name to inspect"),
  repo_dir: z.string().optional().describe("Local path of cloned repo inside sandbox"),
  repo: z.string().optional().describe("Repository name 'owner/repo'"),
});

const GitHubRevertCommitSchema = z.object({
  commit_sha: z.string().min(7).max(40).describe("Short or full commit SHA to safely revert"),
  push: z.boolean().default(false).describe("Push the new revert commit to origin immediately"),
  repo_dir: z.string().optional().describe("Local path of cloned repo inside sandbox"),
  repo: z.string().optional().describe("Repository name 'owner/repo'"),
});

const GitHubCreatePullRequestSchema = z.object({
  title: z.string().min(1).describe("Pull request title"),
  body: z.string().optional().describe("Markdown description summarizing the changes"),
  head: z.string().min(1).describe("Source branch containing your commits"),
  base: z.string().default("main").describe("Target branch to merge into (defaults to 'main')"),
  repo: z.string().optional().describe("Repository in 'owner/repo' format (defaults to GITHUB_REPO env)"),
  draft: z.boolean().default(false).describe("Create as a draft pull request"),
});

const GitHubListPullRequestsSchema = z.object({
  repo: z.string().optional().describe("Repository in 'owner/repo' format (defaults to GITHUB_REPO env)"),
  state: z.enum(["open", "closed", "all"]).default("open").describe("Filter PRs by state"),
  limit: z.number().int().min(1).max(30).default(10).describe("Maximum number of PRs to return"),
});

const CfPagesManageSchema = z.object({
  action: z.enum(["list", "create", "deployments"]),
  project_name: z.string().optional(),
  production_branch: z.string().optional(),
});

const CfDeployPagesSchema = z.object({
  project_name: z.string().min(1),
  directory: z.string().min(1),
  branch: z.string().optional(),
  commit_message: z.string().optional(),
});

const CfWorkerDeploySchema = z.object({
  project_dir: z.string().min(1),
  worker_name: z.string().optional(),
  dry_run: z.boolean().default(false),
});

const CfWorkerManageSchema = z.object({
  action: z.enum(["list", "list_secrets", "set_secret", "delete_secret"]),
  worker_name: z.string().optional(),
  secret_name: z.string().optional(),
  secret_value: z.string().optional(),
});

const CfD1ManageSchema = z.object({
  action: z.enum(["list", "create", "query"]),
  database_name: z.string().optional(),
  database_id: z.string().optional(),
  sql: z.string().optional(),
  params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
});

const CfDeleteResourceSchema = z.object({
  resource_type: z.enum(["worker", "pages", "d1"]),
  name_or_id: z.string().min(1),
  confirm: z.boolean(),
});

const GitHubReadFileSchema = z.object({
  path: z.string().min(1),
  branch: z.string().optional(),
  repo: z.string().optional(),
});

const GitHubUploadFilesSchema = z.object({
  files: z
    .array(
      z.object({
        path: z.string().min(1),
        content: z.string(),
        encoding: z.enum(["utf-8", "base64"]).default("utf-8"),
      })
    )
    .min(1)
    .max(50),
  message: z.string().min(1),
  branch: z.string().default("main"),
  repo: z.string().optional(),
});

const CfPagesUploadFilesSchema = z.object({
  project_name: z.string().min(1),
  files: z
    .array(
      z.object({
        path: z.string().min(1),
        content: z.string(),
        encoding: z.enum(["utf-8", "base64"]).default("utf-8"),
        content_type: z.string().optional(),
      })
    )
    .min(1)
    .max(100),
  branch: z.string().default("main"),
});

const CfWorkerUploadCodeSchema = z.object({
  worker_name: z.string().min(1),
  code: z.string().min(1),
  compatibility_date: z.string().optional(),
  compatibility_flags: z.array(z.string()).optional(),
  vars: z.record(z.string()).optional(),
  d1_bindings: z
    .array(
      z.object({
        binding: z.string().min(1),
        database_id: z.string().min(1),
      })
    )
    .optional(),
  enable_subdomain: z.boolean().default(true),
});

const YtDlpMediaToolSchema = z.object({
  action: z.enum(["info", "subtitles", "download"]).describe("Operation: 'info' (metadata), 'subtitles' (clean transcript), or 'download' (save file in sandbox)"),
  url: z.string().url().describe("Public HTTP/HTTPS media URL (e.g., TikTok, YouTube, SoundCloud, Vimeo)"),
  media_type: z.enum(["video", "audio"]).default("video").describe("Format preference for 'download' action"),
  lang: z.string().default("vi").describe("Preferred subtitle language code for 'subtitles' action (falls back to 'en')"),
  max_filesize_mb: z.number().int().min(1).max(100).default(50).describe("Max file size cap in MB for 'download' (1-100 MB)"),
  impersonate: z.boolean().default(true).describe("Enable curl_cffi Chrome TLS impersonation (recommended for TikTok)"),
  output_dir: z.string().optional().describe("Optional sandbox directory inside /tmp/ or /home/user/ (defaults to /tmp/media)"),
  upload_to_github: z
    .boolean()
    .default(false)
    .describe("PUBLIC REPO WARNING: When true on 'download' (<=25 MB), uploads file to a dedicated orphan branch ('media') on the PUBLIC GitHub repo and returns raw_url."),
  branch: z.string().default("media").describe("Dedicated GitHub branch when upload_to_github=true (default: 'media')"),
  repo: z.string().optional().describe("Optional GitHub repo 'owner/repo' (defaults to GITHUB_REPO)"),
});

const FfmpegMediaToolSchema = z.object({
  action: z.enum(["probe", "convert", "extract_audio", "trim", "merge_av"]),
  input_path: z.string().min(1),
  audio_path: z.string().optional(),
  output_path: z.string().optional(),
  output_format: z.enum(["mp4", "mp3", "m4a", "wav", "webm", "gif"]).optional(),
  start_time: z.string().optional(),
  duration: z.string().optional(),
  end_time: z.string().optional(),
  upload_to_github: z.boolean().default(false),
  branch: z.string().default("media"),
  repo: z.string().optional(),
});

const GameOpenSessionSchema = z.object({
  url: z.string().url(),
  viewport: z
    .object({
      width: z.number().int().min(320).max(1920).default(1280),
      height: z.number().int().min(240).max(1080).default(720),
    })
    .optional(),
  max_duration_sec: z.number().int().min(15).max(300).default(180),
});

const GameActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hold"),
    keys: z.array(z.string().min(1).max(24)).min(1).max(6),
    hold_ms: z.number().int().min(10).max(3000),
  }),
  z.object({
    type: z.literal("press"),
    key: z.string().min(1).max(24),
    hold_ms: z.number().int().min(10).max(500).default(60),
  }),
  z.object({
    type: z.literal("click"),
    selector: z.string().min(1).max(300),
  }),
  z.object({
    type: z.literal("fill"),
    selector: z.string().min(1).max(300),
    text: z.string().max(200),
  }),
  z.object({
    type: z.literal("wait"),
    ms: z.number().int().min(1).max(3000),
  }),
]);

const GameStepSchema = z.object({
  session_id: z.string().min(1),
  actions: z.array(GameActionSchema).max(20),
  post_wait_ms: z.number().int().min(0).max(1000).default(50),
  include_screenshot: z.boolean().default(false),
});

const GameCloseSessionSchema = z.object({
  session_id: z.string().min(1),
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
        "Control Chromium to visit an HTTP/HTTPS URL and capture a real PNG screenshot. [SECURITY WARNING - PUBLIC REPOSITORY]: By default (upload_to_github=true), the captured PNG is pushed to a dedicated branch ('screenshots') in a PUBLIC GitHub repository and becomes publicly viewable via raw_url. NEVER capture or upload authenticated dashboards, admin panels, secrets, API keys, tokens, cookies, or PII with upload_to_github=true; set upload_to_github=false for any sensitive or private page.",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", description: "Target HTTP/HTTPS URL, e.g., http://localhost:3000" },
          full_page: { type: "boolean", default: true },
          device_preset: { type: "string", enum: ["desktop", "mobile", "tablet"], default: "desktop" },
          upload_to_github: {
            type: "boolean",
            default: true,
            description:
              "PUBLIC REPO WARNING: Uploads PNG to the PUBLIC GitHub repository branch ('screenshots') and returns a direct raw_url. Set to false for private/sensitive pages.",
          },
          branch: {
            type: "string",
            default: "screenshots",
            description: "Dedicated GitHub branch for screenshots (default: 'screenshots', separate from main)",
          },
          filename: {
            type: "string",
            description: "Optional safe PNG filename (auto-generated with date/timestamp if omitted)",
          },
          repo: {
            type: "string",
            description: "Optional GitHub repo 'owner/repo' (defaults to GITHUB_REPO)",
          },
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
    {
      name: "github_clone_repo",
      description:
        "Clone a GitHub repository into the sandbox using the encrypted GITHUB_TOKEN without storing credentials in .git/config.",
      inputSchema: {
        type: "object",
        properties: {
          repo: { type: "string", description: "Repository 'owner/repo' or GitHub URL (defaults to GITHUB_REPO)" },
          branch: { type: "string", description: "Optional branch to clone/checkout" },
          target_dir: { type: "string", description: "Optional destination path in sandbox" },
          depth: { type: "number", description: "Optional shallow clone depth" },
        },
      },
    },
    {
      name: "github_repo_status",
      description:
        "Inspect git status, modified/untracked files, and optional diff for a cloned repository before committing.",
      inputSchema: {
        type: "object",
        properties: {
          repo_dir: { type: "string", description: "Local path of cloned repo in sandbox" },
          repo: { type: "string", description: "Repository 'owner/repo' (if using default path)" },
          include_diff: { type: "boolean", default: false, description: "Include full diff output" },
        },
      },
    },
    {
      name: "github_branch_manage",
      description:
        "List branches, create and switch to a new feature branch, or checkout an existing branch (branch deletion is disabled).",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "create", "checkout"] },
          branch: { type: "string", description: "Branch name for create or checkout" },
          base_branch: { type: "string", description: "Optional base branch when creating" },
          repo_dir: { type: "string", description: "Local path of cloned repo in sandbox" },
          repo: { type: "string", description: "Repository 'owner/repo'" },
        },
        required: ["action"],
      },
    },
    {
      name: "github_pull_latest",
      description:
        "Pull the latest commits from origin into the cloned repository inside the sandbox.",
      inputSchema: {
        type: "object",
        properties: {
          repo_dir: { type: "string", description: "Local path of cloned repo in sandbox" },
          repo: { type: "string", description: "Repository 'owner/repo'" },
          branch: { type: "string", description: "Optional remote branch to pull" },
        },
      },
    },
    {
      name: "github_commit_and_push",
      description:
        "Stage changes, create a commit, and safely push to origin (force-push is strictly disabled).",
      inputSchema: {
        type: "object",
        properties: {
          message: { type: "string", description: "Commit message" },
          files: {
            type: "array",
            items: { type: "string" },
            description: "Specific relative paths to stage (defaults to all changes)",
          },
          branch: { type: "string", description: "Branch to push (defaults to current branch)" },
          repo_dir: { type: "string", description: "Local path of cloned repo in sandbox" },
          repo: { type: "string", description: "Repository 'owner/repo'" },
        },
        required: ["message"],
      },
    },
    {
      name: "github_git_log",
      description:
        "View recent commit history (short SHA, author, relative date, message) of a cloned repository.",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "number", default: 10, description: "Number of commits (1-50)" },
          branch: { type: "string", description: "Optional branch name" },
          repo_dir: { type: "string", description: "Local path of cloned repo in sandbox" },
          repo: { type: "string", description: "Repository 'owner/repo'" },
        },
      },
    },
    {
      name: "github_revert_commit",
      description:
        "Safely revert a specific commit by creating a new inverse commit without rewriting history.",
      inputSchema: {
        type: "object",
        properties: {
          commit_sha: { type: "string", description: "Short or full commit SHA to revert" },
          push: { type: "boolean", default: false, description: "Push the revert commit immediately" },
          repo_dir: { type: "string", description: "Local path of cloned repo in sandbox" },
          repo: { type: "string", description: "Repository 'owner/repo'" },
        },
        required: ["commit_sha"],
      },
    },
    {
      name: "github_create_pull_request",
      description:
        "Open a new GitHub Pull Request from a pushed feature branch into a target base branch via GitHub REST API.",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", description: "Pull request title" },
          body: { type: "string", description: "Markdown description of changes" },
          head: { type: "string", description: "Source branch name" },
          base: { type: "string", default: "main", description: "Target branch (default: main)" },
          repo: { type: "string", description: "Repository 'owner/repo' (defaults to GITHUB_REPO)" },
          draft: { type: "boolean", default: false, description: "Open as draft PR" },
        },
        required: ["title", "head"],
      },
    },
    {
      name: "github_list_pull_requests",
      description:
        "List pull requests on the GitHub repository to check existing PRs before creating duplicates.",
      inputSchema: {
        type: "object",
        properties: {
          repo: { type: "string", description: "Repository 'owner/repo' (defaults to GITHUB_REPO)" },
          state: { type: "string", enum: ["open", "closed", "all"], default: "open" },
          limit: { type: "number", default: 10, description: "Max PRs to return (1-30)" },
        },
      },
    },
    {
      name: "cf_pages_manage",
      description:
        "List Cloudflare Pages projects, create a new Pages project, or inspect recent deployments and preview URLs.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "create", "deployments"] },
          project_name: { type: "string", description: "Pages project name (lowercase alphanumeric + hyphens)" },
          production_branch: { type: "string", default: "main", description: "Production branch for new project" },
        },
        required: ["action"],
      },
    },
    {
      name: "cf_deploy_pages",
      description:
        "Deploy a static directory from the sandbox directly to Cloudflare Pages (auto-creates the project if needed) and return the live *.pages.dev URL.",
      inputSchema: {
        type: "object",
        properties: {
          project_name: { type: "string", description: "Target Cloudflare Pages project name" },
          directory: { type: "string", description: "Absolute directory path inside sandbox (e.g., '/home/user/site/dist')" },
          branch: { type: "string", default: "main", description: "Deployment branch (use a feature branch for preview URLs)" },
          commit_message: { type: "string", description: "Optional deployment note" },
        },
        required: ["project_name", "directory"],
      },
    },
    {
      name: "cf_worker_deploy",
      description:
        "Build and deploy a Cloudflare Worker project from the sandbox via Wrangler (supports dry_run; modifying 'gemini-cloud-sandbox' is blocked).",
      inputSchema: {
        type: "object",
        properties: {
          project_dir: { type: "string", description: "Absolute project directory containing wrangler.toml" },
          worker_name: { type: "string", description: "Optional Worker script name override" },
          dry_run: { type: "boolean", default: false, description: "Validate bundle without deploying live" },
        },
        required: ["project_dir"],
      },
    },
    {
      name: "cf_worker_manage",
      description:
        "List Cloudflare Workers scripts or list/set/delete encrypted Worker secrets (modifying 'gemini-cloud-sandbox' is blocked).",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "list_secrets", "set_secret", "delete_secret"] },
          worker_name: { type: "string", description: "Target Worker script name" },
          secret_name: { type: "string", description: "Secret key name (e.g., API_KEY)" },
          secret_value: { type: "string", description: "Secret value when setting a secret" },
        },
        required: ["action"],
      },
    },
    {
      name: "cf_d1_manage",
      description:
        "List Cloudflare D1 databases, create a new D1 database, or run parameterized SQL queries/migrations against a D1 database.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "create", "query"] },
          database_name: { type: "string", description: "Database name for 'create'" },
          database_id: { type: "string", description: "Database UUID for 'query'" },
          sql: { type: "string", description: "SQL statement to execute" },
          params: {
            type: "array",
            items: { type: ["string", "number", "boolean", "null"] },
            description: "Optional bound query parameters",
          },
        },
        required: ["action"],
      },
    },
    {
      name: "github_upload_files",
      description:
        "Upload one or multiple files (UTF-8 text or Base64 binary) directly to GitHub in a single atomic commit via REST API without cloning or booting E2B.",
      inputSchema: {
        type: "object",
        properties: {
          files: {
            type: "array",
            items: {
              type: "object",
              properties: {
                path: { type: "string", description: "Relative file path in repo (e.g., 'index.html' or 'src/app.js')" },
                content: { type: "string", description: "File content (UTF-8 string or Base64)" },
                encoding: { type: "string", enum: ["utf-8", "base64"], default: "utf-8" },
              },
              required: ["path", "content"],
            },
            description: "List of files to upload (1-50 files)",
          },
          message: { type: "string", description: "Commit message" },
          branch: { type: "string", default: "main", description: "Target branch (creates from main if missing)" },
          repo: { type: "string", description: "Repository 'owner/repo' (defaults to GITHUB_REPO)" },
        },
        required: ["files", "message"],
      },
    },
    {
      name: "github_read_file",
      description:
        "Read a single file directly from GitHub via REST API without cloning the repository.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path in repo (e.g., 'README.md')" },
          branch: { type: "string", description: "Optional branch or commit ref" },
          repo: { type: "string", description: "Repository 'owner/repo' (defaults to GITHUB_REPO)" },
        },
        required: ["path"],
      },
    },
    {
      name: "cf_pages_upload_files",
      description:
        "Upload static website files (HTML, CSS, JS, JSON, images in UTF-8 or Base64) directly to Cloudflare Pages via Direct Upload REST API without booting E2B or running Wrangler.",
      inputSchema: {
        type: "object",
        properties: {
          project_name: { type: "string", description: "Cloudflare Pages project name (auto-created if missing)" },
          files: {
            type: "array",
            items: {
              type: "object",
              properties: {
                path: { type: "string", description: "Site path (e.g., 'index.html', 'assets/app.js', '_headers')" },
                content: { type: "string", description: "File content (UTF-8 text or Base64)" },
                encoding: { type: "string", enum: ["utf-8", "base64"], default: "utf-8" },
                content_type: { type: "string", description: "Optional explicit MIME type" },
              },
              required: ["path", "content"],
            },
            description: "List of static files to deploy (1-100 files)",
          },
          branch: { type: "string", default: "main", description: "Deployment branch ('main' for production, other for preview URL)" },
        },
        required: ["project_name", "files"],
      },
    },
    {
      name: "cf_worker_upload_code",
      description:
        "Upload and deploy an ES Module Cloudflare Worker directly via REST API without booting E2B or running Wrangler (modifying 'gemini-cloud-sandbox' is blocked).",
      inputSchema: {
        type: "object",
        properties: {
          worker_name: { type: "string", description: "Target Worker script name (lowercase alphanumeric + hyphens)" },
          code: { type: "string", description: "ES Module JavaScript source code (export default { async fetch(req, env) { ... } })" },
          compatibility_date: { type: "string", default: "2024-10-01", description: "Cloudflare Workers compatibility date" },
          compatibility_flags: { type: "array", items: { type: "string" }, description: "Optional compatibility flags (e.g., ['nodejs_compat'])" },
          vars: { type: "object", additionalProperties: { type: "string" }, description: "Optional plaintext env vars" },
          d1_bindings: {
            type: "array",
            items: {
              type: "object",
              properties: {
                binding: { type: "string" },
                database_id: { type: "string" },
              },
              required: ["binding", "database_id"],
            },
            description: "Optional D1 database bindings",
          },
          enable_subdomain: { type: "boolean", default: true, description: "Enable *.workers.dev route automatically" },
        },
        required: ["worker_name", "code"],
      },
    },
    {
      name: "cf_delete_resource",
      description:
        "Delete a temporary Cloudflare Worker, Pages project, or D1 database (requires confirm: true; deleting 'gemini-cloud-sandbox' is blocked).",
      inputSchema: {
        type: "object",
        properties: {
          resource_type: { type: "string", enum: ["worker", "pages", "d1"] },
          name_or_id: { type: "string", description: "Worker name, Pages project name, or D1 database UUID" },
          confirm: { type: "boolean", description: "Must be true to execute deletion" },
        },
        required: ["resource_type", "name_or_id", "confirm"],
      },
    },
    {
      name: "ytdlp_media_tool",
      description:
        "Inspect media metadata, extract clean subtitles/transcripts, or download public video/audio inside E2B using yt-dlp with Chrome TLS impersonation (supports TikTok, YouTube, SoundCloud, etc.; no DRM bypass; DNS-resolved SSRF protection). [SECURITY WARNING - PUBLIC REPO]: Default upload_to_github=false keeps files strictly inside E2B (/tmp/media). Setting upload_to_github=true pushes the file (<=25 MB) to a PUBLIC GitHub repository branch ('media') and makes it publicly accessible via raw_url.",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["info", "subtitles", "download"],
            description: "'info' for metadata/formats, 'subtitles' for clean transcript text, 'download' to save media to E2B",
          },
          url: { type: "string", description: "Public HTTP/HTTPS media URL" },
          media_type: { type: "string", enum: ["video", "audio"], default: "video" },
          lang: { type: "string", default: "vi", description: "Preferred subtitle language (falls back to 'en')" },
          max_filesize_mb: { type: "number", default: 50, description: "Max download size cap in MB (1-100)" },
          impersonate: { type: "boolean", default: true, description: "Use Chrome TLS impersonation via curl_cffi (recommended for TikTok)" },
          output_dir: { type: "string", description: "Optional sandbox output directory (/tmp/ or /home/user/)" },
          upload_to_github: {
            type: "boolean",
            default: false,
            description: "PUBLIC REPO WARNING: Uploads downloaded media (<=25 MB) to PUBLIC GitHub repo branch ('media') and returns raw_url.",
          },
          branch: { type: "string", default: "media", description: "Dedicated GitHub branch when upload_to_github=true" },
          repo: { type: "string", description: "Optional GitHub repo 'owner/repo' (defaults to GITHUB_REPO)" },
        },
        required: ["action", "url"],
      },
    },
    {
      name: "ffmpeg_media_tool",
      description:
        "Standalone FFmpeg media processor in E2B (lazy-installs static imageio-ffmpeg ONLY when called; keeps ytdlp_media_tool lightweight). Supports probe, convert (mp4/mp3/m4a/wav/webm/gif), extract_audio, trim, and merge_av on files inside /tmp/ or /home/user/ with strict allowlisted arguments (no raw shell flags). [SECURITY WARNING - PUBLIC REPO]: Default upload_to_github=false keeps files inside E2B; setting upload_to_github=true pushes output (<=25 MB) to a PUBLIC GitHub branch ('media').",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["probe", "convert", "extract_audio", "trim", "merge_av"],
            description: "Operation to run on local sandbox media files",
          },
          input_path: { type: "string", description: "Absolute input media file path inside /tmp/ or /home/user/" },
          audio_path: { type: "string", description: "Separate audio file path (required for 'merge_av')" },
          output_path: { type: "string", description: "Optional explicit output path inside /tmp/ or /home/user/" },
          output_format: {
            type: "string",
            enum: ["mp4", "mp3", "m4a", "wav", "webm", "gif"],
            description: "Target output format",
          },
          start_time: { type: "string", description: "Start timestamp for 'trim' (seconds or HH:MM:SS, default '0')" },
          duration: { type: "string", description: "Clip duration for 'trim' (seconds or HH:MM:SS)" },
          end_time: { type: "string", description: "End timestamp for 'trim' (alternative to duration)" },
          upload_to_github: {
            type: "boolean",
            default: false,
            description: "PUBLIC REPO WARNING: Uploads processed file (<=25 MB) to PUBLIC GitHub branch ('media') and returns raw_url.",
          },
          branch: { type: "string", default: "media", description: "Dedicated GitHub branch when upload_to_github=true" },
          repo: { type: "string", description: "Optional GitHub repo 'owner/repo' (defaults to GITHUB_REPO)" },
        },
        required: ["action", "input_path"],
      },
    },
    {
      name: "game_open_session",
      description:
        "Open a persistent Playwright Chromium browser session for real-time web games (keeps WebSocket/wss alive, auto-closes after max_duration_sec or 120s idle, public https:// URLs only with DNS-resolved SSRF protection). Reads fixed window.__CRIMSON_AI_STATE__() telemetry if present.",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", description: "Public https:// game URL (private/localhost/metadata IPs blocked)" },
          viewport: {
            type: "object",
            properties: {
              width: { type: "number", default: 1280 },
              height: { type: "number", default: 720 },
            },
            description: "Optional viewport dimensions (default 1280x720)",
          },
          max_duration_sec: {
            type: "number",
            default: 180,
            description: "Auto-close timeout in seconds (15-300, default 180)",
          },
        },
        required: ["url"],
      },
    },
    {
      name: "game_step",
      description:
        "Execute a fast sequence of real keyboard/UI actions (max 20 actions, max 3000ms total) on an active Playwright game session and immediately return compact window.__CRIMSON_AI_STATE__() telemetry (<1KB without screenshot). Automatically releases all held keys in finally on error. Optional include_screenshot returns inline 640x360 JPEG base64 without uploading to GitHub.",
      inputSchema: {
        type: "object",
        properties: {
          session_id: { type: "string", description: "Active session_id from game_open_session" },
          actions: {
            type: "array",
            maxItems: 20,
            description: "Ordered list of actions (hold, press, click, fill, wait; total duration <= 3000ms)",
            items: {
              type: "object",
              properties: {
                type: { type: "string", enum: ["hold", "press", "click", "fill", "wait"] },
                keys: { type: "array", items: { type: "string" }, description: "Keys to hold simultaneously (for 'hold')" },
                key: { type: "string", description: "Single key (for 'press')" },
                hold_ms: { type: "number", description: "Hold duration in ms" },
                selector: { type: "string", description: "CSS selector (for 'click' or 'fill')" },
                text: { type: "string", description: "Text to fill (for 'fill')" },
                ms: { type: "number", description: "Wait duration in ms (for 'wait')" },
              },
              required: ["type"],
            },
          },
          post_wait_ms: { type: "number", default: 50, description: "Short wait after actions (0-1000ms)" },
          include_screenshot: {
            type: "boolean",
            default: false,
            description: "Return inline 640x360 JPEG (quality 55) base64 directly in response (never uploads to GitHub)",
          },
        },
        required: ["session_id", "actions"],
      },
    },
    {
      name: "game_close_session",
      description:
        "Release all held keys, close the Playwright page/context, and free memory for an active game session.",
      inputSchema: {
        type: "object",
        properties: {
          session_id: { type: "string", description: "Session ID to close" },
        },
        required: ["session_id"],
      },
    },
    {
      name: "private_github_clone_repo",
      description:
        "[PRIVATE REPO ONLY] Clone the locked private GitHub repository (GITHUB_PRIVATE_REPO) into /home/user/private-repos/ using the encrypted GITHUB_PRIVATE_TOKEN without storing credentials in .git/config. Completely isolated from the public temp repo.",
      inputSchema: {
        type: "object",
        properties: {
          repo: { type: "string", description: "Optional repository 'owner/repo' (must match locked GITHUB_PRIVATE_REPO)" },
          branch: { type: "string", description: "Optional branch to clone/checkout" },
          target_dir: { type: "string", description: "Optional destination path in sandbox (defaults to /home/user/private-repos/<repo>; /home/user/repos/ is blocked)" },
          depth: { type: "number", description: "Optional shallow clone depth" },
        },
      },
    },
    {
      name: "private_github_repo_status",
      description:
        "[PRIVATE REPO ONLY] Inspect git status, modified/untracked files, and optional diff for the cloned private repository before committing.",
      inputSchema: {
        type: "object",
        properties: {
          repo_dir: { type: "string", description: "Local path of cloned private repo in sandbox (defaults to /home/user/private-repos/<repo>)" },
          repo: { type: "string", description: "Optional repository 'owner/repo' (must match locked GITHUB_PRIVATE_REPO)" },
          include_diff: { type: "boolean", default: false, description: "Include full diff output" },
        },
      },
    },
    {
      name: "private_github_branch_manage",
      description:
        "[PRIVATE REPO ONLY] List branches, create and switch to a new feature branch, or checkout an existing branch on the private repository (branch deletion is disabled).",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "create", "checkout"] },
          branch: { type: "string", description: "Branch name for create or checkout" },
          base_branch: { type: "string", description: "Optional base branch when creating" },
          repo_dir: { type: "string", description: "Local path of cloned private repo in sandbox" },
          repo: { type: "string", description: "Optional repository 'owner/repo' (must match locked GITHUB_PRIVATE_REPO)" },
        },
        required: ["action"],
      },
    },
    {
      name: "private_github_pull_latest",
      description:
        "[PRIVATE REPO ONLY] Pull the latest commits from origin into the cloned private repository inside the sandbox.",
      inputSchema: {
        type: "object",
        properties: {
          repo_dir: { type: "string", description: "Local path of cloned private repo in sandbox" },
          repo: { type: "string", description: "Optional repository 'owner/repo' (must match locked GITHUB_PRIVATE_REPO)" },
          branch: { type: "string", description: "Optional remote branch to pull" },
        },
      },
    },
    {
      name: "private_github_commit_and_push",
      description:
        "[PRIVATE REPO ONLY] Stage changes, create a commit, and safely push to the locked private repository (force-push is strictly disabled).",
      inputSchema: {
        type: "object",
        properties: {
          message: { type: "string", description: "Commit message" },
          files: {
            type: "array",
            items: { type: "string" },
            description: "Specific relative paths to stage (defaults to all changes)",
          },
          branch: { type: "string", description: "Branch to push (defaults to current branch)" },
          repo_dir: { type: "string", description: "Local path of cloned private repo in sandbox" },
          repo: { type: "string", description: "Optional repository 'owner/repo' (must match locked GITHUB_PRIVATE_REPO)" },
        },
        required: ["message"],
      },
    },
    {
      name: "private_github_git_log",
      description:
        "[PRIVATE REPO ONLY] View recent commit history (short SHA, author, relative date, message) of the cloned private repository.",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "number", default: 10, description: "Number of commits (1-50)" },
          branch: { type: "string", description: "Optional branch name" },
          repo_dir: { type: "string", description: "Local path of cloned private repo in sandbox" },
          repo: { type: "string", description: "Optional repository 'owner/repo' (must match locked GITHUB_PRIVATE_REPO)" },
        },
      },
    },
    {
      name: "private_github_revert_commit",
      description:
        "[PRIVATE REPO ONLY] Safely revert a specific commit on the private repository by creating a new inverse commit without rewriting history.",
      inputSchema: {
        type: "object",
        properties: {
          commit_sha: { type: "string", description: "Short or full commit SHA to revert" },
          push: { type: "boolean", default: false, description: "Push the revert commit immediately" },
          repo_dir: { type: "string", description: "Local path of cloned private repo in sandbox" },
          repo: { type: "string", description: "Optional repository 'owner/repo' (must match locked GITHUB_PRIVATE_REPO)" },
        },
        required: ["commit_sha"],
      },
    },
    {
      name: "private_github_create_pull_request",
      description:
        "[PRIVATE REPO ONLY] Open a new Pull Request on the locked private GitHub repository via REST API without booting E2B.",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", description: "Pull request title" },
          body: { type: "string", description: "Markdown description of changes" },
          head: { type: "string", description: "Source branch name" },
          base: { type: "string", default: "main", description: "Target branch (default: main)" },
          repo: { type: "string", description: "Optional repository 'owner/repo' (must match locked GITHUB_PRIVATE_REPO)" },
          draft: { type: "boolean", default: false, description: "Open as draft PR" },
        },
        required: ["title", "head"],
      },
    },
    {
      name: "private_github_list_pull_requests",
      description:
        "[PRIVATE REPO ONLY] List pull requests on the locked private GitHub repository via REST API without booting E2B.",
      inputSchema: {
        type: "object",
        properties: {
          repo: { type: "string", description: "Optional repository 'owner/repo' (must match locked GITHUB_PRIVATE_REPO)" },
          state: { type: "string", enum: ["open", "closed", "all"], default: "open" },
          limit: { type: "number", default: 10, description: "Max PRs to return (1-30)" },
        },
      },
    },
    {
      name: "private_github_read_file",
      description:
        "[PRIVATE REPO ONLY] Read a single file directly from the locked private GitHub repository via REST API without cloning or booting E2B.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path in private repo (e.g., 'README.md')" },
          branch: { type: "string", description: "Optional branch or commit ref" },
          repo: { type: "string", description: "Optional repository 'owner/repo' (must match locked GITHUB_PRIVATE_REPO)" },
        },
        required: ["path"],
      },
    },
    {
      name: "private_github_upload_files",
      description:
        "[PRIVATE REPO ONLY] Upload one or multiple files (UTF-8 text or Base64 binary) directly to the locked private GitHub repository in a single atomic commit via REST API without cloning or booting E2B.",
      inputSchema: {
        type: "object",
        properties: {
          files: {
            type: "array",
            items: {
              type: "object",
              properties: {
                path: { type: "string", description: "Relative file path in private repo (e.g., 'src/app.ts')" },
                content: { type: "string", description: "File content (UTF-8 string or Base64)" },
                encoding: { type: "string", enum: ["utf-8", "base64"], default: "utf-8" },
              },
              required: ["path", "content"],
            },
            description: "List of files to upload (1-50 files)",
          },
          message: { type: "string", description: "Commit message" },
          branch: { type: "string", default: "main", description: "Target branch (creates from main if missing)" },
          repo: { type: "string", description: "Optional repository 'owner/repo' (must match locked GITHUB_PRIVATE_REPO)" },
        },
        required: ["files", "message"],
      },
    },
  ];
}

function scrubToolResult(result: McpToolResult, env: Env): McpToolResult {
  return {
    ...result,
    content: result.content.map((block) =>
      block.type === "text" && typeof block.text === "string"
        ? { ...block, text: redactSecrets(block.text, env) }
        : block
    ),
  };
}

export async function executeMcpTool(
  toolName: string,
  rawArgs: Record<string, unknown>,
  env: Env
): Promise<McpToolResult> {
  try {
    // Pure REST API tools run directly on Cloudflare Workers without booting E2B
    if (toolName === "github_create_pull_request") {
      const params = GitHubCreatePullRequestSchema.parse(rawArgs);
      const res = await githubCreatePullRequest(env, params);
      return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
    }

    if (toolName === "github_list_pull_requests") {
      const params = GitHubListPullRequestsSchema.parse(rawArgs);
      const res = await githubListPullRequests(env, params);
      return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
    }

    if (toolName === "cf_pages_manage") {
      const params = CfPagesManageSchema.parse(rawArgs);
      const res = await cfPagesManage(env, params);
      return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
    }

    if (toolName === "cf_worker_manage") {
      const params = CfWorkerManageSchema.parse(rawArgs);
      const res = await cfWorkerManage(env, params);
      return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
    }

    if (toolName === "cf_d1_manage") {
      const params = CfD1ManageSchema.parse(rawArgs);
      const res = await cfD1Manage(env, params);
      return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
    }

    if (toolName === "github_upload_files") {
      const params = GitHubUploadFilesSchema.parse(rawArgs);
      const res = await githubUploadFiles(env, params);
      return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
    }

    if (toolName === "github_read_file") {
      const params = GitHubReadFileSchema.parse(rawArgs);
      const res = await githubReadFile(env, params);
      return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
    }

    // Isolated Private GitHub REST tools (locked strictly to GITHUB_PRIVATE_REPO + GITHUB_PRIVATE_TOKEN)
    if (toolName === "private_github_create_pull_request") {
      const params = GitHubCreatePullRequestSchema.parse(rawArgs);
      const { privateEnv, lockedRepo } = createPrivateGitHubContext(env, params.repo);
      const res = await githubCreatePullRequest(privateEnv, { ...params, repo: lockedRepo.fullName });
      return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
    }

    if (toolName === "private_github_list_pull_requests") {
      const params = GitHubListPullRequestsSchema.parse(rawArgs);
      const { privateEnv, lockedRepo } = createPrivateGitHubContext(env, params.repo);
      const res = await githubListPullRequests(privateEnv, { ...params, repo: lockedRepo.fullName });
      return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
    }

    if (toolName === "private_github_upload_files") {
      const params = GitHubUploadFilesSchema.parse(rawArgs);
      const { privateEnv, lockedRepo } = createPrivateGitHubContext(env, params.repo);
      const res = await githubUploadFiles(privateEnv, { ...params, repo: lockedRepo.fullName });
      return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
    }

    if (toolName === "private_github_read_file") {
      const params = GitHubReadFileSchema.parse(rawArgs);
      const { privateEnv, lockedRepo } = createPrivateGitHubContext(env, params.repo);
      const res = await githubReadFile(privateEnv, { ...params, repo: lockedRepo.fullName });
      return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
    }

    if (toolName === "cf_pages_upload_files") {
      const params = CfPagesUploadFilesSchema.parse(rawArgs);
      const res = await cfPagesUploadFiles(env, params);
      return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
    }

    if (toolName === "cf_worker_upload_code") {
      const params = CfWorkerUploadCodeSchema.parse(rawArgs);
      const res = await cfWorkerUploadCode(env, params);
      return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
    }

    if (toolName === "cf_delete_resource") {
      const params = CfDeleteResourceSchema.parse(rawArgs);
      const res = await cfDeleteResource(env, params);
      return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
    }

    // Direct sandbox-pinned game session routing (prevents stateless Cloudflare Worker isolates from connecting to a different E2B VM)
    if (toolName === "game_step") {
      const params = GameStepSchema.parse(rawArgs);
      const { sandboxId } = parseGameSessionId(params.session_id);
      const targetSandbox = sandboxId
        ? await E2BSandboxManager.connectById(env.E2B_API_KEY, sandboxId)
        : await E2BSandboxManager.getOrCreate(env.E2B_API_KEY);
      const res = await gameStep(targetSandbox, params);
      return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res) }] }, env);
    }

    if (toolName === "game_close_session") {
      const params = GameCloseSessionSchema.parse(rawArgs);
      const { sandboxId } = parseGameSessionId(params.session_id);
      const targetSandbox = sandboxId
        ? await E2BSandboxManager.connectById(env.E2B_API_KEY, sandboxId)
        : await E2BSandboxManager.getOrCreate(env.E2B_API_KEY);
      const res = await gameCloseSession(targetSandbox, params);
      return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res) }] }, env);
    }

    // E2B-backed tools
    const sandbox = await E2BSandboxManager.getOrCreate(env.E2B_API_KEY);

    switch (toolName) {
      case "execute_code": {
        const { code, language } = ExecuteCodeSchema.parse(rawArgs);
        const start = Date.now();
        const execution = await sandbox.runCode(code, { language, timeoutMs: 60_000 });
        return scrubToolResult(
          {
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
          },
          env
        );
      }

      case "execute_shell_command": {
        const { command, timeout_seconds } = ExecuteShellCommandSchema.parse(rawArgs);
        const proc = await sandbox.commands.run(command, { timeoutMs: timeout_seconds * 1000 });
        return scrubToolResult(
          {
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
          },
          env
        );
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
        return scrubToolResult(
          {
            content: [
              {
                type: "text",
                text: JSON.stringify({ path, content, size }, null, 2),
              },
            ],
          },
          env
        );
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
        const captured = await captureWebpageScreenshot(sandbox, {
          url: params.url,
          full_page: params.full_page,
          device_preset: params.device_preset,
          upload_to_github: params.upload_to_github,
        });

        if (params.upload_to_github) {
          const uploaded = await githubUploadScreenshot(env, {
            base64_png: captured.base64_png,
            host_slug: captured.host_slug,
            safe_url: captured.safe_url,
            device_preset: params.device_preset,
            branch: params.branch,
            filename: params.filename,
            repo: params.repo,
          });

          return scrubToolResult(
            {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      status: "captured_and_uploaded",
                      raw_url: uploaded.raw_url,
                      branch_raw_url: uploaded.branch_raw_url,
                      github_url: uploaded.github_url,
                      commit_url: uploaded.commit_url,
                      repo: uploaded.repo,
                      branch: uploaded.branch,
                      path: uploaded.path,
                      commit_sha: uploaded.commit_sha,
                      page_url: captured.safe_url,
                      page_title: captured.title,
                      device_preset: params.device_preset,
                      full_page: params.full_page,
                      size_bytes: captured.size_bytes,
                      security_warning: uploaded.security_warning,
                    },
                    null,
                    2
                  ),
                },
              ],
            },
            env
          );
        }

        return scrubToolResult(
          {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    status: "captured_local_only",
                    page_url: captured.safe_url,
                    page_title: captured.title,
                    device_preset: params.device_preset,
                    full_page: params.full_page,
                    size_bytes: captured.size_bytes,
                    security_note:
                      "Skipped public GitHub upload because upload_to_github=false.",
                  },
                  null,
                  2
                ),
              },
              {
                type: "image",
                mimeType: "image/png",
                data: captured.base64_png,
              },
            ],
          },
          env
        );
      }

      case "capture_console_logs": {
        const params = CaptureConsoleLogsSchema.parse(rawArgs);
        const logs = await captureBrowserConsoleLogs(sandbox, params);
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(logs, null, 2) }] }, env);
      }

      case "dispatch_mouse_action": {
        const params = DispatchMouseActionSchema.parse(rawArgs);
        const res = await dispatchMouseInteraction(sandbox, params);
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
      }

      case "dispatch_keyboard_action": {
        const params = DispatchKeyboardActionSchema.parse(rawArgs);
        const res = await dispatchKeyboardInteraction(sandbox, params);
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
      }

      case "inspect_network_traffic": {
        const params = InspectNetworkTrafficSchema.parse(rawArgs);
        const traffic = await inspectPageNetworkTraffic(sandbox, params.url);
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(traffic, null, 2) }] }, env);
      }

      case "inspect_dom_element": {
        const params = InspectDomElementSchema.parse(rawArgs);
        const domInfo = await inspectPageDomElement(sandbox, params.selector, params.url);
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(domInfo, null, 2) }] }, env);
      }

      case "github_clone_repo": {
        const params = GitHubCloneRepoSchema.parse(rawArgs);
        const res = await githubCloneRepo(sandbox, env, params);
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
      }

      case "github_repo_status": {
        const params = GitHubRepoStatusSchema.parse(rawArgs);
        const res = await githubRepoStatus(sandbox, env, params);
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
      }

      case "github_branch_manage": {
        const params = GitHubBranchManageSchema.parse(rawArgs);
        const res = await githubBranchManage(sandbox, env, params);
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
      }

      case "github_pull_latest": {
        const params = GitHubPullLatestSchema.parse(rawArgs);
        const res = await githubPullLatest(sandbox, env, params);
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
      }

      case "github_commit_and_push": {
        const params = GitHubCommitAndPushSchema.parse(rawArgs);
        const res = await githubCommitAndPush(sandbox, env, params);
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
      }

      case "github_git_log": {
        const params = GitHubGitLogSchema.parse(rawArgs);
        const res = await githubGitLog(sandbox, env, params);
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
      }

      case "github_revert_commit": {
        const params = GitHubRevertCommitSchema.parse(rawArgs);
        const res = await githubRevertCommit(sandbox, env, params);
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
      }

      case "private_github_clone_repo": {
        const params = GitHubCloneRepoSchema.parse(rawArgs);
        const { privateEnv, lockedRepo, reposRoot } = createPrivateGitHubContext(env, params.repo, params.target_dir);
        const res = await githubCloneRepo(sandbox, privateEnv, {
          ...params,
          repo: lockedRepo.fullName,
          repos_root: reposRoot,
        });
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
      }

      case "private_github_repo_status": {
        const params = GitHubRepoStatusSchema.parse(rawArgs);
        const { privateEnv, lockedRepo, reposRoot } = createPrivateGitHubContext(env, params.repo, params.repo_dir);
        const res = await githubRepoStatus(sandbox, privateEnv, {
          ...params,
          repo: lockedRepo.fullName,
          repos_root: reposRoot,
        });
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
      }

      case "private_github_branch_manage": {
        const params = GitHubBranchManageSchema.parse(rawArgs);
        const { privateEnv, lockedRepo, reposRoot } = createPrivateGitHubContext(env, params.repo, params.repo_dir);
        const res = await githubBranchManage(sandbox, privateEnv, {
          ...params,
          repo: lockedRepo.fullName,
          repos_root: reposRoot,
        });
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
      }

      case "private_github_pull_latest": {
        const params = GitHubPullLatestSchema.parse(rawArgs);
        const { privateEnv, lockedRepo, reposRoot } = createPrivateGitHubContext(env, params.repo, params.repo_dir);
        const res = await githubPullLatest(sandbox, privateEnv, {
          ...params,
          repo: lockedRepo.fullName,
          repos_root: reposRoot,
        });
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
      }

      case "private_github_commit_and_push": {
        const params = GitHubCommitAndPushSchema.parse(rawArgs);
        const { privateEnv, lockedRepo, reposRoot } = createPrivateGitHubContext(env, params.repo, params.repo_dir);
        const res = await githubCommitAndPush(sandbox, privateEnv, {
          ...params,
          repo: lockedRepo.fullName,
          repos_root: reposRoot,
        });
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
      }

      case "private_github_git_log": {
        const params = GitHubGitLogSchema.parse(rawArgs);
        const { privateEnv, lockedRepo, reposRoot } = createPrivateGitHubContext(env, params.repo, params.repo_dir);
        const res = await githubGitLog(sandbox, privateEnv, {
          ...params,
          repo: lockedRepo.fullName,
          repos_root: reposRoot,
        });
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
      }

      case "private_github_revert_commit": {
        const params = GitHubRevertCommitSchema.parse(rawArgs);
        const { privateEnv, lockedRepo, reposRoot } = createPrivateGitHubContext(env, params.repo, params.repo_dir);
        const res = await githubRevertCommit(sandbox, privateEnv, {
          ...params,
          repo: lockedRepo.fullName,
          repos_root: reposRoot,
        });
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
      }

      case "cf_deploy_pages": {
        const params = CfDeployPagesSchema.parse(rawArgs);
        const res = await cfDeployPages(sandbox, env, params);
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
      }

      case "cf_worker_deploy": {
        const params = CfWorkerDeploySchema.parse(rawArgs);
        const res = await cfWorkerDeploy(sandbox, env, params);
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
      }

      case "ytdlp_media_tool": {
        const params = YtDlpMediaToolSchema.parse(rawArgs);
        const res = await runYtDlpMedia(sandbox, env, params);
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
      }

      case "ffmpeg_media_tool": {
        const params = FfmpegMediaToolSchema.parse(rawArgs);
        const res = await runFfmpegMedia(sandbox, env, params);
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }] }, env);
      }

      case "game_open_session": {
        const params = GameOpenSessionSchema.parse(rawArgs);
        const res = await gameOpenSession(sandbox, params);
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res) }] }, env);
      }

      case "game_step": {
        const params = GameStepSchema.parse(rawArgs);
        const res = await gameStep(sandbox, params);
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res) }] }, env);
      }

      case "game_close_session": {
        const params = GameCloseSessionSchema.parse(rawArgs);
        const res = await gameCloseSession(sandbox, params);
        return scrubToolResult({ content: [{ type: "text", text: JSON.stringify(res) }] }, env);
      }

      default:
        return {
          content: [{ type: "text", text: `Unknown MCP tool: ${toolName}` }],
          isError: true,
        };
    }
  } catch (error: unknown) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    return {
      content: [
        {
          type: "text",
          text: `Tool "${toolName}" failed: ${redactSecrets(rawMessage, env)}`,
        },
      ],
      isError: true,
    };
  }
}
