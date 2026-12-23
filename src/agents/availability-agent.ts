import type { AvailabilityRequest, AvailabilityResult } from "../domain/types.js";
import type { GateCarryMcpClient } from "../mcp/client.js";
import type { ExecutionTrace } from "../domain/execution-trace.js";

export class AvailabilityAgent {
  constructor(private readonly mcp: GateCarryMcpClient) {}

  async check(request: AvailabilityRequest, trace?: ExecutionTrace): Promise<AvailabilityResult> {
    trace?.add({ handler: "Availability & Eligibility Agent", action: "Delegate live-data/rule check", input: request, output: "Calling the deterministic availability tool; the model does not decide capacity or eligibility.", forwardedTo: "MCP Client", forwardedInput: { toolName: "check_same_day_availability", arguments: request } });
    const result = await this.mcp.call<AvailabilityResult>("check_same_day_availability", request as unknown as Record<string, unknown>, trace, "Availability & Eligibility Agent");
    trace?.add({ handler: "Availability & Eligibility Agent", action: "Accept authoritative decision", input: result, output: result, forwardedTo: "Request & Trip Agent / UI", forwardedInput: result });
    return result;
  }
}
