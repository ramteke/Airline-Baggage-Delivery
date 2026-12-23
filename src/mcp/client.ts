import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { resolve } from "node:path";
import type { ExecutionTrace } from "../domain/execution-trace.js";

export class GateCarryMcpClient {
  private readonly client = new Client({ name: "gatecarry-web", version: "1.0.0" });
  private readonly transport: StdioClientTransport;
  private connected = false;
  private connecting: Promise<void> | null = null;

  constructor() {
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    this.transport = new StdioClientTransport({ command: process.execPath, args: [resolve(process.cwd(), "dist/mcp/server.js")], cwd: process.cwd(), env });
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    if (!this.connecting) {
      this.connecting = this.client.connect(this.transport).then(() => { this.connected = true; }).finally(() => { this.connecting = null; });
    }
    await this.connecting;
  }

  async call<T>(name: string, args: Record<string, unknown>, trace?: ExecutionTrace, caller = "Calling agent"): Promise<T> {
    trace?.add({ handler: "MCP Client", action: "Ensure stdio connection", input: { server: "GateCarry local MCP server" }, output: "Connecting or reusing the active MCP client session.", forwardedTo: "MCP Server" });
    try { await this.connect(); }
    catch (error) {
      trace?.add({ handler: "MCP Client", action: "Connection failed", input: { server: "GateCarry local MCP server" }, output: { error: error instanceof Error ? error.message : "Connection failed" }, forwardedTo: caller });
      throw error;
    }
    trace?.add({ handler: "MCP Client", action: `Call ${name}`, input: args, output: "Request sent over stdio JSON-RPC.", forwardedTo: "MCP Server", forwardedInput: { toolName: name, arguments: args } });
    try {
      const result = await this.client.callTool({ name, arguments: args });
      const textBlock = result.content.find(item => item.type === "text");
      if (result.isError) throw new Error(textBlock?.type === "text" ? textBlock.text : `MCP tool failed: ${name}`);
      if (!textBlock || textBlock.type !== "text") throw new Error(`MCP tool returned no structured text: ${name}`);
      const value = JSON.parse(textBlock.text) as T;
      const toolHandler = ({
        check_same_day_availability: "MCP Server / Deterministic Availability Rules",
        search_baggage_policies: "MCP Server / Weighted Lexical Policy RAG",
        quote_baggage_delivery: "MCP Server / Quote Calculator",
        create_baggage_booking: "MCP Server / Idempotent Booking Operation",
        get_baggage_status: "MCP Server / Tracking Store",
        update_baggage_status: "MCP Server / Tracking Transition Rules"
      } as Record<string, string>)[name] ?? `MCP Server / ${name} handler`;
      trace?.add({ handler: "MCP Server / Zod + tool authorization", action: "Validate input and authorize call", input: { toolName: name, arguments: args }, output: "Arguments passed Zod validation and tool authorization allowed execution.", forwardedTo: toolHandler, forwardedInput: args });
      trace?.add({ handler: toolHandler, action: "Execute operation", input: args, output: value, forwardedTo: "MCP Client", forwardedInput: value });
      trace?.add({ handler: "MCP Client", action: "Receive tool result", input: { toolName: name }, output: value, forwardedTo: caller, forwardedInput: value });
      return value;
    } catch (error) {
      trace?.add({ handler: "MCP Server / tool", action: `Fail ${name}`, input: { toolName: name, arguments: args }, output: { error: error instanceof Error ? error.message : "Tool failed" }, forwardedTo: caller });
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.connected) { await this.client.close(); this.connected = false; }
  }
}
