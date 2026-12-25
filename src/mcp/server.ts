import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { toolResultSchema, type ToolEffect, type ToolRetryPolicy } from "./contracts.js";
import { checkAvailability, findHotel, findRoute } from "../domain/availability.js";
import {
  beginRemoteBookingOperation,
  capacityRemaining,
  claimNextNotification,
  checkLocalAvailability,
  confirmRemoteBookingOperation,
  createBooking,
  getAirportBookingSlots,
  getBooking,
  getBookingOperation,
  getNotificationOperation,
  getPhysicalAirportBooking,
  getQuote,
  issueQuote,
  listBookings,
  listNotifications,
  markNotificationSent,
  markRemoteBookingOutcomeUnknown,
  recordPhysicalAirportBooking,
  rejectRemoteBookingOperation,
  removePhysicalAirportBooking,
  queueNotification,
  retryNotification,
  updateBookingStatus
} from "../domain/booking-store.js";
import type { AvailabilityRequest, BookingStatus } from "../domain/types.js";
import { searchPolicies } from "../agents/policy-rag-agent.js";
import { authorizeTool, getOperationalData, OperationsGatewayError, productionMode, remoteCreateBooking, remoteGetBooking, remoteListBookings, remoteSendNotification, remoteUpdateBooking } from "../integrations/operations-provider.js";

const requestSchema = z.object({
  hotelName: z.string().min(2), airportCode: z.string().length(3), terminal: z.string().min(1),
  pickupDate: z.iso.date(), flightDeparture: z.string().min(10),
  bagCount: z.number().int().min(1).max(10), totalWeightKg: z.number().positive().max(100),
  requestedPickupTime: z.string().regex(/^\d{2}:\d{2}$/).optional(), arrivalDeadlineTime: z.string().regex(/^\d{2}:\d{2}$/).optional()
});

const airportSlotsSchema = z.object({
  airportCode: z.string(), serviceDate: z.string(), limit: z.number(), confirmed: z.number(),
  virtualConfirmed: z.number(), physicalConfirmed: z.number(), remaining: z.number()
}).passthrough();
const bookingSchema = z.object({
  bookingId: z.string(), idempotencyKey: z.string(), createdAt: z.string(), status: z.string(),
  statusHistory: z.array(z.unknown()), request: z.unknown(), quote: z.object({ amount: z.number(), currency: z.string() }).passthrough(),
  pickupInstructions: z.string()
}).passthrough();
const notificationSchema = z.object({
  id: z.string(), bookingId: z.string(), message: z.string(), createdAt: z.string(), status: z.string()
}).passthrough();
const availabilitySchema = z.object({
  available: z.boolean(), reasonCode: z.string(), explanation: z.string(), airportCode: z.string(), terminal: z.string(),
  bagCount: z.number(), totalWeightKg: z.number(), flightDeparture: z.string()
}).passthrough();
const policySearchSchema = z.object({
  status: z.enum(["SUFFICIENT", "INSUFFICIENT_EVIDENCE", "CONTRADICTORY"]), reason: z.string().optional(),
  passages: z.array(z.object({
    source: z.string(), policyVersion: z.string(), section: z.string(), airportOrServiceArea: z.string(),
    airportCodes: z.array(z.string()), effectiveDate: z.string(), effectiveUntil: z.string(),
    accessClassification: z.string(), text: z.string(), score: z.number()
  }).passthrough())
}).strict();

const readOnlyTools = new Set([
  "check_same_day_availability", "check_hotel_service_area", "get_same_day_cutoff",
  "check_courier_capacity", "search_baggage_policies", "get_baggage_status",
  "list_baggage_bookings", "list_booking_notifications", "get_operations_overview",
  "get_in_person_booking_status", "get_notification_operation"
]);

class ToolDeadlineExceeded extends Error {
  constructor(readonly deadlineMs: number) { super(`Tool exceeded its ${deadlineMs} ms deadline.`); }
}
class InvalidToolOutput extends Error {}

function operationIdOf(name: string, input: unknown, data?: unknown): string {
  if (input && typeof input === "object") {
    const args = input as Record<string, unknown>;
    for (const key of ["idempotencyKey", "operationId", "reservationId", "bookingId"]) {
      if (typeof args[key] === "string" && args[key]) return args[key] as string;
    }
  }
  if (data && typeof data === "object") {
    const output = data as Record<string, unknown>;
    for (const key of ["idempotencyKey", "reservationId", "quoteId", "bookingId"]) {
      if (typeof output[key] === "string" && output[key]) return output[key] as string;
    }
  }
  return `${name}:${randomUUID()}`;
}

function rejectionCode(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith("Tool authorization denied:")) return "TOOL_NOT_AUTHORIZED";
  const knownCodes = [
    "AIRPORT_DAILY_LIMIT_REACHED", "AIRPORT_UNSUPPORTED", "CAPACITY_UNAVAILABLE", "ROUTE_UNAVAILABLE",
    "HOTEL_NOT_FOUND", "AIRPORT_UNSUPPORTED", "TERMINAL_UNSUPPORTED", "BAG_COUNT_OUT_OF_RANGE",
    "BAGGAGE_WEIGHT_LIMIT", "CUTOFF_PASSED", "FLIGHT_TOO_SOON", "QUOTE_INVALID_OR_EXPIRED",
    "QUOTE_REQUEST_MISMATCH", "TRAVELER_CONFIRMATION_REQUIRED", "BOOKING_NOT_FOUND", "INVALID_STATUS_TRANSITION",
    "GATEWAY_BUSINESS_REJECTION"
  ];
  return knownCodes.find(code => message.includes(code));
}

const outputSchemas: Record<string, z.ZodType> = {
  check_same_day_availability: availabilitySchema,
  check_hotel_service_area: z.object({ supported: z.boolean(), airportCode: z.string(), terminal: z.string(), reasonCode: z.string() }).passthrough(),
  get_same_day_cutoff: z.union([
    z.object({ hotel: z.string(), airportCode: z.string(), cutoff: z.string(), timezone: z.string() }).passthrough(),
    z.object({ found: z.literal(false), reasonCode: z.string() }).passthrough()
  ]),
  check_courier_capacity: z.object({ available: z.boolean(), remainingBags: z.number(), reasonCode: z.string() }).passthrough(),
  search_baggage_policies: policySearchSchema,
  create_baggage_booking: z.union([
    z.object({ outcome: z.literal("CONFIRMED"), booking: bookingSchema, reused: z.boolean() }).passthrough(),
    z.object({ outcome: z.literal("UNKNOWN"), idempotencyKey: z.string(), message: z.string() }).passthrough()
  ]),
  quote_baggage_delivery: z.union([
    z.object({ outcome: z.literal("UNKNOWN"), idempotencyKey: z.string(), message: z.string() }).passthrough(),
    z.object({ available: z.literal(false), eligibility: availabilitySchema }).passthrough(),
    z.object({ available: z.literal(true), quoteId: z.string(), amount: z.number(), currency: z.string() }).passthrough()
  ]),
  reconcile_booking_operation: z.object({ status: z.string() }).passthrough(),
  record_in_person_booking: z.object({ reservationId: z.string(), slots: airportSlotsSchema }).passthrough(),
  cancel_in_person_booking: airportSlotsSchema,
  get_in_person_booking_status: z.object({ status: z.string(), reservationId: z.string() }).passthrough(),
  get_notification_operation: z.object({ status: z.string() }).passthrough(),
  get_baggage_status: bookingSchema,
  list_baggage_bookings: z.array(bookingSchema),
  update_baggage_status: bookingSchema,
  send_booking_notification: notificationSchema,
  list_booking_notifications: z.array(notificationSchema),
  get_operations_overview: z.object({ routeCapacity: z.array(z.unknown()), bookingCount: z.number(), queuedNotifications: z.number() }).passthrough()
};

async function evaluateAvailability(request: AvailabilityRequest) {
  const data = await getOperationalData();
  if (!productionMode()) return checkLocalAvailability(request, data);
  const capacities = new Map<string, number>();
  for (const route of data.routes) {
    capacities.set(route.id, route.capacityRemaining ?? capacityRemaining(route.id, route.capacity, request.pickupDate));
  }
  const result = checkAvailability(request, new Date(), routeId => capacities.get(routeId) ?? 0, data);
  if (!result.available) return result;
  const slots = getAirportBookingSlots(result.airportCode, request.pickupDate);
  if (!slots) return { ...result, available: false, reasonCode: "AIRPORT_UNSUPPORTED", explanation: "This airport is not present in GateCarry's shared booking-slot catalog." };
  if (slots.remaining === 0) return {
    ...result,
    available: false,
    reasonCode: "AIRPORT_DAILY_LIMIT_REACHED",
    explanation: `${slots.airportCode} has reached its ${slots.limit}-booking limit for ${slots.serviceDate} (Japan time).`
  };
  return result;
}

export function createMcpServer(): McpServer {
  const server = new McpServer({ name: "gatecarry-baggage-delivery", version: "1.0.0" });
  const tool = (name: string, description: string, inputSchema: z.ZodType, action: (args: never) => Promise<unknown>) => {
    server.registerTool(name, { description, inputSchema }, async args => {
      const effect: ToolEffect = readOnlyTools.has(name) ? "READ_ONLY" : "MUTATION";
      const retryPolicy: ToolRetryPolicy = effect === "READ_ONLY" ? "IMMEDIATE"
        : name === "create_baggage_booking" || name === "record_in_person_booking" || name === "send_booking_notification" || name === "quote_baggage_delivery" || name === "update_baggage_status" ? "SAME_OPERATION"
          : name === "reconcile_booking_operation" ? "SAME_OPERATION" : "RECONCILE";
      const deadlineMs = name === "search_baggage_policies" ? 3_000 : effect === "READ_ONLY" ? 7_000 : 12_000;
      const operationId = operationIdOf(name, args);
      const started = Date.now();
      const dataVersion = { source: productionMode() ? "operations-gateway" : name === "search_baggage_policies" ? "local-policy-files" : "local-sqlite", observedAt: new Date().toISOString() };
      let timer: NodeJS.Timeout | undefined;
      const envelope = (outcome: "SUCCESS" | "BUSINESS_REJECTION" | "TEMPORARY_FAILURE" | "OUTCOME_UNKNOWN", fields: { data?: unknown; error?: { code: string; message: string; retryable: boolean; reconcileBeforeRetry: boolean } } = {}) =>
        toolResultSchema.parse({ outcome, operationId, effect, retryPolicy, dataVersion: { ...dataVersion, observedAt: new Date().toISOString() }, ...fields });
      const reply = (result: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(result) }] });
      let validatedArgs: never;
      try {
        validatedArgs = inputSchema.parse(args) as never;
      } catch (error) {
        const message = error instanceof Error ? error.message : "Tool input did not match its schema.";
        const result = envelope("BUSINESS_REJECTION", { error: { code: "INPUT_VALIDATION_FAILED", message, retryable: false, reconcileBeforeRetry: false } });
        return reply(result);
      }
      try {
        const pending = (async () => {
          await authorizeTool(name);
          return action(validatedArgs);
        })();
        const result = await Promise.race([
          pending,
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new ToolDeadlineExceeded(deadlineMs)), deadlineMs); })
        ]);
        let data: unknown;
        try { data = outputSchemas[name].parse(result); }
        catch (error) { throw new InvalidToolOutput(error instanceof Error ? error.message : "Tool output failed schema validation."); }
        const isUnknown = Boolean(data && typeof data === "object" && (data as { outcome?: string }).outcome === "UNKNOWN");
        const response = isUnknown
          ? envelope("OUTCOME_UNKNOWN", { data, error: { code: "REMOTE_OUTCOME_UNKNOWN", message: String((data as { message?: string }).message ?? "The remote operation needs reconciliation."), retryable: false, reconcileBeforeRetry: true } })
          : envelope("SUCCESS", { data });
        console.error(JSON.stringify({ event: "tool.completed", operationId, toolName: name, durationMs: Date.now() - started, outcome: isUnknown ? "OUTCOME_UNKNOWN" : "SUCCESS" }));
        return reply(response);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Tool failed.";
        const code = error instanceof ToolDeadlineExceeded ? "DEADLINE_EXCEEDED"
          : error instanceof InvalidToolOutput ? "INVALID_TOOL_OUTPUT" : rejectionCode(error) ?? "TOOL_FAILURE";
        const businessRejection = Boolean(rejectionCode(error));
        const unknownMutation = effect === "MUTATION" && !businessRejection;
        const outcome = businessRejection ? "BUSINESS_REJECTION" : unknownMutation ? "OUTCOME_UNKNOWN" : "TEMPORARY_FAILURE";
        const response = envelope(outcome, { error: {
          code,
          message,
          retryable: !businessRejection && !unknownMutation,
          reconcileBeforeRetry: unknownMutation
        } });
        console.error(JSON.stringify({ event: "tool.failed", operationId, toolName: name, durationMs: Date.now() - started, outcome, code }));
        return reply(response);
      } finally {
        if (timer) clearTimeout(timer);
      }
    });
  };

  tool("check_same_day_availability", "Run a complete deterministic hotel-to-airport same-day delivery eligibility check.", requestSchema, async (args: AvailabilityRequest) => evaluateAvailability(args));
  tool("check_hotel_service_area", "Check whether the hotel, airport, terminal, and route are supported.", z.object({ hotelName: z.string(), airportCode: z.string(), terminal: z.string() }), async ({ hotelName, airportCode, terminal }: { hotelName: string; airportCode: string; terminal: string }) => {
    const data = await getOperationalData(); const hotel = findHotel(hotelName, data); const airport = data.airports.find(item => item.code === airportCode.toUpperCase());
    const supported = Boolean(hotel && airport?.terminals.includes(terminal) && hotel.serviceAirports[airportCode.toUpperCase()]?.includes(terminal) && findRoute(hotel.id, airportCode, data));
    return { supported, hotelId: hotel?.id ?? null, airportCode: airportCode.toUpperCase(), terminal, reasonCode: supported ? "SERVICE_AREA_SUPPORTED" : "HOTEL_OR_TERMINAL_UNSUPPORTED" };
  });
  tool("get_same_day_cutoff", "Retrieve the hotel's local same-day courier cut-off and timezone.", z.object({ hotelName: z.string(), airportCode: z.string() }), async ({ hotelName, airportCode }: { hotelName: string; airportCode: string }) => {
    const data = await getOperationalData(); const hotel = findHotel(hotelName, data); const route = hotel && findRoute(hotel.id, airportCode, data);
    return route && hotel ? { hotel: hotel.name, airportCode: route.airportCode, cutoff: route.cutoff, timezone: hotel.timezone } : { found: false, reasonCode: "ROUTE_UNAVAILABLE" };
  });
  tool("check_courier_capacity", "Check available bag capacity for a hotel-airport pickup date.", z.object({ hotelName: z.string(), airportCode: z.string(), pickupDate: z.string() }), async ({ hotelName, airportCode, pickupDate }: { hotelName: string; airportCode: string; pickupDate: string }) => {
    const data = await getOperationalData(); const hotel = findHotel(hotelName, data); const route = hotel && findRoute(hotel.id, airportCode, data);
    if (!route) return { available: false, remainingBags: 0, reasonCode: "ROUTE_UNAVAILABLE" };
    const remaining = productionMode() ? route.capacityRemaining ?? route.capacity : capacityRemaining(route.id, route.capacity, pickupDate);
    return { available: remaining > 0, remainingBags: remaining, routeId: route.id, pickupDate, reasonCode: remaining > 0 ? "CAPACITY_AVAILABLE" : "CAPACITY_UNAVAILABLE" };
  });
  tool("search_baggage_policies", "Retrieve evidence-qualified policy passages filtered by airport and effective date; expansion terms only broaden lexical recall.", z.object({ query: z.string().min(2), limit: z.number().int().min(1).max(10).optional(), airportCode: z.string().length(3).optional(), asOfDate: z.iso.date().optional(), expansionTerms: z.array(z.string().min(2).max(60)).max(8).optional() }), async ({ query, limit, airportCode, asOfDate, expansionTerms }: { query: string; limit?: number; airportCode?: string; asOfDate?: string; expansionTerms?: string[] }) => searchPolicies(query, limit, { airportCode, asOfDate }, expansionTerms));
  tool("quote_baggage_delivery", "Recheck eligibility and calculate a demonstration delivery price using the same idempotency key on retries.", requestSchema.extend({ idempotencyKey: z.string().min(8) }), async ({ idempotencyKey, ...request }: AvailabilityRequest & { idempotencyKey: string }) => {
    const eligibility = await evaluateAvailability(request);
    if (!eligibility.available) return { available: false, eligibility };
    const data = await getOperationalData(); const route = data.routes.find(item => item.id === eligibility.routeId)!;
    const quote = await issueQuote(request, route.pricePerBag * request.bagCount, route.currency, route.pricePerBag, idempotencyKey);
    return { available: true, ...quote, eligibility };
  });
  tool("create_baggage_booking", "Create an idempotent courier booking only with a one-time confirmation token issued by the traveler-facing app after explicit quote confirmation.", z.object({ idempotencyKey: z.string().min(8), confirmationToken: z.string().min(8), request: requestSchema }), async ({ idempotencyKey, confirmationToken, request }: { idempotencyKey: string; confirmationToken: string; request: AvailabilityRequest }) => {
    if (!productionMode()) {
      const result = await createBooking(idempotencyKey, confirmationToken, request);
      return result.created
        ? { outcome: "CONFIRMED", booking: result.booking, eligibility: result.eligibility, quote: result.booking.quote, reused: false }
        : { outcome: "CONFIRMED", booking: result.booking, quote: result.booking.quote, reused: true };
    }

    const quote = await getQuote(idempotencyKey);
    if (!quote || Date.parse(quote.expiresAt) < Date.now() && !quote.bookingId) throw new Error("QUOTE_INVALID_OR_EXPIRED");
    if (JSON.stringify(quote.request) !== JSON.stringify(request)) throw new Error("QUOTE_REQUEST_MISMATCH");
    if (!quote.confirmationToken || quote.confirmationToken !== confirmationToken) throw new Error("TRAVELER_CONFIRMATION_REQUIRED");
    try {
      const prior = (await remoteListBookings()).find(item => item.idempotencyKey === idempotencyKey);
      if (prior) {
        confirmRemoteBookingOperation(idempotencyKey, prior);
        return { outcome: "CONFIRMED", booking: prior, quote: prior.quote, reused: true };
      }
    } catch (error) {
      beginRemoteBookingOperation(idempotencyKey, `Booking confirmation for ${request.airportCode} on ${request.pickupDate}.`, request.airportCode, request.pickupDate, true);
      markRemoteBookingOutcomeUnknown(idempotencyKey, error instanceof Error ? error.message : "Remote booking lookup failed.");
      return { outcome: "UNKNOWN", idempotencyKey, message: "Could not verify whether a booking already exists. Check its status before starting a different booking." };
    }
    const eligibility = await evaluateAvailability(request);
    if (!eligibility.available) throw new Error(`Booking rejected: ${eligibility.reasonCode}. ${eligibility.explanation}`);
    beginRemoteBookingOperation(idempotencyKey, `Booking confirmation for ${request.airportCode} on ${request.pickupDate}.`, request.airportCode, request.pickupDate);
    try {
      const booking = await remoteCreateBooking(idempotencyKey, request);
      confirmRemoteBookingOperation(idempotencyKey, booking);
      return { outcome: "CONFIRMED", booking, eligibility, quote: { amount: quote.amount, currency: quote.currency, perBag: quote.perBag }, reused: false };
    } catch (error) {
      if (error instanceof OperationsGatewayError && error.isBusinessRejection) {
        rejectRemoteBookingOperation(idempotencyKey);
        throw new Error("GATEWAY_BUSINESS_REJECTION: " + error.message);
      }
      const reason = error instanceof Error ? error.message : "Remote booking result was not received.";
      try {
        const recovered = (await remoteListBookings()).find(item => item.idempotencyKey === idempotencyKey);
        if (recovered) {
          confirmRemoteBookingOperation(idempotencyKey, recovered);
          return { outcome: "CONFIRMED", booking: recovered, eligibility, quote: recovered.quote, reused: true };
        }
      } catch {
        // Keep the result unknown when reconciliation itself is unavailable.
      }
      markRemoteBookingOutcomeUnknown(idempotencyKey, reason);
      return { outcome: "UNKNOWN", idempotencyKey, message: "The courier may have accepted this booking, but GateCarry could not confirm the result. Check this same booking before retrying." };
    }
  });
  tool("reconcile_booking_operation", "Reconcile a booking confirmation using the original idempotency key.", z.object({ idempotencyKey: z.string().min(8) }), async ({ idempotencyKey }: { idempotencyKey: string }) => {
    if (!productionMode()) {
      const booking = await getBookingOperation(idempotencyKey);
      return booking ?? { idempotencyKey, status: "NOT_FOUND" };
    }
    try {
      const booking = (await remoteListBookings()).find(item => item.idempotencyKey === idempotencyKey);
      if (booking) {
        confirmRemoteBookingOperation(idempotencyKey, booking);
        return { idempotencyKey, status: "CONFIRMED", booking };
      }
      const operation = getBookingOperation(idempotencyKey);
      return operation ?? { idempotencyKey, status: "UNKNOWN", lastError: "No matching booking was returned by the gateway." };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Booking reconciliation failed.";
      markRemoteBookingOutcomeUnknown(idempotencyKey, message);
      return getBookingOperation(idempotencyKey) ?? { idempotencyKey, status: "UNKNOWN", lastError: message };
    }
  });
  tool("record_in_person_booking", "Reserve one in-person request in the shared airport/day quota.", z.object({ idempotencyKey: z.string().min(8), airportCode: z.string().regex(/^[A-Z]{3}$/), serviceDate: z.iso.date() }), async ({ idempotencyKey, airportCode, serviceDate }: { idempotencyKey: string; airportCode: string; serviceDate: string }) => recordPhysicalAirportBooking(airportCode, serviceDate, idempotencyKey));
  tool("cancel_in_person_booking", "Release an in-person request reservation using its original reservation ID.", z.object({ reservationId: z.string().min(8) }), async ({ reservationId }: { reservationId: string }) => removePhysicalAirportBooking(reservationId));
  tool("get_in_person_booking_status", "Read the result of an in-person quota reservation using its idempotency key.", z.object({ reservationId: z.string().min(8) }), async ({ reservationId }: { reservationId: string }) => getPhysicalAirportBooking(reservationId));
  tool("get_baggage_status", "Get a booking and its full status history.", z.object({ bookingId: z.string() }), async ({ bookingId }: { bookingId: string }) => productionMode() ? remoteGetBooking(bookingId) : getBooking(bookingId));
  tool("list_baggage_bookings", "List local or gateway bookings for the operations dashboard.", z.object({}), async () => productionMode() ? remoteListBookings() : listBookings());
  tool("update_baggage_status", "Advance a booking through an allowed transition; the same booking/status uses a deterministic idempotency key.", z.object({ bookingId: z.string(), status: z.enum(["PICKUP_SCHEDULED", "PICKED_UP", "IN_TRANSIT", "DELIVERED", "DELAYED", "CANCELLED"]), note: z.string().min(1), operationId: z.string().min(8).optional() }), async ({ bookingId, status, note, operationId }: { bookingId: string; status: BookingStatus; note: string; operationId?: string }) => productionMode() ? remoteUpdateBooking(bookingId, status, operationId ?? `status:${bookingId}:${status}`) : updateBookingStatus(bookingId, status, note));
  tool("send_booking_notification", "Queue a booking notification for independent outbox delivery using a caller-stable idempotency key.", z.object({ idempotencyKey: z.string().min(8), bookingId: z.string(), message: z.string().min(1) }), async ({ idempotencyKey, bookingId, message }: { idempotencyKey: string; bookingId: string; message: string }) => queueNotification(bookingId, message, idempotencyKey));
  tool("get_notification_operation", "Read the durable outbox status for a notification idempotency key.", z.object({ idempotencyKey: z.string().min(8) }), async ({ idempotencyKey }: { idempotencyKey: string }) => getNotificationOperation(idempotencyKey));
  tool("list_booking_notifications", "List queued notifications, optionally filtered by booking.", z.object({ bookingId: z.string().optional() }), async ({ bookingId }: { bookingId?: string }) => listNotifications(bookingId));
  tool("get_operations_overview", "Return aggregate route capacity, booking counts, and queued notifications.", z.object({}), async () => {
    const [data, bookings, notifications] = await Promise.all([getOperationalData(), productionMode() ? remoteListBookings() : listBookings(), listNotifications()]);
    const routeCapacity = data.routes.map(route => {
      const remaining = productionMode() ? route.capacityRemaining ?? route.capacity : capacityRemaining(route.id, route.capacity);
      return { routeId: route.id, airportCode: route.airportCode, capacity: route.capacity, remaining, reserved: route.capacity - remaining };
    });
    return { routeCapacity, bookingCount: bookings.length, bookingsByStatus: Object.fromEntries([...new Set(bookings.map(booking => booking.status))].map(status => [status, bookings.filter(booking => booking.status === status).length])), queuedNotifications: notifications.length };
  });
  return server;
}

export const startMcpStdio = () => {
  const handle = serveStdio(createMcpServer);
  startNotificationDispatcher();
  console.error("GateCarry MCP server listening on stdio.");
  return handle;
};

export function startNotificationDispatcher(): () => void {
  let dispatchingNotifications = false;
  const dispatchNotifications = async () => {
    if (!productionMode() || dispatchingNotifications) return;
    dispatchingNotifications = true;
    try {
      for (;;) {
        const notification = claimNextNotification();
        if (!notification) break;
        try {
          await remoteSendNotification(notification.bookingId, notification.message, notification.id);
          markNotificationSent(notification.id);
        } catch (error) {
          retryNotification(notification.id, error instanceof Error ? error.message : "Notification delivery failed.");
          break;
        }
      }
    } finally {
      dispatchingNotifications = false;
    }
  };
  const notificationTimer = setInterval(() => { void dispatchNotifications(); }, 1_000);
  notificationTimer.unref();
  void dispatchNotifications();
  return () => clearInterval(notificationTimer);
};

if (process.argv[1]?.replaceAll("\\", "/").endsWith("/mcp/server.js")) startMcpStdio();
