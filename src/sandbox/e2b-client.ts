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
      const paginator = Sandbox.list({
        apiKey,
        query: {
          state: ["running"],
          metadata: SANDBOX_METADATA,
        },
      });
      const running = await paginator.nextItems();
      if (running.length > 0) {
        const existing = await Sandbox.connect(running[0].sandboxId, {
          apiKey,
          timeoutMs: SANDBOX_TIMEOUT_MS,
        });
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
      const paginator = Sandbox.list({
        apiKey,
        query: {
          state: ["running"],
          metadata: SANDBOX_METADATA,
        },
      });
      const running = await paginator.nextItems();
      await Promise.all(
        running.map((item) => Sandbox.kill(item.sandboxId, { apiKey }).catch(() => {}))
      );
    } catch {
      // Ignore list/kill errors during reset
    }

    await this.getOrCreate(apiKey);
  }
}
