import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { ensureDir } from "./fsx.js";
import { nowIso } from "./time.js";

const SECRET_KEY = /(key|token|secret|authorization|password)/i;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[depth-limit]";
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        SECRET_KEY.test(key) ? "[redacted]" : redact(item, depth + 1),
      ]),
    );
  }
  return value;
}

export class RunLogger {
  private readonly eventsPath: string;
  private readonly sessionPath: string;

  constructor(
    private readonly runsDir: string,
    readonly runId: string,
  ) {
    this.eventsPath = join(runsDir, "events.jsonl");
    this.sessionPath = join(runsDir, "session.log");
  }

  async event(type: string, data: Record<string, unknown> = {}): Promise<void> {
    await ensureDir(this.runsDir);
    const line = JSON.stringify({
      ts: nowIso(),
      runId: this.runId,
      type,
      ...(redact(data) as Record<string, unknown>),
    });
    await appendFile(this.eventsPath, `${line}\n`, "utf8");
  }

  async line(message: string): Promise<void> {
    await ensureDir(this.runsDir);
    await appendFile(this.sessionPath, `[${nowIso()}] ${message}\n`, "utf8");
  }

  async step(message: string, data: Record<string, unknown> = {}): Promise<void> {
    await this.line(message);
    await this.event("step", { message, ...data });
  }
}
