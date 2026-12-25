import type { Booking, BookingStatus, Notification } from "../domain/types.js";
import type { GateCarryMcpClient } from "../mcp/client.js";
import type { ExecutionTrace } from "../domain/execution-trace.js";

export class TrackingCustomerCareAgent {
  constructor(private readonly mcp: GateCarryMcpClient) {}

  status(bookingId: string, trace?: ExecutionTrace): Promise<Booking> { return this.mcp.call("get_baggage_status", { bookingId }, trace, "Tracking & Customer Care Agent"); }
  advance(bookingId: string, status: BookingStatus, note: string, trace?: ExecutionTrace): Promise<Booking> { return this.mcp.call("update_baggage_status", { bookingId, status, note, operationId: `status:${bookingId}:${status}` }, trace, "Tracking & Customer Care Agent"); }
  notify(bookingId: string, message: string, idempotencyKey: string, trace?: ExecutionTrace): Promise<Notification> { return this.mcp.call("send_booking_notification", { bookingId, message, idempotencyKey }, trace, "Tracking & Customer Care Agent"); }
  notifications(bookingId?: string, trace?: ExecutionTrace): Promise<Notification[]> { return this.mcp.call("list_booking_notifications", { bookingId }, trace, "Tracking & Customer Care Agent"); }
}
