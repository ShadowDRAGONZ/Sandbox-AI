import { Sandbox } from "@e2b/code-interpreter";
import { Env } from "../mcp/types";
import { githubUploadFiles } from "./github-client";

const RUNNER_PATH = "/tmp/_gcs_ytdlp_runner.py";
const DEFAULT_MEDIA_DIR = "/tmp/media";
const MAX_DOWNLOAD_MB = 100;
const MAX_GITHUB_UPLOAD_MB = 25;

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

const YTDLP_RUNNER_PY = `import base64
import ipaddress
import json
import os
import re
import socket
import sys
import tempfile
from urllib.parse import urlparse

import yt_dlp
from yt_dlp.networking.impersonate import ImpersonateTarget


def assert_public_url(raw_url: str) -> str:
    parsed = urlparse(raw_url)
    if parsed.scheme not in ("http", "https"):
        raise ValueError(f"Blocked URL scheme: {parsed.scheme}")
    if parsed.username or parsed.password:
        raise ValueError("Blocked URL with embedded credentials")
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise ValueError("Missing hostname in URL")
    if host in ("localhost", "metadata.google.internal", "metadata.goog", "metadata"):
        raise ValueError(f"Blocked internal/metadata host: {host}")

    # Resolve DNS and verify every returned IP is globally routable (blocks DNS rebinding, octal/hex/decimal IP bypasses)
    try:
        addr_infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80), proto=socket.IPPROTO_TCP)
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


def strip_subtitle_markup(raw_text: str) -> str:
    lines = []
    seen = set()
    for line in raw_text.splitlines():
        s = line.strip()
        if not s:
            continue
        if s.startswith("WEBVTT") or s.startswith("Kind:") or s.startswith("Language:") or s.startswith("NOTE"):
            continue
        if "-->" in s or re.fullmatch(r"\\d+", s):
            continue
        s = re.sub(r"<[^>]+>", "", s)
        s = re.sub(r"\\s+", " ", s).strip()
        if s and s not in seen:
            seen.add(s)
            lines.append(s)
    return "\\n".join(lines)


def build_base_opts(payload: dict) -> dict:
    opts = {
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "noplaylist": True,
        "socket_timeout": 20,
        "retries": 2,
        "nocheckcertificate": False,
        "geo_bypass": False,
        "restrictfilenames": True,
    }
    if payload.get("impersonate", True):
        opts["impersonate"] = ImpersonateTarget("chrome")
    return opts


def run_info(payload: dict) -> dict:
    url = assert_public_url(payload["url"])
    opts = build_base_opts(payload)
    opts["skip_download"] = True

    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=False)
        if not info:
            raise RuntimeError("No media metadata returned")
        if "entries" in info and info["entries"]:
            info = next((e for e in info["entries"] if e), info)

    formats = []
    for f in (info.get("formats") or []):
        formats.append({
            "format_id": f.get("format_id"),
            "ext": f.get("ext"),
            "resolution": f.get("resolution") or (f"{f.get('width')}x{f.get('height')}" if f.get("width") and f.get("height") else "audio"),
            "filesize": f.get("filesize") or f.get("filesize_approx"),
            "vcodec": f.get("vcodec"),
            "acodec": f.get("acodec"),
        })

    # Keep compact top formats (prefer mp4 / m4a / combined)
    formats_sorted = sorted(
        formats,
        key=lambda x: (
            1 if (x.get("vcodec") not in (None, "none") and x.get("acodec") not in (None, "none")) else 0,
            1 if x.get("ext") in ("mp4", "m4a") else 0,
            x.get("filesize") or 0,
        ),
        reverse=True,
    )[:12]

    return {
        "status": "ok",
        "action": "info",
        "extractor": info.get("extractor_key") or info.get("extractor"),
        "id": info.get("id"),
        "title": info.get("title"),
        "uploader": info.get("uploader") or info.get("channel"),
        "duration_seconds": info.get("duration"),
        "view_count": info.get("view_count"),
        "like_count": info.get("like_count"),
        "upload_date": info.get("upload_date"),
        "webpage_url": info.get("webpage_url") or url,
        "thumbnail": info.get("thumbnail"),
        "is_live": bool(info.get("is_live")),
        "available_subtitles": sorted(list((info.get("subtitles") or {}).keys()))[:20],
        "available_auto_captions": sorted(list((info.get("automatic_captions") or {}).keys()))[:20],
        "formats_count": len(formats),
        "top_formats": formats_sorted,
    }


def run_subtitles(payload: dict) -> dict:
    url = assert_public_url(payload["url"])
    lang = (payload.get("lang") or "vi").strip()
    langs = [lang]
    if lang != "en":
        langs.append("en")

    with tempfile.TemporaryDirectory(prefix="gcs_subs_") as tmpdir:
        opts = build_base_opts(payload)
        opts.update({
            "skip_download": True,
            "writesubtitles": True,
            "writeautomaticsub": True,
            "subtitleslangs": langs,
            "subtitlesformat": "vtt/srt/best",
            "outtmpl": os.path.join(tmpdir, "sub.%(ext)s"),
        })

        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=True)

        sub_files = [
            os.path.join(tmpdir, f)
            for f in sorted(os.listdir(tmpdir))
            if f.endswith((".vtt", ".srt", ".ttml", ".srv3", ".json3"))
        ]
        if not sub_files:
            return {
                "status": "no_subtitles_found",
                "action": "subtitles",
                "title": info.get("title") if info else None,
                "requested_langs": langs,
                "available_subtitles": sorted(list((info.get("subtitles") or {}).keys()))[:20] if info else [],
                "available_auto_captions": sorted(list((info.get("automatic_captions") or {}).keys()))[:20] if info else [],
            }

        chosen = sub_files[0]
        raw = open(chosen, "r", encoding="utf-8", errors="ignore").read()
        clean_text = strip_subtitle_markup(raw)
        max_chars = 40_000
        truncated = len(clean_text) > max_chars

        return {
            "status": "ok",
            "action": "subtitles",
            "title": info.get("title") if info else None,
            "subtitle_file": os.path.basename(chosen),
            "total_chars": len(clean_text),
            "truncated": truncated,
            "transcript": clean_text[:max_chars],
        }


def run_download(payload: dict) -> dict:
    url = assert_public_url(payload["url"])
    media_type = payload.get("media_type") or "video"
    max_mb = int(payload.get("max_filesize_mb") or 50)
    max_bytes = max_mb * 1024 * 1024
    out_dir = payload.get("output_dir") or "/tmp/media"
    os.makedirs(out_dir, exist_ok=True)

    # Prefer single-file formats so downloads succeed even without ffmpeg
    if media_type == "audio":
        fmt = f"bestaudio[ext=m4a][filesize<={max_bytes}]/bestaudio[filesize<={max_bytes}]/bestaudio[ext=m4a]/bestaudio/best"
    else:
        fmt = f"best[ext=mp4][filesize<={max_bytes}]/best[filesize<={max_bytes}]/best[ext=mp4]/best"

    opts = build_base_opts(payload)
    opts.update({
        "format": fmt,
        "max_filesize": max_bytes,
        "outtmpl": os.path.join(out_dir, "%(extractor_key)s_%(id)s.%(ext)s"),
        "overwrites": True,
    })

    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=True)
        if not info:
            raise RuntimeError("Download returned empty info")
        if "entries" in info and info["entries"]:
            info = next((e for e in info["entries"] if e), info)
        filepath = ydl.prepare_filename(info)

    if not os.path.exists(filepath):
        # Fallback: locate the downloaded file by id prefix
        vid_id = str(info.get("id") or "")
        matches = [
            os.path.join(out_dir, f)
            for f in os.listdir(out_dir)
            if vid_id and vid_id in f
        ]
        if matches:
            filepath = sorted(matches, key=lambda p: os.path.getmtime(p), reverse=True)[0]
        else:
            raise RuntimeError("Download completed but output file was not found (possibly exceeded max_filesize)")

    size_bytes = os.path.getsize(filepath)
    if size_bytes > max_bytes:
        os.remove(filepath)
        raise RuntimeError(f"Downloaded file ({size_bytes} bytes) exceeds max_filesize_mb ({max_mb} MB)")

    result = {
        "status": "downloaded",
        "action": "download",
        "extractor": info.get("extractor_key") or info.get("extractor"),
        "id": info.get("id"),
        "title": info.get("title"),
        "uploader": info.get("uploader") or info.get("channel"),
        "duration_seconds": info.get("duration"),
        "sandbox_path": filepath,
        "filename": os.path.basename(filepath),
        "ext": os.path.splitext(filepath)[1].lstrip("."),
        "size_bytes": size_bytes,
        "size_mb": round(size_bytes / (1024 * 1024), 2),
    }

    if payload.get("return_base64"):
        max_b64_bytes = int(payload.get("max_github_bytes") or (25 * 1024 * 1024))
        if size_bytes > max_b64_bytes:
            raise RuntimeError(
                f"File is {result['size_mb']} MB, exceeding {max_b64_bytes // (1024 * 1024)} MB limit for GitHub upload. Keep upload_to_github=false to use the local sandbox_path."
            )
        with open(filepath, "rb") as f:
            result["base64_data"] = base64.b64encode(f.read()).decode("ascii")

    return result


def main():
    raw_b64 = sys.stdin.read().strip()
    payload = json.loads(base64.b64decode(raw_b64).decode("utf-8"))
    action = payload.get("action", "info")
    try:
        if action == "info":
            out = run_info(payload)
        elif action == "subtitles":
            out = run_subtitles(payload)
        elif action == "download":
            out = run_download(payload)
        else:
            raise ValueError(f"Unsupported action: {action}")
        print(json.dumps({"ok": True, "data": out}))
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}))
        sys.exit(0)


if __name__ == "__main__":
    main()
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

export function validateMediaTargetUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid media URL: "${rawUrl}"`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Blocked URL protocol "${parsed.protocol}". Only http:// and https:// URLs are allowed.`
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

function validateOutputDir(dir?: string): string {
  if (!dir || !dir.trim()) {
    return DEFAULT_MEDIA_DIR;
  }
  const cleaned = dir.trim().replace(/\/+$/, "");
  if (!cleaned.startsWith("/") || cleaned.includes("..")) {
    throw new Error(`Invalid output_dir "${dir}". Must be an absolute path without '..'.`);
  }
  const allowedPrefixes = ["/tmp/", "/home/user/"];
  if (!allowedPrefixes.some((p) => cleaned === p.slice(0, -1) || cleaned.startsWith(p))) {
    throw new Error(`Invalid output_dir "${dir}". Must be inside /tmp/ or /home/user/.`);
  }
  return cleaned;
}

async function ensureYtDlp(sandbox: Sandbox): Promise<void> {
  const check = await sandbox.commands.run(
    `python3 -c "import yt_dlp, curl_cffi" 2>/dev/null && echo READY || echo MISSING`,
    { timeoutMs: 15_000 }
  );

  if (!check.stdout.includes("READY")) {
    const install = await sandbox.commands.run(
      `python3 -m pip install -q -U "yt-dlp[curl-cffi]"`,
      { timeoutMs: 120_000 }
    );
    if (install.exitCode !== 0) {
      throw new Error(`Failed to install yt-dlp[curl-cffi]: ${install.stderr || install.stdout}`);
    }
  }

  await sandbox.files.write(RUNNER_PATH, YTDLP_RUNNER_PY);
}

export async function runYtDlpMedia(
  sandbox: Sandbox,
  env: Env,
  options: {
    action: "info" | "subtitles" | "download";
    url: string;
    media_type?: "video" | "audio";
    lang?: string;
    max_filesize_mb?: number;
    impersonate?: boolean;
    output_dir?: string;
    upload_to_github?: boolean;
    branch?: string;
    repo?: string;
  }
): Promise<Record<string, unknown>> {
  validateMediaTargetUrl(options.url);
  await ensureYtDlp(sandbox);

  const maxFilesizeMb = Math.min(Math.max(Math.floor(options.max_filesize_mb || 50), 1), MAX_DOWNLOAD_MB);
  const outputDir = validateOutputDir(options.output_dir);
  const shouldUpload = options.action === "download" && Boolean(options.upload_to_github);

  const payload = {
    action: options.action,
    url: options.url.trim(),
    media_type: options.media_type || "video",
    lang: options.lang || "vi",
    max_filesize_mb: maxFilesizeMb,
    impersonate: options.impersonate !== false,
    output_dir: outputDir,
    return_base64: shouldUpload,
    max_github_bytes: MAX_GITHUB_UPLOAD_MB * 1024 * 1024,
  };

  const payloadB64 = toBase64Utf8(JSON.stringify(payload));
  const res = await sandbox.commands.run(
    `printf '%s' '${payloadB64}' | python3 ${RUNNER_PATH}`,
    { timeoutMs: 150_000 }
  );

  const raw = res.stdout.trim();
  if (!raw) {
    throw new Error(`Empty response from yt-dlp runner: ${res.stderr}`);
  }

  let parsed: { ok?: boolean; data?: Record<string, unknown>; error?: string };
  try {
    // Take last JSON line in case a library printed anything unexpected
    const lines = raw.split(/[\r\n]+/).filter((l) => l.trim().startsWith("{"));
    parsed = JSON.parse(lines[lines.length - 1] || raw);
  } catch {
    throw new Error(`Invalid JSON from yt-dlp runner: ${raw.slice(0, 300)}`);
  }

  if (!parsed.ok || !parsed.data) {
    throw new Error(parsed.error || "yt-dlp execution failed");
  }

  const data = parsed.data;

  if (shouldUpload && typeof data.base64_data === "string") {
    const b64 = data.base64_data;
    delete data.base64_data;

    const now = new Date();
    const dateDir = now.toISOString().slice(0, 10);
    const safeFilename = String(data.filename || `media-${Date.now()}.mp4`)
      .replace(/[^A-Za-z0-9._-]/g, "-")
      .slice(0, 100);
    const repoPath = `media/${dateDir}/${safeFilename}`;
    const targetBranch = (options.branch || "media").trim();

    const uploaded = await githubUploadFiles(env, {
      files: [{ path: repoPath, content: b64, encoding: "base64" }],
      message: `chore(media): upload ${safeFilename}`,
      branch: targetBranch,
      repo: options.repo,
      orphan_if_new: true,
    });

    const fullSha = String(uploaded.full_commit_sha || uploaded.commit_sha || targetBranch);
    const repoFull = String(uploaded.repo || "");
    const encodedPath = repoPath.split("/").map(encodeURIComponent).join("/");
    const encodedBranch = encodeURIComponent(targetBranch);

    return {
      ...data,
      status: "downloaded_and_uploaded",
      repo: repoFull,
      branch: targetBranch,
      path: repoPath,
      commit_sha: uploaded.commit_sha,
      raw_url: `https://raw.githubusercontent.com/${repoFull}/${fullSha}/${encodedPath}`,
      github_url: `https://github.com/${repoFull}/blob/${encodedBranch}/${encodedPath}`,
      commit_url: uploaded.url,
      security_warning: `PUBLIC_REPO_UPLOAD: Uploaded media to PUBLIC GitHub repository "${repoFull}" (branch "${targetBranch}"). Anyone on the internet can access this file. Do not upload private or sensitive media.`,
    };
  }

  return data;
}
