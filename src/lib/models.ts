import { runAgent } from "@future-agi/omega-core";
import type { RunLogger } from "./log.js";

export interface AgentSpec {
  name: string;
  instructions: string;
  tools?: unknown[];
}

export interface ModelRunResult {
  content: string;
  model: string;
  usage?: unknown;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Run one Omega agent with a model fallback chain. The first model that answers
 * wins; every failed attempt is logged so a night shift leaves a readable trail.
 */
export async function runAgentWithFallback(
  spec: AgentSpec,
  input: string,
  models: string[],
  logger?: Pick<RunLogger, "event">,
): Promise<ModelRunResult> {
  const attempts: string[] = [];
  for (const model of models) {
    try {
      const result = await runAgent(
        { ...spec, model, providerDefaults: false } as Parameters<typeof runAgent>[0],
        input,
      );
      return { content: String(result.content ?? ""), model, usage: result.usage };
    } catch (error) {
      attempts.push(`${model}: ${errorMessage(error)}`);
      await logger?.event("model.failed", { model, error: errorMessage(error) });
    }
  }
  throw new Error(`all models failed:\n${attempts.join("\n")}`);
}
