import { Sandbox } from "@e2b/code-interpreter";

export class E2BSandboxManager {
  private static activeSandbox: Sandbox | null = null;

  static async getOrCreate(apiKey: string): Promise<Sandbox> {
    if (!apiKey) {
      throw new Error(
        "Missing E2B_API_KEY in Cloudflare Worker runtime. Please add E2B_API_KEY as an Encrypted Secret in Cloudflare Dashboard -> Settings -> Variables and Secrets."
      );
    }

    if (this.activeSandbox) {
      try {
        const alive = await this.activeSandbox.isRunning();
        if (alive) {
          return this.activeSandbox;
        }
      } catch {
        // Cached sandbox expired or closed; recreate below
      }
      this.activeSandbox = null;
    }

    this.activeSandbox = await Sandbox.create({
      apiKey,
      timeoutMs: 10 * 60 * 1000,
    });

    return this.activeSandbox;
  }

  static async reset(apiKey: string): Promise<void> {
    if (this.activeSandbox) {
      try {
        await this.activeSandbox.kill();
      } catch {
        // Ignore if already closed
      }
      this.activeSandbox = null;
    }
    await this.getOrCreate(apiKey);
  }
}
