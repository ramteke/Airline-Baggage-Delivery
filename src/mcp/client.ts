import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { resolve } from "node:path";
import type { ExecutionTrace } from "../domain/execution-trace.js";
import { McpToolContractError, toolResultSchema, type ToolResult } from "./contracts.js";

const readOnlyTools = new Set([
  "check_same_day_availability", "check_hotel_service_area", "get_same_day_cutoff",
  "check_courier_capacity", "search_baggage_policies",
  "get_in_person_booking_status", "get_notification_operation", "get_baggage_status", "list_baggage_bookings",
  "list_booking_notifications", "get_operations_overview"
]);
const maxImmediateReadRetries = 2;

export class GateCarryMcpClient {
  private client: Client;
  private transport: StdioClientTransport;
  private connected = false;
  private connecting: Promise<void> | null = null;
  private restarting: Promise<void> | null = null;
  private readonly env: Record<string, string>;

  constructor() {
    this.env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    [this.client, this.transport] = this.createConnection();
  }

  private createConnection(): [Client, StdioClientTransport] {
    const client = new Client({ name: "gatecarry-web", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [resolve(process.cwd(), "dist/mcp/server.js")],
      cwd: process.cwd(),
      env: this.env
    });
    return [client, transport];
  }

  private async restart(): Promise<void> {
    if (!this.restarting) {
      this.restarting = (async () => {
        try { if (this.connected) await this.client.close(); } catch { /* replace a failed child transport */ }
        this.connected = false;
        this.connecting = null;
        [this.client, this.transport] = this.createConnection();
      })().finally(() => { this.restarting = null; });
    }
    await this.restarting;
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    if (!this.connecting) {
      this.connecting = this.client.connect(this.transport)
        .then(() => { this.connected = true; })
        .finally(() => { this.connecting = null; });
    }
    await this.connecting;
  }

  private failureResult(name: string, args: Record<string, unknown>, error: unknown): ToolResult {
    const readOnly = readOnlyTools.has(name);
    const operationId = String(args.idempotencyKey ?? args.operationId ?? args.reservationId ?? (name + ":" + randomUUID()));
    const message = error instanceof Error ? error.message : "MCP subprocess request failed.";
    const sameOperation = ["create_baggage_booking", "record_in_person_booking", "send_booking_notification", "quote_baggage_delivery", "reconcile_booking_operation", "update_baggage_status"].includes(name);
    return {
      outcome: readOnly ? "TEMPORARY_FAILURE" : "OUTCOME_UNKNOWN",
      operationId,
      effect: readOnly ? "READ_ONLY" : "MUTATION",
      retryPolicy: readOnly ? "IMMEDIATE" : sameOperation ? "SAME_OPERATION" : "RECONCILE",
      dataVersion: { source: "mcp-subprocess", observedAt: new Date().toISOString() },
      error: {
        code: "MCP_TRANSPORT_LOST",
        message,
        retryable: readOnly,
        reconcileBeforeRetry: !readOnly
      }
    };
  }

  async call<T>(name: string, args: Record<string, unknown>, trace?: ExecutionTrace, caller = "Calling agent"): Promise<T> {
    const readOnly = readOnlyTools.has(name);
    let retryCount = 0;
    for (;;) {
      trace?.add({ handler: "MCP Client", action: "Ensure stdio connection", input: { server: "GateCarry local MCP server", attempt: retryCount + 1 }, output: "Connecting or reusing the active MCP client session.", forwardedTo: "MCP Server" });
      let rawResult;
      try {
        await this.connect();
        trace?.add({ handler: "MCP Client", action: "Call " + name, input: args, output: "Request sent over stdio JSON-RPC.", forwardedTo: "MCP Server", forwardedInput: { toolName: name, arguments: args } });
        rawResult = await this.client.callTool({ name, arguments: args });
      } catch (error) {
        const result = this.failureResult(name, args, error);
        trace?.add({ handler: "MCP Client", action: "MCP transport failed", status: "failed", input: { toolName: name, attempt: retryCount + 1 }, output: result, forwardedTo: caller });
        if (readOnly && retryCount < maxImmediateReadRetries) {
          retryCount += 1;
          await this.restart();
          continue;
        }
        if (!readOnly) await this.restart();
        throw new McpToolContractError(result);
      }

      const textBlock = rawResult.content.find(item => item.type === "text");
      let parsed: ReturnType<typeof toolResultSchema.safeParse>;
      try {
        parsed = toolResultSchema.safeParse(textBlock?.type === "text" ? JSON.parse(textBlock.text) : undefined);
      } catch {
        parsed = toolResultSchema.safeParse(undefined);
      }
      if (!parsed.success) {
        const result = this.failureResult(name, args, new Error("MCP server returned a response that did not match the tool contract."));
        result.error = { code: "INVALID_MCP_ENVELOPE", message: "MCP server returned an invalid structured result.", retryable: readOnly, reconcileBeforeRetry: !readOnly };
        trace?.add({ handler: "MCP Client", action: "Reject invalid MCP envelope", status: "failed", input: { toolName: name }, output: result, forwardedTo: caller });
        if (readOnly && retryCount < maxImmediateReadRetries) {
          retryCount += 1;
          await this.restart();
          continue;
        }
        throw new McpToolContractError(result);
      }

      const result = parsed.data as ToolResult<T>;
      trace?.add({ handler: "MCP Client", action: "Receive structured tool result", input: { toolName: name }, output: result, forwardedTo: caller, forwardedInput: result.data });
      if (result.outcome === "SUCCESS") return result.data as T;
      const error = new McpToolContractError(result);
      if (result.retryPolicy === "IMMEDIATE" && result.error?.retryable && retryCount < maxImmediateReadRetries) {
        retryCount += 1;
        continue;
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.connected) {
      await this.client.close();
      this.connected = false;
    }
  }
}
