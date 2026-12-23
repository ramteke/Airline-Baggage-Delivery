import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod/v4";
import { GateCarryMcpClient } from "./mcp/client.js";
import { RequestTripAgent } from "./agents/request-trip-agent.js";
import { BookingOperationsAgent } from "./agents/booking-operations-agent.js";
import { TrackingCustomerCareAgent } from "./agents/tracking-customer-care-agent.js";
import { AvailabilityAgent } from "./agents/availability-agent.js";
import { PolicyRagAgent } from "./agents/policy-rag-agent.js";
import { ollamaModels } from "./providers/model-gateway.js";
import { chatGPTAccessToken, chatGPTStatus, completeChatGPTAuthorization, listChatGPTModels, signOutChatGPT, startChatGPTAuthorization } from "./providers/chatgpt-auth.js";
import { readModelSettings, updateModelSettings, validateOllamaUrl } from "./providers/settings.js";
import type { AvailabilityRequest, Booking, BookingStatus, Notification } from "./domain/types.js";
import { hotels, airports, routes, maxBagsPerRequest, maxWeightKgPerRequest } from "./data/mock-data.js";
import { ExecutionTrace } from "./domain/execution-trace.js";
import { WorkflowHistoryStore } from "./domain/workflow-history.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const webRoot = resolve(root, "web");
const port = Number(process.env.PORT ?? 1455);
const mcp = new GateCarryMcpClient();
const requestAgent = new RequestTripAgent(mcp);
const bookingAgent = new BookingOperationsAgent(mcp);
const trackingAgent = new TrackingCustomerCareAgent(mcp);
const availabilityAgent = new AvailabilityAgent(mcp);
const policyAgent = new PolicyRagAgent(mcp);
const workflowHistory = new WorkflowHistoryStore();
const requestTraces = new WeakMap<import("node:http").IncomingMessage, { trace: ExecutionTrace; persist: boolean }>();

function createRequestTrace(request: import("node:http").IncomingMessage, event: string, persist = true): ExecutionTrace {
  const trace = new ExecutionTrace(event);
  requestTraces.set(request, { trace, persist });
  return trace;
}

async function finishTrace(trace: ExecutionTrace, summary: string, status: "COMPLETED" | "FAILED" = "COMPLETED", persist = true) {
  const snapshot = trace.finish(status, summary);
  if (!persist) return snapshot;
  const persisted = { ...snapshot, historyPersisted: true };
  try {
    await workflowHistory.save(persisted);
    return persisted;
  } catch (error) {
    console.error(JSON.stringify({ event: "workflow.history.save.failed", errorType: error instanceof Error ? error.name : "UnknownError" }));
    return snapshot;
  }
}

const requestSchema = z.object({ hotelName: z.string().min(2), airportCode: z.string().length(3), terminal: z.string().min(1), pickupDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), flightDeparture: z.string().min(10), bagCount: z.number().int().min(1).max(maxBagsPerRequest), totalWeightKg: z.number().positive().max(maxWeightKgPerRequest), requestedPickupTime: z.string().regex(/^\d{2}:\d{2}$/).optional(), arrivalDeadlineTime: z.string().regex(/^\d{2}:\d{2}$/).optional() });
const mimeTypes: Record<string, string> = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml" };

async function bodyJson(request: import("node:http").IncomingMessage): Promise<unknown> {
  let text = "";
  for await (const chunk of request) {
    text += chunk.toString();
    if (text.length > 1_000_000) throw new Error("Request body is too large.");
  }
  return JSON.parse(text || "{}");
}

function sendJson(response: import("node:http").ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body), "cache-control": "no-store" });
  response.end(body);
}

async function staticFile(pathname: string, response: import("node:http").ServerResponse): Promise<boolean> {
  const requestPath = pathname === "/" ? "index.html" : decodeURIComponent(pathname).replace(/^\/web\//, "").replace(/^\/+/, "");
  const path = resolve(webRoot, requestPath);
  if (!path.startsWith(`${webRoot}${sep}`) && path !== resolve(webRoot, "index.html")) return false;
  try {
    const info = await stat(path);
    if (!info.isFile()) return false;
    response.writeHead(200, { "content-type": mimeTypes[extname(path)] ?? "application/octet-stream", "content-length": info.size, "cache-control": "no-cache" });
    createReadStream(path).pipe(response);
    return true;
  } catch { return false; }
}

async function route(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
  const method = request.method ?? "GET";
  if (method === "GET" && url.pathname === "/api/health") return sendJson(response, 200, { status: "ok" });
  if (method === "GET" && url.pathname === "/api/config") return sendJson(response, 200, { mode: process.env.GATECARRY_MODE ?? "mock", timezone: "Asia/Tokyo" });
  if (method === "GET" && url.pathname === "/api/workflow-history") {
    const limit = Number(url.searchParams.get("limit") ?? 20);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return sendJson(response, 400, { error: "History limit must be from 1 to 50." });
    return sendJson(response, 200, await workflowHistory.list(limit));
  }
  const historyMatch = url.pathname.match(/^\/api\/workflow-history\/([^/]+)$/);
  if (method === "GET" && historyMatch) {
    const run = await workflowHistory.get(decodeURIComponent(historyMatch[1]));
    return sendJson(response, run ? 200 : 404, run ?? { error: "Workflow run not found." });
  }
  if (method === "DELETE" && url.pathname === "/api/workflow-history") {
    await workflowHistory.clear();
    return sendJson(response, 200, { cleared: true });
  }
  if (method === "GET" && url.pathname === "/api/settings") {
    const [settings, chatgpt] = await Promise.all([readModelSettings(), chatGPTStatus()]);
    return sendJson(response, 200, { settings, chatgpt, mode: process.env.GATECARRY_MODE ?? "mock" });
  }
  if (method === "PUT" && url.pathname === "/api/settings") {
    const input = z.object({ provider: z.enum(["chatgpt", "ollama"]), chatgptModel: z.string().nullable(), ollamaBaseUrl: z.string().url(), ollamaModel: z.string().min(1).max(128) }).parse(await bodyJson(request));
    const settings = await updateModelSettings({ ...input, ollamaBaseUrl: validateOllamaUrl(input.ollamaBaseUrl) });
    return sendJson(response, 200, { settings });
  }
  if (method === "POST" && url.pathname === "/api/providers/ollama/check") {
    const input = z.object({ baseUrl: z.string().url(), model: z.string().min(1) }).parse(await bodyJson(request));
    const models = await ollamaModels(validateOllamaUrl(input.baseUrl));
    return sendJson(response, 200, { connected: true, modelAvailable: models.some(item => item.id === input.model || item.id.startsWith(`${input.model}:`)), models });
  }
  if (method === "GET" && url.pathname === "/api/providers/chatgpt/status") return sendJson(response, 200, await chatGPTStatus());
  if (method === "GET" && url.pathname === "/api/providers/chatgpt/start") {
    response.writeHead(302, { location: await startChatGPTAuthorization(port), "cache-control": "no-store" });
    response.end();
    return;
  }
  if (method === "GET" && url.pathname === "/auth/callback") {
    try {
      const message = await completeChatGPTAuthorization({ code: url.searchParams.get("code") ?? undefined, state: url.searchParams.get("state") ?? undefined, clientId: url.searchParams.get("client_id") ?? undefined, error: url.searchParams.get("error") ?? undefined });
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      response.end(`<!doctype html><title>GateCarry model connection</title><p>${escapeHtml(message)}</p><p>Return to GateCarry Settings. You can close this tab.</p>`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "ChatGPT sign-in did not complete.";
      response.writeHead(400, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      response.end(`<!doctype html><title>GateCarry sign-in issue</title><p>${escapeHtml(message)}</p><p>Return to Settings and start a fresh sign-in.</p>`);
      console.error(JSON.stringify({ event: "chatgpt.oauth.failed", errorType: error instanceof Error ? error.name : "UnknownError" }));
    }
    return;
  }
  if (method === "GET" && url.pathname === "/api/providers/chatgpt/models") return sendJson(response, 200, { models: await listChatGPTModels() });
  if (method === "POST" && url.pathname === "/api/providers/chatgpt/refresh") {
    await chatGPTAccessToken();
    return sendJson(response, 200, await chatGPTStatus());
  }
  if (method === "POST" && url.pathname === "/api/providers/chatgpt/signout") return sendJson(response, 200, await signOutChatGPT());
  if (method === "GET" && url.pathname === "/api/reference-data") return sendJson(response, 200, { hotels, airports, routes, limits: { maxBagsPerRequest, maxWeightKgPerRequest } });
  if (method === "POST" && url.pathname === "/api/chat") {
    const input = z.object({
      message: z.string().min(1).max(4000),
      draft: z.object({ hotelName: z.string().optional(), airportCode: z.string().optional(), terminal: z.string().optional(), pickupDate: z.string().optional(), flightTime: z.string().optional(), requestedPickupTime: z.string().optional(), arrivalDeadlineTime: z.string().optional(), bagCount: z.number().optional(), totalWeightKg: z.number().optional() }).nullable().optional()
    }).parse(await bodyJson(request));
    const trace = createRequestTrace(request, "Natural-language chat request");
    const outcome = await requestAgent.handle(input.message, input.draft ?? undefined, trace);
    trace.add({ handler: "GateCarry UI", action: "Render agent response", input: { needsInformation: outcome.needsInformation, response: outcome.response, result: outcome.availability ?? null }, output: "Response, citations, and drill-down attached to this chat event.", forwardedTo: "Browser chat timeline", forwardedInput: { response: outcome.response, policies: outcome.policies, trace: "numbered execution steps" } });
    const summary = outcome.needsInformation ? `Clarification requested: ${outcome.missing.join(", ")}.` : outcome.policyOnly ? "Policy response returned from local policy retrieval." : outcome.availability ? `Availability check completed: ${outcome.availability.available ? "eligible" : outcome.availability.reasonCode}.` : "Trip response returned.";
    return sendJson(response, 200, { ...outcome, trace: await finishTrace(trace, summary) });
  }
  if (method === "POST" && url.pathname === "/api/availability") {
    const input: AvailabilityRequest = requestSchema.parse(await bodyJson(request));
    const trace = createRequestTrace(request, "Structured availability check");
    trace.add({ handler: "GateCarry UI", action: "Submit structured trip form", input, output: "Form data validated by the HTTP API.", forwardedTo: "Availability & Eligibility Agent", forwardedInput: input });
    const availability = await availabilityAgent.check(input, trace);
    const policyQuery = `${input.airportCode} Terminal ${input.terminal} ${input.bagCount} bags ${input.totalWeightKg} kg flight buffer cut-off ${availability.reasonCode}`;
    trace.add({ handler: "GateCarry API workflow", action: "Build policy query from trip input and availability output", input: { request: input, availability }, output: { query: policyQuery, limit: 3 }, forwardedTo: "Policy & RAG Agent", forwardedInput: { query: policyQuery, limit: 3 } });
    const policies = await policyAgent.retrieve(policyQuery, 3, trace);
    trace.add({ handler: "GateCarry UI", action: "Render availability decision", input: { availability, policies }, output: "Availability card and policy citations shown; no booking created.", forwardedTo: "Browser decision panel", forwardedInput: { availability, policies, trace: "numbered execution steps" } });
    const summary = availability.available ? "Same-day delivery is eligible; no booking was created." : `Same-day delivery is not eligible: ${availability.reasonCode}.`;
    return sendJson(response, 200, { availability, policies, trace: await finishTrace(trace, summary) });
  }
  if (method === "POST" && url.pathname === "/api/quote") {
    const input: AvailabilityRequest = requestSchema.parse(await bodyJson(request));
    const trace = createRequestTrace(request, "Delivery quote request");
    trace.add({ handler: "Traveler UI", action: "Request a quote", input, output: "Quote requested; no reservation confirmed.", forwardedTo: "Booking & Operations Agent", forwardedInput: input });
    const quote = await bookingAgent.quote(input, trace);
    trace.add({ handler: "GateCarry UI", action: "Render quote", input: quote, output: "Traveler may review and explicitly confirm; quote alone is not a booking.", forwardedTo: "Browser quote panel", forwardedInput: quote });
    return sendJson(response, 200, { ...quote, trace: await finishTrace(trace, quote.available ? "Delivery quote returned for traveler review; no booking was created." : "Quote could not be offered because eligibility failed.") });
  }
  if (method === "POST" && url.pathname === "/api/bookings") {
    const input = z.object({ quoteId: z.string().min(8), request: requestSchema }).parse(await bodyJson(request));
    const trace = createRequestTrace(request, "Traveler booking confirmation");
    const result = await bookingAgent.confirm(input.quoteId, input.request, trace);
    trace.add({ handler: "GateCarry UI", action: "Render booking confirmation", input: { bookingId: result.booking.bookingId, status: result.booking.status }, output: "Booking reference and pickup instructions displayed.", forwardedTo: "Browser booking panel", forwardedInput: result.booking });
    return sendJson(response, 201, { ...result, trace: await finishTrace(trace, `Booking confirmed with status ${result.booking.status}.`) });
  }
  if (method === "GET" && url.pathname === "/api/bookings") {
    const recordHistory = url.searchParams.get("record") !== "0";
    const trace = createRequestTrace(request, "Booking list refresh", recordHistory);
    trace.add({ handler: "GateCarry UI", action: "Load booking list", input: { endpoint: "GET /api/bookings" }, output: "Request sent for local/gateway booking records.", forwardedTo: "MCP Client", forwardedInput: { toolName: "list_baggage_bookings", arguments: {} } });
    const bookings = await mcp.call("list_baggage_bookings", {}, trace, "Tracking & Customer Care Agent");
    trace.add({ handler: "GateCarry UI", action: "Render booking list", input: { count: Array.isArray(bookings) ? bookings.length : 0 }, output: "Booking cards displayed.", forwardedTo: "Browser bookings panel", forwardedInput: bookings });
    return sendJson(response, 200, { bookings, trace: await finishTrace(trace, `Booking list loaded with ${Array.isArray(bookings) ? bookings.length : 0} booking(s).`, "COMPLETED", recordHistory) });
  }
  const bookingMatch = url.pathname.match(/^\/api\/bookings\/([^/]+)$/);
  if (method === "GET" && bookingMatch) {
    const trace = createRequestTrace(request, "Booking status lookup");
    const bookingId = decodeURIComponent(bookingMatch[1]);
    trace.add({ handler: "GateCarry UI", action: "Request booking status", input: { bookingId }, output: "Status lookup requested.", forwardedTo: "Tracking & Customer Care Agent", forwardedInput: { bookingId } });
    const booking = await trackingAgent.status(bookingId, trace);
    trace.add({ handler: "GateCarry UI", action: "Render booking status", input: booking, output: "Status and history displayed.", forwardedTo: "Browser tracking panel", forwardedInput: booking });
    return sendJson(response, 200, { booking, trace: await finishTrace(trace, `Booking status loaded: ${booking.status}.`) });
  }
  const statusMatch = url.pathname.match(/^\/api\/bookings\/([^/]+)\/status$/);
  if (method === "PATCH" && statusMatch) {
    const input = z.object({ status: z.enum(["PICKUP_SCHEDULED", "PICKED_UP", "IN_TRANSIT", "DELIVERED", "DELAYED", "CANCELLED"]), note: z.string().min(1).max(300) }).parse(await bodyJson(request));
    const bookingId = decodeURIComponent(statusMatch[1]); const trace = createRequestTrace(request, "Tracking status update");
    trace.add({ handler: "GateCarry UI", action: "Submit status change", input: { bookingId, status: input.status, note: input.note }, output: "Status transition requested.", forwardedTo: "Tracking & Customer Care Agent", forwardedInput: { bookingId, status: input.status, note: input.note } });
    const booking = await trackingAgent.advance(bookingId, input.status as BookingStatus, input.note, trace);
    trace.add({ handler: "GateCarry UI", action: "Render updated tracking history", input: booking, output: "Updated status history displayed.", forwardedTo: "Browser bookings panel", forwardedInput: booking });
    return sendJson(response, 200, { booking, trace: await finishTrace(trace, `Booking status updated to ${booking.status}.`) });
  }
  if (method === "POST" && url.pathname === "/api/notifications") {
    const input = z.object({ bookingId: z.string(), message: z.string().min(1).max(500) }).parse(await bodyJson(request));
    const trace = createRequestTrace(request, "Booking notification request");
    trace.add({ handler: "GateCarry UI", action: "Queue notification", input, output: "Notification request accepted for the mock outbox/gateway.", forwardedTo: "Tracking & Customer Care Agent", forwardedInput: input });
    const notification = await trackingAgent.notify(input.bookingId, input.message, trace);
    trace.add({ handler: "GateCarry UI", action: "Render queued notification", input: notification, output: "Notification appears in the local outbox.", forwardedTo: "Browser operations panel", forwardedInput: notification });
    return sendJson(response, 201, { notification, trace: await finishTrace(trace, "Booking notification queued.") });
  }
  if (method === "GET" && url.pathname === "/api/notifications") {
    const recordHistory = url.searchParams.get("record") !== "0";
    const trace = createRequestTrace(request, "Notification outbox refresh", recordHistory);
    const bookingId = url.searchParams.get("bookingId") ?? undefined;
    trace.add({ handler: "GateCarry UI", action: "Load notification outbox", input: { bookingId: bookingId ?? null }, output: "Notification list requested.", forwardedTo: "Tracking & Customer Care Agent", forwardedInput: { bookingId } });
    const notifications = await trackingAgent.notifications(bookingId, trace);
    trace.add({ handler: "GateCarry UI", action: "Render notification outbox", input: { count: notifications.length }, output: notifications, forwardedTo: "Browser operations panel", forwardedInput: notifications });
    return sendJson(response, 200, { notifications, trace: await finishTrace(trace, "Notification outbox loaded.", "COMPLETED", recordHistory) });
  }
  if (method === "GET" && url.pathname === "/api/ops") {
    const recordHistory = url.searchParams.get("record") !== "0";
    const trace = createRequestTrace(request, "Operations dashboard refresh", recordHistory);
    trace.add({ handler: "GateCarry UI", action: "Refresh operations view", input: { endpoint: "GET /api/ops" }, output: "Request sent to the operations summary tool.", forwardedTo: "MCP Client", forwardedInput: { toolName: "get_operations_overview", arguments: {} } });
    const overview = await mcp.call("get_operations_overview", {}, trace, "Operations Dashboard");
    const bookings = await mcp.call<Booking[]>("list_baggage_bookings", {}, trace, "Operations Dashboard");
    const notifications = await mcp.call<Notification[]>("list_booking_notifications", {}, trace, "Operations Dashboard");
    trace.add({ handler: "GateCarry UI", action: "Render operations summary", input: { overview, bookingCount: Array.isArray(bookings) ? bookings.length : 0, notificationCount: notifications.length }, output: "Route capacity, booking totals, and outbox displayed.", forwardedTo: "Browser operations dashboard", forwardedInput: { overview, bookings, notifications } });
    return sendJson(response, 200, { overview, bookings, notifications, trace: await finishTrace(trace, "Operations dashboard refreshed.", "COMPLETED", recordHistory) });
  }
  if (method === "GET" && await staticFile(url.pathname, response)) return;
  sendJson(response, 404, { error: "Not found" });
}

const server = createServer((request, response) => {
  route(request, response).catch(async error => {
    const message = error instanceof z.ZodError ? error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ") : error instanceof Error ? error.message : "Request failed.";
    const status = error instanceof z.ZodError ? 400 : /not found/i.test(message) ? 404 : 502;
    const context = requestTraces.get(request);
    if (context) {
      context.trace.add({ handler: "GateCarry HTTP API", action: "Return failed event", status: "failed", input: { method: request.method, path: new URL(request.url ?? "/", "http://localhost").pathname }, output: { status, error: message }, forwardedTo: "Browser error panel", forwardedInput: { error: message, trace: "numbered failure details" } });
      const trace = await finishTrace(context.trace, `Request failed: ${message}`, "FAILED", context.persist);
      sendJson(response, status, { error: message, trace });
      console.error(JSON.stringify({ event: "http.request.failed", method: request.method, path: new URL(request.url ?? "/", "http://localhost").pathname, status, errorType: error instanceof Error ? error.name : "UnknownError" }));
      return;
    }
    sendJson(response, status, { error: message });
    console.error(JSON.stringify({ event: "http.request.failed", method: request.method, path: new URL(request.url ?? "/", "http://localhost").pathname, status, errorType: error instanceof Error ? error.name : "UnknownError" }));
  });
});

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[char]!);
}

server.listen(port, "127.0.0.1", () => console.error(`GateCarry local app listening at http://127.0.0.1:${port}`));

async function shutdown(): Promise<void> {
  server.close();
  await mcp.close().catch(() => undefined);
  process.exit(0);
}
process.on("SIGINT", () => { void shutdown(); });
process.on("SIGTERM", () => { void shutdown(); });
