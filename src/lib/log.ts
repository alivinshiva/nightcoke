import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { ensureDir } from "./fsx.js";
import { nowIso } from "./time.js";

const SECRET_KEY = /(^key$|api[_-]?key|access[_-]?key|private[_-]?key|token|secret|authorization|password)/i;
const SECRET_ENV = /(TOKEN|KEY|SECRET|PASSWORD)$/i;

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

/** Redact secret-like values from free-form command output before persisting it. */
export function redactText(text: string, extraSecrets: string[] = []): string {
  let output = text;
  for (const [key, value] of Object.entries(process.env)) {
    if (value && value.length >= 8 && SECRET_ENV.test(key)) {
      output = output.split(value).join("[redacted]");
    }
  }
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 4) output = output.split(secret).join("[redacted]");
  }
  return output
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[redacted]")
    .replace(
      /((?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*)[^\s,;]+/gi,
      "$1[redacted]",
    )
    .replace(/\b(ghp_[A-Za-z0-9]{12,}|sk-[A-Za-z0-9_-]{12,})\b/g, "[redacted]");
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
      ...(redact(data) as Record<string, unknown>),
      type,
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
