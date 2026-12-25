# GateCarry · Airport Baggage Delivery

## Introduction

**GateCarry** is an AI-assisted application inspired by the baggage-delivery services commonly seen at Japanese airports, making travel more convenient by arranging luggage delivery from hotels to airports. It connects natural-language trip requests to a transactional booking workflow: validate the destination and delivery timing, check availability, present a quote, confirm the booking, and track handling completion. A traveler requesting delivery to Haneda before an evening flight follows the same business workflow whether the request begins in a structured form or a conversation.

The architecture separates **language interpretation, policy retrieval, and transaction processing**. The model extracts trip details, while application logic identifies missing information and controls eligibility, pricing, quota allocation, and booking state. Online bookings and in-person entries share a single airport/day quota ledger. Versioned policy documents provide airport- and date-scoped guidance through RAG, with source citations and explicit insufficient-evidence or conflict outcomes; operational records remain authoritative for availability and confirmation.

**Model Context Protocol (MCP)** provides the tool interface between workflow agents and business operations. Validated inputs and outputs, structured outcome categories, operation IDs, and bounded retries define how each interaction succeeds or recovers. Stable idempotency keys support repeatable booking requests, SQLite checkpoints preserve workflow progress, and a durable notification outbox separates booking confirmation from message delivery. Ambiguous remote responses enter a reconciliation flow instead of being treated as definite failures.

Built with **TypeScript, Node.js, and SQLite**, GateCarry is a runnable architecture demonstration covering AI integration, domain boundaries, transactional consistency, and failure recovery. The current implementation supports local demo operations and a configurable operations gateway; live courier fulfillment and production-scale validation are outside its demonstrated scope.

![GateCarry interface showing the two-day revenue dashboard and hotel-to-airport trip form](./docs/images/gatecarry-ui.png)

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
| Input/output contracts | Zod v4 | Validates API and MCP tool inputs, MCP tool data outputs, and the shared MCP result envelope. |
| Application agents | TypeScript workflow classes | `AvailabilityAgent`, `BookingOperationsAgent`, and `TrackingCustomerCareAgent` coordinate the steps. The optional `RequestTripAgent` extracts fields from natural-language input. Agent classes orchestrate work; deterministic application rules own eligibility, price, and booking decisions. |
| Tool transport | Model Context Protocol (MCP) TypeScript client/server using stdio JSON-RPC | Routes agent/application requests to operational tools with typed outcomes, operation IDs, deadlines, and retry guidance. |
| Operational tools | Deterministic TypeScript functions registered as MCP tools | Validate availability, retrieve policy context, quote, book, and update delivery status. See the operation reference below. |
| Model / AI | OpenAI SDK and OpenAI Agents SDK | The configured ChatGPT or Ollama model extracts trip fields, suggests alternate policy-search terms, and explains retrieved evidence. ChatGPT uses the Responses API; Ollama uses the Agents SDK `Runner` with its OpenAI-compatible endpoint. The structured form bypasses trip extraction; model output never decides availability or price. |
| RAG | Local Markdown policy files and weighted lexical search | The configured model can expand query vocabulary; deterministic code filters and ranks policy passages. No embeddings or vector database are used. Retrieved policy evidence does not override operational availability. |
| Persistence | Node built-in `node:sqlite` | `.data/gatecarry.sqlite3` stores model settings, quotes, bookings, status history, the shared channel-slot ledger, booking-operation outcomes, notification outbox, and incrementally checkpointed workflow traces. Existing JSON stores are imported once on first startup and retained as migration backups. ChatGPT OAuth credentials remain separately protected by Windows DPAPI. |

The active persistence layer is SQL, not JSON. SQLite schema and legacy import logic are in [`src/domain/database.ts`](./src/domain/database.ts); booking and quote queries are in [`src/domain/booking-store.ts`](./src/domain/booking-store.ts). Route configuration and policy documents are maintained locally. MCP tool definitions are in [`src/mcp/server.ts`](./src/mcp/server.ts), and the client is in [`src/mcp/client.ts`](./src/mcp/client.ts). Node's built-in SQLite API is currently classified as release-candidate stability in the [official documentation](https://nodejs.org/api/sqlite.html); this avoids the extra Windows C++ toolchain required by native SQLite packages.

The text-request path uses the configured model to extract explicit trip facts and, for policy questions, explain retrieved evidence. If the provider is unavailable, trip requests fall back to local parsing and policy questions fall back to cited source passages. Both input methods use the same availability and booking rules.

### MCP operation tools

| Tool | Description | How it works | Use in the three-step UI |
|---|---|---|---|
| `check_same_day_availability` | Checks full eligibility for hotel-to-airport delivery. | Loads operational routes and remaining capacity, then applies the domain rules for service area, terminal, cutoff, bag/weight limits, timing, and flight buffer. Returns availability, reason code, pickup window, and estimated arrival. | **Step 1 — Check availability** |
| `check_hotel_service_area` | Checks whether a hotel/airport/terminal route is supported. | Resolves the hotel and airport, verifies terminal support, the hotel's service-airport list, and a matching route; returns a boolean and reason code. | Separate helper; Step 1 uses the combined availability tool. |
| `get_same_day_cutoff` | Returns the route's cutoff and timezone. | Resolves the hotel and route, then returns the configured cutoff and hotel timezone, or a route-unavailable result. | Separate helper; Step 1 uses the combined availability tool. |
| `check_courier_capacity` | Checks remaining bag capacity for a route/date. | Resolves the hotel and route, reads remaining capacity for that pickup date, and returns capacity plus an availability reason code. | Separate helper; Step 1 uses the combined availability tool. |
| `search_baggage_policies` | Retrieves airport/date-applicable policy evidence. | Filters versioned Markdown chunks, scores heading/body term overlap, and returns `SUFFICIENT`, `INSUFFICIENT_EVIDENCE`, or `CONTRADICTORY` with passages and citations. | Supplies policy context after Step 1; it does not determine availability. |
| `quote_baggage_delivery` | Rechecks eligibility and prices the requested delivery. | Uses a caller-stable quote idempotency key; retries return the same expiring quote. If eligible, multiplies the route's per-bag price by bag count. | **Step 2 — Review quote** |
| `create_baggage_booking` | Creates or reconciles a booking after traveler confirmation. | Uses the quote ID as the booking idempotency key, rechecks availability, and reserves the shared airport/day quota. Remote timeouts return an unknown outcome for reconciliation rather than starting a new booking. | **Step 2 — Book delivery** |
| `record_in_person_booking` | Reserves one in-person request in the shared airport/day quota. | Uses the caller's idempotency key and the same `airport_request_slots` ledger as online booking confirmation. | Operations entry; consumes one airport/day request slot. |
| `cancel_in_person_booking` | Releases an in-person request quota slot. | Takes the original reservation ID; an uncertain result must be reconciled before another cancellation attempt. | Operations entry. |
| `get_in_person_booking_status` | Checks an in-person reservation by its original key. | Reads the shared quota ledger without creating another reservation. | Reconciliation after an uncertain in-person reservation. |
| `reconcile_booking_operation` | Checks the remote outcome of an online booking operation. | Looks up the original idempotency key and imports a found booking into local durable state. | Reconciliation after an uncertain booking response. |
| `list_baggage_bookings` | Returns saved bookings and status history. | Reads booking records and their ordered status-history rows from SQL, or requests them from a configured operations gateway. | Loads saved deliveries in **Step 3**. |
| `get_baggage_status` | Reads one booking by reference. | Retrieves the booking and its ordered status history from SQL, or from a configured operations gateway. | Backend lookup; the current UI loads the booking list. |
| `update_baggage_status` | Advances a booking through an allowed status transition. | Checks the transition map, updates the booking row, and appends a timestamped status-history entry. Remote retries use a deterministic booking/status idempotency key. | **Step 3 — Confirm handling complete** (`DELIVERED`) |
| `send_booking_notification` | Queues a booking notification. | Writes to the durable SQL outbox; the production MCP process dispatches queued rows with idempotent retry. | Backend-only; no notification control in the current UI. |
| `list_booking_notifications` | Lists notifications, optionally filtered by booking. | Queries the SQL notification outbox by booking reference. | Backend-only; no notification screen in the current UI. |
| `get_notification_operation` | Checks whether an idempotent notification request reached the outbox. | Reads the durable outbox by the caller's idempotency key. | Reconciliation after an uncertain notification enqueue. |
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

The structured form bypasses model-based trip extraction. Policy retrieval may still use the configured model to suggest alternate search terms. For text requests, the model extracts trip facts and can explain retrieved policy passages; application rules and operation tools decide eligibility, pricing, booking, and completion. Policy explanations do not override those decisions.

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

The API and workflow agents coordinate each stage. MCP tools apply operational rules and access local data. The structured form does not use a model to extract trip details or decide availability; policy retrieval may use the configured model to expand search terms.

## Run locally

Requirements: Node.js 22.13 or newer, for the built-in SQLite module.

```powershell
npm install
npm run build
npm start
```

Open [http://127.0.0.1:1455/](http://127.0.0.1:1455/). In VS Code, run **Run GateCarry Airport Baggage Delivery**. Press **Ctrl+C** in the terminal to stop the server.

## Local MCP endpoint

GateCarry's web application uses the MCP server over stdio. To expose the same tool registry to other local MCP clients, start a separate Streamable HTTP MCP process after building:

```powershell
npm run build
npm run mcp:http
```

The endpoint is `http://127.0.0.1:1456/mcp` by default. Set `GATECARRY_MCP_HTTP_PORT` to choose another port. It binds only to loopback and validates the request Host and any Origin headers. The stdio transport remains available for GateCarry's own client.

## Concepts 1: RAG (Retrieval-Augmented Generation)

### What is RAG?

RAG is a way to answer a question using relevant information retrieved from an external knowledge source at request time. Instead of relying only on facts remembered during model training, an application searches its own documents, selects useful passages, and makes those passages available as supporting context. This is retrieval plus augmentation; it is not model fine-tuning.

GateCarry uses this pattern for policy questions in chat: deterministic retrieval finds airport/date-applicable passages, and the configured language model explains those passages with citations. The application returns an insufficient-evidence response instead of asking the model to fill gaps when retrieval is weak or conflicting. If generation fails, it returns the applicable source passages without a generated explanation.

### Which model does GateCarry use for RAG?

**RAG uses the provider and model selected in Settings** for optional query expansion and policy explanation. Select ChatGPT to use the existing signed-in Responses API integration, or Ollama to use the configured local model (default `qwen3:1.7b`). No separate RAG model setting is needed. ChatGPT uses the selected model, or discovers an account-visible model when none is selected.

Retrieval and generation have different jobs. Before calling `search_baggage_policies`, the selected model can suggest alternate terms for the query; if it is unavailable, the original query and built-in synonyms are used. The MCP tool then filters and ranks local Markdown passages deterministically—it does not delegate passage selection or scoring to the model. The Policy Explanation Agent sends the question and retrieved evidence to the selected model. The model returns structured claims with passage IDs and verbatim quotes. The app checks the response schema, verifies citation IDs and quoted text, and displays the answer alongside full supporting passages. These checks verify references, not that a model's interpretation is always correct.

Only sufficiently supported policy questions enter generation. Weak or contradictory retrieval abstains; the model can also abstain when retrieved passages do not answer the question. A model error, timeout, or invalid citation produces a labeled extractive fallback. Generation permits one model turn with a 30-second inference deadline and no provider retries. The structured trip form continues to work without a model; operational slot counts, prices, and booking outcomes remain tool-owned.

### How the policy retrieval flow works

1. **Ask a policy question.** For example: “What items can I pack for delivery to Haneda?”
2. **Expand the search language.** The configured model may suggest policy terms that mean the same thing; if it is unavailable, the original wording is still searched.
3. **Find the relevant rules.** GateCarry searches its policy documents and uses the airport and travel date, when known, to select applicable guidance. Updated documents are picked up automatically.
4. **Check the evidence.** If the matches are too weak or the rules conflict, GateCarry says it cannot provide a supported answer instead of guessing.
5. **Explain the policy.** The ChatGPT or Ollama model selected in Settings receives the question and the relevant policy passages, then prepares an explanation with citations.
6. **Show the answer and its sources.** GateCarry checks that the citations and quoted text exist in the retrieved passages. If the model is unavailable or those checks fail, it shows the source passages directly.

```mermaid
flowchart LR
    Q[Policy question] --> X[Configured model suggests alternate terms]
    X --> P[Deterministic scoped policy search]
    Q --> P
    P --> E{Enough supporting evidence?}
    E -->|Yes| M[ChatGPT or Ollama explains]
    M --> A[Answer with sources]
    E -->|No| N[Explain the evidence gap]
```

**Policy guidance is separate from booking decisions.** Available slots, prices, and booking confirmation come from operational tools and records—not from the model's policy explanation. A trip availability check can display supporting policy passages without asking a model to generate a policy answer.

### What this implementation does not do

- Retrieval does not use embeddings, a vector database, vector similarity, BM25, or an LLM reranker. The model may expand query vocabulary, but deterministic code filters and scores passages and the model explains evidence only after retrieval.
- Access-classification metadata is preserved but is not an authorization filter; access control is outside this RAG retrieval step.
- Policy text does not override operational availability, capacity, timing, eligibility, quote, or booking rules. Those are handled by application logic and operational tools.
- Keyword overlap can miss a relevant passage when a question uses different wording from the policy. Include terms likely to appear in the policy heading or body when searching.
- Cache freshness uses a content fingerprint checked on each search. A policy writer should update a file atomically so the next search sees a complete version.

The search implementation is in [`src/agents/policy-rag-agent.ts`](./src/agents/policy-rag-agent.ts); the chat and availability flows that call it are in [`src/agents/request-trip-agent.ts`](./src/agents/request-trip-agent.ts) and [`src/index.ts`](./src/index.ts).

## Japan airport database baseline (v1)

The launch catalog uses the eight busiest airports in the [Kansai Airports FY2025 passenger comparison](https://rs.kansai-airports.co.jp/business/advertising/airport_kix.pdf), including both major Tokyo passenger gateways. Catalog inclusion does not activate a hotel route.

| Market | Airports |
|---|---|
| Tokyo | Haneda (`HND`), Narita (`NRT`) |
| Osaka / Kansai | Kansai (`KIX`), Itami (`ITM`) |
| Fukuoka | Fukuoka (`FUK`) |
| Sapporo | New Chitose (`CTS`) |
| Okinawa | Naha (`OKA`) |
| Nagoya | Chubu Centrair (`NGO`) |

| Rule | v1 definition |
|---|---|
| Daily request cap | **30 total confirmed requests per airport** per planned airport drop-off date in Japan Standard Time (JST), shared by in-person and online bookings. A multi-bag booking is one request; quotes do not consume this cap. The quota is not measured in bags and there is no separate physical holding-capacity limit. |
| Departure planning slots | Daily at **05:00, 07:00, 09:00, 11:00, 13:00, 15:00, 17:00, 19:00, and 21:00 JST**. A two-hour cadence starting at 05:00 does not land at 22:00. These are placeholder planning slots, not verified flights or courier pickup times. |
| Maximum hold | **48 hours** from airport receipt, not from hotel pickup. |
| Holding price | **¥5,000 per request** for up to 24 hours; **¥2,000 extra** for more than 24 and up to 48 hours (**¥7,000 total**). This assumes per-request rather than per-bag pricing. |

The additive [`japan-airport-catalog-v1` migration](./src/domain/database.ts) seeds `airport_service_catalog`, `airport_service_policies`, and `airport_departure_template_slots` when GateCarry opens its database. It preserves existing bookings and quotes. The catalog does not activate additional routes or change demo quote pricing.

### Running booking-slot count

The demo reads the airport's limit from SQLite and subtracts confirmed bookings across all routes and terminals for that airport and date. Online bookings and in-person bookings share the same 30-slot quota; quotes do not consume a slot. Completed or cancelled online bookings still count toward this daily request limit. Retrying a successful online confirmation returns the same booking. For the demo's same-day routes, the planned drop-off date is the pickup date in JST.

The dashboard refreshes the two-day counts every 15 seconds while visible. The Airport slots tab can record and undo one in-person booking at a time; these records consume the same quota used by online bookings. `GET /api/airport-booking-slots?airportCode=HND&serviceDate=YYYY-MM-DD` returns the limit, channel counts, and remaining slots. Availability and quotes can report that the airport is full, but only booking confirmation or recording an in-person booking consumes a slot. Online confirmation checks the airport limit and remaining demo courier bag capacity in one database transaction. In-person slot entries have no booking amount, so they do not appear in the revenue totals.

**The 30-request airport quota and courier bag capacity are separate.** The quota is shared across online and in-person requests. There is no additional airport holding-capacity counter or allocation per placeholder departure slot.

### Two-day dashboard tabs

**Airport slots** shows the remaining daily quota at each catalog airport and marks airports without a configured courier route. **Daily revenue** shows the saved booking amounts and booking count across airports for each service date, excluding cancellations. These are booked amounts, not payments collected.

Both tabs use the same rolling window of **today and tomorrow in Japan time** and refresh after a booking attempt and every 15 seconds while the page is visible. The window filters the dashboard only; it does not delete or modify older bookings.

## Booking workflow reliability

- Online confirmations and in-person requests reserve from the same `airport_request_slots` ledger. The online booking row, quota allocation, and confirmation-notification outbox entry commit together in local mode.
- Each execution-trace event is checkpointed to SQLite as it is added, before the next workflow operation is called. Completed runs retain the full trace.
- Production booking confirmation writes a durable operation record using the quote ID as its idempotency key before calling the operations gateway. If the response is lost, GateCarry looks up that same key. If it still cannot determine the result, the API returns **202 / UNKNOWN**; the UI offers a status check for the original operation, not a new booking key. Its quota allocation stays reserved while unresolved.
- Booking-confirmation notifications are saved to a durable outbox separately from the booking response. In production, the MCP process dispatches them with a notification ID as the idempotency key and retries failures with backoff; notification delivery does not reverse a confirmed booking.
- The natural-language agent, reference-data endpoint, and MCP availability tools load operational facts through the same provider. Local demo data supplies all catalog airports but has terminal and route detail only where configured; gateway mode uses the gateway's operational catalog.

The production operations gateway remains the authority for route, schedule, and capacity facts. Its booking create/list operations must honor the idempotency key, and its notification endpoint must honor notification idempotency for safe retries. GateCarry's SQLite quota ledger is shared by online and in-person channels within this instance.

## What is MCP?

The **Model Context Protocol (MCP)** gives AI applications a standard way to **discover tools, request their execution, and receive their results**.

Think of it as **Yellow Pages plus a standard phone call**: the directory describes what services are available, and the calling interface lets a client use the selected service. MCP is not the agent or the business logic.

**The agent or application chooses the tool. The MCP server invokes that tool; it does not choose the business action.** It is not a redirect asking the agent to contact a separate tool endpoint.

### Which component does what?

| Component | Its job |
|---|---|
| **Agent** | Coordinates the request, requests the required tool operation, receives its result, and determines the next step. |
| **MCP client** | Sends the tool request to the server and passes the returned result back to the calling agent. |
| **MCP server** | Receives the request, validates the arguments, invokes the named tool, and returns its result through MCP. |
| **Tool** | Executes application code—for example, searching policy documents or checking booking availability. |
| **RAG workflow** | Retrieves relevant passages and combines them with the question to provide evidence for an answer. |
| **Model** | Interprets the request or explains retrieved policy evidence. It does not directly execute business operations. |

### Example: a policy question in GateCarry

A traveler asks: **“What can I pack for delivery to Haneda tomorrow?”**

The Request Agent identifies the question's context and asks the Policy & RAG Agent to retrieve applicable guidance. That component calls the policy-search tool through MCP.

The complete round trip is:

**Request:** Calling agent → MCP client → MCP server → Tool

**Result:** Tool → MCP server → MCP client → Calling agent

In this example, the calling component is the Policy & RAG Agent, which then returns the retrieved evidence to the Request Agent. The tool does not send its result directly to the model.

~~~mermaid
sequenceDiagram
    participant Agent as Request Agent
    participant RAG as Policy & RAG Agent
    participant Client as MCP Client
    participant Server as MCP Server
    participant Tool as Policy-search tool
    participant Model as ChatGPT / Ollama

    Agent->>RAG: Find packing guidance for HND and the travel date
    Note over RAG: May first ask the model for alternate search terms
    RAG->>Client: Call search_baggage_policies with question, airport, date
    Client->>Server: MCP tool request
    Server->>Tool: Validate inputs and invoke the tool
    Tool->>Tool: Search applicable policy documents
    Tool-->>Server: Passages, sources, and evidence status
    Server-->>Client: MCP result containing the tool output
    Client-->>RAG: Return the parsed tool result
    RAG-->>Agent: Return retrieved policy evidence

    Agent->>RAG: Explain the question using the evidence
    RAG->>Model: Question plus supporting passages
    Model-->>RAG: Explanation with citations
    RAG->>RAG: Check citation references and quoted text
    RAG-->>Agent: Answer with its supporting passages
    Note over Agent: Present the answer to the traveler
~~~

The tool inputs are the **question, airport, date, and optional search terms**. Its output is **policy passages, source/version details, and an evidence status**. MCP carries these inputs and outputs; it does not itself search documents or write the explanation. Model calls use the configured provider integration, not MCP.

If evidence is weak or conflicting, GateCarry reports that gap instead of generating a supported answer. If the explanation model fails, it returns the retrieved passages directly.

For booking availability, the same MCP round trip calls an availability tool instead. That tool checks operational data and business rules; a policy explanation cannot confirm availability or create a booking.

## Where GateCarry's MCP server runs

The server is local, not a publicly hosted service. Both transports expose the same registered tool set:

| Transport | Where it runs | Who connects |
|---|---|---|
| **stdio** | GateCarry's API launches the MCP server as a child process. | GateCarry's built-in MCP client communicates through the process's stdin/stdout. |
| **Streamable HTTP** | A separate process listens at `http://127.0.0.1:1456/mcp` by default. | Other MCP-compatible clients on the same machine connect to this URL. |

Start the HTTP endpoint with `npm run mcp:http` after building. `GATECARRY_MCP_HTTP_PORT` selects a different port. The listener binds to loopback and checks Host and Origin headers.

The shared tools are registered in [the MCP server](./src/mcp/server.ts); [the built-in client](./src/mcp/client.ts) uses stdio, and [the HTTP entry point](./src/mcp/http-server.ts) exposes the localhost endpoint.

### Why use MCP rather than call a function directly?

Direct function calls can perform the same business work. MCP makes that work accessible through a reusable interface: another MCP-compatible application can discover and call GateCarry's tools without custom integration code for each operation.

**In the current GateCarry implementation, application code chooses most tool calls.** MCP provides the communication and execution interface; it does not make the workflow autonomous or give the model authority over business rules.

Read-only lookups have deadlines and bounded retries. An uncertain state-changing result is reconciled using the original operation rather than blindly creating another booking.
