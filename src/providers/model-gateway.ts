import { Agent, OpenAIChatCompletionsModel, Runner, setTracingDisabled } from "@openai/agents";
import OpenAI from "openai";
import { z } from "zod/v4";
import { tokyoNowParts } from "../domain/availability.js";
import type { OperationalData } from "../domain/types.js";
import { readModelSettings, updateModelSettings, validateOllamaUrl } from "./settings.js";
import { chatGPTAccessToken, listChatGPTModels } from "./chatgpt-auth.js";
import type { ExecutionTrace } from "../domain/execution-trace.js";

export const TripExtractionSchema = z.object({
  hotelName: z.string().nullable(),
  airportCode: z.string().nullable(),
  terminal: z.string().nullable(),
  pickupDate: z.string().nullable(),
  flightTime: z.string().nullable(),
  pickupTime: z.string().nullable(),
  arrivalDeadlineTime: z.string().nullable(),
  bagCount: z.number().int().nullable(),
  bagWeightKg: z.number().nullable()
});
export type TripExtraction = z.infer<typeof TripExtractionSchema>;

const instructions = `You are GateCarry's Request & Trip Agent. Extract only facts explicitly stated by the traveler. Never guess hotel, airport, terminal, date, flight time, pickup time, arrival deadline, bag count, or weight. Use only airport codes and names in the operational catalog supplied with this request; normalize a stated airport name to its listed code. For "two 18 kg bags", set bagCount to 2 and bagWeightKg to 36 (total weight). Resolve today/tomorrow against the current Asia/Tokyo date provided in the user message. Distinguish hotel pickup time, requested airport arrival time, and flight departure time. If the traveler says "from the hotel at 8 AM for delivery at 3 PM at the airport", extract pickupTime 08:00 and arrivalDeadlineTime 15:00; do not treat either as flightTime unless a flight departure is explicitly mentioned. Return all fields, using null for missing values. Do not decide service availability, invent capacity, promise delivery, or create a booking.`;
function extractionSchema(operationalData: OperationalData) {
  return {
  type: "object", additionalProperties: false,
  properties: {
    hotelName: { type: ["string", "null"] },
    airportCode: { type: ["string", "null"], enum: [...operationalData.airports.map(airport => airport.code), null] },
    terminal: { type: ["string", "null"] },
    pickupDate: { type: ["string", "null"] },
    flightTime: { type: ["string", "null"] },
    pickupTime: { type: ["string", "null"] },
    arrivalDeadlineTime: { type: ["string", "null"] },
    bagCount: { type: ["integer", "null"] },
    bagWeightKg: { type: ["number", "null"] }
  },
  required: ["hotelName", "airportCode", "terminal", "pickupDate", "flightTime", "pickupTime", "arrivalDeadlineTime", "bagCount", "bagWeightKg"]
  };
}

export async function ollamaModels(baseUrl?: string): Promise<{ id: string; name: string }[]> {
  const settings = await readModelSettings();
  const url = validateOllamaUrl(baseUrl ?? settings.ollamaBaseUrl);
  try {
    const response = await fetch(`${url}/models`, { signal: AbortSignal.timeout(4_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json() as { data?: { id?: string }[]; models?: { name?: string }[] };
    const entries = payload.data?.map(item => item.id).filter((id): id is string => Boolean(id)) ?? payload.models?.map(item => item.name).filter((name): name is string => Boolean(name)) ?? [];
    return entries.map(id => ({ id, name: id }));
  } catch {
    throw new Error(`Ollama is unavailable at ${url}. Start Ollama and check its OpenAI-compatible server URL.`);
  }
}

export async function ollamaStatus() {
  const settings = await readModelSettings();
  try {
    const models = await ollamaModels();
    const available = models.some(item => item.id === settings.ollamaModel || item.id.startsWith(`${settings.ollamaModel}:`));
    return { connected: true, modelAvailable: available, models, issue: available ? null : `Ollama is running, but '${settings.ollamaModel}' is not installed. Pull it or choose an installed model.` };
  } catch (error) { return { connected: false, modelAvailable: false, models: [], issue: error instanceof Error ? error.message : "Ollama connection failed." }; }
}

export async function extractTrip(message: string, operationalData: OperationalData, trace?: ExecutionTrace): Promise<TripExtraction> {
  const settings = await readModelSettings();
  const airportCatalog = operationalData.airports.map(airport => `${airport.code} (${airport.name})`).join(", ");
  const hotelCatalog = operationalData.hotels.map(hotel => hotel.name).join(", ");
  const prompt = `Current date in Asia/Tokyo: ${tokyoNowParts().date}. Operational airports: ${airportCatalog}. Supported hotels: ${hotelCatalog}. Traveler message: ${message}`;
  const selectedModel = settings.provider === "chatgpt" ? settings.chatgptModel : settings.ollamaModel;
  trace?.add({ handler: "Model Provider Settings", action: "Select trip-extraction provider", input: { provider: settings.provider, model: selectedModel, currentUserMessage: message }, output: "Provider selection loaded from local settings; only the current message and extraction instructions go to inference.", forwardedTo: "Request & Trip Agent / selected provider adapter", forwardedInput: { provider: settings.provider, model: selectedModel, userInput: prompt } });
  if (settings.provider === "ollama") {
    trace?.add({ handler: "Ollama OpenAI-compatible API", action: "List local models", input: { url: `${settings.ollamaBaseUrl.replace(/\/$/, "")}/models` }, output: "GET /models requested.", forwardedTo: "Ollama Model", forwardedInput: { method: "GET", url: `${settings.ollamaBaseUrl.replace(/\/$/, "")}/models` } });
    const models = await ollamaModels();
    trace?.add({ handler: "Ollama OpenAI-compatible API", action: "Return local model catalog", input: { count: models.length }, output: models, forwardedTo: "Request & Trip Agent", forwardedInput: { selectedModel: settings.ollamaModel, installedModels: models.map(item => item.id) } });
    if (!models.some(item => item.id === settings.ollamaModel || item.id.startsWith(`${settings.ollamaModel}:`))) throw new Error(`Ollama is connected, but model '${settings.ollamaModel}' is not installed.`);
    const client = new OpenAI({ apiKey: "local-ollama", baseURL: settings.ollamaBaseUrl, maxRetries: 0 });
    const model = new OpenAIChatCompletionsModel(client, settings.ollamaModel);
    const agent = new Agent({ name: "Request & Trip Agent", instructions, model, outputType: TripExtractionSchema });
    setTracingDisabled(true);
    try {
      trace?.add({ handler: "OpenAI Agents SDK Runner", action: "Run Request & Trip Agent", input: { provider: "ollama", baseUrl: settings.ollamaBaseUrl, model: settings.ollamaModel, instructions, userInput: prompt, outputSchema: "TripExtractionSchema" }, output: "Runner request sent to the local Chat Completions model.", forwardedTo: "Ollama Model", forwardedInput: { instructions, userInput: prompt, outputSchema: "TripExtractionSchema" } });
      const result = await new Runner().run(agent, prompt, { maxTurns: 1 });
      const extraction = TripExtractionSchema.parse(result.finalOutput);
      trace?.add({ handler: "Ollama Model", action: "Return structured trip extraction", input: { model: settings.ollamaModel }, output: extraction, forwardedTo: "Request & Trip Agent", forwardedInput: extraction });
      return extraction;
    } catch (error) {
      trace?.add({ handler: "Ollama Model", action: "Fail trip extraction", input: { model: settings.ollamaModel }, output: { error: error instanceof Error ? error.message : "Model request failed" }, forwardedTo: "Request & Trip Agent fallback" });
      throw new Error(`Ollama model '${settings.ollamaModel}' did not return the required structured extraction. Select a tool-capable model and check the local server logs.`);
    }
  }

  trace?.add({ handler: "ChatGPT OAuth Provider", action: "Load authorized access token", input: { protectedStore: "Windows DPAPI", requiredScopes: ["chatgpt.tokens.use.direct", "resource.invoke"] }, output: "Token loaded or refreshed from protected storage; token value redacted.", forwardedTo: "ChatGPT Responses API", forwardedInput: { authorization: "Bearer [redacted]" } });
  const accessToken = await chatGPTAccessToken();
  let modelName = settings.chatgptModel;
  if (!modelName) {
    const choices = await listChatGPTModels();
    if (!choices.length) throw new Error("ChatGPT returned no models visible to this account.");
    modelName = choices[0].id;
    await updateModelSettings({ chatgptModel: modelName });
    trace?.add({ handler: "ChatGPT Models API", action: "Discover account-visible models", input: { endpoint: "GET /v1/models" }, output: choices, forwardedTo: "Model Provider Settings", forwardedInput: { selectedModel: modelName } });
  }
  const client = new OpenAI({ apiKey: accessToken, baseURL: "https://api.openai.com/v1", maxRetries: 0 });
  const modelInput = { model: modelName, instructions, input: [{ role: "user" as const, content: prompt }], text: { format: { type: "json_schema" as const, name: "trip_extraction", strict: true, schema: extractionSchema(operationalData) } }, store: false as const, stream: true as const };
  trace?.add({ handler: "OpenAI Responses API Adapter", action: "Submit structured extraction request", input: { ...modelInput, authorization: "Bearer [redacted]" }, output: "POST /v1/responses sent with store=false and stream=true.", forwardedTo: "ChatGPT Model", forwardedInput: modelInput });
  const stream = await client.responses.create(modelInput);
  let output = ""; let completed = false;
  for await (const event of stream) {
    if (event.type === "response.output_text.delta") output += event.delta;
    else if (event.type === "response.failed") throw new Error(`ChatGPT inference failed: ${event.response.error?.code ?? "unknown_error"}`);
    else if (event.type === "response.incomplete") throw new Error("ChatGPT response was incomplete. Please retry the request.");
    else if (event.type === "response.completed") completed = true;
  }
  if (!completed) throw new Error("ChatGPT stream ended before response.completed.");
  const extraction = TripExtractionSchema.parse(JSON.parse(output));
  trace?.add({ handler: "ChatGPT Model", action: "Return structured trip extraction", input: { model: modelName }, output: extraction, forwardedTo: "Request & Trip Agent", forwardedInput: extraction });
  return extraction;
}
