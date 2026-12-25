export type TraceStep = {
  number: number;
  timestamp: string;
  stage: string;
  type: string;
  category: string;
  status: "completed" | "failed";
  recordedBy: string;
  handler: string;
  action: string;
  input?: unknown;
  output?: unknown;
  forwardedTo?: string;
  forwardedInput?: unknown;
};

export type WorkflowRunStatus = "IN_PROGRESS" | "COMPLETED" | "FAILED";
export type ExecutionTraceSnapshot = {
  runId: string;
  event: string;
  startedAt: string;
  completedAt: string;
  status: WorkflowRunStatus;
  summary: string;
  historyPersisted: boolean;
  stepCount: number;
  steps: TraceStep[];
};

function redact(value: unknown, key = ""): unknown {
  if (/access.?token|refresh.?token|id.?token|authorization|password|secret|verifier|confirmation.?token/i.test(key)) return "[redacted]";
  if (typeof value === "string") return value
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[redacted token]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted email]");
  if (Array.isArray(value)) return value.map(item => redact(item, key));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([childKey, childValue]) => [childKey, redact(childValue, childKey)]));
  return value;
}

function categoryFor(handler: string): string {
  if (/UI|HTTP API|Traveler UI|Browser/i.test(handler)) return "UI";
  if (/Policy & RAG Agent|Weighted Lexical Policy RAG/i.test(handler)) return "RAG";
  if (/ChatGPT Model|Ollama Model/i.test(handler)) return "Model";
  if (/MCP Client|MCP Server/i.test(handler)) return "Tool";
  if (/OpenAI Agents SDK Runner/i.test(handler)) return "Agent runtime";
  if (/Provider|Responses API Adapter|Models API|OpenAI-compatible API/i.test(handler)) return "Model connection";
  if (/Agent/i.test(handler)) return "Agent";
  return "Workflow";
}

function stageFor(category: string): string {
  return category === "Agent runtime" ? "AGENT" : category.toUpperCase().replace(/\s+/g, "_");
}

function typeFor(action: string): string {
  return action.normalize("NFKD").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "");
}

export class ExecutionTrace {
  private steps: TraceStep[] = [];
  readonly runId = randomUUID();
  readonly startedAt = new Date().toISOString();
  private completedAt = this.startedAt;
  private status: WorkflowRunStatus = "IN_PROGRESS";
  private summary = "Workflow is processing.";
  constructor(
    private readonly event: string,
    private readonly onCheckpoint?: (snapshot: ExecutionTraceSnapshot) => void
  ) {}

  add(step: Omit<TraceStep, "number" | "timestamp" | "stage" | "type" | "category" | "status" | "recordedBy"> & Partial<Pick<TraceStep, "category" | "status">>): void {
    const category = step.category ?? categoryFor(step.handler);
    this.steps.push({
      number: this.steps.length + 1,
      timestamp: new Date().toISOString(),
      stage: stageFor(category),
      type: typeFor(step.action),
      category,
      status: step.status ?? (/\b(fail|failed|failure|error)\b/i.test(step.action) ? "failed" : "completed"),
      recordedBy: "GateCarry execution trace",
      ...redact(step) as Omit<TraceStep, "number" | "timestamp" | "stage" | "type" | "category" | "status" | "recordedBy">
    });
    this.onCheckpoint?.(this.snapshot());
  }

  finish(status: Exclude<WorkflowRunStatus, "IN_PROGRESS">, summary: string, historyPersisted = false): ExecutionTraceSnapshot {
    this.status = status;
    this.summary = summary;
    this.completedAt = new Date().toISOString();
    return this.snapshot(historyPersisted);
  }

  snapshot(historyPersisted = false): ExecutionTraceSnapshot {
    return { runId: this.runId, event: this.event, startedAt: this.startedAt, completedAt: this.completedAt,
      status: this.status, summary: this.summary, historyPersisted, stepCount: this.steps.length, steps: this.steps };
  }
}
import { randomUUID } from "node:crypto";

