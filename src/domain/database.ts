import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Booking, DeliveryQuote, Notification } from "./types.js";
import type { ExecutionTraceSnapshot } from "./execution-trace.js";

type SqlRow = Record<string, unknown>;
type LegacyBookingFile = { bookings?: Booking[]; quotes?: DeliveryQuote[]; notifications?: Notification[] };
type LegacyWorkflowFile = { runs?: ExecutionTraceSnapshot[] };

const databasePath = resolve(process.env.GATECARRY_DB_PATH ?? ".data/gatecarry.sqlite3");
const legacyBookingPath = resolve(process.env.GATECARRY_DATA_PATH ?? ".data/bookings.json");
const legacyWorkflowPath = resolve(process.env.GATECARRY_WORKFLOW_HISTORY_PATH ?? ".data/workflow-history.json");
const legacySettingsPath = resolve(".data/gatecarry-settings.json");

mkdirSync(dirname(databasePath), { recursive: true });
export const db = new DatabaseSync(databasePath);
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA foreign_keys = ON;");
db.exec("PRAGMA busy_timeout = 5000;");
db.exec(`
  CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS app_settings (
    setting_key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS quotes (
    quote_id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    request_json TEXT NOT NULL,
    amount REAL NOT NULL,
    currency TEXT NOT NULL,
    per_bag REAL NOT NULL,
    confirmation_token TEXT,
    booking_id TEXT
  );
  CREATE TABLE IF NOT EXISTS bookings (
    booking_id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    status TEXT NOT NULL,
    request_json TEXT NOT NULL,
    quote_json TEXT NOT NULL,
    pickup_instructions TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_bookings_status_created ON bookings(status, created_at);
  CREATE INDEX IF NOT EXISTS idx_bookings_airport_day ON bookings(
    UPPER(json_extract(request_json, '$.airportCode')),
    json_extract(request_json, '$.pickupDate')
  );
  CREATE TABLE IF NOT EXISTS booking_status_history (
    booking_id TEXT NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
    sequence INTEGER NOT NULL,
    status TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    note TEXT NOT NULL,
    PRIMARY KEY (booking_id, sequence)
  );
  CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    booking_id TEXT NOT NULL REFERENCES bookings(booking_id),
    message TEXT NOT NULL,
    created_at TEXT NOT NULL,
    status TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS workflow_runs (
    run_id TEXT PRIMARY KEY,
    event TEXT NOT NULL,
    started_at TEXT NOT NULL,
    completed_at TEXT NOT NULL,
    status TEXT NOT NULL,
    summary TEXT NOT NULL,
    step_count INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS workflow_events (
    run_id TEXT NOT NULL REFERENCES workflow_runs(run_id) ON DELETE CASCADE,
    sequence INTEGER NOT NULL,
    occurred_at TEXT NOT NULL,
    stage TEXT NOT NULL,
    event_type TEXT NOT NULL,
    status TEXT NOT NULL,
    component_type TEXT NOT NULL,
    actor TEXT NOT NULL,
    recipient TEXT,
    recorded_by TEXT NOT NULL,
    summary TEXT NOT NULL,
    input_json TEXT,
    output_json TEXT,
    forwarded_input_json TEXT,
    PRIMARY KEY (run_id, sequence)
  );
  CREATE INDEX IF NOT EXISTS idx_workflow_runs_started ON workflow_runs(started_at DESC);
`);

function readLegacy<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function jsonOrNull(value: unknown): string | null {
  return value === undefined ? null : JSON.stringify(value);
}

function migrateLegacyJson(): void {
  if (db.prepare("SELECT 1 FROM schema_migrations WHERE name = ?").get("json-to-sqlite-v1")) return;
  const legacyBookings = readLegacy<LegacyBookingFile>(legacyBookingPath);
  const legacyWorkflow = readLegacy<LegacyWorkflowFile>(legacyWorkflowPath);
  const migrate = () => withTransaction(() => {
    const insertQuote = db.prepare(`INSERT OR IGNORE INTO quotes
      (quote_id, created_at, expires_at, request_json, amount, currency, per_bag, confirmation_token, booking_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const quote of legacyBookings?.quotes ?? []) {
      insertQuote.run(quote.quoteId, quote.createdAt, quote.expiresAt, JSON.stringify(quote.request), quote.amount,
        quote.currency, quote.perBag, quote.confirmationToken ?? null, quote.bookingId ?? null);
    }

    const insertBooking = db.prepare(`INSERT OR IGNORE INTO bookings
      (booking_id, idempotency_key, created_at, status, request_json, quote_json, pickup_instructions)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const insertStatus = db.prepare(`INSERT OR IGNORE INTO booking_status_history
      (booking_id, sequence, status, occurred_at, note) VALUES (?, ?, ?, ?, ?)`);
    for (const booking of legacyBookings?.bookings ?? []) {
      insertBooking.run(booking.bookingId, booking.idempotencyKey, booking.createdAt, booking.status,
        JSON.stringify(booking.request), JSON.stringify(booking.quote), booking.pickupInstructions);
      booking.statusHistory.forEach((item, index) => insertStatus.run(booking.bookingId, index + 1, item.status, item.at, item.note));
    }

    const insertNotification = db.prepare(`INSERT OR IGNORE INTO notifications
      (id, booking_id, message, created_at, status) VALUES (?, ?, ?, ?, ?)`);
    for (const notification of legacyBookings?.notifications ?? []) {
      insertNotification.run(notification.id, notification.bookingId, notification.message, notification.createdAt, notification.status);
    }

    const insertRun = db.prepare(`INSERT OR IGNORE INTO workflow_runs
      (run_id, event, started_at, completed_at, status, summary, step_count) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const insertEvent = db.prepare(`INSERT OR IGNORE INTO workflow_events
      (run_id, sequence, occurred_at, stage, event_type, status, component_type, actor, recipient, recorded_by,
       summary, input_json, output_json, forwarded_input_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const run of legacyWorkflow?.runs ?? []) {
      insertRun.run(run.runId, run.event, run.startedAt, run.completedAt, run.status, run.summary, run.stepCount);
      for (const step of run.steps ?? []) {
        insertEvent.run(run.runId, step.number, step.timestamp ?? run.startedAt, step.stage ?? step.category ?? "WORKFLOW",
          step.type ?? step.action, step.status?.toUpperCase() ?? "COMPLETED", step.category ?? "Workflow",
          step.handler, step.forwardedTo ?? null, step.recordedBy ?? "GateCarry execution trace", step.action,
          jsonOrNull(step.input), jsonOrNull(step.output), jsonOrNull(step.forwardedInput));
      }
    }
    db.prepare("INSERT INTO schema_migrations(name, applied_at) VALUES (?, ?)").run("json-to-sqlite-v1", new Date().toISOString());
  });
  migrate();
}

migrateLegacyJson();

function migrateLegacySettings(): void {
  if (db.prepare("SELECT 1 FROM app_settings WHERE setting_key = ?").get("model_settings")) return;
  const legacySettings = readLegacy<Record<string, unknown>>(legacySettingsPath);
  if (!legacySettings) return;
  withTransaction(() => {
    db.prepare("INSERT OR IGNORE INTO app_settings(setting_key, value_json, updated_at) VALUES (?, ?, ?)")
      .run("model_settings", JSON.stringify(legacySettings), new Date().toISOString());
  });
}

migrateLegacySettings();

function migrateJapanAirportCatalog(): void {
  const version = "japan-airport-catalog-v1";
  withTransaction(() => {
    if (db.prepare("SELECT 1 FROM schema_migrations WHERE name = ?").get(version)) return;
    db.exec(`
      CREATE TABLE airport_service_policies (
        version TEXT PRIMARY KEY,
        time_zone TEXT NOT NULL,
        daily_request_limit INTEGER NOT NULL CHECK (daily_request_limit > 0),
        max_hold_hours INTEGER NOT NULL CHECK (max_hold_hours > 0),
        currency TEXT NOT NULL,
        first_day_price INTEGER NOT NULL CHECK (first_day_price >= 0),
        extra_day_price INTEGER NOT NULL CHECK (extra_day_price >= 0)
      );
      CREATE TABLE airport_service_catalog (
        airport_code TEXT PRIMARY KEY CHECK (airport_code GLOB '[A-Z][A-Z][A-Z]'),
        name TEXT NOT NULL,
        market TEXT NOT NULL,
        policy_version TEXT NOT NULL REFERENCES airport_service_policies(version)
      );
      CREATE TABLE airport_departure_template_slots (
        policy_version TEXT NOT NULL REFERENCES airport_service_policies(version),
        minute_of_day INTEGER NOT NULL CHECK (minute_of_day BETWEEN 0 AND 1439),
        PRIMARY KEY (policy_version, minute_of_day)
      );
    `);
    db.prepare(`INSERT INTO airport_service_policies
      (version, time_zone, daily_request_limit, max_hold_hours, currency, first_day_price, extra_day_price)
      VALUES (?, 'Asia/Tokyo', 30, 48, 'JPY', 5000, 2000)`).run(version);

    // FY2025 passenger ranking: Kansai Airports' KIX overview, domestic major airport comparison.
    const airports = [
      ["HND", "Haneda Airport", "Tokyo"],
      ["NRT", "Narita International Airport", "Tokyo"],
      ["KIX", "Kansai International Airport", "Osaka / Kansai"],
      ["FUK", "Fukuoka Airport", "Fukuoka"],
      ["CTS", "New Chitose Airport", "Sapporo"],
      ["OKA", "Naha Airport", "Okinawa"],
      ["ITM", "Osaka International Airport (Itami)", "Osaka / Kansai"],
      ["NGO", "Chubu Centrair International Airport", "Nagoya"]
    ] as const;
    const insertAirport = db.prepare("INSERT INTO airport_service_catalog (airport_code, name, market, policy_version) VALUES (?, ?, ?, ?)");
    for (const [code, name, market] of airports) insertAirport.run(code, name, market, version);

    // Shared planning template, not a real airline timetable or a courier schedule.
    const insertSlot = db.prepare("INSERT INTO airport_departure_template_slots (policy_version, minute_of_day) VALUES (?, ?)");
    for (let hour = 5; hour <= 22; hour += 2) insertSlot.run(version, hour * 60);

    db.prepare("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)").run(version, new Date().toISOString());
  });
}

migrateJapanAirportCatalog();

function migrateSharedAirportDailySlots(): void {
  const version = "shared-airport-daily-slots-v2";
  withTransaction(() => {
    if (db.prepare("SELECT 1 FROM schema_migrations WHERE name = ?").get(version)) return;
    const policyColumns = db.prepare("PRAGMA table_info(airport_service_policies)").all() as { name: string }[];
    if (policyColumns.some(column => column.name === "holding_bag_limit")) {
      db.exec("ALTER TABLE airport_service_policies DROP COLUMN holding_bag_limit");
    }
    db.exec(`CREATE TABLE physical_slot_reservations (
        reservation_id TEXT PRIMARY KEY,
        airport_code TEXT NOT NULL REFERENCES airport_service_catalog(airport_code),
        service_date TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`);
    db.exec("CREATE INDEX idx_physical_slots_airport_day ON physical_slot_reservations(airport_code, service_date)");
    db.prepare("INSERT INTO schema_migrations(name, applied_at) VALUES (?, ?)")
      .run(version, new Date().toISOString());
  });
}

migrateSharedAirportDailySlots();

function migrateUnifiedAirportRequestSlots(): void {
  const version = "unified-airport-request-slots-v3";
  withTransaction(() => {
    if (db.prepare("SELECT 1 FROM schema_migrations WHERE name = ?").get(version)) return;
    db.exec(`
      CREATE TABLE airport_request_slots (
        slot_id TEXT PRIMARY KEY,
        airport_code TEXT NOT NULL REFERENCES airport_service_catalog(airport_code),
        service_date TEXT NOT NULL,
        channel TEXT NOT NULL CHECK (channel IN ('ONLINE', 'IN_PERSON')),
        reference_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(channel, reference_id)
      );
      CREATE INDEX idx_airport_request_slots_day
        ON airport_request_slots(airport_code, service_date, channel);
      INSERT INTO airport_request_slots(slot_id, airport_code, service_date, channel, reference_id, created_at)
      SELECT 'ONLINE:' || idempotency_key,
        UPPER(json_extract(request_json, '$.airportCode')),
        json_extract(request_json, '$.pickupDate'), 'ONLINE', idempotency_key, created_at
      FROM bookings
      WHERE json_extract(request_json, '$.airportCode') IS NOT NULL
        AND json_extract(request_json, '$.pickupDate') IS NOT NULL
        AND UPPER(json_extract(request_json, '$.airportCode')) IN (SELECT airport_code FROM airport_service_catalog);
      INSERT INTO airport_request_slots(slot_id, airport_code, service_date, channel, reference_id, created_at)
      SELECT 'IN_PERSON:' || reservation_id, airport_code, service_date,
        'IN_PERSON', reservation_id, created_at
      FROM physical_slot_reservations;
    `);
    db.prepare("INSERT INTO schema_migrations(name, applied_at) VALUES (?, ?)")
      .run(version, new Date().toISOString());
  });
}

migrateUnifiedAirportRequestSlots();

function migrateDurableBookingOperations(): void {
  const version = "durable-booking-operations-v4";
  withTransaction(() => {
    if (db.prepare("SELECT 1 FROM schema_migrations WHERE name = ?").get(version)) return;
    db.exec(`
      CREATE TABLE notification_outbox (
        id TEXT PRIMARY KEY,
        dedupe_key TEXT NOT NULL UNIQUE,
        booking_id TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('PENDING_BOOKING', 'QUEUED', 'SENT', 'FAILED')),
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT
      );
      CREATE INDEX idx_notification_outbox_status_created
        ON notification_outbox(status, created_at);
      CREATE TABLE booking_operations (
        idempotency_key TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('PENDING', 'CONFIRMED', 'UNKNOWN')),
        booking_id TEXT,
        updated_at TEXT NOT NULL,
        last_error TEXT
      );
      INSERT OR IGNORE INTO notification_outbox
        (id, dedupe_key, booking_id, message, created_at, status)
      SELECT id, 'legacy:' || id, booking_id, message, created_at, status
      FROM notifications;
    `);
    db.prepare("INSERT INTO schema_migrations(name, applied_at) VALUES (?, ?)")
      .run(version, new Date().toISOString());
  });
}

migrateDurableBookingOperations();

function migrateNotificationRetrySchedule(): void {
  const version = "notification-retry-schedule-v5";
  withTransaction(() => {
    if (db.prepare("SELECT 1 FROM schema_migrations WHERE name = ?").get(version)) return;
    const columns = db.prepare("PRAGMA table_info(notification_outbox)").all() as { name: string }[];
    if (!columns.some(column => column.name === "next_attempt_at")) {
      db.exec("ALTER TABLE notification_outbox ADD COLUMN next_attempt_at TEXT");
    }
    db.exec("UPDATE notification_outbox SET next_attempt_at = created_at WHERE next_attempt_at IS NULL");
    db.prepare("INSERT INTO schema_migrations(name, applied_at) VALUES (?, ?)")
      .run(version, new Date().toISOString());
  });
}

migrateNotificationRetrySchedule();

export function withTransaction<T>(operation: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function parseJson<T>(value: unknown): T {
  if (typeof value !== "string") throw new Error("Invalid JSON stored in GateCarry database.");
  return JSON.parse(value) as T;
}

export function asSqlRow(value: unknown): SqlRow {
  return value as SqlRow;
}

export function listAirportServiceCatalog(): { code: string; name: string; market: string }[] {
  return db.prepare(`SELECT airport_code AS code, name, market FROM airport_service_catalog
    ORDER BY CASE airport_code WHEN 'HND' THEN 0 WHEN 'NRT' THEN 1 ELSE 2 END, name`)
    .all() as { code: string; name: string; market: string }[];
}
