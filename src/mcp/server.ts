import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { checkAvailability, findHotel, findRoute } from "../domain/availability.js";
import { capacityRemaining, createBooking, findBookingByIdempotencyKey, getBooking, getQuote, issueQuote, listBookings, listNotifications, markQuoteUsed, queueNotification, updateBookingStatus } from "../domain/booking-store.js";
import type { AvailabilityRequest, BookingStatus } from "../domain/types.js";
import { searchPolicies } from "../agents/policy-rag-agent.js";
import { authorizeTool, getOperationalData, productionMode, remoteCreateBooking, remoteGetBooking, remoteListBookings, remoteListNotifications, remoteSendNotification, remoteUpdateBooking } from "../integrations/operations-provider.js";

const requestSchema = z.object({
  hotelName: z.string().min(2), airportCode: z.string().length(3), terminal: z.string().min(1),
  pickupDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), flightDeparture: z.string().min(10),
  bagCount: z.number().int().min(1).max(10), totalWeightKg: z.number().positive().max(100),
  requestedPickupTime: z.string().regex(/^\d{2}:\d{2}$/).optional(), arrivalDeadlineTime: z.string().regex(/^\d{2}:\d{2}$/).optional()
});

async function evaluateAvailability(request: AvailabilityRequest) {
  const data = await getOperationalData();
  const capacities = new Map<string, number>();
  for (const route of data.routes) {
    capacities.set(route.id, productionMode() && route.capacityRemaining !== undefined ? route.capacityRemaining : await capacityRemaining(route.id, route.capacity, request.pickupDate));
  }
  return checkAvailability(request, new Date(), routeId => capacities.get(routeId) ?? 0, data);
}

function createServer(): McpServer {
  const server = new McpServer({ name: "gatecarry-baggage-delivery", version: "1.0.0" });
  const tool = (name: string, description: string, inputSchema: z.ZodType, action: (args: never) => Promise<unknown>) => {
    server.registerTool(name, { description, inputSchema }, async args => {
      const correlationId = randomUUID();
      const started = Date.now();
      try {
        await authorizeTool(name);
        const result = await action(args as never);
        console.error(JSON.stringify({ event: "tool.completed", correlationId, toolName: name, durationMs: Date.now() - started, outcome: "success" }));
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        const errorType = error instanceof Error ? error.name : "UnknownError";
        console.error(JSON.stringify({ event: "tool.failed", correlationId, toolName: name, durationMs: Date.now() - started, outcome: "failure", errorType }));
        return { content: [{ type: "text", text: error instanceof Error ? error.message : "Tool failed." }], isError: true };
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
    const remaining = productionMode() ? route.capacityRemaining ?? route.capacity : await capacityRemaining(route.id, route.capacity, pickupDate);
    return { available: remaining > 0, remainingBags: remaining, routeId: route.id, pickupDate, reasonCode: remaining > 0 ? "CAPACITY_AVAILABLE" : "CAPACITY_UNAVAILABLE" };
  });
  tool("search_baggage_policies", "Retrieve extractive policy passages with source references.", z.object({ query: z.string().min(2), limit: z.number().int().min(1).max(10).optional() }), async ({ query, limit }: { query: string; limit?: number }) => searchPolicies(query, limit));
  tool("quote_baggage_delivery", "Recheck eligibility and calculate a demonstration delivery price.", requestSchema, async (args: AvailabilityRequest) => {
    const eligibility = await evaluateAvailability(args);
    if (!eligibility.available) return { available: false, eligibility };
    const data = await getOperationalData(); const route = data.routes.find(item => item.id === eligibility.routeId)!;
    const quote = await issueQuote(args, route.pricePerBag * args.bagCount, route.currency, route.pricePerBag);
    return { available: true, ...quote, eligibility };
  });
  tool("create_baggage_booking", "Create an idempotent courier booking only with a one-time confirmation token issued by the traveler-facing app after explicit quote confirmation.", z.object({ idempotencyKey: z.string().min(8), confirmationToken: z.string().min(8), request: requestSchema }), async ({ idempotencyKey, confirmationToken, request }: { idempotencyKey: string; confirmationToken: string; request: AvailabilityRequest }) => {
    const prior = productionMode() ? (await remoteListBookings()).find(item => item.idempotencyKey === idempotencyKey) : await findBookingByIdempotencyKey(idempotencyKey);
    if (prior) return { booking: prior, reused: true };
    const quote = await getQuote(idempotencyKey);
    if (!quote || Date.parse(quote.expiresAt) < Date.now()) throw new Error("QUOTE_INVALID_OR_EXPIRED");
    if (JSON.stringify(quote.request) !== JSON.stringify(request)) throw new Error("QUOTE_REQUEST_MISMATCH");
    if (!quote.confirmationToken || quote.confirmationToken !== confirmationToken) throw new Error("TRAVELER_CONFIRMATION_REQUIRED");
    const eligibility = await evaluateAvailability(request);
    if (!eligibility.available) throw new Error(`Booking rejected: ${eligibility.reasonCode}. ${eligibility.explanation}`);
    const booking = productionMode() ? await remoteCreateBooking(idempotencyKey, request) : (await createBooking(idempotencyKey, confirmationToken, request)).booking;
    if (productionMode()) await markQuoteUsed(idempotencyKey, booking.bookingId);
    else await queueNotification(booking.bookingId, `Booking ${booking.bookingId} confirmed. Pickup is ${eligibility.pickupWindow?.start}–${eligibility.pickupWindow?.end}.`);
    return { booking, eligibility, quote: { amount: quote.amount, currency: quote.currency, perBag: quote.perBag }, reused: false };
  });
  tool("get_baggage_status", "Get a booking and its full status history.", z.object({ bookingId: z.string() }), async ({ bookingId }: { bookingId: string }) => productionMode() ? remoteGetBooking(bookingId) : getBooking(bookingId));
  tool("list_baggage_bookings", "List local or gateway bookings for the operations dashboard.", z.object({}), async () => productionMode() ? remoteListBookings() : listBookings());
  tool("update_baggage_status", "Advance a mock booking through a valid courier tracking transition.", z.object({ bookingId: z.string(), status: z.enum(["PICKUP_SCHEDULED", "PICKED_UP", "IN_TRANSIT", "DELIVERED", "DELAYED", "CANCELLED"]), note: z.string().min(1) }), async ({ bookingId, status, note }: { bookingId: string; status: BookingStatus; note: string }) => productionMode() ? remoteUpdateBooking(bookingId, status) : updateBookingStatus(bookingId, status, note));
  tool("send_booking_notification", "Queue a booking notification in the mock outbox or submit it to the operations gateway.", z.object({ bookingId: z.string(), message: z.string().min(1) }), async ({ bookingId, message }: { bookingId: string; message: string }) => productionMode() ? remoteSendNotification(bookingId, message) : queueNotification(bookingId, message));
  tool("list_booking_notifications", "List queued notifications, optionally filtered by booking.", z.object({ bookingId: z.string().optional() }), async ({ bookingId }: { bookingId?: string }) => productionMode() ? remoteListNotifications(bookingId) : listNotifications(bookingId));
  tool("get_operations_overview", "Return aggregate route capacity, booking counts, and queued notifications.", z.object({}), async () => {
    const [data, bookings, notifications] = await Promise.all([getOperationalData(), productionMode() ? remoteListBookings() : listBookings(), productionMode() ? remoteListNotifications() : listNotifications()]);
    const routeCapacity = await Promise.all(data.routes.map(async route => {
      const remaining = productionMode() ? route.capacityRemaining ?? route.capacity : await capacityRemaining(route.id, route.capacity);
      return { routeId: route.id, airportCode: route.airportCode, capacity: route.capacity, remaining, reserved: route.capacity - remaining };
    }));
    return { routeCapacity, bookingCount: bookings.length, bookingsByStatus: Object.fromEntries([...new Set(bookings.map(booking => booking.status))].map(status => [status, bookings.filter(booking => booking.status === status).length])), queuedNotifications: notifications.length };
  });
  return server;
}

export const startMcpStdio = () => {
  const handle = serveStdio(createServer);
  console.error("GateCarry MCP server listening on stdio.");
  return handle;
};

if (process.argv[1]?.replaceAll("\\", "/").endsWith("/mcp/server.js")) startMcpStdio();
