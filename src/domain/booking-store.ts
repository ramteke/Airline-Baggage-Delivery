import { randomUUID } from "node:crypto";
import type { AvailabilityRequest, Booking, BookingStatus, DeliveryQuote, Notification } from "./types.js";
import { asSqlRow, db, parseJson, withTransaction } from "./database.js";
import { findHotel, findRoute } from "./availability.js";

function quoteFromRow(value: unknown): DeliveryQuote {
  const row = asSqlRow(value);
  return {
    quoteId: String(row.quote_id),
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
    request: parseJson<AvailabilityRequest>(row.request_json),
    amount: Number(row.amount),
    currency: String(row.currency),
    perBag: Number(row.per_bag),
    ...(row.confirmation_token ? { confirmationToken: String(row.confirmation_token) } : {}),
    ...(row.booking_id ? { bookingId: String(row.booking_id) } : {})
  };
}

function bookingFromRow(value: unknown): Booking {
  const row = asSqlRow(value);
  const bookingId = String(row.booking_id);
  const history = db.prepare(`SELECT status, occurred_at, note FROM booking_status_history
    WHERE booking_id = ? ORDER BY sequence`).all(bookingId) as unknown as Record<string, unknown>[];
  return {
    bookingId,
    idempotencyKey: String(row.idempotency_key),
    createdAt: String(row.created_at),
    status: String(row.status) as BookingStatus,
    statusHistory: history.map(item => ({ status: String(item.status) as BookingStatus, at: String(item.occurred_at), note: String(item.note) })),
    request: parseJson<AvailabilityRequest>(row.request_json),
    quote: parseJson<Booking["quote"]>(row.quote_json),
    pickupInstructions: String(row.pickup_instructions)
  };
}

export async function listBookings(): Promise<Booking[]> {
  const rows = db.prepare("SELECT * FROM bookings ORDER BY created_at, booking_id").all() as unknown as Record<string, unknown>[];
  return rows.map(bookingFromRow);
}

export async function getBooking(bookingId: string): Promise<Booking | undefined> {
  const row = db.prepare("SELECT * FROM bookings WHERE booking_id = ?").get(bookingId);
  return row ? bookingFromRow(row) : undefined;
}

export async function findBookingByIdempotencyKey(idempotencyKey: string): Promise<Booking | undefined> {
  const row = db.prepare("SELECT * FROM bookings WHERE idempotency_key = ?").get(idempotencyKey);
  return row ? bookingFromRow(row) : undefined;
}

export async function capacityRemaining(routeId: string, capacity: number, pickupDate?: string): Promise<number> {
  const activeStatuses: BookingStatus[] = ["BOOKED", "PICKUP_SCHEDULED", "PICKED_UP", "IN_TRANSIT", "DELAYED"];
  const rows = db.prepare(`SELECT request_json FROM bookings WHERE status IN (${activeStatuses.map(() => "?").join(",")})`).all(...activeStatuses) as unknown as Record<string, unknown>[];
  const used = rows.reduce((sum, row) => {
    const request = parseJson<AvailabilityRequest>(row.request_json);
    const hotel = findHotel(request.hotelName);
    return sum + (hotel && (!pickupDate || request.pickupDate === pickupDate) && findRoute(hotel.id, request.airportCode)?.id === routeId ? request.bagCount : 0);
  }, 0);
  return Math.max(0, capacity - used);
}

export async function issueQuote(request: AvailabilityRequest, amount: number, currency: string, perBag: number): Promise<DeliveryQuote> {
  const createdAt = new Date();
  const quote: DeliveryQuote = {
    quoteId: randomUUID(),
    createdAt: createdAt.toISOString(),
    expiresAt: new Date(createdAt.getTime() + 15 * 60_000).toISOString(),
    request, amount, currency, perBag
  };
  db.prepare(`INSERT INTO quotes(quote_id, created_at, expires_at, request_json, amount, currency, per_bag)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(quote.quoteId, quote.createdAt, quote.expiresAt, JSON.stringify(request), amount, currency, perBag);
  return quote;
}

export async function getQuote(quoteId: string): Promise<DeliveryQuote | undefined> {
  const row = db.prepare("SELECT * FROM quotes WHERE quote_id = ?").get(quoteId);
  return row ? quoteFromRow(row) : undefined;
}

export async function confirmQuote(quoteId: string, request: AvailabilityRequest): Promise<string> {
  return withTransaction(() => {
    const row = db.prepare("SELECT * FROM quotes WHERE quote_id = ?").get(quoteId);
    if (!row) throw new Error("QUOTE_INVALID_OR_EXPIRED");
    const quote = quoteFromRow(row);
    if (Date.parse(quote.expiresAt) < Date.now() || quote.bookingId) throw new Error("QUOTE_INVALID_OR_EXPIRED");
    if (JSON.stringify(quote.request) !== JSON.stringify(request)) throw new Error("QUOTE_REQUEST_MISMATCH");
    const token = quote.confirmationToken ?? randomUUID();
    db.prepare("UPDATE quotes SET confirmation_token = ? WHERE quote_id = ?").run(token, quoteId);
    return token;
  });
}

export async function markQuoteUsed(quoteId: string, bookingId: string): Promise<void> {
  db.prepare("UPDATE quotes SET booking_id = ? WHERE quote_id = ?").run(bookingId, quoteId);
}

export async function createBooking(idempotencyKey: string, confirmationToken: string, request: AvailabilityRequest): Promise<{ booking: Booking; created: boolean }> {
  return withTransaction(() => {
    const priorRow = db.prepare("SELECT * FROM bookings WHERE idempotency_key = ?").get(idempotencyKey);
    if (priorRow) return { booking: bookingFromRow(priorRow), created: false };
    const quoteRow = db.prepare("SELECT * FROM quotes WHERE quote_id = ?").get(idempotencyKey);
    if (!quoteRow) throw new Error("QUOTE_INVALID_OR_EXPIRED");
    const quote = quoteFromRow(quoteRow);
    if (quote.bookingId || Date.parse(quote.expiresAt) < Date.now()) throw new Error("QUOTE_INVALID_OR_EXPIRED");
    if (JSON.stringify(quote.request) !== JSON.stringify(request)) throw new Error("QUOTE_REQUEST_MISMATCH");
    if (!quote.confirmationToken || quote.confirmationToken !== confirmationToken) throw new Error("TRAVELER_CONFIRMATION_REQUIRED");
    const hotel = findHotel(request.hotelName);
    const route = hotel && findRoute(hotel.id, request.airportCode);
    if (!route) throw new Error("ROUTE_UNAVAILABLE");

    const activeStatuses: BookingStatus[] = ["BOOKED", "PICKUP_SCHEDULED", "PICKED_UP", "IN_TRANSIT", "DELAYED"];
    const rows = db.prepare(`SELECT request_json FROM bookings WHERE status IN (${activeStatuses.map(() => "?").join(",")})`).all(...activeStatuses) as unknown as Record<string, unknown>[];
    const alreadyReserved = rows.reduce((sum, row) => {
      const booked = parseJson<AvailabilityRequest>(row.request_json);
      const bookedHotel = findHotel(booked.hotelName);
      return sum + (booked.pickupDate === request.pickupDate && booked.airportCode === request.airportCode && bookedHotel?.id === hotel.id ? booked.bagCount : 0);
    }, 0);
    if (route.capacity - alreadyReserved < request.bagCount) throw new Error("CAPACITY_UNAVAILABLE");

    const now = new Date().toISOString();
    const booking: Booking = {
      bookingId: `BAG-${randomUUID().slice(0, 8).toUpperCase()}`,
      idempotencyKey,
      createdAt: now,
      status: "BOOKED",
      statusHistory: [{ status: "BOOKED", at: now, note: "Booking confirmed by traveler." }],
      request,
      quote: { amount: quote.amount, currency: quote.currency, perBag: quote.perBag },
      pickupInstructions: "Attach one delivery label to each bag. Keep your booking reference available for the hotel pickup team."
    };
    db.prepare(`INSERT INTO bookings(booking_id, idempotency_key, created_at, status, request_json, quote_json, pickup_instructions)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(booking.bookingId, idempotencyKey, now, booking.status,
      JSON.stringify(request), JSON.stringify(booking.quote), booking.pickupInstructions);
    db.prepare(`INSERT INTO booking_status_history(booking_id, sequence, status, occurred_at, note)
      VALUES (?, 1, ?, ?, ?)`).run(booking.bookingId, booking.status, now, booking.statusHistory[0].note);
    db.prepare("UPDATE quotes SET booking_id = ? WHERE quote_id = ?").run(booking.bookingId, idempotencyKey);
    return { booking, created: true };
  });
}

const transitions: Record<BookingStatus, BookingStatus[]> = {
  BOOKED: ["PICKUP_SCHEDULED", "DELIVERED", "CANCELLED"],
  PICKUP_SCHEDULED: ["PICKED_UP", "DELIVERED", "DELAYED", "CANCELLED"],
  PICKED_UP: ["IN_TRANSIT", "DELIVERED", "DELAYED"],
  IN_TRANSIT: ["DELIVERED", "DELAYED"],
  DELAYED: ["PICKUP_SCHEDULED", "PICKED_UP", "IN_TRANSIT", "DELIVERED", "CANCELLED"],
  DELIVERED: [],
  CANCELLED: []
};

export async function updateBookingStatus(bookingId: string, status: BookingStatus, note: string): Promise<Booking> {
  return withTransaction(() => {
    const row = db.prepare("SELECT status FROM bookings WHERE booking_id = ?").get(bookingId) as unknown as { status: string } | undefined;
    if (!row) throw new Error("BOOKING_NOT_FOUND");
    const currentStatus = row.status as BookingStatus;
    if (!transitions[currentStatus].includes(status)) throw new Error(`INVALID_STATUS_TRANSITION:${currentStatus}:${status}`);
    const sequence = db.prepare("SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence FROM booking_status_history WHERE booking_id = ?").get(bookingId) as unknown as { sequence: number };
    const at = new Date().toISOString();
    db.prepare("UPDATE bookings SET status = ? WHERE booking_id = ?").run(status, bookingId);
    db.prepare(`INSERT INTO booking_status_history(booking_id, sequence, status, occurred_at, note)
      VALUES (?, ?, ?, ?, ?)`).run(bookingId, Number(sequence.sequence), status, at, note);
    const updated = db.prepare("SELECT * FROM bookings WHERE booking_id = ?").get(bookingId);
    if (!updated) throw new Error("BOOKING_NOT_FOUND");
    return bookingFromRow(updated);
  });
}

export async function queueNotification(bookingId: string, message: string): Promise<Notification> {
  const booking = db.prepare("SELECT 1 FROM bookings WHERE booking_id = ?").get(bookingId);
  if (!booking) throw new Error("BOOKING_NOT_FOUND");
  const notification: Notification = { id: randomUUID(), bookingId, message, createdAt: new Date().toISOString(), status: "QUEUED" };
  db.prepare("INSERT INTO notifications(id, booking_id, message, created_at, status) VALUES (?, ?, ?, ?, ?)")
    .run(notification.id, notification.bookingId, notification.message, notification.createdAt, notification.status);
  return notification;
}

export async function listNotifications(bookingId?: string): Promise<Notification[]> {
  const rows = bookingId
    ? db.prepare("SELECT * FROM notifications WHERE booking_id = ? ORDER BY created_at").all(bookingId)
    : db.prepare("SELECT * FROM notifications ORDER BY created_at").all();
  return (rows as unknown as Record<string, unknown>[]).map(row => ({
    id: String(row.id), bookingId: String(row.booking_id), message: String(row.message),
    createdAt: String(row.created_at), status: String(row.status) as Notification["status"]
  }));
}
