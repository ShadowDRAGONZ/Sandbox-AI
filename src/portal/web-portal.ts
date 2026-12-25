import { Env } from "../mcp/types";
import { listMcpTools } from "../mcp/server";

export function renderHumanWebPortal(origin: string, workerName: string, env: Env): string {
  const tools = listMcpTools();
  const hasE2bSecret = Boolean(env.E2B_API_KEY);
  const hasAuthSecret = Boolean(env.AUTH_TOKEN);
  const hasGithubSecret = Boolean(env.GITHUB_TOKEN);
  const hasPrivateGithubSecret = Boolean(env.GITHUB_PRIVATE_TOKEN);
  const hasPrivateGithubRepo = Boolean(env.GITHUB_PRIVATE_REPO);
  const hasCfToken = Boolean(env.CLOUDFLARE_API_TOKEN);
  const hasCfAccount = Boolean(env.CLOUDFLARE_ACCOUNT_ID);

  return `<!DOCTYPE html>
<html lang="vi" class="dark">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${workerName} — Human Web Portal & MCP Gateway</title>
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-slate-950 text-slate-100 font-sans antialiased min-h-screen p-6 md:p-12">
  <div class="max-w-5xl mx-auto space-y-8">
    <header class="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-800 pb-6">
      <div>
        <div class="text-xs font-mono text-indigo-400">DUAL-INTERFACE CLOUDFLARE WORKER · MCP 2025</div>
        <h1 class="text-2xl font-bold mt-1">${workerName}</h1>
        <p class="text-sm text-slate-400 mt-1">Cổng giao thức AI MCP (SSE) kết hợp trang giám sát dành cho con người.</p>
      </div>
      <div class="flex items-center gap-3 text-xs font-mono">
        <span class="px-3 py-1.5 rounded bg-slate-900 border border-slate-800 text-emerald-400">
          Edge Node: Online
        </span>
        <span class="px-3 py-1.5 rounded bg-slate-900 border border-slate-800 text-slate-300">
          Tools: ${tools.length} Ready
        </span>
      </div>
    </header>

    <section class="grid grid-cols-1 md:grid-cols-2 gap-6">
      <div class="bg-slate-900 border border-slate-800 rounded-xl p-6 space-y-4">
        <h2 class="text-base font-semibold">1. Kết nối Gemini Desktop App (3 Bước)</h2>
        <ol class="text-xs text-slate-300 space-y-2 list-decimal list-inside">
          <li>Thêm <code class="text-indigo-300">E2B_API_KEY</code>, <code class="text-indigo-300">AUTH_TOKEN</code>, <code class="text-indigo-300">GITHUB_TOKEN</code>, <code class="text-indigo-300">GITHUB_PRIVATE_TOKEN</code>, <code class="text-indigo-300">GITHUB_PRIVATE_REPO</code>, <code class="text-indigo-300">CLOUDFLARE_API_TOKEN</code> và <code class="text-indigo-300">CLOUDFLARE_ACCOUNT_ID</code> trong mục <strong>Settings ➔ Variables and Secrets</strong>.</li>
          <li>Sao chép mẫu đường dẫn MCP SSE bên dưới và thay bằng khóa <code class="text-indigo-300">AUTH_TOKEN</code> của bạn.</li>
          <li>Dán vào phần cấu hình MCP Server trong Gemini Desktop App.</li>
        </ol>
        <div class="p-3 bg-slate-950 border border-slate-800 rounded-lg flex items-center justify-between gap-2">
          <code id="mcpUrl" class="text-xs font-mono text-indigo-300 truncate">${origin}/sse?token=YOUR_CLOUDFLARE_AUTH_TOKEN</code>
          <button onclick="navigator.clipboard.writeText(document.getElementById('mcpUrl').innerText)" class="px-3 py-1 text-xs bg-indigo-600 hover:bg-indigo-500 rounded font-semibold shrink-0">
            Copy URL
          </button>
        </div>
      </div>

      <div class="bg-slate-900 border border-slate-800 rounded-xl p-6 space-y-4">
        <h2 class="text-base font-semibold">2. Trạng thái Cloudflare Encrypted Secrets</h2>
        <p class="text-xs text-slate-400">Kiểm tra sự tồn tại của biến môi trường lúc Runtime (Tuyệt đối không hiển thị giá trị khóa):</p>
        <div class="space-y-2 text-xs font-mono">
          <div class="flex justify-between p-2.5 bg-slate-950 border border-slate-800 rounded">
            <span>env.E2B_API_KEY</span>
            <span class="${hasE2bSecret ? 'text-emerald-400' : 'text-amber-400'}">${hasE2bSecret ? 'Configured (Encrypted)' : 'Missing'}</span>
          </div>
          <div class="flex justify-between p-2.5 bg-slate-950 border border-slate-800 rounded">
            <span>env.AUTH_TOKEN</span>
            <span class="${hasAuthSecret ? 'text-emerald-400' : 'text-amber-400'}">${hasAuthSecret ? 'Configured (Encrypted)' : 'Missing'}</span>
          </div>
          <div class="flex justify-between p-2.5 bg-slate-950 border border-slate-800 rounded">
            <span>env.GITHUB_TOKEN (Public)</span>
            <span class="${hasGithubSecret ? 'text-emerald-400' : 'text-slate-400'}">${hasGithubSecret ? 'Configured (Encrypted)' : 'Optional (Not Set)'}</span>
          </div>
          <div class="flex justify-between p-2.5 bg-slate-950 border border-slate-800 rounded">
            <span>env.GITHUB_PRIVATE_TOKEN</span>
            <span class="${hasPrivateGithubSecret ? 'text-emerald-400' : 'text-slate-400'}">${hasPrivateGithubSecret ? 'Configured (Encrypted)' : 'Optional (Not Set)'}</span>
          </div>
          <div class="flex justify-between p-2.5 bg-slate-950 border border-slate-800 rounded">
            <span>env.GITHUB_PRIVATE_REPO</span>
            <span class="${hasPrivateGithubRepo ? 'text-emerald-400' : 'text-slate-400'}">${hasPrivateGithubRepo ? 'Configured (Locked)' : 'Optional (Not Set)'}</span>
          </div>
          <div class="flex justify-between p-2.5 bg-slate-950 border border-slate-800 rounded">
            <span>env.CLOUDFLARE_API_TOKEN</span>
            <span class="${hasCfToken ? 'text-emerald-400' : 'text-slate-400'}">${hasCfToken ? 'Configured (Encrypted)' : 'Optional (Not Set)'}</span>
          </div>
          <div class="flex justify-between p-2.5 bg-slate-950 border border-slate-800 rounded">
            <span>env.CLOUDFLARE_ACCOUNT_ID</span>
            <span class="${hasCfAccount ? 'text-emerald-400' : 'text-slate-400'}">${hasCfAccount ? 'Configured' : 'Optional (Not Set)'}</span>
          </div>
        </div>
      </div>
    </section>

    <section class="bg-slate-900 border border-slate-800 rounded-xl p-6 space-y-4">
      <h2 class="text-base font-semibold">3. Danh mục ${tools.length} Công cụ MCP (verb_noun) trang bị cho Gemini</h2>
      <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
        ${tools
          .map(
            (t) => `<div class="p-3.5 bg-slate-950 border border-slate-800 rounded-lg">
          <div class="text-xs font-mono font-bold text-indigo-300">${t.name}</div>
          <div class="text-xs text-slate-400 mt-1">${t.description}</div>
        </div>`
          )
          .join("")}
      </div>
    </section>
  </div>
</body>
</html>`;
}
