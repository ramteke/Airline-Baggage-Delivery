# GateCarry · Airport Baggage Delivery

## Introduction

Travelers leaving a hotel may need their baggage delivered to an airport terminal before a later flight. The key questions are whether the hotel and terminal are served, whether the pickup cutoff and route capacity allow delivery, and whether the expected arrival leaves enough time before departure. A booking should only be made after those checks pass, and the delivery should only be marked complete after the traveler confirms the baggage has reached the airport.

GateCarry guides the traveler through that use case in one page: **check availability → book an available route → confirm handling complete**. For example, a traveler can enter “two bags, 36 kg, from Sakura Hotel to Haneda Terminal 3 for an 8 PM flight” in the structured form or describe the same request in the text popup.

## User flow

GateCarry presents the task as a guided, single-page experience with a three-step progress bar. The traveler can use the structured form or choose **Describe the trip instead** to enter a request in plain language.

1. **Enter the trip and check availability.** The form asks for hotel, airport and terminal, pickup date, flight departure, and baggage count/weight; preferred pickup and airport-arrival times are optional. The text popup accepts the same facts in a sentence. If details are missing, the popup asks for them and retains the details already provided. Both entry methods converge on the same availability check.
2. **Review the availability result and book.** GateCarry shows a clear available/unavailable result and reason. When eligible, it also shows the pickup window and estimated airport arrival, and unlocks quote review. The traveler sees the price before choosing **Book delivery**. Unavailable routes cannot proceed to booking, and checking availability alone never creates a booking.
3. **Confirm handling is complete.** Step 3 lists saved deliveries, including their booking reference and current status. After the baggage reaches the airport, the traveler chooses **Confirm handling complete** on the matching booking. GateCarry records `DELIVERED` and saves the confirmation in the booking's status history; this is a traveler assertion, not automated courier or baggage verification.

The interface keeps the next action clear: unavailable requests stop at Step 1, eligible requests can continue to Step 2, and saved bookings remain available in Step 3 after a page refresh.

## Technology stack and components

| Component | Technology | Responsibility |
|---|---|---|
| Browser UI | HTML, CSS, vanilla JavaScript | Structured trip form, text-request popup, quote review, booking, and completion confirmation. No frontend framework. |
| HTTP backend | Node.js 22.13+ and strict TypeScript, using the built-in `http` server | Serves the page and exposes the workflow endpoints in [`src/index.ts`](./src/index.ts). |
| Input validation | Zod v4 | Validates API request bodies and MCP tool arguments. |
| Application agents | TypeScript workflow classes | `AvailabilityAgent`, `BookingOperationsAgent`, and `TrackingCustomerCareAgent` coordinate the steps. The optional `RequestTripAgent` extracts fields from natural-language input. Agent classes orchestrate work; deterministic application rules own eligibility, price, and booking decisions. |
| Tool transport | Model Context Protocol (MCP) TypeScript client/server using stdio JSON-RPC | Routes agent/application requests to local operational tools. The MCP server validates and authorizes tool arguments. |
| Operational tools | Deterministic TypeScript functions registered as MCP tools | Validate availability, retrieve policy context, quote, book, and update delivery status. See the operation reference below. |
| Model / AI | OpenAI SDK and OpenAI Agents SDK | The text-request popup calls `RequestTripAgent` and `ModelGateway` to extract trip fields. ChatGPT plan access uses the public Responses API. Ollama uses the Agents SDK `Runner` with its OpenAI-compatible Chat Completions endpoint. The structured form does not invoke a model; model output never decides availability or price. |
| RAG | Local Markdown policy files and weighted lexical search | `PolicyRagAgent` retrieves relevant policy passages by term overlap. It uses no embeddings or vector database; retrieved policy text is context and does not override availability rules. |
| Persistence | Node built-in `node:sqlite` | `.data/gatecarry.sqlite3` stores model settings, quotes, bookings, status history, notifications, and workflow traces. Existing JSON stores are imported once on first startup and retained as migration backups. ChatGPT OAuth credentials remain separately protected by Windows DPAPI. |

The active persistence layer is SQL, not JSON. SQLite schema and legacy import logic are in [`src/domain/database.ts`](./src/domain/database.ts); booking and quote queries are in [`src/domain/booking-store.ts`](./src/domain/booking-store.ts). Route configuration and policy documents are maintained locally. MCP tool definitions are in [`src/mcp/server.ts`](./src/mcp/server.ts), and the client is in [`src/mcp/client.ts`](./src/mcp/client.ts). Node's built-in SQLite API is currently classified as release-candidate stability in the [official documentation](https://nodejs.org/api/sqlite.html); this avoids the extra Windows C++ toolchain required by native SQLite packages.

The text-request path uses a model only to extract explicit trip facts. If a provider is unavailable, the request agent can fall back to local parsing and ask for missing details. Both input methods ultimately use the same availability and booking rules.

### MCP operation tools

| Tool | Description | How it works | Use in the three-step UI |
|---|---|---|---|
| `check_same_day_availability` | Checks full eligibility for hotel-to-airport delivery. | Loads operational routes and remaining capacity, then applies the domain rules for service area, terminal, cutoff, bag/weight limits, timing, and flight buffer. Returns availability, reason code, pickup window, and estimated arrival. | **Step 1 — Check availability** |
| `check_hotel_service_area` | Checks whether a hotel/airport/terminal route is supported. | Resolves the hotel and airport, verifies terminal support, the hotel's service-airport list, and a matching route; returns a boolean and reason code. | Separate helper; Step 1 uses the combined availability tool. |
| `get_same_day_cutoff` | Returns the route's cutoff and timezone. | Resolves the hotel and route, then returns the configured cutoff and hotel timezone, or a route-unavailable result. | Separate helper; Step 1 uses the combined availability tool. |
| `check_courier_capacity` | Checks remaining bag capacity for a route/date. | Resolves the hotel and route, reads remaining capacity for that pickup date, and returns capacity plus an availability reason code. | Separate helper; Step 1 uses the combined availability tool. |
| `search_baggage_policies` | Retrieves relevant local policy passages. | Splits the query into terms, scores Markdown policy chunks using section/body term overlap, and returns the highest-scoring passages. | Supplies policy context after Step 1; it does not determine availability. |
| `quote_baggage_delivery` | Rechecks eligibility and prices the requested delivery. | Runs the full availability check again; if eligible, multiplies the route's per-bag price by bag count and saves an expiring quote. | **Step 2 — Review quote** |
| `create_baggage_booking` | Creates or reuses a booking after traveler confirmation. | Looks up the idempotency key first, then validates quote expiry, request match, and one-time confirmation proof. It rechecks availability before saving a booking and initial status-history row; a configured operations gateway can handle the external booking. | **Step 2 — Book delivery** |
| `list_baggage_bookings` | Returns saved bookings and status history. | Reads booking records and their ordered status-history rows from SQL, or requests them from a configured operations gateway. | Loads saved deliveries in **Step 3**. |
| `get_baggage_status` | Reads one booking by reference. | Retrieves the booking and its ordered status history from SQL, or from a configured operations gateway. | Backend lookup; the current UI loads the booking list. |
| `update_baggage_status` | Advances a booking through an allowed status transition. | Checks the transition map, updates the booking row, and appends a timestamped status-history entry with the supplied note; a configured gateway can perform the update. | **Step 3 — Confirm handling complete** (`DELIVERED`) |
| `send_booking_notification` | Queues or forwards a booking notification. | Verifies the booking exists, then inserts a notification into the SQL outbox or sends it to a configured operations gateway. | Backend-only; no notification control in the current UI. |
| `list_booking_notifications` | Lists notifications, optionally filtered by booking. | Queries the SQL notification table by booking reference, or reads from the configured operations gateway. | Backend-only; no notification screen in the current UI. |
| `get_operations_overview` | Summarizes route capacity and booking activity. | Reads routes, bookings, and notifications, calculates remaining/reserved capacity, and groups bookings by status. | Backend-only; no Operations screen in the current UI. |

## Architecture overview

The map below is intentionally compact so the full request path is readable at normal page width.

```mermaid
flowchart TB
    Traveler[Traveler] --> UI["Browser UI<br/>Trip form or text prompt"]
    UI --> API["Node.js and TypeScript API<br/>Validation and orchestration"]
    API --> Workflow["Workflow agents<br/>Availability, booking, tracking"]

    API -. "Text prompt only" .-> RequestAgent["Request and Trip Agent"]
    RequestAgent <--> Gateway["Model Gateway<br/>ChatGPT or Ollama"]
    RequestAgent --> Workflow

    Workflow --> MCP["MCP client and server"]
    MCP --> Tools["Operation tools<br/>Availability, quote, booking, status"]
    Tools --> SQLite[(SQLite)]
    MCP --> PolicyTool["Policy search tool (RAG)"]
    PolicyTool --> Policies["Markdown policy files"]

    Workflow --> API
    API --> UI
```

The structured form bypasses the model. For text requests, the model only extracts trip facts; application rules and operation tools decide eligibility, pricing, booking, and completion. Policy search supplies context and does not make those decisions.

## Sequence diagram: baggage delivery request

This sample uses the structured trip form. A plain-text request first uses the Request and Trip Agent plus the Model Gateway to extract trip facts, then joins the same availability workflow. The model does not decide eligibility or price.

```mermaid
sequenceDiagram
    actor Traveler
    participant UI as Browser UI
    participant App as GateCarry API and agents
    participant Tools as MCP tools
    participant Data as Local data

    Traveler->>UI: Enter trip and flight details
    UI->>App: POST /api/availability
    App->>Tools: Check route, cutoff, capacity
    Tools->>Data: Read route and current bookings
    Data-->>Tools: Route and capacity data
    Tools-->>App: Eligibility and reason
    App->>Tools: Retrieve relevant policy clauses (RAG)
    Tools->>Data: Search local Markdown policies
    Data-->>Tools: Matching policy passages
    Tools-->>App: Policy context, not a decision
    App-->>UI: Availability, reason, timing

    alt Route unavailable
        UI-->>Traveler: Show reason and keep booking disabled
    else Route available
        Traveler->>UI: Continue to quote
        UI->>App: POST /api/quote
        App->>Tools: Recheck availability and calculate price
        Tools->>Data: Save expiring quote
        Data-->>Tools: Quote ID and expiry
        Tools-->>App: Price and delivery estimates
        App-->>UI: Show quote

        Traveler->>UI: Confirm booking
        UI->>App: POST /api/bookings
        App->>Tools: Create booking with idempotency key
        Tools->>Data: Recheck and save BOOKED booking
        Data-->>Tools: Booking reference
        Tools-->>App: Booking result
        App-->>UI: Reference and pickup instructions

        Traveler->>UI: Confirm baggage reached airport
        UI->>App: Confirm handling complete
        App->>Tools: Change status to DELIVERED
        Tools->>Data: Save status and confirmation history
        Data-->>Tools: Updated booking
        Tools-->>App: Completion result
        App-->>UI: Show handling complete
    end
```

The API and workflow agents coordinate each stage. MCP tools apply the operational rules and access local data; the model is only involved in extracting fields from text input.

## Run locally

Requirements: Node.js 22.13 or newer, for the built-in SQLite module.

```powershell
npm install
npm run build
npm start
```

Open [http://127.0.0.1:1455/](http://127.0.0.1:1455/). In VS Code, run **Run GateCarry Airport Baggage Delivery**. Press **Ctrl+C** in the terminal to stop the server.
