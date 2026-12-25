import type { AvailabilityRequest, Booking } from "../domain/types.js";
import type { GateCarryMcpClient } from "../mcp/client.js";
import { confirmQuote } from "../domain/booking-store.js";
import type { ExecutionTrace } from "../domain/execution-trace.js";
import { McpToolContractError } from "../mcp/contracts.js";

export type Quote =
  | { available: boolean; quoteId?: string; amount?: number; currency?: string; perBag?: number; eligibility?: unknown }
  | { outcome: "UNKNOWN"; idempotencyKey: string; message: string };
export type BookingConfirmation =
  | { outcome: "CONFIRMED"; booking: Booking; eligibility?: unknown; quote?: unknown; reused: boolean }
  | { outcome: "UNKNOWN"; idempotencyKey: string; message: string };

export class BookingOperationsAgent {
  constructor(private readonly mcp: GateCarryMcpClient) {}

  async quote(request: AvailabilityRequest, idempotencyKey: string, trace?: ExecutionTrace): Promise<Quote> {
    const input = { ...request, idempotencyKey };
    trace?.add({ handler: "Booking & Operations Agent", action: "Request an idempotent quote", input, output: "Rechecking availability and calculating a demonstration price; a retry uses the same quote ID.", forwardedTo: "MCP Client", forwardedInput: { toolName: "quote_baggage_delivery", arguments: input } });
    try {
      return await this.mcp.call<Quote>("quote_baggage_delivery", input, trace, "Booking & Operations Agent");
    } catch (error) {
      if (error instanceof McpToolContractError && error.result.outcome === "OUTCOME_UNKNOWN") {
        const data = error.result.data as { message?: string } | undefined;
        return { outcome: "UNKNOWN", idempotencyKey, message: data?.message ?? "Quote result is unknown. Check again using this same quote ID." };
      }
      throw error;
    }
  }

  async confirm(quoteId: string, request: AvailabilityRequest, trace?: ExecutionTrace): Promise<BookingConfirmation> {
    trace?.add({ handler: "Traveler UI", action: "Confirm quote", input: { quoteId, request }, output: "Explicit confirmation received.", forwardedTo: "Booking & Operations Agent", forwardedInput: { quoteId, request } });
    const confirmationToken = await confirmQuote(quoteId, request);
    trace?.add({ handler: "Booking & Operations Agent", action: "Validate one-time confirmation", input: { quoteId, request }, output: "A one-time confirmation proof was issued for this quote.", forwardedTo: "MCP Client", forwardedInput: { toolName: "create_baggage_booking", arguments: { idempotencyKey: quoteId, confirmationToken, request } } });
    let result: BookingConfirmation;
    try {
      result = await this.mcp.call<BookingConfirmation>("create_baggage_booking", { idempotencyKey: quoteId, confirmationToken, request }, trace, "Booking & Operations Agent");
    } catch (error) {
      if (error instanceof McpToolContractError && error.result.outcome === "OUTCOME_UNKNOWN") {
        const data = error.result.data as { message?: string } | undefined;
        return {
          outcome: "UNKNOWN",
          idempotencyKey: quoteId,
          message: data?.message ?? "Booking outcome is unknown. Check the original booking operation before retrying."
        };
      }
      throw error;
    }
    trace?.add({ handler: "Booking & Operations Agent", action: "Return booking result", input: result, output: result, forwardedTo: "Traveler UI", forwardedInput: result });
    return result;
  }

  async reconcile(idempotencyKey: string, trace?: ExecutionTrace): Promise<unknown> {
    trace?.add({ handler: "Booking & Operations Agent", action: "Reconcile original booking operation", input: { idempotencyKey }, output: "Querying the original idempotency key; no new operation is created.", forwardedTo: "MCP Client", forwardedInput: { toolName: "reconcile_booking_operation", arguments: { idempotencyKey } } });
    return this.mcp.call("reconcile_booking_operation", { idempotencyKey }, trace, "Booking & Operations Agent");
  }
}
