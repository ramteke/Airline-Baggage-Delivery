import { randomUUID } from "node:crypto";
import type { AvailabilityRequest, AvailabilityResult, Booking, BookingStatus, DeliveryQuote, Notification } from "./types.js";
import { asSqlRow, db, parseJson, withTransaction } from "./database.js";
import { checkAvailability, findHotel, findRoute, mockOperationalData, tokyoNowParts } from "./availability.js";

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

function findBookingByIdempotencyKey(idempotencyKey: string): Booking | undefined {
  const row = db.prepare("SELECT * FROM bookings WHERE idempotency_key = ?").get(idempotencyKey);
  return row ? bookingFromRow(row) : undefined;
}

export function capacityRemaining(routeId: string, capacity: number, pickupDate?: string): number {
  const activeStatuses: BookingStatus[] = ["BOOKED", "PICKUP_SCHEDULED", "PICKED_UP", "IN_TRANSIT", "DELAYED"];
  const rows = db.prepare(`SELECT request_json FROM bookings WHERE status IN (${activeStatuses.map(() => "?").join(",")})`).all(...activeStatuses) as unknown as Record<string, unknown>[];
  const used = rows.reduce((sum, row) => {
    const request = parseJson<AvailabilityRequest>(row.request_json);
    const hotel = findHotel(request.hotelName);
    return sum + (hotel && (!pickupDate || request.pickupDate === pickupDate) && findRoute(hotel.id, request.airportCode)?.id === routeId ? request.bagCount : 0);
  }, 0);
  return Math.max(0, capacity - used);
}

export function getAirportBookingSlots(airportCode: string, serviceDate: string) {
  const code = airportCode.toUpperCase();
  // Local courier routes arrive on the pickup date (JST). Count persisted bookings, not quotes or active status alone.
  const row = db.prepare(`SELECT p.daily_request_limit AS slot_limit,
    (SELECT COUNT(*) FROM airport_request_slots
      WHERE airport_code = a.airport_code AND service_date = ? AND channel = 'ONLINE') AS virtual_confirmed,
    (SELECT COUNT(*) FROM airport_request_slots
      WHERE airport_code = a.airport_code AND service_date = ? AND channel = 'IN_PERSON') AS physical_confirmed
    FROM airport_service_catalog a
    JOIN airport_service_policies p ON p.version = a.policy_version
    WHERE a.airport_code = ?`).get(serviceDate, serviceDate, code) as {
      slot_limit: number;
      virtual_confirmed: number;
      physical_confirmed: number;
    } | undefined;
  if (!row) return undefined;
  const confirmed = row.virtual_confirmed + row.physical_confirmed;
  return {
    airportCode: code,
    serviceDate,
    limit: row.slot_limit,
    confirmed,
    virtualConfirmed: row.virtual_confirmed,
    physicalConfirmed: row.physical_confirmed,
    remaining: Math.max(0, row.slot_limit - confirmed)
  };
}

function reserveAirportRequestSlotInTransaction(
  airportCode: string,
  serviceDate: string,
  channel: "ONLINE" | "IN_PERSON",
  referenceId: string,
  allowOverLimit = false
) {
  const prior = db.prepare(`SELECT slot_id FROM airport_request_slots
    WHERE channel = ? AND reference_id = ?`).get(channel, referenceId);
  if (prior) return getAirportBookingSlots(airportCode, serviceDate);
  const slots = getAirportBookingSlots(airportCode, serviceDate);
  if (!slots) throw new Error("AIRPORT_UNSUPPORTED");
  if (slots.remaining < 1 && !allowOverLimit) throw new Error("AIRPORT_DAILY_LIMIT_REACHED");
  db.prepare(`INSERT INTO airport_request_slots
    (slot_id, airport_code, service_date, channel, reference_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .run(`${channel}:${referenceId}`, slots.airportCode, serviceDate, channel, referenceId, new Date().toISOString());
  return getAirportBookingSlots(slots.airportCode, serviceDate);
}

export function recordPhysicalAirportBooking(airportCode: string, serviceDate: string, reservationId: string = randomUUID()) {
  return withTransaction(() => {
    const slots = reserveAirportRequestSlotInTransaction(airportCode, serviceDate, "IN_PERSON", reservationId);
    if (!slots) throw new Error("AIRPORT_UNSUPPORTED");
    return { reservationId, slots };
  });
}

export function removePhysicalAirportBooking(reservationId: string) {
  return withTransaction(() => {
    const row = db.prepare(`SELECT airport_code, service_date FROM airport_request_slots
      WHERE channel = 'IN_PERSON' AND reference_id = ?`).get(reservationId) as { airport_code: string; service_date: string } | undefined;
    if (!row) throw new Error("PHYSICAL_RESERVATION_NOT_FOUND");
    db.prepare("DELETE FROM airport_request_slots WHERE channel = 'IN_PERSON' AND reference_id = ?").run(reservationId);
    return getAirportBookingSlots(row.airport_code, row.service_date)!;
  });
}

export function getPhysicalAirportBooking(reservationId: string) {
  const row = db.prepare(`SELECT airport_code, service_date FROM airport_request_slots
    WHERE channel = 'IN_PERSON' AND reference_id = ?`).get(reservationId) as { airport_code: string; service_date: string } | undefined;
  if (!row) return { status: "NOT_FOUND", reservationId };
  return {
    status: "CONFIRMED",
    reservationId,
    slots: getAirportBookingSlots(row.airport_code, row.service_date)
  };
}

export function beginRemoteBookingOperation(idempotencyKey: string, message: string, airportCode: string, serviceDate: string, allowOverLimit = false): void {
  withTransaction(() => {
    reserveAirportRequestSlotInTransaction(airportCode, serviceDate, "ONLINE", idempotencyKey, allowOverLimit);
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO booking_operations(idempotency_key, status, updated_at)
      VALUES (?, 'PENDING', ?)
      ON CONFLICT(idempotency_key) DO UPDATE SET status='PENDING', updated_at=excluded.updated_at, last_error=NULL`)
      .run(idempotencyKey, now);
    db.prepare(`INSERT OR IGNORE INTO notification_outbox
      (id, dedupe_key, booking_id, message, created_at, status)
      VALUES (?, ?, ?, ?, ?, 'PENDING_BOOKING')`)
      .run(randomUUID(), `booking-confirmation:${idempotencyKey}`, idempotencyKey, message, now);
  });
}

export function confirmRemoteBookingOperation(idempotencyKey: string, booking: Booking): void {
  withTransaction(() => {
    const now = new Date().toISOString();
    reserveAirportRequestSlotInTransaction(booking.request.airportCode, booking.request.pickupDate, "ONLINE", idempotencyKey, true);
    const prior = db.prepare("SELECT booking_id FROM bookings WHERE idempotency_key = ?").get(idempotencyKey);
    if (!prior) {
      db.prepare(`INSERT INTO bookings(booking_id, idempotency_key, created_at, status, request_json, quote_json, pickup_instructions)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(booking.bookingId, idempotencyKey, booking.createdAt, booking.status, JSON.stringify(booking.request),
          JSON.stringify(booking.quote), booking.pickupInstructions);
      const insertStatus = db.prepare(`INSERT OR IGNORE INTO booking_status_history
        (booking_id, sequence, status, occurred_at, note) VALUES (?, ?, ?, ?, ?)`);
      booking.statusHistory.forEach((item, index) => insertStatus.run(booking.bookingId, index + 1, item.status, item.at, item.note));
    }
    db.prepare("UPDATE quotes SET booking_id = ? WHERE quote_id = ? AND booking_id IS NULL")
      .run(booking.bookingId, idempotencyKey);
    db.prepare(`INSERT INTO booking_operations(idempotency_key, status, booking_id, updated_at)
      VALUES (?, 'CONFIRMED', ?, ?)
      ON CONFLICT(idempotency_key) DO UPDATE SET status='CONFIRMED', booking_id=excluded.booking_id,
        updated_at=excluded.updated_at, last_error=NULL`)
      .run(idempotencyKey, booking.bookingId, now);
    db.prepare(`INSERT OR IGNORE INTO notification_outbox
      (id, dedupe_key, booking_id, message, created_at, status, next_attempt_at)
      VALUES (?, ?, ?, ?, ?, 'QUEUED', ?)`)
      .run(randomUUID(), `booking-confirmation:${idempotencyKey}`, booking.bookingId,
        `Booking ${booking.bookingId} confirmed.`, now, now);
    db.prepare(`UPDATE notification_outbox SET booking_id = ?, status = 'QUEUED'
      WHERE dedupe_key = ? AND status = 'PENDING_BOOKING'`)
      .run(booking.bookingId, `booking-confirmation:${idempotencyKey}`);
  });
}

export function markRemoteBookingOutcomeUnknown(idempotencyKey: string, message: string): void {
  withTransaction(() => {
    db.prepare(`INSERT INTO booking_operations(idempotency_key, status, updated_at, last_error)
      VALUES (?, 'UNKNOWN', ?, ?)
      ON CONFLICT(idempotency_key) DO UPDATE SET status='UNKNOWN', updated_at=excluded.updated_at,
        last_error=excluded.last_error`)
      .run(idempotencyKey, new Date().toISOString(), message.slice(0, 500));
  });
}

export function rejectRemoteBookingOperation(idempotencyKey: string): void {
  withTransaction(() => {
    db.prepare("DELETE FROM airport_request_slots WHERE channel = 'ONLINE' AND reference_id = ?").run(idempotencyKey);
    db.prepare("DELETE FROM booking_operations WHERE idempotency_key = ?").run(idempotencyKey);
    db.prepare("DELETE FROM notification_outbox WHERE dedupe_key = ? AND status = 'PENDING_BOOKING'")
      .run(`booking-confirmation:${idempotencyKey}`);
  });
}

export function getBookingOperation(idempotencyKey: string) {
  return db.prepare(`SELECT idempotency_key AS idempotencyKey, status, booking_id AS bookingId,
    updated_at AS updatedAt, last_error AS lastError FROM booking_operations WHERE idempotency_key = ?`)
    .get(idempotencyKey) as { idempotencyKey: string; status: "PENDING" | "CONFIRMED" | "UNKNOWN"; bookingId: string | null; updatedAt: string; lastError: string | null } | undefined;
}

type BookingDaySummary = {
  airportCode: string;
  airportName: string;
  serviceDate: string;
  limit: number;
  currency: string | null;
  confirmed: number;
  revenueBookings: number;
  bookedAmount: number;
};

export function getBookingInsights(now = new Date(), operationalRoutes = mockOperationalData.routes) {
  const serviceDates = [tokyoNowParts(now).date, tokyoNowParts(new Date(now.getTime() + 86_400_000)).date];
  // Both tabs read the same snapshot, including days and airports with no bookings.
  const rows = db.prepare(`
    WITH service_days(service_date) AS (VALUES (?), (?))
    SELECT a.airport_code AS airportCode, a.name AS airportName, d.service_date AS serviceDate,
      p.daily_request_limit AS "limit", json_extract(b.quote_json, '$.currency') AS currency,
      COUNT(b.booking_id) AS confirmed,
      COUNT(CASE WHEN b.status <> 'CANCELLED' THEN 1 END) AS revenueBookings,
      COALESCE(SUM(CASE WHEN b.status <> 'CANCELLED' THEN json_extract(b.quote_json, '$.amount') ELSE 0 END), 0) AS bookedAmount
    FROM airport_service_catalog a
    JOIN airport_service_policies p ON p.version = a.policy_version
    CROSS JOIN service_days d
    LEFT JOIN bookings b ON UPPER(json_extract(b.request_json, '$.airportCode')) = a.airport_code
      AND json_extract(b.request_json, '$.pickupDate') = d.service_date
    GROUP BY a.airport_code, a.name, d.service_date, p.daily_request_limit, json_extract(b.quote_json, '$.currency')
    ORDER BY CASE WHEN a.airport_code IN ('HND', 'NRT') THEN 0 ELSE 1 END, a.name, d.service_date, currency
  `).all(...serviceDates) as unknown as BookingDaySummary[];

  const catalog = new Map(rows.map(({ airportCode, airportName, limit }) => [airportCode, { airportCode, airportName, limit }]));
  const airports = [...catalog.values()].map(airport => ({
    ...airport,
    routeConfigured: operationalRoutes.some(route => route.airportCode === airport.airportCode),
    days: serviceDates.map(serviceDate => {
      const slots = getAirportBookingSlots(airport.airportCode, serviceDate);
      const confirmed = slots?.confirmed ?? 0;
      const physicalConfirmed = slots?.physicalConfirmed ?? 0;
      return { serviceDate, remaining: Math.max(0, airport.limit - confirmed), physicalConfirmed };
    })
  }));

  const revenue = serviceDates.map(serviceDate => {
    const totals = new Map<string, number>();
    let bookingCount = 0;
    for (const row of rows) {
      if (row.serviceDate !== serviceDate || row.revenueBookings === 0) continue;
      bookingCount += row.revenueBookings;
      if (row.currency) totals.set(row.currency, (totals.get(row.currency) ?? 0) + row.bookedAmount);
    }
    return { serviceDate, bookingCount, totals: Array.from(totals, ([currency, amount]) => ({ currency, amount })) };
  });

  return { serviceDates, airports, revenue };
}

export function checkLocalAvailability(request: AvailabilityRequest, data = mockOperationalData): AvailabilityResult {
  const result = checkAvailability(request, new Date(), routeId => {
    const route = data.routes.find(item => item.id === routeId);
    return route ? capacityRemaining(route.id, route.capacity, request.pickupDate) : 0;
  }, data);
  if (!result.available) return result;

  const slots = getAirportBookingSlots(result.airportCode, request.pickupDate);
  if (slots?.remaining !== 0) return result;
  return {
    ...result,
    available: false,
    pickupWindow: undefined,
    estimatedArrival: undefined,
    reasonCode: "AIRPORT_DAILY_LIMIT_REACHED",
    explanation: `${slots.airportCode} has reached its ${slots.limit}-booking limit for ${slots.serviceDate} (Japan time). Choose another date or airport.`
  };
}

export async function issueQuote(request: AvailabilityRequest, amount: number, currency: string, perBag: number, quoteId: string = randomUUID()): Promise<DeliveryQuote> {
  const existing = await getQuote(quoteId);
  if (existing) {
    if (JSON.stringify(existing.request) !== JSON.stringify(request)) throw new Error("QUOTE_REQUEST_MISMATCH");
    return existing;
  }
  const createdAt = new Date();
  const quote: DeliveryQuote = {
    quoteId,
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
    if (JSON.stringify(quote.request) !== JSON.stringify(request)) throw new Error("QUOTE_REQUEST_MISMATCH");
    if (quote.bookingId && quote.confirmationToken) return quote.confirmationToken;
    if (Date.parse(quote.expiresAt) < Date.now() || quote.bookingId) throw new Error("QUOTE_INVALID_OR_EXPIRED");
    const token = quote.confirmationToken ?? randomUUID();
    db.prepare("UPDATE quotes SET confirmation_token = ? WHERE quote_id = ?").run(token, quoteId);
    return token;
  });
}

type BookingCreation = { booking: Booking; created: false } | { booking: Booking; created: true; eligibility: AvailabilityResult };

export async function createBooking(idempotencyKey: string, confirmationToken: string, request: AvailabilityRequest): Promise<BookingCreation> {
  return withTransaction(() => {
    const prior = findBookingByIdempotencyKey(idempotencyKey);
    if (prior) return { booking: prior, created: false };
    const quoteRow = db.prepare("SELECT * FROM quotes WHERE quote_id = ?").get(idempotencyKey);
    if (!quoteRow) throw new Error("QUOTE_INVALID_OR_EXPIRED");
    const quote = quoteFromRow(quoteRow);
    if (quote.bookingId || Date.parse(quote.expiresAt) < Date.now()) throw new Error("QUOTE_INVALID_OR_EXPIRED");
    if (JSON.stringify(quote.request) !== JSON.stringify(request)) throw new Error("QUOTE_REQUEST_MISMATCH");
    if (!quote.confirmationToken || quote.confirmationToken !== confirmationToken) throw new Error("TRAVELER_CONFIRMATION_REQUIRED");
    const eligibility = checkLocalAvailability(request);
    if (!eligibility.available) throw new Error(`Booking rejected: ${eligibility.reasonCode}. ${eligibility.explanation}`);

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
    reserveAirportRequestSlotInTransaction(request.airportCode, request.pickupDate, "ONLINE", idempotencyKey);
    db.prepare(`INSERT INTO booking_status_history(booking_id, sequence, status, occurred_at, note)
      VALUES (?, 1, ?, ?, ?)`).run(booking.bookingId, booking.status, now, booking.statusHistory[0].note);
    db.prepare("UPDATE quotes SET booking_id = ? WHERE quote_id = ?").run(booking.bookingId, idempotencyKey);
    db.prepare(`INSERT OR IGNORE INTO notification_outbox
      (id, dedupe_key, booking_id, message, created_at, status, next_attempt_at)
      VALUES (?, ?, ?, ?, ?, 'QUEUED', ?)`)
      .run(randomUUID(), `booking-confirmation:${idempotencyKey}`, booking.bookingId,
        `Booking ${booking.bookingId} confirmed. Pickup is ${eligibility.pickupWindow?.start}–${eligibility.pickupWindow?.end}.`, now, now);
    return { booking, created: true, eligibility };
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
    if (currentStatus === status) {
      const existing = db.prepare("SELECT * FROM bookings WHERE booking_id = ?").get(bookingId);
      if (!existing) throw new Error("BOOKING_NOT_FOUND");
      return bookingFromRow(existing);
    }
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

export async function queueNotification(bookingId: string, message: string, idempotencyKey: string = randomUUID()): Promise<Notification> {
  const existing = db.prepare("SELECT * FROM notification_outbox WHERE dedupe_key = ?").get(idempotencyKey) as Record<string, unknown> | undefined;
  if (existing) return {
    id: String(existing.id), bookingId: String(existing.booking_id), message: String(existing.message),
    createdAt: String(existing.created_at), status: String(existing.status) as Notification["status"]
  };
  const notification: Notification = { id: idempotencyKey, bookingId, message, createdAt: new Date().toISOString(), status: "QUEUED" };
  db.prepare(`INSERT INTO notification_outbox
    (id, dedupe_key, booking_id, message, created_at, status, next_attempt_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(notification.id, idempotencyKey, notification.bookingId, notification.message, notification.createdAt, notification.status, notification.createdAt);
  return notification;
}

export function claimNextNotification(): Notification | undefined {
  return withTransaction(() => {
    const now = new Date().toISOString();
    const row = db.prepare(`SELECT * FROM notification_outbox
      WHERE status = 'QUEUED' AND COALESCE(next_attempt_at, created_at) <= ?
      ORDER BY created_at, id LIMIT 1`).get(now) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    db.prepare("UPDATE notification_outbox SET attempts = attempts + 1 WHERE id = ? AND status = 'QUEUED'")
      .run(String(row.id));
    return {
      id: String(row.id), bookingId: String(row.booking_id), message: String(row.message),
      createdAt: String(row.created_at), status: "QUEUED"
    };
  });
}

export function markNotificationSent(id: string): void {
  db.prepare("UPDATE notification_outbox SET status = 'SENT', last_error = NULL WHERE id = ?").run(id);
}

export function getNotificationOperation(idempotencyKey: string) {
  const row = db.prepare(`SELECT id, booking_id AS bookingId, message, created_at AS createdAt, status,
    attempts, last_error AS lastError FROM notification_outbox WHERE dedupe_key = ?`).get(idempotencyKey) as Record<string, unknown> | undefined;
  return row ? {
    status: "FOUND",
    notification: {
      id: String(row.id), bookingId: String(row.bookingId), message: String(row.message),
      createdAt: String(row.createdAt), status: String(row.status) as Notification["status"]
    },
    attempts: Number(row.attempts),
    lastError: row.lastError ? String(row.lastError) : undefined
  } : { status: "NOT_FOUND", idempotencyKey };
}

export function retryNotification(id: string, error: string): void {
  const row = db.prepare("SELECT attempts FROM notification_outbox WHERE id = ?").get(id) as { attempts: number } | undefined;
  if (!row) return;
  if (row.attempts >= 8) {
    db.prepare("UPDATE notification_outbox SET status = 'FAILED', last_error = ?, next_attempt_at = NULL WHERE id = ?")
      .run(error.slice(0, 500), id);
    return;
  }
  const delayMs = Math.min(300_000, 2 ** Math.min(row.attempts, 8) * 1_000);
  db.prepare(`UPDATE notification_outbox SET status = 'QUEUED', last_error = ?, next_attempt_at = ? WHERE id = ?`)
    .run(error.slice(0, 500), new Date(Date.now() + delayMs).toISOString(), id);
}

export async function listNotifications(bookingId?: string): Promise<Notification[]> {
  const rows = bookingId
    ? db.prepare("SELECT * FROM notification_outbox WHERE booking_id = ? ORDER BY created_at").all(bookingId)
    : db.prepare("SELECT * FROM notification_outbox ORDER BY created_at").all();
  return (rows as unknown as Record<string, unknown>[]).map(row => ({
    id: String(row.id), bookingId: String(row.booking_id), message: String(row.message),
    createdAt: String(row.created_at), status: String(row.status) as Notification["status"]
  }));
}
