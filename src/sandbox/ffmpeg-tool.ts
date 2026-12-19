import { Sandbox } from "@e2b/code-interpreter";
import { Env } from "../mcp/types";
import { githubUploadFiles } from "./github-client";

const FFMPEG_RUNNER_PATH = "/tmp/_gcs_ffmpeg_runner.py";
const DEFAULT_MEDIA_DIR = "/tmp/media";
const MAX_OUTPUT_BYTES = 100 * 1024 * 1024;
const MAX_GITHUB_UPLOAD_BYTES = 25 * 1024 * 1024;
const TIME_PATTERN = /^(?:\d+(?:\.\d+)?|\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)$/;

const FFMPEG_RUNNER_PY = `import base64
import json
import os
import re
import subprocess
import sys

import imageio_ffmpeg

ALLOWED_PREFIXES = ("/tmp/", "/home/user/")
ALLOWED_FORMATS = {"mp4", "mp3", "m4a", "wav", "webm", "gif"}
TIME_RE = re.compile(r"^(?:\\d+(?:\\.\\d+)?|\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\.\\d+)?)$")


def assert_safe_path(p: str, must_exist: bool = False) -> str:
    if not p or "\\x00" in p:
        raise ValueError("Invalid empty or null-byte path")
    real = os.path.realpath(p)
    if not any(real == pref.rstrip("/") or real.startswith(pref) for pref in ALLOWED_PREFIXES):
        raise ValueError(f"Path outside allowed sandbox directories (/tmp/, /home/user/): {p}")
    if must_exist and not os.path.isfile(real):
        raise ValueError(f"Input file not found: {p}")
    return real


def assert_safe_time(val: str, field: str) -> str:
    s = str(val).strip()
    if not TIME_RE.match(s):
        raise ValueError(f"Invalid {field} format: '{val}'. Use seconds (e.g., '12.5') or HH:MM:SS.")
    return s


def run_ffmpeg(args: list, timeout_sec: int = 120) -> str:
    exe = imageio_ffmpeg.get_ffmpeg_exe()
    proc = subprocess.run(
        [exe, "-hide_banner", "-loglevel", "error", "-y", *args],
        capture_output=True,
        text=True,
        timeout=timeout_sec,
        shell=False,
    )
    if proc.returncode != 0:
        raise RuntimeError((proc.stderr or proc.stdout or f"ffmpeg exited with code {proc.returncode}").strip()[:1200])
    return proc.stderr.strip()


def probe_file(input_path: str) -> dict:
    exe = imageio_ffmpeg.get_ffmpeg_exe()
    proc = subprocess.run(
        [exe, "-hide_banner", "-i", input_path],
        capture_output=True,
        text=True,
        timeout=20,
        shell=False,
    )
    info_text = proc.stderr or proc.stdout or ""
    dur_m = re.search(r"Duration:\\s*(\\d{2}:\\d{2}:\\d{2}\\.\\d+)", info_text)
    br_m = re.search(r"bitrate:\\s*(\\d+\\s*kb/s)", info_text)
    vid_m = re.search(r"Stream #\\d+:\\d+.*Video:\\s*([^\\n]+)", info_text)
    aud_m = re.search(r"Stream #\\d+:\\d+.*Audio:\\s*([^\\n]+)", info_text)
    size_bytes = os.path.getsize(input_path)
    return {
        "status": "ok",
        "action": "probe",
        "input_path": input_path,
        "size_bytes": size_bytes,
        "size_mb": round(size_bytes / (1024 * 1024), 2),
        "duration": dur_m.group(1) if dur_m else None,
        "bitrate": br_m.group(1) if br_m else None,
        "video_stream": vid_m.group(1).strip() if vid_m else None,
        "audio_stream": aud_m.group(1).strip() if aud_m else None,
    }


def main():
    raw_b64 = sys.stdin.read().strip()
    payload = json.loads(base64.b64decode(raw_b64).decode("utf-8"))
    action = payload.get("action")

    try:
        input_path = assert_safe_path(payload["input_path"], must_exist=True)

        if action == "probe":
            print(json.dumps({"ok": True, "data": probe_file(input_path)}))
            return

        out_format = (payload.get("output_format") or "").strip().lower()
        if action == "extract_audio" and not out_format:
            out_format = "mp3"
        elif action == "merge_av" and not out_format:
            out_format = "mp4"
        elif not out_format:
            out_format = os.path.splitext(input_path)[1].lstrip(".").lower() or "mp4"

        if out_format not in ALLOWED_FORMATS:
            raise ValueError(f"Unsupported output_format '{out_format}'. Allowed: {sorted(ALLOWED_FORMATS)}")

        if payload.get("output_path"):
            output_path = assert_safe_path(payload["output_path"], must_exist=False)
            os.makedirs(os.path.dirname(output_path), exist_ok=True)
        else:
            os.makedirs("/tmp/media", exist_ok=True)
            stem = re.sub(r"[^A-Za-z0-9._-]", "-", os.path.splitext(os.path.basename(input_path))[0])[:60]
            output_path = os.path.join("/tmp/media", f"{stem}_{action}.{out_format}")

        if output_path == input_path:
            raise ValueError("output_path must differ from input_path")

        args = []
        if action == "convert":
            args = ["-i", input_path]
            if out_format == "mp3":
                args += ["-vn", "-c:a", "libmp3lame", "-q:a", "2"]
            elif out_format == "m4a":
                args += ["-vn", "-c:a", "aac", "-b:a", "192k"]
            elif out_format == "wav":
                args += ["-vn", "-c:a", "pcm_s16le"]
            elif out_format == "gif":
                args += ["-vf", "fps=12,scale=480:-1:flags=lanczos"]
            elif out_format == "mp4":
                args += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-c:a", "aac", "-movflags", "+faststart"]
            args.append(output_path)

        elif action == "extract_audio":
            args = ["-i", input_path, "-vn"]
            if out_format == "mp3":
                args += ["-c:a", "libmp3lame", "-q:a", "2"]
            elif out_format == "m4a":
                args += ["-c:a", "aac", "-b:a", "192k"]
            elif out_format == "wav":
                args += ["-c:a", "pcm_s16le"]
            else:
                raise ValueError("extract_audio supports output_format: mp3, m4a, or wav")
            args.append(output_path)

        elif action == "trim":
            start = assert_safe_time(payload.get("start_time", "0"), "start_time")
            args = ["-ss", start, "-i", input_path]
            if payload.get("duration") is not None:
                args += ["-t", assert_safe_time(payload["duration"], "duration")]
            elif payload.get("end_time") is not None:
                args += ["-to", assert_safe_time(payload["end_time"], "end_time")]
            else:
                raise ValueError("trim requires either 'duration' or 'end_time'")
            if out_format == "mp4":
                args += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-c:a", "aac", "-movflags", "+faststart"]
            elif out_format == "mp3":
                args += ["-vn", "-c:a", "libmp3lame", "-q:a", "2"]
            args.append(output_path)

        elif action == "merge_av":
            audio_path = assert_safe_path(payload.get("audio_path", ""), must_exist=True)
            args = [
                "-i", input_path,
                "-i", audio_path,
                "-c:v", "copy",
                "-c:a", "aac",
                "-shortest",
                "-movflags", "+faststart",
                output_path,
            ]
        else:
            raise ValueError(f"Unsupported action: {action}")

        run_ffmpeg(args, timeout_sec=120)

        if not os.path.isfile(output_path):
            raise RuntimeError("ffmpeg completed but output file was not created")

        size_bytes = os.path.getsize(output_path)
        max_bytes = int(payload.get("max_output_bytes") or (100 * 1024 * 1024))
        if size_bytes > max_bytes:
            os.remove(output_path)
            raise RuntimeError(f"Output file ({size_bytes} bytes) exceeds 100 MB cap")

        result = {
            "status": "ok",
            "action": action,
            "input_path": input_path,
            "output_path": output_path,
            "filename": os.path.basename(output_path),
            "format": out_format,
            "size_bytes": size_bytes,
            "size_mb": round(size_bytes / (1024 * 1024), 2),
        }

        if payload.get("return_base64"):
            max_gh = int(payload.get("max_github_bytes") or (25 * 1024 * 1024))
            if size_bytes > max_gh:
                raise RuntimeError(
                    f"Output file is {result['size_mb']} MB, exceeding 25 MB limit for GitHub upload. Keep upload_to_github=false to use local output_path."
                )
            with open(output_path, "rb") as f:
                result["base64_data"] = base64.b64encode(f.read()).decode("ascii")

        print(json.dumps({"ok": True, "data": result}))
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

function validateSandboxPath(p: string, fieldName: string): string {
  const cleaned = p.trim();
  if (!cleaned || !cleaned.startsWith("/") || cleaned.includes("..") || /[\x00-\x1f\x7f]/.test(cleaned)) {
    throw new Error(`Invalid ${fieldName} "${p}". Must be an absolute path inside /tmp/ or /home/user/.`);
  }
  if (!cleaned.startsWith("/tmp/") && !cleaned.startsWith("/home/user/")) {
    throw new Error(`Blocked ${fieldName} "${p}". Only paths inside /tmp/ or /home/user/ are permitted.`);
  }
  return cleaned;
}

async function ensureFfmpeg(sandbox: Sandbox): Promise<void> {
  const check = await sandbox.commands.run(
    `python3 -c "import imageio_ffmpeg; imageio_ffmpeg.get_ffmpeg_exe()" 2>/dev/null && echo READY || echo MISSING`,
    { timeoutMs: 15_000 }
  );

  if (!check.stdout.includes("READY")) {
    const install = await sandbox.commands.run(
      `python3 -m pip install -q imageio-ffmpeg`,
      { timeoutMs: 90_000 }
    );
    if (install.exitCode !== 0) {
      throw new Error(`Failed to install imageio-ffmpeg: ${install.stderr || install.stdout}`);
    }
  }

  await sandbox.files.write(FFMPEG_RUNNER_PATH, FFMPEG_RUNNER_PY);
}

export async function runFfmpegMedia(
  sandbox: Sandbox,
  env: Env,
  options: {
    action: "probe" | "convert" | "extract_audio" | "trim" | "merge_av";
    input_path: string;
    audio_path?: string;
    output_path?: string;
    output_format?: "mp4" | "mp3" | "m4a" | "wav" | "webm" | "gif";
    start_time?: string;
    duration?: string;
    end_time?: string;
    upload_to_github?: boolean;
    branch?: string;
    repo?: string;
  }
): Promise<Record<string, unknown>> {
  const inputPath = validateSandboxPath(options.input_path, "input_path");
  const audioPath = options.audio_path ? validateSandboxPath(options.audio_path, "audio_path") : undefined;
  const outputPath = options.output_path ? validateSandboxPath(options.output_path, "output_path") : undefined;

  if (options.start_time && !TIME_PATTERN.test(options.start_time.trim())) {
    throw new Error(`Invalid start_time "${options.start_time}".`);
  }
  if (options.duration && !TIME_PATTERN.test(options.duration.trim())) {
    throw new Error(`Invalid duration "${options.duration}".`);
  }
  if (options.end_time && !TIME_PATTERN.test(options.end_time.trim())) {
    throw new Error(`Invalid end_time "${options.end_time}".`);
  }

  await ensureFfmpeg(sandbox);

  const shouldUpload = options.action !== "probe" && Boolean(options.upload_to_github);

  const payload = {
    action: options.action,
    input_path: inputPath,
    audio_path: audioPath,
    output_path: outputPath,
    output_format: options.output_format,
    start_time: options.start_time,
    duration: options.duration,
    end_time: options.end_time,
    max_output_bytes: MAX_OUTPUT_BYTES,
    return_base64: shouldUpload,
    max_github_bytes: MAX_GITHUB_UPLOAD_BYTES,
  };

  const payloadB64 = toBase64Utf8(JSON.stringify(payload));
  const res = await sandbox.commands.run(
    `printf '%s' '${payloadB64}' | python3 ${FFMPEG_RUNNER_PATH}`,
    { timeoutMs: 150_000 }
  );

  const raw = res.stdout.trim();
  if (!raw) {
    throw new Error(`Empty response from ffmpeg runner: ${res.stderr}`);
  }

  let parsed: { ok?: boolean; data?: Record<string, unknown>; error?: string };
  try {
    const lines = raw.split("\n").filter((l) => l.trim().startsWith("{"));
    parsed = JSON.parse(lines[lines.length - 1] || raw);
  } catch {
    throw new Error(`Invalid JSON from ffmpeg runner: ${raw.slice(0, 300)}`);
  }

  if (!parsed.ok || !parsed.data) {
    throw new Error(parsed.error || "ffmpeg processing failed");
  }

  const data = parsed.data;

  if (shouldUpload && typeof data.base64_data === "string") {
    const b64 = data.base64_data;
    delete data.base64_data;

    const dateDir = new Date().toISOString().slice(0, 10);
    const safeFilename = String(data.filename || `output-${Date.now()}.${options.output_format || "mp4"}`)
      .replace(/[^A-Za-z0-9._-]/g, "-")
      .slice(0, 100);
    const repoPath = `media/${dateDir}/${safeFilename}`;
    const targetBranch = (options.branch || "media").trim();

    const uploaded = await githubUploadFiles(env, {
      files: [{ path: repoPath, content: b64, encoding: "base64" }],
      message: `chore(media): upload processed ${safeFilename}`,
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
      status: "processed_and_uploaded",
      repo: repoFull,
      branch: targetBranch,
      path: repoPath,
      commit_sha: uploaded.commit_sha,
      raw_url: `https://raw.githubusercontent.com/${repoFull}/${fullSha}/${encodedPath}`,
      github_url: `https://github.com/${repoFull}/blob/${encodedBranch}/${encodedPath}`,
      commit_url: uploaded.url,
      security_warning: `PUBLIC_REPO_UPLOAD: Uploaded processed media to PUBLIC GitHub repository "${repoFull}" (branch "${targetBranch}"). Anyone on the internet can access this file. Do not upload private or sensitive media.`,
    };
  }

  return data;
}
