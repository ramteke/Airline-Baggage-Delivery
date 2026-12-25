import { z } from "zod/v4";
import { mockOperationalData } from "../domain/availability.js";
import { listAirportServiceCatalog } from "../domain/database.js";
import type { AvailabilityRequest, Booking, OperationalData } from "../domain/types.js";

const operationalDataSchema = z.object({
  hotels: z.array(z.object({ id: z.string(), name: z.string(), city: z.string(), timezone: z.string(), serviceAirports: z.record(z.string(), z.array(z.string())) })),
  airports: z.array(z.object({ code: z.string(), name: z.string(), terminals: z.array(z.string()) })),
  routes: z.array(z.object({ id: z.string(), hotelId: z.string(), airportCode: z.string(), pickupStart: z.string(), pickupEnd: z.string(), estimatedArrival: z.string(), cutoff: z.string(), capacity: z.number(), capacityRemaining: z.number().optional(), pricePerBag: z.number(), currency: z.string() }))
});

export type QuoteData = { amount: number; currency: string; perBag: number };
const mode = process.env.GATECARRY_MODE ?? "mock";
const baseUrl = process.env.GATECARRY_OPERATIONS_URL?.replace(/\/$/, "");
const bearer = process.env.GATECARRY_OPERATIONS_TOKEN;

if (mode !== "mock" && mode !== "production") throw new Error("GATECARRY_MODE must be 'mock' or 'production'.");
if (mode === "production") {
  if (!baseUrl || !bearer) throw new Error("Production mode requires GATECARRY_OPERATIONS_URL and GATECARRY_OPERATIONS_TOKEN.");
  const url = new URL(baseUrl);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "::1"].includes(url.hostname))) throw new Error("The operations gateway must use HTTPS (HTTP is allowed only for localhost).");
}

export class OperationsGatewayError extends Error {
  constructor(readonly status: number) {
    super(`Operations gateway returned HTTP ${status}.`);
    this.name = "OperationsGatewayError";
  }

  get isBusinessRejection(): boolean { return this.status === 400 || this.status === 422; }
}

async function gateway<T>(path: string, init: RequestInit = {}, idempotencyKey?: string): Promise<T> {
  if (mode !== "production" || !baseUrl || !bearer) throw new Error("Operations gateway is not configured.");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      signal: controller.signal,
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}), ...init.headers }
    });
    if (!response.ok) throw new OperationsGatewayError(response.status);
    return await response.json() as T;
  } finally { clearTimeout(timer); }
}

export async function authorizeTool(toolName: string): Promise<void> {
  if (mode === "mock") return;
  const result = await gateway<{ allowed: boolean }>("/v1/authorize", { method: "POST", body: JSON.stringify({ toolName }) });
  if (!result.allowed) throw new Error(`Tool authorization denied: ${toolName}.`);
}

export async function getOperationalData(): Promise<OperationalData> {
  if (mode === "mock") {
    const configuredTerminals = new Map(mockOperationalData.airports.map(airport => [airport.code, airport.terminals]));
    return {
      ...mockOperationalData,
      airports: listAirportServiceCatalog().map(airport => ({
        code: airport.code,
        name: airport.name,
        terminals: configuredTerminals.get(airport.code) ?? []
      }))
    };
  }
  return operationalDataSchema.parse(await gateway<unknown>("/v1/availability-data"));
}

export function productionMode(): boolean { return mode === "production"; }

export async function remoteCreateBooking(idempotencyKey: string, request: AvailabilityRequest): Promise<Booking> {
  return gateway<Booking>("/v1/bookings", { method: "POST", body: JSON.stringify(request) }, idempotencyKey);
}
export async function remoteGetBooking(bookingId: string): Promise<Booking> { return gateway<Booking>(`/v1/bookings/${encodeURIComponent(bookingId)}`); }
export async function remoteListBookings(): Promise<Booking[]> { return gateway<Booking[]>("/v1/bookings"); }
export async function remoteUpdateBooking(bookingId: string, status: string, idempotencyKey: string): Promise<Booking> {
  return gateway<Booking>(`/v1/bookings/${encodeURIComponent(bookingId)}/status`, { method: "PATCH", body: JSON.stringify({ status }) }, idempotencyKey);
}
export async function remoteSendNotification(bookingId: string, message: string, idempotencyKey?: string): Promise<Notification> {
  return gateway<Notification>("/v1/notifications", { method: "POST", body: JSON.stringify({ bookingId, message }) }, idempotencyKey);
}
