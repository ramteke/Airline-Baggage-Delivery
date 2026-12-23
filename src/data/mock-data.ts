import type { Airport, Hotel, Route } from "../domain/types.js";

export const hotels: Hotel[] = [
  { id: "hotel-sakura", name: "Sakura Hotel", city: "Tokyo", timezone: "Asia/Tokyo", serviceAirports: { HND: ["3"], NRT: ["1"] } },
  { id: "hotel-shinjuku", name: "Shinjuku Garden Hotel", city: "Tokyo", timezone: "Asia/Tokyo", serviceAirports: { HND: ["1", "2", "3"], NRT: ["1", "2"] } },
  { id: "hotel-outside", name: "Mountain View Inn", city: "Hakone", timezone: "Asia/Tokyo", serviceAirports: {} }
];

export const airports: Airport[] = [
  { code: "HND", name: "Haneda Airport", terminals: ["1", "2", "3"] },
  { code: "NRT", name: "Narita International Airport", terminals: ["1", "2", "3"] }
];

export const routes: Route[] = [
  { id: "sakura-hnd", hotelId: "hotel-sakura", airportCode: "HND", pickupStart: "10:00", pickupEnd: "11:00", estimatedArrival: "17:00", cutoff: "09:00", capacity: 20, pricePerBag: 1800, currency: "JPY" },
  { id: "sakura-nrt", hotelId: "hotel-sakura", airportCode: "NRT", pickupStart: "09:00", pickupEnd: "10:00", estimatedArrival: "18:00", cutoff: "08:00", capacity: 8, pricePerBag: 2400, currency: "JPY" },
  { id: "shinjuku-hnd", hotelId: "hotel-shinjuku", airportCode: "HND", pickupStart: "10:00", pickupEnd: "11:00", estimatedArrival: "16:30", cutoff: "09:00", capacity: 12, pricePerBag: 1600, currency: "JPY" },
  { id: "shinjuku-nrt", hotelId: "hotel-shinjuku", airportCode: "NRT", pickupStart: "09:00", pickupEnd: "10:00", estimatedArrival: "17:30", cutoff: "08:00", capacity: 6, pricePerBag: 2200, currency: "JPY" }
];

export const maxBagsPerRequest = 5;
export const maxWeightKgPerRequest = 50;
export const minimumFlightBufferHours = 2;
