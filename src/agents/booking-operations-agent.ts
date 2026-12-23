import type { AvailabilityRequest, Booking } from "../domain/types.js";
import type { GateCarryMcpClient } from "../mcp/client.js";
import { confirmQuote } from "../domain/booking-store.js";
import type { ExecutionTrace } from "../domain/execution-trace.js";

export type Quote = { available: boolean; quoteId?: string; amount?: number; currency?: string; perBag?: number; eligibility?: unknown };

export class BookingOperationsAgent {
  constructor(private readonly mcp: GateCarryMcpClient) {}

  async quote(request: AvailabilityRequest, trace?: ExecutionTrace): Promise<Quote> {
    trace?.add({ handler: "Booking & Operations Agent", action: "Request a quote", input: request, output: "Rechecking availability and calculating a demonstration price; no booking is created.", forwardedTo: "MCP Client", forwardedInput: { toolName: "quote_baggage_delivery", arguments: request } });
    return this.mcp.call<Quote>("quote_baggage_delivery", request as unknown as Record<string, unknown>, trace, "Booking & Operations Agent");
  }

  async confirm(quoteId: string, request: AvailabilityRequest, trace?: ExecutionTrace): Promise<{ booking: Booking }> {
    trace?.add({ handler: "Traveler UI", action: "Confirm quote", input: { quoteId, request }, output: "Explicit confirmation received.", forwardedTo: "Booking & Operations Agent", forwardedInput: { quoteId, request } });
    const confirmationToken = await confirmQuote(quoteId, request);
    trace?.add({ handler: "Booking & Operations Agent", action: "Validate one-time confirmation", input: { quoteId, request }, output: "A one-time confirmation proof was issued for this quote.", forwardedTo: "MCP Client", forwardedInput: { toolName: "create_baggage_booking", arguments: { idempotencyKey: quoteId, confirmationToken, request } } });
    const result = await this.mcp.call<{ booking: Booking }>("create_baggage_booking", { idempotencyKey: quoteId, confirmationToken, request }, trace, "Booking & Operations Agent");
    trace?.add({ handler: "Booking & Operations Agent", action: "Return booking result", input: result, output: result.booking, forwardedTo: "Traveler UI", forwardedInput: result.booking });
    return result;
  }
}
