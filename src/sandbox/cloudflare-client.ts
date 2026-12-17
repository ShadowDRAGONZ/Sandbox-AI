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
    "User-Agent": "gemini-cloud-sandbox-mcp/2.3.0",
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
const MIME_MAP: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "application/javascript; charset=utf-8",
  mjs: "application/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  ico: "image/x-icon",
  txt: "text/plain; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  wasm: "application/wasm",
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
  pdf: "application/pdf",
};

const SPECIAL_PAGES_FILES = new Set(["_headers", "_redirects", "_routes.json"]);

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function computePagesAssetHash(base64Value: string, ext: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(base64Value + ext)
  );
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return hex.slice(0, 32);
}

function normalizePagesFilePath(filePath: string): { manifestKey: string; baseName: string; ext: string } {
  const cleaned = filePath.trim().replace(/^\/+/, "");
  if (!cleaned || cleaned.includes("..") || cleaned.includes("\\") || /[\x00-\x1f\x7f]/.test(cleaned)) {
    throw new Error(`Invalid Pages file path: "${filePath}"`);
  }
  const baseName = cleaned.split("/").pop() || cleaned;
  const dotIdx = baseName.lastIndexOf(".");
  const ext = dotIdx > 0 ? baseName.slice(dotIdx + 1).toLowerCase() : "";
  return {
    manifestKey: `/${cleaned}`,
    baseName,
    ext,
  };
}

export async function cfPagesUploadFiles(
  env: Env,
  options: {
    project_name: string;
    files: Array<{
      path: string;
      content: string;
      encoding?: "utf-8" | "base64";
      content_type?: string;
    }>;
    branch?: string;
  }
): Promise<Record<string, unknown>> {
  if (!options.files || options.files.length === 0) {
    throw new Error("'files' must contain at least one file to deploy.");
  }
  if (options.files.length > 100) {
    throw new Error("Maximum 100 files per cf_pages_upload_files call.");
  }

  const { apiToken, accountId } = requireCloudflareCreds(env);
  const projectName = validateResourceName(options.project_name, "project_name");
  const branch = (options.branch || "main").trim();

  // 1. Ensure Pages project exists
  try {
    await cfApiRequest(env, "GET", `/pages/projects/${projectName}`);
  } catch {
    await cfApiRequest(env, "POST", "/pages/projects", {
      name: projectName,
      production_branch: "main",
    });
  }

  // 2. Mint short-lived Direct Upload JWT
  const tokenRes = await cfApiRequest<{ jwt: string }>(
    env,
    "GET",
    `/pages/projects/${projectName}/upload-token`
  );
  const uploadJwt = tokenRes.jwt;

  // 3. Prepare manifest + asset payloads + special Pages config files
  const manifest: Record<string, string> = {};
  const uploadBatch: Array<{
    key: string;
    value: string;
    metadata: { contentType: string };
    base64: boolean;
  }> = [];
  const specialFiles: Array<{ name: string; content: string }> = [];

  for (const file of options.files) {
    const { manifestKey, baseName, ext } = normalizePagesFilePath(file.path);

    if (SPECIAL_PAGES_FILES.has(manifestKey.slice(1))) {
      specialFiles.push({ name: baseName, content: file.content });
      continue;
    }

    const base64Val =
      file.encoding === "base64"
        ? file.content.replace(/\s+/g, "")
        : utf8ToBase64(file.content);

    const hash32 = await computePagesAssetHash(base64Val, ext);
    const contentType = file.content_type || MIME_MAP[ext] || "application/octet-stream";

    manifest[manifestKey] = hash32;
    uploadBatch.push({
      key: hash32,
      value: base64Val,
      metadata: { contentType },
      base64: true,
    });
  }

  // 4. Upload asset payloads via Pages Assets API
  if (uploadBatch.length > 0) {
    const uploadResp = await fetch(`${CF_API_BASE}/pages/assets/upload`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${uploadJwt}`,
        "Content-Type": "application/json",
        "User-Agent": "gemini-cloud-sandbox-mcp/2.3.0",
      },
      body: JSON.stringify(uploadBatch),
    });
    const uploadJson = (await uploadResp.json()) as {
      success?: boolean;
      errors?: Array<{ code?: number; message?: string }>;
    };
    if (!uploadResp.ok || uploadJson.success === false) {
      const msg = (uploadJson.errors || []).map((e) => `[${e.code}] ${e.message}`).join("; ");
      throw new Error(`Pages asset upload failed (HTTP ${uploadResp.status}): ${redactSecrets(msg, env)}`);
    }

    // Register uploaded hashes
    const upsertResp = await fetch(`${CF_API_BASE}/pages/assets/upsert-hashes`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${uploadJwt}`,
        "Content-Type": "application/json",
        "User-Agent": "gemini-cloud-sandbox-mcp/2.3.0",
      },
      body: JSON.stringify({ hashes: uploadBatch.map((item) => item.key) }),
    });
    if (!upsertResp.ok) {
      const errText = await upsertResp.text();
      throw new Error(`Pages upsert-hashes failed (HTTP ${upsertResp.status}): ${redactSecrets(errText.slice(0, 300), env)}`);
    }
  }

  // 5. Finalize deployment with multipart FormData (manifest MUST be a plain string field)
  const form = new FormData();
  form.append("manifest", JSON.stringify(manifest));
  form.append("branch", branch);
  for (const sf of specialFiles) {
    form.append(sf.name, new Blob([sf.content], { type: "text/plain" }), sf.name);
  }

  const deployResp = await fetch(
    `${CF_API_BASE}/accounts/${accountId}/pages/projects/${projectName}/deployments`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "User-Agent": "gemini-cloud-sandbox-mcp/2.3.0",
      },
      body: form,
    }
  );

  const deployRaw = await deployResp.text();
  let deployJson: {
    success?: boolean;
    result?: { id: string; url: string; environment: string };
    errors?: Array<{ code?: number; message?: string }>;
  };
  try {
    deployJson = JSON.parse(deployRaw);
  } catch {
    throw new Error(`Pages deployment returned non-JSON (HTTP ${deployResp.status}): ${redactSecrets(deployRaw.slice(0, 300), env)}`);
  }

  if (!deployResp.ok || deployJson.success === false || !deployJson.result) {
    const msg = (deployJson.errors || []).map((e) => `[${e.code}] ${e.message}`).join("; ");
    throw new Error(`Pages deployment creation failed (HTTP ${deployResp.status}): ${redactSecrets(msg || deployResp.statusText, env)}`);
  }

  return {
    status: "deployed",
    project_name: projectName,
    branch,
    environment: deployJson.result.environment,
    deployment_id: deployJson.result.id,
    deployment_url: deployJson.result.url,
    production_url: `https://${projectName}.pages.dev`,
    files_uploaded: Object.keys(manifest),
  };
}

export async function cfWorkerUploadCode(
  env: Env,
  options: {
    worker_name: string;
    code: string;
    compatibility_date?: string;
    compatibility_flags?: string[];
    vars?: Record<string, string>;
    d1_bindings?: Array<{ binding: string; database_id: string }>;
    enable_subdomain?: boolean;
  }
): Promise<Record<string, unknown>> {
  const { apiToken, accountId } = requireCloudflareCreds(env);
  const workerName = validateResourceName(options.worker_name, "worker_name");
  assertNotProtectedWorker(workerName);

  const bindings: Array<Record<string, unknown>> = [];
  if (options.vars) {
    for (const [name, text] of Object.entries(options.vars)) {
      if (!SECRET_NAME_PATTERN.test(name)) {
        throw new Error(`Invalid var binding name: "${name}"`);
      }
      bindings.push({ type: "plain_text", name, text });
    }
  }
  if (options.d1_bindings) {
    for (const db of options.d1_bindings) {
      if (!SECRET_NAME_PATTERN.test(db.binding) || !UUID_PATTERN.test(db.database_id)) {
        throw new Error(`Invalid D1 binding: ${JSON.stringify(db)}`);
      }
      bindings.push({ type: "d1", name: db.binding, id: db.database_id });
    }
  }

  const metadata: Record<string, unknown> = {
    main_module: "index.js",
    compatibility_date: options.compatibility_date || "2024-10-01",
    bindings,
  };
  if (options.compatibility_flags && options.compatibility_flags.length > 0) {
    metadata.compatibility_flags = options.compatibility_flags;
  }

  const form = new FormData();
  form.append(
    "index.js",
    new Blob([options.code], { type: "application/javascript+module" }),
    "index.js"
  );
  form.append(
    "metadata",
    new Blob([JSON.stringify(metadata)], { type: "application/json" })
  );

  const uploadResp = await fetch(
    `${CF_API_BASE}/accounts/${accountId}/workers/scripts/${workerName}`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "User-Agent": "gemini-cloud-sandbox-mcp/2.3.0",
      },
      body: form,
    }
  );

  const uploadRaw = await uploadResp.text();
  let uploadJson: {
    success?: boolean;
    result?: { id: string; etag?: string };
    errors?: Array<{ code?: number; message?: string }>;
  };
  try {
    uploadJson = JSON.parse(uploadRaw);
  } catch {
    throw new Error(`Worker upload returned non-JSON (HTTP ${uploadResp.status}): ${redactSecrets(uploadRaw.slice(0, 300), env)}`);
  }

  if (!uploadResp.ok || uploadJson.success === false) {
    const msg = (uploadJson.errors || []).map((e) => `[${e.code}] ${e.message}`).join("; ");
    throw new Error(`Worker upload failed (HTTP ${uploadResp.status}): ${redactSecrets(msg || uploadResp.statusText, env)}`);
  }

  let workerUrl: string | null = null;
  if (options.enable_subdomain !== false) {
    try {
      await cfApiRequest(env, "POST", `/workers/scripts/${workerName}/subdomain`, {
        enabled: true,
      });
      const sub = await cfApiRequest<{ subdomain?: string }>(env, "GET", "/workers/subdomain");
      if (sub?.subdomain) {
        workerUrl = `https://${workerName}.${sub.subdomain}.workers.dev`;
      }
    } catch {
      // Non-fatal if account subdomain is not yet registered
    }
  }

  return {
    status: "uploaded",
    worker_name: workerName,
    worker_url: workerUrl,
    compatibility_date: metadata.compatibility_date,
    bindings_count: bindings.length,
  };
}
