import { tokyoNowParts } from "../domain/availability.js";
import type { AvailabilityRequest, AvailabilityResult, OperationalData, PolicyChunk, PolicySearchResult } from "../domain/types.js";
import type { GateCarryMcpClient } from "../mcp/client.js";
import { getOperationalData } from "../integrations/operations-provider.js";
import { AvailabilityAgent } from "./availability-agent.js";
import { PolicyRagAgent } from "./policy-rag-agent.js";
import { extractTrip, TripExtractionSchema, type TripExtraction } from "../providers/model-gateway.js";
import type { ExecutionTrace } from "../domain/execution-trace.js";

const numberWords: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5 };
function parseCount(text: string): number | undefined {
  const baggage = /\b(?:bags?|baggage|luggage|pieces?)\b/i.exec(text);
  if (!baggage || baggage.index === undefined) return undefined;
  const prefix = text.slice(Math.max(0, baggage.index - 48), baggage.index);
  const candidates = [...prefix.matchAll(/\b(\d+|one|two|three|four|five)\b/gi)];
  const match = candidates.reverse().find(item => !/^\s*kg\b/i.test(prefix.slice((item.index ?? 0) + item[0].length)));
  if (!match) return undefined;
  return Number.isFinite(Number(match[1])) ? Number(match[1]) : numberWords[match[1].toLowerCase()];
}

function parseDate(text: string): string | undefined {
  const iso = text.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (iso) return iso[1];
  const slash = text.match(/\b(\d{1,2})[/-](\d{1,2})[/-](20\d{2})\b/);
  if (slash) {
    const first = Number(slash[1]); const second = Number(slash[2]);
    const day = first > 12 ? first : second > 12 ? second : first;
    const month = first > 12 ? second : second > 12 ? first : second;
    return `${slash[3]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }
  const today = tokyoNowParts().date;
  if (/\btomorrow\b|\bnext[- ]day\b/i.test(text)) return new Date(new Date(`${today}T12:00:00+09:00`).getTime() + 86_400_000).toLocaleDateString("en-CA", { timeZone: "Asia/Tokyo" });
  if (/\btoday\b|\bsame[- ]day\b/i.test(text)) return today;
  return undefined;
}

type TimeToken = { time: string; index: number; end: number };
function timeTokens(text: string): TimeToken[] {
  return [...text.matchAll(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/gi)].flatMap(match => {
    let hour = Number(match[1]); const minute = Number(match[2] ?? "0"); const period = match[3].toLowerCase();
    if (period === "pm" && hour < 12) hour += 12;
    if (period === "am" && hour === 12) hour = 0;
    if (hour > 23 || minute > 59) return [];
    return [{ time: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`, index: match.index ?? 0, end: (match.index ?? 0) + match[0].length }];
  });
}

function parseTime(text: string): string | undefined {
  const token = timeTokens(text)[0];
  if (token) return token.time;
  const direct = text.match(/\b(?:at\s*)?(\d{1,2}):(\d{2})\b/);
  if (!direct) return undefined;
  const hour = Number(direct[1]); const minute = Number(direct[2]);
  return hour <= 23 && minute <= 59 ? `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}` : undefined;
}

function parseTimeAfter(text: string, label: RegExp): string | undefined {
  const match = label.exec(text);
  if (!match) return undefined;
  const start = (match.index ?? 0) + match[0].length;
  return timeTokens(text).find(token => token.index >= start && token.index - start <= 90)?.time;
}

function parseArrivalDeadlineTime(text: string): string | undefined {
  const labels = [...text.matchAll(/\b(?:delivery|arrive|arrival)\b/gi)];
  for (const label of labels.reverse()) {
    const start = (label.index ?? 0) + label[0].length;
    const time = timeTokens(text).find(token => token.index >= start && token.index - start <= 70)?.time;
    if (time) return time;
  }
  return undefined;
}

function parsePickupTime(text: string): string | undefined {
  const labeled = parseTimeAfter(text, /\b(?:pickup|pick\s+up|collect(?:ion)?|drop\s*off)\b/i);
  if (labeled) return labeled;
  const deadline = parseArrivalDeadlineTime(text);
  if (!deadline) return undefined;
  return timeTokens(text).find(token => token.time < deadline)?.time;
}

function parseFlightTime(text: string, extracted: string | null | undefined, previous?: string): string | undefined {
  const labeled = parseTimeAfter(text, /\b(?:flight|departure|departs?)\b/i);
  if (labeled) return labeled;
  const hasFlightLabel = /\b(?:flight|departure|departs?)\b/i.test(text);
  if (hasFlightLabel) return normalizeModelTime(extracted) ?? previous;
  if (!parseArrivalDeadlineTime(text)) return normalizeModelTime(extracted) ?? parseTime(text) ?? previous;
  return previous;
}

function parseWeight(text: string, bagCount?: number): number | undefined {
  const total = text.match(/(\d+(?:\.\d+)?)\s*kg\s*(?:(?:total|altogether)(?:\s+weight)?|weight\s+total)/i);
  if (total) return Number(total[1]);
  const weight = text.match(/(\d+(?:\.\d+)?)\s*kg/i);
  if (!weight) return undefined;
  const amount = Number(weight[1]);
  return bagCount && /each|per\s+bag/i.test(text) ? amount * bagCount : amount * (bagCount ?? 1);
}

export type TripDraft = { hotelName?: string; airportCode?: string; terminal?: string; pickupDate?: string; flightTime?: string; requestedPickupTime?: string; arrivalDeadlineTime?: string; bagCount?: number; totalWeightKg?: number };

function cleanText(value: string | null | undefined): string | undefined {
  const cleaned = value?.trim();
  return cleaned && !["null", "unknown", "not provided"].includes(cleaned.toLowerCase()) ? cleaned : undefined;
}

function resolveHotel(value: string | undefined, message: string, data: OperationalData): string | undefined {
  const source = `${value ?? ""} ${message}`.toLowerCase();
  return data.hotels.find(item => source.includes(item.name.toLowerCase()) || source.includes(item.id.replace("hotel-", "")))?.name;
}

function resolveAirport(value: string | null | undefined, message: string, data: OperationalData): string | undefined {
  const candidate = cleanText(value)?.toUpperCase();
  const fromModel = data.airports.find(airport => airport.code === candidate);
  if (fromModel) return fromModel.code;
  const normalizedMessage = message.toLowerCase();
  return data.airports.find(airport => {
    const code = new RegExp(`\\b${airport.code}\\b`, "i");
    return code.test(message) || normalizedMessage.includes(airport.name.toLowerCase());
  })?.code;
}

function normalizeModelDate(value: string | null | undefined): string | undefined {
  const text = cleanText(value);
  if (!text) return undefined;
  if (/^20\d{2}-\d{2}-\d{2}$/.test(text)) return text;
  return parseDate(text);
}

function normalizeModelTime(value: string | null | undefined): string | undefined {
  const text = cleanText(value);
  if (!text) return undefined;
  const direct = text.match(/^(\d{1,2}):(\d{2})$/);
  if (direct && Number(direct[1]) <= 23 && Number(direct[2]) <= 59) return `${String(Number(direct[1])).padStart(2, "0")}:${direct[2]}`;
  return parseTime(text);
}

export type RequestOutcome = {
  needsInformation: boolean;
  policyOnly: boolean;
  missing: string[];
  question: string | null;
  modelNotice?: string;
  request?: AvailabilityRequest;
  draft?: TripDraft;
  availability?: AvailabilityResult;
  policies: PolicyChunk[];
  policyEvidenceStatus?: PolicySearchResult["status"];
  policyAnswer?: Awaited<ReturnType<PolicyRagAgent["explain"]>>;
  response: string;
};

export class RequestTripAgent {
  private readonly availabilityAgent: AvailabilityAgent;
  private readonly policyAgent: PolicyRagAgent;
  constructor(private readonly mcp: GateCarryMcpClient) {
    this.availabilityAgent = new AvailabilityAgent(mcp);
    this.policyAgent = new PolicyRagAgent(mcp);
  }

  async handle(message: string, previousDraft: TripDraft = {}, trace?: ExecutionTrace): Promise<RequestOutcome> {
    trace?.add({ handler: "GateCarry UI / HTTP API", action: "Submit chat event", input: { message, previousDraft }, output: "Validated chat request accepted.", forwardedTo: "Request & Trip Agent", forwardedInput: { message, previousDraft } });
    trace?.add({ handler: "Request & Trip Agent", action: "Load canonical operational facts", input: { source: "selected operations provider" }, output: "Loading the current airport, hotel, and route catalog.", forwardedTo: "Operations Provider", forwardedInput: { operation: "getOperationalData" } });
    const operationalData = await getOperationalData();
    let extracted: TripExtraction;
    let modelNotice: string | undefined;
    try { extracted = await extractTrip(message, operationalData, trace); }
    catch (error) {
      const modelError = error instanceof Error ? error.message : "Model unavailable";
      trace?.add({ handler: "Selected Model Provider", action: "Return inference failure", status: "failed", input: { currentMessage: message }, output: { error: modelError }, forwardedTo: "Request & Trip Agent local fallback", forwardedInput: { modelExtraction: "empty structured fields; parse locally" } });
      extracted = TripExtractionSchema.parse({ hotelName: null, airportCode: null, terminal: null, pickupDate: null, flightTime: null, pickupTime: null, arrivalDeadlineTime: null, bagCount: null, bagWeightKg: null });
      modelNotice = "The selected model is unavailable; I used local trip parsing. Check Settings to reconnect for model-based interpretation.";
      trace?.add({ handler: "Request & Trip Agent", action: "Use local parser fallback", input: { modelError, message }, output: { extraction: "No model fields; deterministic parser will fill recognized facts." }, forwardedTo: "Request & Trip Agent field merge", forwardedInput: { modelExtraction: extracted } });
    }
    const hotelName = resolveHotel(cleanText(extracted.hotelName), message, operationalData) ?? previousDraft.hotelName;
    const hotel = operationalData.hotels.find(item => item.name.toLowerCase() === hotelName?.toLowerCase());
    const airportCode = resolveAirport(extracted.airportCode, message, operationalData) ?? previousDraft.airportCode;
    const terminal = cleanText(extracted.terminal)?.match(/\d+/)?.[0] ?? message.match(/\bterminal\s*(\d+)\b/i)?.[1] ?? previousDraft.terminal;
    const bagCount = (extracted.bagCount && extracted.bagCount > 0 ? extracted.bagCount : undefined) ?? parseCount(message) ?? previousDraft.bagCount;
    const pickupDate = normalizeModelDate(extracted.pickupDate) ?? parseDate(message) ?? previousDraft.pickupDate;
    const flightTime = parseFlightTime(message, extracted.flightTime, previousDraft.flightTime);
    const pickupLabelPresent = /\b(?:pickup|pick\s+up|collect(?:ion)?|drop\s*off)\b/i.test(message);
    const arrivalLabelPresent = /\b(?:delivery|arrive|arrival|deadline)\b/i.test(message);
    const requestedPickupTime = parsePickupTime(message) ?? (pickupLabelPresent ? normalizeModelTime(extracted.pickupTime) : undefined) ?? previousDraft.requestedPickupTime;
    const arrivalDeadlineTime = parseArrivalDeadlineTime(message) ?? (arrivalLabelPresent ? normalizeModelTime(extracted.arrivalDeadlineTime) : undefined) ?? previousDraft.arrivalDeadlineTime;
    const totalWeightKg = (extracted.bagWeightKg && extracted.bagWeightKg > 0 ? extracted.bagWeightKg : undefined) ?? parseWeight(message, bagCount) ?? previousDraft.totalWeightKg;
    const draft: TripDraft = { hotelName, airportCode, terminal, pickupDate, flightTime, requestedPickupTime, arrivalDeadlineTime, bagCount, totalWeightKg };
    trace?.add({ handler: "Request & Trip Agent", action: "Merge model extraction, current message, and prior trip draft", input: { currentMessage: message, priorDraft: previousDraft, modelExtraction: extracted }, output: draft, forwardedTo: "Required-field clarification / next decision", forwardedInput: draft });
    const missing: string[] = [];
    if (!hotel) missing.push("hotel");
    if (!airportCode) missing.push("airport");
    if (!terminal) missing.push("terminal");
    if (!pickupDate) missing.push("pickup date");
    if (!flightTime) missing.push("flight departure time");
    if (!bagCount) missing.push("number of bags");
    if (!totalWeightKg) missing.push("total baggage weight");
    const policyQuestion = /\b(policy|weight limit|size limit|restricted|fragile|cut.?off|cancel|refund|label|valuables?|jewel(?:ry|lery)|perishable|animal|flight buffer|pickup instructions|pack(?:ing)?|carry|permitted|allowed)\b/i.test(message);
    if (policyQuestion && (missing.length || /\?|\b(?:what|why|how|can i|may i|am i)\b/i.test(message))) {
      const scope = { airportCode: draft.airportCode, asOfDate: draft.pickupDate ?? parseDate(message) ?? tokyoNowParts().date };
      trace?.add({ handler: "Request & Trip Agent", action: "Route policy question to scoped retrieval", input: { userMessage: message, draft }, output: { query: message, limit: 3, ...scope }, forwardedTo: "Policy & RAG Agent", forwardedInput: { query: message, limit: 3, ...scope } });
      const result = await this.policyAgent.retrieve(message, 3, trace, scope);
      const policyAnswer = await this.policyAgent.explain(message, result, trace);
      const response = policyAnswer.response;
      trace?.add({ handler: "Request & Trip Agent", action: "Return evidence-qualified policy result", input: { question: message, status: result.status, citations: result.passages.map(({ source, section, policyVersion, effectiveDate }) => ({ source, section, policyVersion, effectiveDate })) }, output: response, forwardedTo: "GateCarry UI", forwardedInput: { response, policies: result.passages } });
      return { needsInformation: false, policyOnly: true, missing: [], question: null, modelNotice, draft, policies: result.passages, policyEvidenceStatus: result.status, policyAnswer, response };
    }
    if (missing.length) {
      const timeContext = [
        requestedPickupTime ? `I noted ${requestedPickupTime} as your requested hotel pickup time.` : "",
        arrivalDeadlineTime ? `I noted ${arrivalDeadlineTime} as your requested airport arrival time, not your flight departure.` : ""
      ].filter(Boolean).join(" ");
      const question = `${timeContext ? `${timeContext} ` : ""}Please provide the ${missing.join(", ")}.`;
      trace?.add({ handler: "Request & Trip Agent", action: "Request only missing trip fields", input: { draft, missing }, output: question, forwardedTo: "GateCarry UI clarification message", forwardedInput: { question, draft } });
      return { needsInformation: true, policyOnly: false, missing, question, modelNotice, draft, policies: [], response: question };
    }

    const request: AvailabilityRequest = {
      hotelName: hotel!.name,
      airportCode: airportCode!,
      terminal: terminal!,
      pickupDate: pickupDate!,
      flightDeparture: `${pickupDate}T${flightTime}:00+09:00`,
      bagCount: bagCount!,
      totalWeightKg: totalWeightKg!,
      requestedPickupTime,
      arrivalDeadlineTime
    };
    const availability = await this.availabilityAgent.check(request, trace);
    const policyQuery = availability.available
      ? "hotel airport terminal pickup window baggage weight delivery flight safety buffer"
      : `${availability.reasonCode} ${availability.explanation} hotel courier same-day cut-off baggage eligibility`;
    trace?.add({ handler: "Request & Trip Agent", action: "Build policy query from availability result", input: { availability }, output: { query: policyQuery, limit: 3 }, forwardedTo: "Policy & RAG Agent", forwardedInput: { query: policyQuery, limit: 3 } });
    const policyResult = await this.policyAgent.retrieve(policyQuery, 3, trace, { airportCode: request.airportCode, asOfDate: request.pickupDate });
    const response = availability.available
      ? `Same-day delivery is available. Pickup: ${new Date(availability.pickupWindow!.start).toLocaleTimeString("en-US", { timeZone: "Asia/Tokyo", hour: "numeric", minute: "2-digit" })}–${new Date(availability.pickupWindow!.end).toLocaleTimeString("en-US", { timeZone: "Asia/Tokyo", hour: "numeric", minute: "2-digit" })} Japan time. Estimated airport arrival: ${new Date(availability.estimatedArrival!).toLocaleTimeString("en-US", { timeZone: "Asia/Tokyo", hour: "numeric", minute: "2-digit" })}. ${request.bagCount} bags, ${request.totalWeightKg} kg total. This is an availability result only; confirm the quote before booking.`
      : `Same-day delivery is not available (${availability.reasonCode}). ${availability.explanation}`;
    trace?.add({ handler: "Request & Trip Agent", action: "Compose deterministic decision with policy evidence status", input: { request, availability, policyEvidenceStatus: policyResult.status, policySources: policyResult.passages.map(({ source, section }) => ({ source, section })) }, output: response, forwardedTo: "GateCarry UI", forwardedInput: { response, availability, policyResult } });
    return { needsInformation: false, policyOnly: false, missing: [], question: null, modelNotice, request, availability, policies: policyResult.passages, policyEvidenceStatus: policyResult.status, response };
  }
}
