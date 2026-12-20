import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  defineWorkflow,
  toolStep,
  type JsonObject,
  type ToolDefinition,
} from "@future-agi/omega-core";
import { collectIncidents, readRunEvents, type RunEvent, type RunIncident } from "./incidents.js";

export interface IncidentWorkflowResult {
  incidents: RunIncident[];
  workflowId: string;
  workflowRunId: string;
  traceId: string;
  supersteps: number;
}

const readEventsTool: ToolDefinition = {
  name: "nightcoke_read_events",
  description: "Read NightCoke's append-only JSONL event log for one run.",
  inputSchema: {
    type: "object",
    properties: {
      eventsPath: { type: "string" },
      runId: { type: "string" },
    },
    required: ["eventsPath"],
    additionalProperties: false,
  },
  annotations: { readOnly: true, idempotent: true, risk: "low" },
  execute: async (input) => {
    const eventsPath = typeof input.eventsPath === "string" ? input.eventsPath : "";
    const runId = typeof input.runId === "string" ? input.runId : undefined;
    const events = await readRunEvents(eventsPath, runId);
    return { events: events as unknown as JsonObject[] };
  },
};

const collectIncidentsTool: ToolDefinition = {
  name: "nightcoke_collect_incidents",
  description: "Turn NightCoke run events into a sanitized incident and recovery timeline.",
  inputSchema: {
    type: "object",
    properties: {
      events: { type: "array" },
    },
    required: ["events"],
    additionalProperties: false,
  },
  annotations: { readOnly: true, idempotent: true, risk: "low" },
  execute: async (input) => {
    const events = Array.isArray(input.events) ? (input.events as unknown as RunEvent[]) : [];
    return { incidents: collectIncidents(events) as unknown as JsonObject[] };
  },
};

const incidentsWorkflow = defineWorkflow({
  id: "nightcoke-morning-incidents",
  name: "NightCoke morning incident timeline",
  description:
    "Omega workflow that reads the durable event log and derives the honest incidents and recovery section for the morning report.",
  steps: [
    toolStep("read-events", readEventsTool),
    toolStep("collect-incidents", collectIncidentsTool, { inputFrom: "nodes.read-events.content" }),
  ],
});

/**
 * Execute NightCoke's incident extraction as an Omega workflow with registered
 * tools and a durable graph runner. Each tool step is validated by Omega's
 * ToolRegistry and the runner emits traceable workflow lifecycle events.
 */
export async function extractIncidentsWithOmega(eventsPath: string, runId?: string): Promise<IncidentWorkflowResult> {
  const registry = new ToolRegistry({ validateInput: true });
  for (const tool of incidentsWorkflow.tools) registry.register(tool);
  const runtime = new OmegaRuntime({ tools: registry });
  const runner = new AgentWorkflowRunner({ runtime, journal: false });
  const result = await runner.run(incidentsWorkflow.workflow, {
    input: { eventsPath, ...(runId ? { runId } : {}) },
    ...(runId ? { sessionId: `morning-report-${runId}`, metadata: { runId } } : {}),
  });
  if (result.status !== "succeeded") {
    const reason =
      result.statusReason ??
      (result.output && typeof result.output === "object" && !Array.isArray(result.output)
        ? String((result.output as JsonObject).error ?? "")
        : "");
    throw new Error(
      `Incident workflow ended with status ${result.status}${reason ? `: ${reason}` : ""}`,
    );
  }
  const output = result.output as JsonObject;
  const incidents = Array.isArray(output.incidents) ? (output.incidents as unknown as RunIncident[]) : [];
  return {
    incidents,
    workflowId: result.workflowId,
    workflowRunId: result.id,
    traceId: result.traceId,
    supersteps: result.supersteps,
  };
}
