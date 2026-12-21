import { Sandbox } from "@e2b/code-interpreter";

const SANDBOX_TIMEOUT_MS = 10 * 60 * 1000;
const SANDBOX_METADATA = { app: "gemini-cloud-sandbox" };

export class E2BSandboxManager {
  private static activeSandbox: Sandbox | null = null;

  static async getOrCreate(apiKey: string): Promise<Sandbox> {
    if (!apiKey) {
      throw new Error(
        "Missing E2B_API_KEY in Cloudflare Worker runtime. Please add E2B_API_KEY as an Encrypted Secret in Cloudflare Dashboard -> Settings -> Variables and Secrets."
      );
    }

    // 1. Fast path: reuse in-memory instance if this Worker isolate already holds it
    if (this.activeSandbox) {
      try {
        const alive = await this.activeSandbox.isRunning();
        if (alive) {
          await this.activeSandbox.setTimeout(SANDBOX_TIMEOUT_MS).catch(() => {});
          return this.activeSandbox;
        }
      } catch {
        // Cached sandbox expired or closed; fall through to reconnect/recreate
      }
      this.activeSandbox = null;
    }

    // 2. Cross-isolate path: find an existing running sandbox with our metadata tag
    try {
      const listed = await Sandbox.list({
        apiKey,
        query: {
          metadata: SANDBOX_METADATA,
        },
      });
      const running = listed.filter((item) => item.state === "running");
      if (running.length > 0) {
        const existing = await Sandbox.connect(running[0].sandboxId, { apiKey });
        await existing.setTimeout(SANDBOX_TIMEOUT_MS).catch(() => {});
        this.activeSandbox = existing;
        return existing;
      }
    } catch {
      // If listing/reconnecting fails, fall back to creating a fresh sandbox
    }

    // 3. Cold start: create a new tagged sandbox
    this.activeSandbox = await Sandbox.create({
      apiKey,
      timeoutMs: SANDBOX_TIMEOUT_MS,
      metadata: SANDBOX_METADATA,
    });

    return this.activeSandbox;
  }

  static async connectById(apiKey: string, sandboxId: string): Promise<Sandbox> {
    if (!apiKey) {
      throw new Error(
        "Missing E2B_API_KEY in Cloudflare Worker runtime. Please add E2B_API_KEY as an Encrypted Secret in Cloudflare Dashboard -> Settings -> Variables and Secrets."
      );
    }

    const cleanId = sandboxId.trim();
    if (!/^[a-zA-Z0-9_-]{6,64}$/.test(cleanId)) {
      throw new Error(`Invalid E2B sandboxId in session_id: "${sandboxId}"`);
    }

    if (this.activeSandbox && this.activeSandbox.sandboxId === cleanId) {
      try {
        const alive = await this.activeSandbox.isRunning();
        if (alive) {
          await this.activeSandbox.setTimeout(SANDBOX_TIMEOUT_MS).catch(() => {});
          return this.activeSandbox;
        }
      } catch {
        this.activeSandbox = null;
      }
    }

    const connected = await Sandbox.connect(cleanId, { apiKey });
    await connected.setTimeout(SANDBOX_TIMEOUT_MS).catch(() => {});
    this.activeSandbox = connected;
    return connected;
  }

  static async reset(apiKey: string): Promise<void> {
    if (!apiKey) {
      throw new Error(
        "Missing E2B_API_KEY in Cloudflare Worker runtime. Please add E2B_API_KEY as an Encrypted Secret in Cloudflare Dashboard -> Settings -> Variables and Secrets."
      );
    }

    if (this.activeSandbox) {
      try {
        await this.activeSandbox.kill();
      } catch {
        // Ignore if already closed
      }
      this.activeSandbox = null;
    }

    // Kill any tagged running sandboxes across all Worker isolates
    try {
      const listed = await Sandbox.list({
        apiKey,
        query: {
          metadata: SANDBOX_METADATA,
        },
      });
      await Promise.all(
        listed.map((item) => Sandbox.kill(item.sandboxId, { apiKey }).catch(() => {}))
      );
    } catch {
      // Ignore list/kill errors during reset
    }

    await this.getOrCreate(apiKey);
  }
}
