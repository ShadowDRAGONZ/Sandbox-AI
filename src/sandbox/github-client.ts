import { Sandbox } from "@e2b/code-interpreter";
import { Env } from "../mcp/types";

const DEFAULT_REPOS_ROOT = "/home/user/repos";
export const DEFAULT_PRIVATE_REPOS_ROOT = "/home/user/private-repos";
const DEFAULT_GITHUB_REPO = "ShadowDRAGONZ/Download-file-tam";
const MAX_DIFF_CHARS = 20_000;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA_PATTERN = /^[0-9a-fA-F]{7,40}$/;

export interface ParsedRepo {
  owner: string;
  name: string;
  fullName: string;
  httpsUrl: string;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function requireGitHubToken(env: Env): string {
  const token = env.GITHUB_TOKEN?.trim();
  if (!token) {
    throw new Error(
      "Missing GITHUB_TOKEN secret in Cloudflare Worker runtime. Add a Fine-grained Personal Access Token as an Encrypted Secret in Cloudflare Dashboard -> Settings -> Variables and Secrets."
    );
  }
  return token;
}

function toBasicAuthHeader(token: string): string {
  return `AUTHORIZATION: basic ${btoa(`x-access-token:${token}`)}`;
}

function sanitizeOutput(output: string, token: string): string {
  if (!output) return "";
  const basic = btoa(`x-access-token:${token}`);
  return output.split(token).join("[REDACTED]").split(basic).join("[REDACTED]");
}

export function normalizeRepo(repo?: string, defaultRepo?: string): ParsedRepo {
  const raw = (repo || defaultRepo || "").trim();
  if (!raw) {
    throw new Error(
      "Missing target repository. Provide 'repo' (e.g., 'owner/repo') or configure GITHUB_REPO in Cloudflare Worker Variables."
    );
  }

  let cleaned = raw
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/^git@github\.com:/i, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");

  if (!REPO_PATTERN.test(cleaned)) {
    throw new Error(
      `Invalid GitHub repository format: "${raw}". Expected "owner/repo" or "https://github.com/owner/repo".`
    );
  }

  const [owner, name] = cleaned.split("/");
  return {
    owner,
    name,
    fullName: `${owner}/${name}`,
    httpsUrl: `https://github.com/${owner}/${name}.git`,
  };
}

/**
 * Hard-locked Private GitHub lane adapter.
 * Enforces strict credential & repository isolation:
 *  - Requires dedicated GITHUB_PRIVATE_TOKEN & GITHUB_PRIVATE_REPO (never falls back to public repo).
 *  - Blocks cross-repo access if a different 'repo' is passed.
 *  - Blocks cross-lane filesystem access to '/home/user/repos/'.
 */
export function createPrivateGitHubContext(
  env: Env,
  requestedRepo?: string,
  requestedDir?: string
): { privateEnv: Env; lockedRepo: ParsedRepo; reposRoot: string } {
  const privateToken = env.GITHUB_PRIVATE_TOKEN?.trim();
  if (!privateToken) {
    throw new Error(
      "Missing GITHUB_PRIVATE_TOKEN secret in Cloudflare Worker runtime. Add a dedicated Fine-grained Personal Access Token (scoped ONLY to your private repository) as an Encrypted Secret in Cloudflare Dashboard -> Settings -> Variables and Secrets."
    );
  }

  const rawPrivateRepo = env.GITHUB_PRIVATE_REPO?.trim();
  if (!rawPrivateRepo) {
    throw new Error(
      "Missing GITHUB_PRIVATE_REPO in Cloudflare Worker Variables/Secrets (format: 'owner/private-repo'). Private GitHub tools are strictly isolated and never fall back to the public repository."
    );
  }

  const lockedRepo = normalizeRepo(rawPrivateRepo);

  if (requestedRepo && requestedRepo.trim()) {
    const requested = normalizeRepo(requestedRepo);
    if (requested.fullName.toLowerCase() !== lockedRepo.fullName.toLowerCase()) {
      throw new Error(
        `Access denied: private_github_* tools are strictly locked to "${lockedRepo.fullName}". Cross-repo access to "${requested.fullName}" is blocked.`
      );
    }
  }

  if (requestedDir && requestedDir.trim()) {
    const cleanedDir = requestedDir.trim().replace(/\/+$/, "");
    if (cleanedDir === DEFAULT_REPOS_ROOT || cleanedDir.startsWith(`${DEFAULT_REPOS_ROOT}/`)) {
      throw new Error(
        `Access denied: private_github_* tools cannot operate inside the public repos directory "${DEFAULT_REPOS_ROOT}/". Use "${DEFAULT_PRIVATE_REPOS_ROOT}/" or omit repo_dir/target_dir.`
      );
    }
  }

  const privateEnv: Env = {
    ...env,
    GITHUB_TOKEN: privateToken,
    GITHUB_REPO: lockedRepo.fullName,
  };

  return {
    privateEnv,
    lockedRepo,
    reposRoot: DEFAULT_PRIVATE_REPOS_ROOT,
  };
}

function validateBranchName(branch: string): string {
  const trimmed = branch.trim();
  if (
    !trimmed ||
    trimmed.startsWith("-") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock") ||
    trimmed.includes("..") ||
    trimmed.includes("@{") ||
    /[\s~^:?*\\\[\]\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new Error(`Invalid git branch name: "${branch}"`);
  }
  return trimmed;
}

function validateCommitSha(sha: string): string {
  const trimmed = sha.trim();
  if (!SHA_PATTERN.test(trimmed)) {
    throw new Error(`Invalid commit SHA: "${sha}". Expected 7 to 40 hex characters.`);
  }
  return trimmed;
}

function resolveRepoDir(
  repoName?: string,
  targetDir?: string,
  reposRoot = DEFAULT_REPOS_ROOT
): string {
  if (targetDir && targetDir.trim()) {
    const cleaned = targetDir.trim().replace(/\/+$/, "");
    if (!cleaned.startsWith("/") || cleaned.includes("..")) {
      throw new Error(
        `Invalid repo_dir "${targetDir}". Must be an absolute path without '..' traversal.`
      );
    }
    const allowedPrefixes = ["/home/user/", "/tmp/", "/workspace/"];
    if (!allowedPrefixes.some((prefix) => cleaned.startsWith(prefix))) {
      throw new Error(
        `Invalid repo_dir "${targetDir}". Must be inside /home/user/, /tmp/, or /workspace/.`
      );
    }
    if (
      reposRoot === DEFAULT_REPOS_ROOT &&
      (cleaned === DEFAULT_PRIVATE_REPOS_ROOT || cleaned.startsWith(`${DEFAULT_PRIVATE_REPOS_ROOT}/`))
    ) {
      throw new Error(
        `Access denied: public github_* tools cannot access the private repos directory "${DEFAULT_PRIVATE_REPOS_ROOT}/". Use private_github_* tools instead.`
      );
    }
    return cleaned;
  }

  if (!repoName) {
    throw new Error("Provide either 'repo_dir' or 'repo' (or set GITHUB_REPO).");
  }
  return `${reposRoot}/${repoName}`;
}

async function resolveTargetRepo(
  env: Env,
  repo?: string
): Promise<ParsedRepo> {
  const direct = (repo || env.GITHUB_REPO || DEFAULT_GITHUB_REPO).trim();
  if (direct) {
    return normalizeRepo(direct);
  }

  // Auto-detect when Fine-grained GITHUB_TOKEN is scoped to a single repository
  const repos = await githubApiRequest<Array<{ full_name: string }>>(
    env,
    "GET",
    "/user/repos?per_page=2&sort=updated"
  );
  if (repos.length === 1 && repos[0]?.full_name) {
    return normalizeRepo(repos[0].full_name);
  }
  if (repos.length > 1) {
    throw new Error(
      "GITHUB_TOKEN has access to multiple repositories. Pass 'repo' (e.g., 'owner/repo') or set GITHUB_REPO in Cloudflare Worker Variables."
    );
  }
  throw new Error(
    "No accessible repository found for GITHUB_TOKEN. Pass 'repo' or check token repository permissions."
  );
}

async function resolveExistingRepoDir(
  env: Env,
  repoDir?: string,
  repo?: string,
  reposRoot = DEFAULT_REPOS_ROOT
): Promise<string> {
  if (repoDir && repoDir.trim()) {
    return resolveRepoDir(undefined, repoDir, reposRoot);
  }
  const parsed = await resolveTargetRepo(env, repo);
  return resolveRepoDir(parsed.name, undefined, reposRoot);
}

function buildAuthenticatedGitCmd(token: string, gitArgs: string): string {
  const header = toBasicAuthHeader(token);
  return `GIT_TERMINAL_PROMPT=0 git -c credential.helper= -c http.https://github.com/.extraheader=${shellQuote(header)} ${gitArgs}`;
}

async function runSanitizedCommand(
  sandbox: Sandbox,
  command: string,
  token: string,
  timeoutMs = 60_000
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const proc = await sandbox.commands.run(command, { timeoutMs });
    return {
      stdout: sanitizeOutput(proc.stdout || "", token).trim(),
      stderr: sanitizeOutput(proc.stderr || "", token).trim(),
      exitCode: proc.exitCode,
    };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; exitCode?: number; message?: string };
    return {
      stdout: sanitizeOutput(e.stdout || "", token).trim(),
      stderr: sanitizeOutput(e.stderr || e.message || String(err), token).trim(),
      exitCode: typeof e.exitCode === "number" ? e.exitCode : 1,
    };
  }
}

async function githubApiRequest<T>(
  env: Env,
  method: "GET" | "POST" | "PUT" | "PATCH",
  apiPath: string,
  body?: Record<string, unknown>
): Promise<T> {
  const token = requireGitHubToken(env);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "gemini-cloud-sandbox-mcp/2.7.0",
  };
  if (body) {
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(`https://api.github.com${apiPath}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  const rawText = await response.text();
  let parsed: unknown = null;
  try {
    parsed = rawText ? JSON.parse(rawText) : null;
  } catch {
    parsed = { message: rawText };
  }

  if (!response.ok) {
    const errObj = (parsed || {}) as { message?: string; errors?: unknown };
    const detail = errObj.errors ? ` (${JSON.stringify(errObj.errors)})` : "";
    const scopeHint =
      response.status === 403 || response.status === 404
        ? " Verify that your Fine-grained GITHUB_TOKEN has access to this repository and the required permissions (Contents / Pull requests: Read and write)."
        : "";
    throw new Error(
      `GitHub API ${method} ${apiPath} failed with HTTP ${response.status}: ${errObj.message || response.statusText}${detail}.${scopeHint}`
    );
  }

  return parsed as T;
}

export async function githubCloneRepo(
  sandbox: Sandbox,
  env: Env,
  options: {
    repo?: string;
    branch?: string;
    target_dir?: string;
    depth?: number;
    repos_root?: string;
  }
): Promise<Record<string, unknown>> {
  const token = requireGitHubToken(env);
  const parsed = await resolveTargetRepo(env, options.repo);
  const destDir = resolveRepoDir(parsed.name, options.target_dir, options.repos_root);
  const branch = options.branch ? validateBranchName(options.branch) : undefined;

  const authorName = env.GITHUB_AUTHOR_NAME?.trim() || "Gemini Cloud Sandbox";
  const authorEmail = env.GITHUB_AUTHOR_EMAIL?.trim() || "gemini-cloud-sandbox-bot@users.noreply.github.com";

  // Check if directory already has a git repo
  const checkRes = await runSanitizedCommand(
    sandbox,
    `[ -d ${shellQuote(`${destDir}/.git`)} ] && echo EXISTS || echo MISSING`,
    token,
    10_000
  );

  if (checkRes.stdout === "EXISTS") {
    const fetchCmd = `cd ${shellQuote(destDir)} && ${buildAuthenticatedGitCmd(token, "fetch --prune origin")}`;
    const fetchRes = await runSanitizedCommand(sandbox, fetchCmd, token, 60_000);
    if (fetchRes.exitCode !== 0) {
      throw new Error(`Failed to fetch existing repo at ${destDir}: ${fetchRes.stderr || fetchRes.stdout}`);
    }

    if (branch) {
      const checkoutCmd = `cd ${shellQuote(destDir)} && git checkout ${shellQuote(branch)} 2>/dev/null || git checkout -b ${shellQuote(branch)} ${shellQuote(`origin/${branch}`)}`;
      const coRes = await runSanitizedCommand(sandbox, checkoutCmd, token, 30_000);
      if (coRes.exitCode !== 0) {
        throw new Error(`Failed to switch to branch "${branch}": ${coRes.stderr || coRes.stdout}`);
      }
    }

    const curBranch = await runSanitizedCommand(
      sandbox,
      `cd ${shellQuote(destDir)} && git rev-parse --abbrev-ref HEAD`,
      token,
      10_000
    );

    return {
      status: "already_cloned_fetched",
      repo: parsed.fullName,
      repo_dir: destDir,
      current_branch: curBranch.stdout,
    };
  }

  const parentDir = destDir.slice(0, destDir.lastIndexOf("/")) || DEFAULT_REPOS_ROOT;
  const cloneFlags: string[] = [];
  if (branch) {
    cloneFlags.push(`--branch ${shellQuote(branch)}`);
  }
  if (options.depth && options.depth > 0) {
    cloneFlags.push(`--depth ${Math.floor(options.depth)}`);
  }

  const cloneCmd = [
    `mkdir -p ${shellQuote(parentDir)}`,
    buildAuthenticatedGitCmd(
      token,
      `clone ${cloneFlags.join(" ")} ${shellQuote(parsed.httpsUrl)} ${shellQuote(destDir)}`
    ),
    `cd ${shellQuote(destDir)}`,
    `git config user.name ${shellQuote(authorName)}`,
    `git config user.email ${shellQuote(authorEmail)}`,
  ].join(" && ");

  const res = await runSanitizedCommand(sandbox, cloneCmd, token, 120_000);
  if (res.exitCode !== 0) {
    throw new Error(
      `git clone failed for ${parsed.fullName}: ${res.stderr || res.stdout}`
    );
  }

  const infoRes = await runSanitizedCommand(
    sandbox,
    `cd ${shellQuote(destDir)} && (git symbolic-ref --short HEAD 2>/dev/null || echo "main") && (git rev-parse --short HEAD 2>/dev/null || echo "empty")`,
    token,
    10_000
  );
  const [currentBranch = "", headSha = ""] = infoRes.stdout.split("\n");

  return {
    status: "cloned",
    repo: parsed.fullName,
    repo_dir: destDir,
    current_branch: currentBranch,
    head_commit: headSha,
  };
}

export async function githubRepoStatus(
  sandbox: Sandbox,
  env: Env,
  options: {
    repo_dir?: string;
    repo?: string;
    include_diff?: boolean;
    repos_root?: string;
  }
): Promise<Record<string, unknown>> {
  const token = env.GITHUB_TOKEN?.trim() || "";
  const dir = await resolveExistingRepoDir(env, options.repo_dir, options.repo, options.repos_root);

  const statusRes = await runSanitizedCommand(
    sandbox,
    `cd ${shellQuote(dir)} && git status --short --branch`,
    token,
    20_000
  );
  if (statusRes.exitCode !== 0) {
    throw new Error(`git status failed in ${dir}: ${statusRes.stderr || statusRes.stdout}`);
  }

  const diffStatRes = await runSanitizedCommand(
    sandbox,
    `cd ${shellQuote(dir)} && git diff --stat && echo "---STAGED---" && git diff --cached --stat`,
    token,
    20_000
  );

  const result: Record<string, unknown> = {
    repo_dir: dir,
    status: statusRes.stdout,
    diff_stat: diffStatRes.stdout,
  };

  if (options.include_diff) {
    const diffRes = await runSanitizedCommand(
      sandbox,
      `cd ${shellQuote(dir)} && git diff && echo "---STAGED---" && git diff --cached`,
      token,
      30_000
    );
    const fullDiff = diffRes.stdout;
    result.diff =
      fullDiff.length > MAX_DIFF_CHARS
        ? `${fullDiff.slice(0, MAX_DIFF_CHARS)}\n... [truncated at ${MAX_DIFF_CHARS} chars]`
        : fullDiff;
  }

  return result;
}

export async function githubBranchManage(
  sandbox: Sandbox,
  env: Env,
  options: {
    action: "list" | "create" | "checkout";
    branch?: string;
    base_branch?: string;
    repo_dir?: string;
    repo?: string;
    repos_root?: string;
  }
): Promise<Record<string, unknown>> {
  const token = env.GITHUB_TOKEN?.trim() || "";
  const dir = await resolveExistingRepoDir(env, options.repo_dir, options.repo, options.repos_root);

  if (options.action === "list") {
    const res = await runSanitizedCommand(
      sandbox,
      `cd ${shellQuote(dir)} && git branch -a`,
      token,
      20_000
    );
    if (res.exitCode !== 0) {
      throw new Error(`git branch list failed: ${res.stderr || res.stdout}`);
    }
    return { repo_dir: dir, branches: res.stdout.split("\n").map((s) => s.trim()).filter(Boolean) };
  }

  if (!options.branch) {
    throw new Error(`'branch' is required for action "${options.action}".`);
  }
  const branch = validateBranchName(options.branch);

  if (options.action === "create") {
    const basePart = options.base_branch ? ` ${shellQuote(validateBranchName(options.base_branch))}` : "";
    const res = await runSanitizedCommand(
      sandbox,
      `cd ${shellQuote(dir)} && git checkout -b ${shellQuote(branch)}${basePart}`,
      token,
      20_000
    );
    if (res.exitCode !== 0) {
      throw new Error(`Failed to create branch "${branch}": ${res.stderr || res.stdout}`);
    }
    return { status: "created_and_switched", repo_dir: dir, current_branch: branch };
  }

  const res = await runSanitizedCommand(
    sandbox,
    `cd ${shellQuote(dir)} && git checkout ${shellQuote(branch)}`,
    token,
    20_000
  );
  if (res.exitCode !== 0) {
    throw new Error(`Failed to checkout branch "${branch}": ${res.stderr || res.stdout}`);
  }
  return { status: "switched", repo_dir: dir, current_branch: branch };
}

export async function githubPullLatest(
  sandbox: Sandbox,
  env: Env,
  options: {
    repo_dir?: string;
    repo?: string;
    branch?: string;
    repos_root?: string;
  }
): Promise<Record<string, unknown>> {
  const token = requireGitHubToken(env);
  const dir = await resolveExistingRepoDir(env, options.repo_dir, options.repo, options.repos_root);
  const branchArg = options.branch ? ` origin ${shellQuote(validateBranchName(options.branch))}` : "";

  const cmd = `cd ${shellQuote(dir)} && ${buildAuthenticatedGitCmd(token, `pull --no-rebase${branchArg}`)}`;
  const res = await runSanitizedCommand(sandbox, cmd, token, 60_000);
  if (res.exitCode !== 0) {
    throw new Error(`git pull failed: ${res.stderr || res.stdout}`);
  }

  return {
    status: "pulled",
    repo_dir: dir,
    output: res.stdout || res.stderr || "Already up to date.",
  };
}

export async function githubCommitAndPush(
  sandbox: Sandbox,
  env: Env,
  options: {
    message: string;
    files?: string[];
    branch?: string;
    repo_dir?: string;
    repo?: string;
    repos_root?: string;
  }
): Promise<Record<string, unknown>> {
  const token = requireGitHubToken(env);
  const dir = await resolveExistingRepoDir(env, options.repo_dir, options.repo, options.repos_root);
  const commitMessage = options.message.trim();
  if (!commitMessage) {
    throw new Error("Commit message cannot be empty.");
  }

  const authorName = env.GITHUB_AUTHOR_NAME?.trim() || "Gemini Cloud Sandbox";
  const authorEmail = env.GITHUB_AUTHOR_EMAIL?.trim() || "gemini-cloud-sandbox-bot@users.noreply.github.com";

  // Determine target branch
  let targetBranch = options.branch ? validateBranchName(options.branch) : "";
  if (!targetBranch) {
    const brRes = await runSanitizedCommand(
      sandbox,
      `cd ${shellQuote(dir)} && git rev-parse --abbrev-ref HEAD`,
      token,
      10_000
    );
    if (brRes.exitCode !== 0 || !brRes.stdout || brRes.stdout === "HEAD") {
      throw new Error("Unable to determine current branch (detached HEAD). Specify 'branch' or checkout a branch first.");
    }
    targetBranch = validateBranchName(brRes.stdout);
  }

  // Stage files
  let stageCmd: string;
  if (options.files && options.files.length > 0) {
    const safeFiles = options.files.map((f) => {
      const cleaned = f.trim();
      if (!cleaned || cleaned.startsWith("-") || cleaned.includes("..")) {
        throw new Error(`Invalid file path in 'files': "${f}"`);
      }
      return shellQuote(cleaned);
    });
    stageCmd = `git add -- ${safeFiles.join(" ")}`;
  } else {
    stageCmd = `git add -A`;
  }

  const commitCmd = [
    `cd ${shellQuote(dir)}`,
    `git config user.name ${shellQuote(authorName)}`,
    `git config user.email ${shellQuote(authorEmail)}`,
    stageCmd,
    `git diff --cached --quiet && echo "__NOTHING_TO_COMMIT__" || git commit -m ${shellQuote(commitMessage)}`,
  ].join(" && ");

  const commitRes = await runSanitizedCommand(sandbox, commitCmd, token, 30_000);
  if (commitRes.exitCode !== 0) {
    throw new Error(`git commit failed: ${commitRes.stderr || commitRes.stdout}`);
  }

  const nothingCommitted = commitRes.stdout.includes("__NOTHING_TO_COMMIT__");

  // Push WITHOUT --force (strictly forbidden)
  const pushCmd = `cd ${shellQuote(dir)} && ${buildAuthenticatedGitCmd(
    token,
    `push -u origin ${shellQuote(targetBranch)}`
  )}`;
  const pushRes = await runSanitizedCommand(sandbox, pushCmd, token, 60_000);
  if (pushRes.exitCode !== 0) {
    throw new Error(`git push failed on branch "${targetBranch}": ${pushRes.stderr || pushRes.stdout}`);
  }

  const shaRes = await runSanitizedCommand(
    sandbox,
    `cd ${shellQuote(dir)} && git rev-parse --short HEAD`,
    token,
    10_000
  );

  return {
    status: nothingCommitted ? "pushed_existing_commits" : "committed_and_pushed",
    repo_dir: dir,
    branch: targetBranch,
    commit_sha: shaRes.stdout,
    commit_output: nothingCommitted ? "No new staged changes; pushed existing commits." : commitRes.stdout,
    push_output: pushRes.stdout || pushRes.stderr || "Pushed successfully.",
  };
}

export async function githubGitLog(
  sandbox: Sandbox,
  env: Env,
  options: {
    limit?: number;
    branch?: string;
    repo_dir?: string;
    repo?: string;
    repos_root?: string;
  }
): Promise<Record<string, unknown>> {
  const token = env.GITHUB_TOKEN?.trim() || "";
  const dir = await resolveExistingRepoDir(env, options.repo_dir, options.repo, options.repos_root);
  const limit = Math.min(Math.max(Math.floor(options.limit || 10), 1), 50);
  const branchArg = options.branch ? ` ${shellQuote(validateBranchName(options.branch))}` : "";

  const cmd = `cd ${shellQuote(dir)} && git log${branchArg} -n ${limit} --pretty=format:'%h|%an|%ar|%s'`;
  const res = await runSanitizedCommand(sandbox, cmd, token, 20_000);
  if (res.exitCode !== 0) {
    throw new Error(`git log failed: ${res.stderr || res.stdout}`);
  }

  const commits = res.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, author, relative_date, ...msgParts] = line.split("|");
      return {
        sha,
        author,
        relative_date,
        message: msgParts.join("|"),
      };
    });

  return { repo_dir: dir, count: commits.length, commits };
}

export async function githubRevertCommit(
  sandbox: Sandbox,
  env: Env,
  options: {
    commit_sha: string;
    push?: boolean;
    repo_dir?: string;
    repo?: string;
    repos_root?: string;
  }
): Promise<Record<string, unknown>> {
  const token = requireGitHubToken(env);
  const dir = await resolveExistingRepoDir(env, options.repo_dir, options.repo, options.repos_root);
  const sha = validateCommitSha(options.commit_sha);

  const authorName = env.GITHUB_AUTHOR_NAME?.trim() || "Gemini Cloud Sandbox";
  const authorEmail = env.GITHUB_AUTHOR_EMAIL?.trim() || "gemini-cloud-sandbox-bot@users.noreply.github.com";

  const revertCmd = [
    `cd ${shellQuote(dir)}`,
    `git config user.name ${shellQuote(authorName)}`,
    `git config user.email ${shellQuote(authorEmail)}`,
    `git revert --no-edit ${shellQuote(sha)}`,
  ].join(" && ");

  const res = await runSanitizedCommand(sandbox, revertCmd, token, 30_000);
  if (res.exitCode !== 0) {
    // Abort clean if revert hit merge conflict
    await runSanitizedCommand(sandbox, `cd ${shellQuote(dir)} && git revert --abort || true`, token, 10_000);
    throw new Error(`git revert failed for ${sha}: ${res.stderr || res.stdout}`);
  }

  const newShaRes = await runSanitizedCommand(
    sandbox,
    `cd ${shellQuote(dir)} && git rev-parse --short HEAD && git rev-parse --abbrev-ref HEAD`,
    token,
    10_000
  );
  const [newSha = "", currentBranch = ""] = newShaRes.stdout.split("\n");

  let pushed = false;
  if (options.push) {
    const pushCmd = `cd ${shellQuote(dir)} && ${buildAuthenticatedGitCmd(
      token,
      `push origin ${shellQuote(validateBranchName(currentBranch))}`
    )}`;
    const pushRes = await runSanitizedCommand(sandbox, pushCmd, token, 60_000);
    if (pushRes.exitCode !== 0) {
      throw new Error(`Reverted locally (${newSha}), but git push failed: ${pushRes.stderr || pushRes.stdout}`);
    }
    pushed = true;
  }

  return {
    status: pushed ? "reverted_and_pushed" : "reverted_locally",
    repo_dir: dir,
    reverted_sha: sha,
    new_commit_sha: newSha,
    branch: currentBranch,
  };
}

export async function githubCreatePullRequest(
  env: Env,
  options: {
    title: string;
    body?: string;
    head: string;
    base?: string;
    repo?: string;
    draft?: boolean;
  }
): Promise<Record<string, unknown>> {
  const parsed = await resolveTargetRepo(env, options.repo);
  const head = validateBranchName(options.head);
  const base = validateBranchName(options.base || "main");

  const pr = await githubApiRequest<{
    number: number;
    html_url: string;
    state: string;
    title: string;
    draft: boolean;
  }>(env, "POST", `/repos/${parsed.owner}/${parsed.name}/pulls`, {
    title: options.title.trim(),
    body: options.body || "",
    head,
    base,
    draft: Boolean(options.draft),
  });

  return {
    status: "created",
    repo: parsed.fullName,
    number: pr.number,
    title: pr.title,
    state: pr.state,
    draft: pr.draft,
    url: pr.html_url,
  };
}

export async function githubListPullRequests(
  env: Env,
  options: {
    repo?: string;
    state?: "open" | "closed" | "all";
    limit?: number;
  }
): Promise<Record<string, unknown>> {
  const parsed = await resolveTargetRepo(env, options.repo);
  const state = options.state || "open";
  const perPage = Math.min(Math.max(Math.floor(options.limit || 10), 1), 30);

  const prs = await githubApiRequest<
    Array<{
      number: number;
      title: string;
      state: string;
      draft: boolean;
      html_url: string;
      head: { ref: string };
      base: { ref: string };
      updated_at: string;
    }>
  >(env, "GET", `/repos/${parsed.owner}/${parsed.name}/pulls?state=${state}&per_page=${perPage}`);

  return {
    repo: parsed.fullName,
    count: prs.length,
    pull_requests: prs.map((pr) => ({
      number: pr.number,
      title: pr.title,
      state: pr.state,
      draft: pr.draft,
      head: pr.head.ref,
      base: pr.base.ref,
      updated_at: pr.updated_at,
      url: pr.html_url,
    })),
  };
}
function validateRepoFilePath(filePath: string): string {
  const cleaned = filePath.trim().replace(/^\/+/, "");
  if (
    !cleaned ||
    cleaned.includes("..") ||
    cleaned.startsWith(".git/") ||
    cleaned === ".git" ||
    cleaned.includes("\\") ||
    /[\x00-\x1f\x7f]/.test(cleaned)
  ) {
    throw new Error(`Invalid repository file path: "${filePath}"`);
  }
  return cleaned;
}

function encodeUtf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function decodeBase64ToUtf8(b64: string): string {
  const clean = b64.replace(/\s+/g, "");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder("utf-8").decode(bytes);
}

export async function githubReadFile(
  env: Env,
  options: {
    path: string;
    branch?: string;
    repo?: string;
  }
): Promise<Record<string, unknown>> {
  const parsed = await resolveTargetRepo(env, options.repo);
  const filePath = validateRepoFilePath(options.path);
  const encodedPath = filePath.split("/").map(encodeURIComponent).join("/");
  const refQuery = options.branch ? `?ref=${encodeURIComponent(validateBranchName(options.branch))}` : "";

  const data = await githubApiRequest<{
    type: string;
    name: string;
    path: string;
    sha: string;
    size: number;
    encoding?: string;
    content?: string;
    html_url?: string;
  }>(env, "GET", `/repos/${parsed.owner}/${parsed.name}/contents/${encodedPath}${refQuery}`);

  if (data.type !== "file") {
    throw new Error(`Path "${filePath}" is a ${data.type}, not a file.`);
  }

  const decoded =
    data.encoding === "base64" && typeof data.content === "string"
      ? decodeBase64ToUtf8(data.content)
      : data.content || "";

  return {
    repo: parsed.fullName,
    path: data.path,
    sha: data.sha,
    size: data.size,
    url: data.html_url || null,
    content: decoded,
  };
}

export async function githubUploadFiles(
  env: Env,
  options: {
    files: Array<{
      path: string;
      content: string;
      encoding?: "utf-8" | "base64";
    }>;
    message: string;
    branch?: string;
    repo?: string;
    orphan_if_new?: boolean;
  }
): Promise<Record<string, unknown>> {
  if (!options.files || options.files.length === 0) {
    throw new Error("'files' must contain at least one file to upload.");
  }
  if (options.files.length > 50) {
    throw new Error("Maximum 50 files per github_upload_files call.");
  }

  const parsed = await resolveTargetRepo(env, options.repo);
  const branch = validateBranchName(options.branch || "main");
  const commitMessage = options.message.trim();
  if (!commitMessage) {
    throw new Error("Commit message cannot be empty.");
  }

  const authorName = env.GITHUB_AUTHOR_NAME?.trim() || "Gemini Cloud Sandbox";
  const authorEmail =
    env.GITHUB_AUTHOR_EMAIL?.trim() || "gemini-cloud-sandbox-bot@users.noreply.github.com";

  const normalizedFiles = options.files.map((f) => ({
    path: validateRepoFilePath(f.path),
    content: f.content,
    encoding: (f.encoding || "utf-8") as "utf-8" | "base64",
  }));

  // Check if target branch exists
  let headCommitSha: string | null = null;
  let createNewBranchRef = false;
  let createOrphanBranch = false;
  try {
    const refData = await githubApiRequest<{ object: { sha: string } }>(
      env,
      "GET",
      `/repos/${parsed.owner}/${parsed.name}/git/ref/heads/${encodeURIComponent(branch)}`
    );
    headCommitSha = refData.object.sha;
  } catch {
    if (options.orphan_if_new && branch !== "main") {
      // Create an isolated orphan branch containing only uploaded files (keeps main clean)
      createNewBranchRef = true;
      createOrphanBranch = true;
    } else if (branch !== "main") {
      // Branch does not exist; check if 'main' exists so we can branch off it
      try {
        const mainRef = await githubApiRequest<{ object: { sha: string } }>(
          env,
          "GET",
          `/repos/${parsed.owner}/${parsed.name}/git/ref/heads/main`
        );
        headCommitSha = mainRef.object.sha;
        createNewBranchRef = true;
      } catch {
        headCommitSha = null;
      }
    }
  }

  // Empty repository fallback: use Contents API sequentially to initialize the repo
  if (!headCommitSha && !createOrphanBranch) {
    let lastSha = "";
    for (const file of normalizedFiles) {
      const encodedPath = file.path.split("/").map(encodeURIComponent).join("/");
      const contentB64 =
        file.encoding === "base64"
          ? file.content.replace(/\s+/g, "")
          : encodeUtf8ToBase64(file.content);

      const res = await githubApiRequest<{ commit: { sha: string } }>(
        env,
        "PUT",
        `/repos/${parsed.owner}/${parsed.name}/contents/${encodedPath}`,
        {
          message: commitMessage,
          content: contentB64,
          branch,
          committer: { name: authorName, email: authorEmail },
          author: { name: authorName, email: authorEmail },
        }
      );
      lastSha = res.commit.sha;
    }

    return {
      status: "uploaded_to_empty_repo",
      repo: parsed.fullName,
      branch,
      commit_sha: lastSha.slice(0, 7),
      full_commit_sha: lastSha,
      files_uploaded: normalizedFiles.map((f) => f.path),
      url: `https://github.com/${parsed.fullName}/tree/${branch}`,
    };
  }

  // Atomic multi-file commit via Git Data API (single commit for all files)
  let baseTreeSha: string | undefined;
  if (headCommitSha) {
    const baseCommit = await githubApiRequest<{ tree: { sha: string } }>(
      env,
      "GET",
      `/repos/${parsed.owner}/${parsed.name}/git/commits/${headCommitSha}`
    );
    baseTreeSha = baseCommit.tree.sha;
  }

  const treeEntries = await Promise.all(
    normalizedFiles.map(async (file) => {
      const blob = await githubApiRequest<{ sha: string }>(
        env,
        "POST",
        `/repos/${parsed.owner}/${parsed.name}/git/blobs`,
        {
          content: file.encoding === "base64" ? file.content.replace(/\s+/g, "") : file.content,
          encoding: file.encoding,
        }
      );
      return {
        path: file.path,
        mode: "100644",
        type: "blob",
        sha: blob.sha,
      };
    })
  );

  const treePayload: Record<string, unknown> = { tree: treeEntries };
  if (baseTreeSha) {
    treePayload.base_tree = baseTreeSha;
  }

  const newTree = await githubApiRequest<{ sha: string }>(
    env,
    "POST",
    `/repos/${parsed.owner}/${parsed.name}/git/trees`,
    treePayload
  );

  const newCommit = await githubApiRequest<{ sha: string; html_url?: string }>(
    env,
    "POST",
    `/repos/${parsed.owner}/${parsed.name}/git/commits`,
    {
      message: commitMessage,
      tree: newTree.sha,
      parents: headCommitSha ? [headCommitSha] : [],
      author: { name: authorName, email: authorEmail },
    }
  );

  if (createNewBranchRef) {
    await githubApiRequest(env, "POST", `/repos/${parsed.owner}/${parsed.name}/git/refs`, {
      ref: `refs/heads/${branch}`,
      sha: newCommit.sha,
    });
  } else {
    // force: false strictly prevents overwriting history
    await githubApiRequest(
      env,
      "PATCH",
      `/repos/${parsed.owner}/${parsed.name}/git/refs/heads/${encodeURIComponent(branch)}`,
      {
        sha: newCommit.sha,
        force: false,
      }
    );
  }

  return {
    status: "uploaded_and_committed",
    repo: parsed.fullName,
    branch,
    commit_sha: newCommit.sha.slice(0, 7),
    full_commit_sha: newCommit.sha,
    files_uploaded: normalizedFiles.map((f) => f.path),
    url: `https://github.com/${parsed.fullName}/commit/${newCommit.sha}`,
  };
}

function sanitizeScreenshotFilename(rawName?: string, hostSlug = "page"): string {
  const now = new Date();
  const dateDir = now.toISOString().slice(0, 10); // YYYY-MM-DD
  const timePart = now.toISOString().slice(11, 19).replace(/:/g, ""); // HHMMSS
  const randBytes = new Uint8Array(3);
  crypto.getRandomValues(randBytes);
  const randHex = Array.from(randBytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  if (rawName && rawName.trim()) {
    const base = rawName
      .trim()
      .replace(/^.*[/\\]/, "")
      .replace(/[^A-Za-z0-9._-]/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80);
    if (!base) {
      throw new Error(`Invalid screenshot filename: "${rawName}"`);
    }
    const withExt = base.toLowerCase().endsWith(".png") ? base : `${base}.png`;
    return `screenshots/${dateDir}/${withExt}`;
  }

  return `screenshots/${dateDir}/${hostSlug}-${timePart}-${randHex}.png`;
}

export async function githubUploadScreenshot(
  env: Env,
  options: {
    base64_png: string;
    host_slug: string;
    safe_url: string;
    device_preset: string;
    branch?: string;
    filename?: string;
    repo?: string;
  }
): Promise<{
  repo: string;
  branch: string;
  path: string;
  commit_sha: string;
  raw_url: string;
  branch_raw_url: string;
  github_url: string;
  commit_url: string;
  security_warning: string;
}> {
  const parsed = await resolveTargetRepo(env, options.repo);
  const branch = validateBranchName(options.branch || "screenshots");
  const repoPath = sanitizeScreenshotFilename(options.filename, options.host_slug);

  const uploadRes = await githubUploadFiles(env, {
    files: [
      {
        path: repoPath,
        content: options.base64_png,
        encoding: "base64",
      },
    ],
    message: `chore(screenshot): capture ${options.host_slug} (${options.device_preset})`,
    branch,
    repo: parsed.fullName,
    orphan_if_new: true,
  });

  const fullSha = String(uploadRes.full_commit_sha || uploadRes.commit_sha || branch);
  const shortSha = String(uploadRes.commit_sha || fullSha.slice(0, 7));
  const encodedPath = repoPath.split("/").map(encodeURIComponent).join("/");
  const encodedBranch = encodeURIComponent(branch);

  return {
    repo: parsed.fullName,
    branch,
    path: repoPath,
    commit_sha: shortSha,
    raw_url: `https://raw.githubusercontent.com/${parsed.owner}/${parsed.name}/${fullSha}/${encodedPath}`,
    branch_raw_url: `https://raw.githubusercontent.com/${parsed.owner}/${parsed.name}/${encodedBranch}/${encodedPath}`,
    github_url: `https://github.com/${parsed.owner}/${parsed.name}/blob/${encodedBranch}/${encodedPath}`,
    commit_url: String(uploadRes.url || `https://github.com/${parsed.fullName}/commit/${fullSha}`),
    security_warning: `PUBLIC_REPO_UPLOAD: Uploaded to PUBLIC GitHub repository "${parsed.fullName}" (branch "${branch}"). Anyone on the internet can view this image. Never use upload_to_github=true for pages containing secrets, tokens, cookies, admin dashboards, or private/PII data.`,
  };
}
