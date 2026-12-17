import { Sandbox } from "@e2b/code-interpreter";
import { Env } from "../mcp/types";
import { redactSecrets, shellQuote } from "../utils/security";

const CF_API_BASE = "https://api.cloudflare.com/client/v4";
const RESOURCE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ACCOUNT_ID_PATTERN = /^[a-f0-9]{32}$/i;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET_NAME_PATTERN = /^[A-Z_][A-Z0-9_]{0,127}$/;
const PROTECTED_WORKER_NAMES = new Set(["gemini-cloud-sandbox"]);

function requireCloudflareCreds(env: Env): { apiToken: string; accountId: string } {
  const apiToken = env.CLOUDFLARE_API_TOKEN?.trim();
  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim();

  if (!apiToken) {
    throw new Error(
      "Missing CLOUDFLARE_API_TOKEN secret in Cloudflare Worker runtime. Add a Custom API Token as an Encrypted Secret in Cloudflare Dashboard -> Settings -> Variables and Secrets."
    );
  }
  if (!accountId || !ACCOUNT_ID_PATTERN.test(accountId)) {
    throw new Error(
      "Missing or invalid CLOUDFLARE_ACCOUNT_ID (expected 32 hex characters). Configure it in Cloudflare Dashboard -> Settings -> Variables and Secrets."
    );
  }
  return { apiToken, accountId };
}

function validateResourceName(name: string, label: string): string {
  const trimmed = name.trim().toLowerCase();
  if (!RESOURCE_NAME_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid ${label} "${name}". Must be 1-63 lowercase letters, digits, or hyphens, starting with an alphanumeric character.`
    );
  }
  return trimmed;
}

function assertNotProtectedWorker(name: string): void {
  if (PROTECTED_WORKER_NAMES.has(name.trim().toLowerCase())) {
    throw new Error(
      `Operation blocked: "${name}" is a protected MCP bridge worker and cannot be modified or deleted via sandbox tools.`
    );
  }
}

function validateSandboxDir(dirPath: string): string {
  const cleaned = dirPath.trim().replace(/\/+$/, "");
  if (!cleaned.startsWith("/") || cleaned.includes("..")) {
    throw new Error(
      `Invalid directory "${dirPath}". Must be an absolute path without '..' traversal.`
    );
  }
  const allowedPrefixes = ["/home/user/", "/tmp/", "/workspace/"];
  if (!allowedPrefixes.some((p) => cleaned.startsWith(p))) {
    throw new Error(
      `Invalid directory "${dirPath}". Must be inside /home/user/, /tmp/, or /workspace/.`
    );
  }
  return cleaned;
}

async function runSanitizedCfCommand(
  sandbox: Sandbox,
  command: string,
  env: Env,
  timeoutMs = 180_000
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const proc = await sandbox.commands.run(command, { timeoutMs });
    return {
      stdout: redactSecrets(proc.stdout || "", env).trim(),
      stderr: redactSecrets(proc.stderr || "", env).trim(),
      exitCode: proc.exitCode,
    };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; exitCode?: number; message?: string };
    return {
      stdout: redactSecrets(e.stdout || "", env).trim(),
      stderr: redactSecrets(e.stderr || e.message || String(err), env).trim(),
      exitCode: typeof e.exitCode === "number" ? e.exitCode : 1,
    };
  }
}

async function cfApiRequest<T>(
  env: Env,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: Record<string, unknown>
): Promise<T> {
  const { apiToken, accountId } = requireCloudflareCreds(env);
  const fullUrl = `${CF_API_BASE}/accounts/${accountId}${path}`;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiToken}`,
    "User-Agent": "gemini-cloud-sandbox-mcp/2.2.0",
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const resp = await fetch(fullUrl, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const rawText = await resp.text();
  let json: { success?: boolean; result?: T; errors?: Array<{ code?: number; message?: string }> };
  try {
    json = JSON.parse(rawText);
  } catch {
    throw new Error(
      `Cloudflare API ${method} ${path} returned non-JSON HTTP ${resp.status}: ${redactSecrets(rawText.slice(0, 300), env)}`
    );
  }

  if (!resp.ok || json.success === false) {
    const errMsgs = (json.errors || []).map((e) => `[${e.code ?? resp.status}] ${e.message ?? "Unknown error"}`).join("; ");
    throw new Error(
      `Cloudflare API ${method} ${path} failed (HTTP ${resp.status}): ${redactSecrets(errMsgs || resp.statusText, env)}`
    );
  }

  return json.result as T;
}

export async function cfPagesManage(
  env: Env,
  options: {
    action: "list" | "create" | "deployments";
    project_name?: string;
    production_branch?: string;
  }
): Promise<Record<string, unknown>> {
  if (options.action === "list") {
    const projects = await cfApiRequest<
      Array<{
        name: string;
        subdomain: string;
        production_branch: string;
        created_on: string;
        latest_deployment?: { url?: string; environment?: string; created_on?: string };
      }>
    >(env, "GET", "/pages/projects");

    return {
      count: projects.length,
      projects: projects.map((p) => ({
        name: p.name,
        subdomain: p.subdomain,
        url: `https://${p.subdomain}`,
        production_branch: p.production_branch,
        latest_deployment_url: p.latest_deployment?.url || null,
        created_on: p.created_on,
      })),
    };
  }

  if (!options.project_name) {
    throw new Error(`'project_name' is required for action "${options.action}".`);
  }
  const projectName = validateResourceName(options.project_name, "project_name");

  if (options.action === "create") {
    const branch = (options.production_branch || "main").trim();
    const created = await cfApiRequest<{
      name: string;
      subdomain: string;
      production_branch: string;
    }>(env, "POST", "/pages/projects", {
      name: projectName,
      production_branch: branch,
    });

    return {
      status: "created",
      name: created.name,
      url: `https://${created.subdomain}`,
      production_branch: created.production_branch,
    };
  }

  const deployments = await cfApiRequest<
    Array<{
      id: string;
      url: string;
      environment: string;
      created_on: string;
      latest_stage?: { name?: string; status?: string };
    }>
  >(env, "GET", `/pages/projects/${projectName}/deployments`);

  return {
    project_name: projectName,
    count: deployments.length,
    deployments: deployments.slice(0, 10).map((d) => ({
      id: d.id,
      url: d.url,
      environment: d.environment,
      stage: d.latest_stage?.name || null,
      status: d.latest_stage?.status || null,
      created_on: d.created_on,
    })),
  };
}

export async function cfDeployPages(
  sandbox: Sandbox,
  env: Env,
  options: {
    project_name: string;
    directory: string;
    branch?: string;
    commit_message?: string;
  }
): Promise<Record<string, unknown>> {
  const { apiToken, accountId } = requireCloudflareCreds(env);
  const projectName = validateResourceName(options.project_name, "project_name");
  const dir = validateSandboxDir(options.directory);
  const branch = (options.branch || "main").trim();

  // Auto-create Pages project if it does not exist yet
  try {
    await cfApiRequest(env, "GET", `/pages/projects/${projectName}`);
  } catch {
    await cfApiRequest(env, "POST", "/pages/projects", {
      name: projectName,
      production_branch: "main",
    });
  }

  const commitFlag = options.commit_message
    ? ` --commit-message=${shellQuote(options.commit_message.slice(0, 200))}`
    : "";

  const cmd = [
    `[ -d ${shellQuote(dir)} ] || { echo "Directory not found: ${dir}" >&2; exit 1; }`,
    `CLOUDFLARE_API_TOKEN=${shellQuote(apiToken)} CLOUDFLARE_ACCOUNT_ID=${shellQuote(accountId)} npx --yes wrangler@3 pages deploy ${shellQuote(dir)} --project-name=${shellQuote(projectName)} --branch=${shellQuote(branch)} --commit-dirty=true${commitFlag}`,
  ].join(" && ");

  const res = await runSanitizedCfCommand(sandbox, cmd, env, 180_000);
  if (res.exitCode !== 0) {
    throw new Error(`Cloudflare Pages deploy failed:\n${res.stderr || res.stdout}`);
  }

  const combined = `${res.stdout}\n${res.stderr}`;
  const urlMatch = combined.match(/https:\/\/[a-z0-9.-]+\.pages\.dev[^\s)"]*/i);

  return {
    status: "deployed",
    project_name: projectName,
    branch,
    deployment_url: urlMatch ? urlMatch[0] : `https://${projectName}.pages.dev`,
    output: combined.slice(-2000),
  };
}

export async function cfWorkerDeploy(
  sandbox: Sandbox,
  env: Env,
  options: {
    project_dir: string;
    worker_name?: string;
    dry_run?: boolean;
  }
): Promise<Record<string, unknown>> {
  const { apiToken, accountId } = requireCloudflareCreds(env);
  const dir = validateSandboxDir(options.project_dir);

  let nameFlag = "";
  if (options.worker_name) {
    const validatedName = validateResourceName(options.worker_name, "worker_name");
    assertNotProtectedWorker(validatedName);
    nameFlag = ` --name=${shellQuote(validatedName)}`;
  } else {
    // Inspect wrangler.toml in project_dir to ensure it does not target protected MCP worker
    const checkToml = await runSanitizedCfCommand(
      sandbox,
      `grep -E '^\\s*name\\s*=' ${shellQuote(`${dir}/wrangler.toml`)} 2>/dev/null || true`,
      env,
      10_000
    );
    const match = checkToml.stdout.match(/name\s*=\s*["']([^"']+)["']/i);
    if (match?.[1]) {
      assertNotProtectedWorker(match[1]);
    }
  }

  const dryRunFlag = options.dry_run ? " --dry-run" : "";
  const cmd = [
    `cd ${shellQuote(dir)}`,
    `if [ -f package.json ] && [ ! -d node_modules ]; then npm install --no-audit --no-fund; fi`,
    `CLOUDFLARE_API_TOKEN=${shellQuote(apiToken)} CLOUDFLARE_ACCOUNT_ID=${shellQuote(accountId)} npx --yes wrangler@3 deploy${nameFlag}${dryRunFlag}`,
  ].join(" && ");

  const res = await runSanitizedCfCommand(sandbox, cmd, env, 180_000);
  if (res.exitCode !== 0) {
    throw new Error(`Cloudflare Worker deploy failed:\n${res.stderr || res.stdout}`);
  }

  const combined = `${res.stdout}\n${res.stderr}`;
  const urlMatch = combined.match(/https:\/\/[a-z0-9.-]+\.workers\.dev[^\s)"]*/i);

  return {
    status: options.dry_run ? "dry_run_passed" : "deployed",
    project_dir: dir,
    worker_url: urlMatch ? urlMatch[0] : null,
    output: combined.slice(-2500),
  };
}

export async function cfWorkerManage(
  env: Env,
  options: {
    action: "list" | "list_secrets" | "set_secret" | "delete_secret";
    worker_name?: string;
    secret_name?: string;
    secret_value?: string;
  }
): Promise<Record<string, unknown>> {
  if (options.action === "list") {
    const scripts = await cfApiRequest<
      Array<{ id: string; created_on: string; modified_on: string; usage_model?: string }>
    >(env, "GET", "/workers/scripts");

    return {
      count: scripts.length,
      workers: scripts.map((s) => ({
        name: s.id,
        created_on: s.created_on,
        modified_on: s.modified_on,
      })),
    };
  }

  if (!options.worker_name) {
    throw new Error(`'worker_name' is required for action "${options.action}".`);
  }
  const workerName = validateResourceName(options.worker_name, "worker_name");

  if (options.action === "list_secrets") {
    const secrets = await cfApiRequest<Array<{ name: string; type: string }>>(
      env,
      "GET",
      `/workers/scripts/${workerName}/secrets`
    );
    return { worker_name: workerName, secrets };
  }

  assertNotProtectedWorker(workerName);

  if (!options.secret_name || !SECRET_NAME_PATTERN.test(options.secret_name.trim())) {
    throw new Error(
      `Invalid 'secret_name'. Must be uppercase letters, digits, or underscores (e.g. 'API_KEY').`
    );
  }
  const secretName = options.secret_name.trim();

  if (options.action === "set_secret") {
    if (!options.secret_value) {
      throw new Error("'secret_value' is required for action 'set_secret'.");
    }
    await cfApiRequest(env, "PUT", `/workers/scripts/${workerName}/secrets`, {
      name: secretName,
      text: options.secret_value,
      type: "secret_text",
    });
    return {
      status: "secret_saved",
      worker_name: workerName,
      secret_name: secretName,
    };
  }

  await cfApiRequest(env, "DELETE", `/workers/scripts/${workerName}/secrets/${secretName}`);
  return {
    status: "secret_deleted",
    worker_name: workerName,
    secret_name: secretName,
  };
}

export async function cfD1Manage(
  env: Env,
  options: {
    action: "list" | "create" | "query";
    database_name?: string;
    database_id?: string;
    sql?: string;
    params?: Array<string | number | boolean | null>;
  }
): Promise<Record<string, unknown>> {
  if (options.action === "list") {
    const dbs = await cfApiRequest<
      Array<{ uuid: string; name: string; created_at: string; num_tables?: number }>
    >(env, "GET", "/d1/database");
    return { count: dbs.length, databases: dbs };
  }

  if (options.action === "create") {
    if (!options.database_name) {
      throw new Error("'database_name' is required for action 'create'.");
    }
    const dbName = validateResourceName(options.database_name, "database_name");
    const created = await cfApiRequest<{ uuid: string; name: string; created_at: string }>(
      env,
      "POST",
      "/d1/database",
      { name: dbName }
    );
    return { status: "created", ...created };
  }

  if (!options.database_id || !UUID_PATTERN.test(options.database_id.trim())) {
    throw new Error("Valid 'database_id' (UUID) is required for action 'query'.");
  }
  if (!options.sql || !options.sql.trim()) {
    throw new Error("'sql' is required for action 'query'.");
  }

  const payload: Record<string, unknown> = { sql: options.sql.trim() };
  if (options.params && options.params.length > 0) {
    payload.params = options.params;
  }

  const queryRes = await cfApiRequest<unknown>(
    env,
    "POST",
    `/d1/database/${options.database_id.trim()}/query`,
    payload
  );

  return {
    database_id: options.database_id.trim(),
    result: queryRes,
  };
}

export async function cfDeleteResource(
  env: Env,
  options: {
    resource_type: "worker" | "pages" | "d1";
    name_or_id: string;
    confirm: boolean;
  }
): Promise<Record<string, unknown>> {
  if (!options.confirm) {
    throw new Error("Deletion aborted: set 'confirm: true' explicitly to delete a Cloudflare resource.");
  }

  const target = options.name_or_id.trim();
  if (options.resource_type === "worker") {
    const workerName = validateResourceName(target, "worker name");
    assertNotProtectedWorker(workerName);
    await cfApiRequest(env, "DELETE", `/workers/scripts/${workerName}`);
    return { status: "deleted", resource_type: "worker", target: workerName };
  }

  if (options.resource_type === "pages") {
    const projectName = validateResourceName(target, "pages project name");
    await cfApiRequest(env, "DELETE", `/pages/projects/${projectName}`);
    return { status: "deleted", resource_type: "pages", target: projectName };
  }

  if (!UUID_PATTERN.test(target)) {
    throw new Error("Deleting a D1 database requires its UUID in 'name_or_id'.");
  }
  await cfApiRequest(env, "DELETE", `/d1/database/${target}`);
  return { status: "deleted", resource_type: "d1", target };
}
