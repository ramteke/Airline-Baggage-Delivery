import { asSqlRow, db, parseJson, withTransaction } from "./database.js";
import type { ExecutionTraceSnapshot } from "./execution-trace.js";

function runFromRow(value: unknown): ExecutionTraceSnapshot {
  const row = asSqlRow(value);
  const runId = String(row.run_id);
  const rows = db.prepare("SELECT * FROM workflow_events WHERE run_id = ? ORDER BY sequence").all(runId) as unknown as Record<string, unknown>[];
  return {
    runId,
    event: String(row.event),
    startedAt: String(row.started_at),
    completedAt: String(row.completed_at),
    status: String(row.status) as ExecutionTraceSnapshot["status"],
    summary: String(row.summary),
    historyPersisted: true,
    stepCount: Number(row.step_count),
    steps: rows.map(item => ({
      number: Number(item.sequence),
      timestamp: String(item.occurred_at),
      stage: String(item.stage),
      type: String(item.event_type),
      category: String(item.component_type),
      status: String(item.status).toLowerCase() === "failed" ? "failed" : "completed",
      recordedBy: String(item.recorded_by),
      handler: String(item.actor),
      action: String(item.summary),
      ...(item.input_json === null ? {} : { input: parseJson(item.input_json) }),
      ...(item.output_json === null ? {} : { output: parseJson(item.output_json) }),
      ...(item.recipient === null ? {} : { forwardedTo: String(item.recipient) }),
      ...(item.forwarded_input_json === null ? {} : { forwardedInput: parseJson(item.forwarded_input_json) })
    }))
  };
}

export class WorkflowHistoryStore {
  checkpoint(run: ExecutionTraceSnapshot): void {
    withTransaction(() => {
      db.prepare(`INSERT INTO workflow_runs(run_id, event, started_at, completed_at, status, summary, step_count)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id) DO UPDATE SET completed_at=excluded.completed_at,
          status=excluded.status, summary=excluded.summary, step_count=excluded.step_count`)
        .run(run.runId, run.event, run.startedAt, run.completedAt, run.status, run.summary, run.stepCount);
      const step = run.steps.at(-1);
      if (!step) return;
      db.prepare(`INSERT OR REPLACE INTO workflow_events(
        run_id, sequence, occurred_at, stage, event_type, status, component_type, actor, recipient,
        recorded_by, summary, input_json, output_json, forwarded_input_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(run.runId, step.number, step.timestamp, step.stage, step.type, step.status.toUpperCase(),
          step.category, step.handler, step.forwardedTo ?? null, step.recordedBy, step.action,
          step.input === undefined ? null : JSON.stringify(step.input),
          step.output === undefined ? null : JSON.stringify(step.output),
          step.forwardedInput === undefined ? null : JSON.stringify(step.forwardedInput));
    });
  }

  async save(run: ExecutionTraceSnapshot): Promise<void> {
    withTransaction(() => {
      db.prepare(`INSERT INTO workflow_runs(run_id, event, started_at, completed_at, status, summary, step_count)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id) DO UPDATE SET event=excluded.event, started_at=excluded.started_at,
          completed_at=excluded.completed_at, status=excluded.status, summary=excluded.summary, step_count=excluded.step_count`)
        .run(run.runId, run.event, run.startedAt, run.completedAt, run.status, run.summary, run.stepCount);
      db.prepare("DELETE FROM workflow_events WHERE run_id = ?").run(run.runId);
      const insert = db.prepare(`INSERT INTO workflow_events(
        run_id, sequence, occurred_at, stage, event_type, status, component_type, actor, recipient,
        recorded_by, summary, input_json, output_json, forwarded_input_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const step of run.steps) {
        insert.run(run.runId, step.number, step.timestamp, step.stage, step.type, step.status.toUpperCase(),
          step.category, step.handler, step.forwardedTo ?? null, step.recordedBy, step.action,
          step.input === undefined ? null : JSON.stringify(step.input),
          step.output === undefined ? null : JSON.stringify(step.output),
          step.forwardedInput === undefined ? null : JSON.stringify(step.forwardedInput));
      }
    });
  }

  async list(limit = 20): Promise<ExecutionTraceSnapshot[]> {
    const rows = db.prepare("SELECT * FROM workflow_runs ORDER BY started_at DESC LIMIT ?")
      .all(Math.max(1, Math.min(Math.trunc(limit), 50))) as unknown as Record<string, unknown>[];
    return rows.map(runFromRow);
  }

  async get(runId: string): Promise<ExecutionTraceSnapshot | undefined> {
    const row = db.prepare("SELECT * FROM workflow_runs WHERE run_id = ?").get(runId);
    return row ? runFromRow(row) : undefined;
  }

  async clear(): Promise<void> {
    withTransaction(() => { db.prepare("DELETE FROM workflow_runs").run(); });
  }
}
