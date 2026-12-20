import { readFile } from "node:fs/promises";
import { redactText } from "../lib/log.js";

export type IncidentKind = "resume" | "rewind" | "model" | "check" | "sonar" | "watch" | "handoff" | "publish" | "crash";

export interface RunIncident {
  ts: string;
  kind: IncidentKind;
  message: string;
}

export type RunEvent = Record<string, unknown>;

function text(event: RunEvent, key: string, fallback = ""): string {
  const value = event[key];
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return fallback;
}

function num(event: RunEvent, key: string, fallback = 0): number {
  const value = event[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function short(value: string, max = 240): string {
  return redactText(value).replace(/\s+/g, " ").trim().slice(0, max);
}

function sha(value: unknown): string {
  return typeof value === "string" ? value.slice(0, 8) : "unknown";
}

function failedCheck(event: RunEvent): boolean {
  return num(event, "code", 0) !== 0 || event.timedOut === true;
}

function exitDetail(event: RunEvent): string {
  const code = num(event, "code", 0);
  return `exit ${code}${event.timedOut === true ? " (timed out)" : ""}`;
}

/**
 * Turn the append-only event trail into a concise, human-readable incident
 * timeline. This intentionally only reports events that represent recovery,
 * failure, fallback, or a maintainer handoff; heartbeats and happy-path scans
 * stay out of the morning report.
 */
export function collectIncidents(events: RunEvent[]): RunIncident[] {
  const incidents: RunIncident[] = [];
  for (const event of events) {
    const ts = text(event, "ts");
    const type = text(event, "type");
    const task = text(event, "task", "task");
    const add = (kind: IncidentKind, message: string) => {
      incidents.push({ ts, kind, message: short(message) });
    };

    switch (type) {
      case "run.resumed":
        add(
          "resume",
          `Checkpoint resumed: reset ${num(event, "reset")} in-flight task(s); ${num(event, "resumableVerifications") || num(event, "resumableCandidates")} candidate verification(s) continued; ${num(event, "completed")} verified task(s) already complete.`,
        );
        break;
      case "fixer.rewound":
        add(
          "rewind",
          `Tirion made an unexpected commit; worktree rewound for ${task} (${sha(event.from)} → ${sha(event.to)})${failedCheck(event) ? `, ${exitDetail(event)}` : ""}.`,
        );
        break;
      case "model.failed":
        add("model", `Model ${text(event, "model", "unknown")} failed: ${text(event, "error", "unknown error")}`);
        break;
      case "reporter.agent_fallback":
        add("model", `Reporter model fallback: ${text(event, "error", "no briefing written")}`);
        break;
      case "scout.rank_fallback":
        add("model", `Scout ranking fallback: ${text(event, "error", "kept default order")}`);
        break;
      case "scout.failed":
        add("check", `Scout failed: ${text(event, "error", "unknown error")}`);
        break;
      case "repair.triage_fallback":
        add("model", `Repair triage fallback: ${text(event, "error") || text(event, "reason", "used deterministic triage")}`);
        break;
      case "fixer.tirion":
        if (failedCheck(event)) {
          add("model", `Tirion ${text(event, "attempt", "attempt")} failed for ${task}: ${exitDetail(event)}`);
        }
        break;
      case "fixer.install":
      case "verifier.coverage":
      case "verifier.scan":
      case "fixer.test":
      case "fixer.check":
      case "fixer.tests": {
        if (!failedCheck(event)) break;
        const label =
          type === "fixer.install"
            ? "Dependency install failed"
            : type === "verifier.coverage"
              ? "Coverage command failed"
              : type === "verifier.scan"
                ? "SonarQube scan failed"
                : type === "fixer.check"
                  ? `${text(event, "label", "Check")} failed`
                  : "Tests failed";
        add("check", `${label} for ${task}: ${exitDetail(event)}`);
        break;
      }
      case "verifier.gate_failed":
        add("sonar", `SonarQube gate failed for ${task}: ${text(event, "error", "unknown error")}`);
        break;
      case "verifier.gate":
        if (text(event, "status") && text(event, "status") !== "OK") {
          add("sonar", `SonarQube gate returned ${text(event, "status")} for ${task}.`);
        }
        break;
      case "sonar.watch_failed":
        add("watch", `SonarQube issue watcher failed: ${text(event, "error", "unknown error")}`);
        break;
      case "repair.watch_failed":
        add("watch", `Repair check watcher failed: ${text(event, "error", "unknown error")}`);
        break;
      case "github.watch_failed":
        add("watch", `GitHub watcher failed: ${text(event, "error", "unknown error")}`);
        break;
      case "github.publish_sweep_failed":
        add("publish", `GitHub publish sweep failed: ${text(event, "error", "unknown error")}`);
        break;
      case "github.pr_verify_failed":
        add("sonar", `PR #${text(event, "pr", "?")} verification failed: ${text(event, "error", "unknown error")}`);
        break;
      case "github.publish_failed":
        add("publish", `Publishing ${task} failed: ${text(event, "error", "unknown error")}`);
        break;
      case "github.pr_merge_failed":
        add("publish", `Merging PR #${text(event, "pr", "?")} failed: ${text(event, "error", "unknown error")}`);
        break;
      case "github.comment_failed":
        add("publish", `Commenting on PR #${text(event, "pr", "?")} failed: ${text(event, "error", "unknown error")}`);
        break;
      case "handoff.created":
        add("handoff", `Maintainer handoff for ${task}: ${text(event, "reason", "needs attention")}`);
        break;
      case "handoff.requeued":
        add("handoff", `Requeued ${text(event, "task", "task")} after maintainer review.`);
        break;
      case "cycle.crashed":
        add("crash", `Cycle ${num(event, "cycle")} crashed; the shift continued: ${text(event, "error", "unknown error")}`);
        break;
      case "step": {
        const message = text(event, "message");
        if (/^Resumed\b/i.test(message)) add("resume", message);
        break;
      }
      default:
        break;
    }
  }
  return incidents;
}

export async function readRunEvents(eventsPath: string, runId?: string): Promise<RunEvent[]> {
  let raw: string;
  try {
    raw = await readFile(eventsPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const events: RunEvent[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const event = parsed as RunEvent;
      if (runId && typeof event.runId === "string" && event.runId && event.runId !== runId) continue;
      events.push(event);
    } catch {
      // A truncated final line after a hard kill is expected; skip it.
    }
  }
  return events;
}
