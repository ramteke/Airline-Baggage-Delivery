import { airports, hotels, maxBagsPerRequest, maxWeightKgPerRequest, minimumFlightBufferHours, routes } from "../data/mock-data.js";
import type { AvailabilityRequest, AvailabilityResult, Hotel, OperationalData, Route } from "./types.js";

export const mockOperationalData: OperationalData = { hotels, airports, routes };

export function tokyoNowParts(date = new Date()): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(date);
  const value = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return { date: `${value.year}-${value.month}-${value.day}`, time: `${value.hour}:${value.minute}` };
}

export function findHotel(name: string, data: OperationalData = mockOperationalData): Hotel | undefined {
  const normalized = name.trim().toLowerCase();
  return data.hotels.find(hotel => hotel.id.toLowerCase() === normalized || hotel.name.toLowerCase() === normalized);
}

export function findRoute(hotelId: string, airportCode: string, data: OperationalData = mockOperationalData): Route | undefined {
  return data.routes.find(route => route.hotelId === hotelId && route.airportCode === airportCode.toUpperCase());
}

function unavailable(request: AvailabilityRequest, reasonCode: string, explanation: string, extra: Partial<AvailabilityResult> = {}): AvailabilityResult {
  return { available: false, reasonCode, explanation, airportCode: request.airportCode.toUpperCase(), terminal: request.terminal, bagCount: request.bagCount, totalWeightKg: request.totalWeightKg, flightDeparture: request.flightDeparture, ...extra };
}

export function checkAvailability(request: AvailabilityRequest, now: Date, capacityRemaining: (routeId: string) => number, data: OperationalData = mockOperationalData): AvailabilityResult {
  const hotel = findHotel(request.hotelName, data);
  if (!hotel) return unavailable(request, "HOTEL_NOT_FOUND", "We could not match that hotel to a supported pickup record.");
  const airport = data.airports.find(item => item.code === request.airportCode.toUpperCase());
  if (!airport) return unavailable(request, "AIRPORT_UNSUPPORTED", "This airport is not currently supported.", { hotelId: hotel.id });
  if (!airport.terminals.includes(request.terminal)) return unavailable(request, "TERMINAL_UNSUPPORTED", `Terminal ${request.terminal} is not supported at ${airport.name}.`, { hotelId: hotel.id });
  if (!hotel.serviceAirports[airport.code]?.includes(request.terminal)) return unavailable(request, "HOTEL_OUTSIDE_SERVICE_AREA", `${hotel.name} is outside the supported pickup area for ${airport.code} Terminal ${request.terminal}.`, { hotelId: hotel.id });
  if (!Number.isInteger(request.bagCount) || request.bagCount < 1 || request.bagCount > maxBagsPerRequest) return unavailable(request, "BAG_COUNT_OUT_OF_RANGE", `Requests must include between 1 and ${maxBagsPerRequest} bags.`, { hotelId: hotel.id });
  if (!Number.isFinite(request.totalWeightKg) || request.totalWeightKg <= 0 || request.totalWeightKg > maxWeightKgPerRequest) return unavailable(request, "BAGGAGE_WEIGHT_LIMIT", `The total baggage weight must be greater than 0 kg and no more than ${maxWeightKgPerRequest} kg.`, { hotelId: hotel.id });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(request.pickupDate)) return unavailable(request, "INVALID_PICKUP_DATE", "Enter a valid pickup date.", { hotelId: hotel.id });
  if (!/(Z|[+-]\d{2}:\d{2})$/i.test(request.flightDeparture)) return unavailable(request, "FLIGHT_TIMEZONE_REQUIRED", "Flight departure must include a timezone offset.", { hotelId: hotel.id });
  const departure = new Date(request.flightDeparture);
  if (!Number.isFinite(departure.getTime())) return unavailable(request, "INVALID_FLIGHT_TIME", "Enter a valid flight departure time.", { hotelId: hotel.id });

  const route = findRoute(hotel.id, airport.code, data);
  if (!route) return unavailable(request, "ROUTE_UNAVAILABLE", "No courier route is available for this hotel and airport combination.", { hotelId: hotel.id });
  const remaining = capacityRemaining(route.id);
  if (remaining < request.bagCount) return unavailable(request, "CAPACITY_UNAVAILABLE", `Only ${remaining} bag capacity remains on this route.`, { hotelId: hotel.id, routeId: route.id, capacityRemaining: remaining });

  const nowTokyo = tokyoNowParts(now);
  if (request.pickupDate === nowTokyo.date && nowTokyo.time > route.cutoff) return unavailable(request, "CUTOFF_PASSED", `The same-day pickup cut-off for ${hotel.name} is ${route.cutoff} Japan time. The earliest available option is next-day delivery.`, { hotelId: hotel.id, routeId: route.id, capacityRemaining: remaining });

  const timingIssues: string[] = [];
  if (request.requestedPickupTime && (request.requestedPickupTime < route.pickupStart || request.requestedPickupTime > route.pickupEnd)) {
    timingIssues.push(`The requested ${request.requestedPickupTime} pickup is outside the available ${route.pickupStart}–${route.pickupEnd} Japan-time window.`);
  }
  if (request.arrivalDeadlineTime && route.estimatedArrival > request.arrivalDeadlineTime) {
    timingIssues.push(`The route is estimated to arrive at ${route.estimatedArrival} Japan time, after the requested ${request.arrivalDeadlineTime} airport arrival.`);
  }
  if (timingIssues.length) {
    const reasonCode = request.arrivalDeadlineTime && route.estimatedArrival > request.arrivalDeadlineTime ? "ARRIVAL_DEADLINE_MISSED" : "PICKUP_WINDOW_UNAVAILABLE";
    return unavailable(request, reasonCode, timingIssues.join(" "), { hotelId: hotel.id, routeId: route.id, capacityRemaining: remaining });
  }

  const arrivalDate = request.pickupDate;
  const estimatedArrival = new Date(`${arrivalDate}T${route.estimatedArrival}:00+09:00`);
  if (departure.getTime() < estimatedArrival.getTime() + minimumFlightBufferHours * 3_600_000) return unavailable(request, "FLIGHT_TOO_SOON", `Delivery is estimated at ${route.estimatedArrival} Japan time and needs a ${minimumFlightBufferHours}-hour flight buffer. Choose a later flight or a different delivery day.`, { hotelId: hotel.id, routeId: route.id, capacityRemaining: remaining });

  return {
    available: true,
    pickupWindow: { start: `${arrivalDate}T${route.pickupStart}:00+09:00`, end: `${arrivalDate}T${route.pickupEnd}:00+09:00` },
    estimatedArrival: estimatedArrival.toISOString(),
    reasonCode: "ELIGIBLE_SAME_DAY",
    explanation: `The hotel, airport terminal, route capacity, baggage weight, cut-off, and flight safety buffer are eligible.`,
    hotelId: hotel.id, airportCode: airport.code, terminal: request.terminal, routeId: route.id, capacityRemaining: remaining,
    bagCount: request.bagCount, totalWeightKg: request.totalWeightKg, flightDeparture: request.flightDeparture
  };
}
