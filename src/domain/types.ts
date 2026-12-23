export type Hotel = {
  id: string;
  name: string;
  city: string;
  timezone: string;
  serviceAirports: Record<string, string[]>;
};

export type Airport = { code: string; name: string; terminals: string[] };
export type Route = {
  id: string;
  hotelId: string;
  airportCode: string;
  pickupStart: string;
  pickupEnd: string;
  estimatedArrival: string;
  cutoff: string;
  capacity: number;
  capacityRemaining?: number;
  pricePerBag: number;
  currency: string;
};

export type AvailabilityRequest = {
  hotelName: string;
  airportCode: string;
  terminal: string;
  pickupDate: string;
  flightDeparture: string;
  bagCount: number;
  totalWeightKg: number;
  requestedPickupTime?: string;
  arrivalDeadlineTime?: string;
};

export type AvailabilityResult = {
  available: boolean;
  pickupWindow?: { start: string; end: string };
  estimatedArrival?: string;
  reasonCode: string;
  explanation: string;
  hotelId?: string;
  airportCode: string;
  terminal: string;
  routeId?: string;
  capacityRemaining?: number;
  bagCount: number;
  totalWeightKg: number;
  flightDeparture: string;
};

export type PolicyChunk = { source: string; policyVersion: string; section: string; airportOrServiceArea: string; effectiveDate: string; accessClassification: string; text: string; score: number };
export type BookingStatus = "BOOKED" | "PICKUP_SCHEDULED" | "PICKED_UP" | "IN_TRANSIT" | "DELIVERED" | "DELAYED" | "CANCELLED";
export type Booking = {
  bookingId: string;
  idempotencyKey: string;
  createdAt: string;
  status: BookingStatus;
  statusHistory: { status: BookingStatus; at: string; note: string }[];
  request: AvailabilityRequest;
  quote: { amount: number; currency: string; perBag: number };
  pickupInstructions: string;
};
export type DeliveryQuote = { quoteId: string; createdAt: string; expiresAt: string; request: AvailabilityRequest; amount: number; currency: string; perBag: number; confirmationToken?: string; bookingId?: string };
export type Notification = { id: string; bookingId: string; message: string; createdAt: string; status: "QUEUED" };
export type OperationalData = { hotels: Hotel[]; airports: Airport[]; routes: Route[] };
