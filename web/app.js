const $ = selector => document.querySelector(selector);
const state = {
  request: null,
  quote: null,
  reference: null,
  deliveries: [],
  lastTrace: null,
  tripDraft: null,
  quoteOperationId: null,
  pendingBookingKey: localStorage.getItem("gatecarry.pendingBookingKey")
};
let slotRequestId = 0;
let slotSelection = "";
let insightsRequestId = 0;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[char]);
}

function tokyoDate() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

async function api(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { "content-type": "application/json", ...(options.headers || {}) } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `Request failed (${response.status}).`);
    error.status = response.status;
    error.trace = body.trace;
    throw error;
  }
  return body;
}

function physicalOperationStorageKey(airportCode, serviceDate) {
  return `gatecarry.physical-operation.${airportCode}.${serviceDate}`;
}

async function refreshAirportBookingSlots() {
  const airportCode = $("#airportCode").value;
  const serviceDate = $("#pickupDate").value;
  const counter = $("#airport-booking-slots");
  const selection = `${airportCode}/${serviceDate}`;
  const requestId = ++slotRequestId;
  if (slotSelection !== selection) counter.hidden = true;
  slotSelection = selection;
  if (!airportCode || !serviceDate) return;

  try {
    const params = new URLSearchParams({ airportCode, serviceDate });
    const { slots } = await api(`/api/airport-booking-slots?${params}`);
    if (requestId !== slotRequestId) return;
    counter.hidden = !slots;
    if (slots) counter.textContent = `${slots.airportCode}: ${slots.remaining} of ${slots.limit} daily booking slots left.`;
  } catch {
    if (requestId === slotRequestId) counter.hidden = true;
  }
}

function insightDayHeading(serviceDate, index) {
  const date = escapeHtml(serviceDate);
  return `${index === 0 ? "Today" : "Tomorrow"} <time datetime="${date}">${date}</time>`;
}

function renderBookingInsights({ serviceDates, airports, revenue }) {
  const days = serviceDates.map((date, index) => `<th scope="col">${insightDayHeading(date, index)}</th>`).join("");
  const airportRows = airports.map(airport => {
    const routeStatus = airport.routeConfigured ? "" : '<span class="route-status">No courier route configured</span>';
    const counts = airport.days.map(day => {
      const disabled = day.remaining === 0;
      return `<td><strong>${escapeHtml(day.remaining)}</strong> of ${escapeHtml(airport.limit)} left
        <span class="route-status">${escapeHtml(day.physicalConfirmed)} in-person bookings</span>
        <button type="button" class="counter-booking-button" data-airport-code="${escapeHtml(airport.airportCode)}" data-service-date="${escapeHtml(day.serviceDate)}" ${disabled ? "disabled" : ""}>Record in-person booking</button>
      </td>`;
    }).join("");
    return `<tr><th scope="row">${escapeHtml(airport.airportName)} (${escapeHtml(airport.airportCode)})${routeStatus}</th>${counts}</tr>`;
  }).join("");
  $("#airport-slots-panel").innerHTML = `
    <p class="booking-insights-note">Daily booking quota in Japan time. Open quota does not confirm that an online courier route is configured.</p>
    <table class="airport-slots-table" aria-label="Remaining booking slots by airport and date">
      <thead><tr><th scope="col">Airport</th>${days}</tr></thead>
      <tbody>${airportRows}</tbody>
    </table>`;
  document.querySelectorAll(".counter-booking-button").forEach(button => {
    button.addEventListener("click", () => recordInPersonBooking(button));
  });

  const cards = revenue.map((day, index) => {
    const totals = day.totals.length ? day.totals : [{ currency: "JPY", amount: 0 }];
    const amounts = totals.map(({ currency, amount }) => {
      const formatted = new Intl.NumberFormat("en-US", { style: "currency", currency }).format(amount);
      return `<strong>${escapeHtml(formatted)}</strong>`;
    }).join("");
    return `<article class="booking-revenue-day">
      <h3>${insightDayHeading(day.serviceDate, index)}</h3>
      ${amounts}
      <p>${escapeHtml(day.bookingCount)} ${day.bookingCount === 1 ? "booking" : "bookings"}</p>
    </article>`;
  }).join("");
  $("#daily-revenue-panel").innerHTML = `
    <p class="booking-insights-note">Booked value by service date in Japan time, excluding cancellations. In-person quota entries have no price record and aren't included. Payments are not tracked.</p>
    <div class="booking-revenue-grid">${cards}</div>`;
}

async function recordInPersonBooking(button) {
  const airportCode = button.dataset.airportCode;
  const serviceDate = button.dataset.serviceDate;
  const storageKey = physicalOperationStorageKey(airportCode, serviceDate);
  const idempotencyKey = button.dataset.operationId || localStorage.getItem(storageKey) || crypto.randomUUID();
  localStorage.setItem(storageKey, idempotencyKey);
  button.dataset.operationId = idempotencyKey;
  button.disabled = true;
  try {
    const result = await api("/api/physical-slot-reservations", {
      method: "POST",
      body: JSON.stringify({ idempotencyKey, airportCode, serviceDate })
    });
    showRequestTrace(result.trace);
    if (result.outcome === "UNKNOWN") {
      showPhysicalSlotPending(`${airportCode} in-person booking`, airportCode, serviceDate, idempotencyKey);
      await refreshBookingInsights();
      return;
    }
    localStorage.removeItem(storageKey);
    showPhysicalSlotAction(`${airportCode} in-person booking recorded. `, result.reservationId);
    await refreshBookingInsights();
    await refreshAirportBookingSlots();
  } catch (error) {
    if (error.status === 409 || error.status === 404) localStorage.removeItem(storageKey);
    await refreshBookingInsights();
    showBookingInsightsMessage(error.message);
  }
}

async function undoInPersonBooking(reservationId) {
  try {
    let result = await api(`/api/physical-slot-reservations/${encodeURIComponent(reservationId)}`, { method: "DELETE" });
    if (result.outcome === "OUTCOME_UNKNOWN") {
      const status = await api(`/api/physical-slot-reservations/${encodeURIComponent(reservationId)}/status`);
      if (status.status === "CONFIRMED") {
        showPhysicalSlotAction("Slot is still reserved. ", reservationId);
        return;
      }
      result = { trace: status.trace };
    }
    showRequestTrace(result.trace);
    showBookingInsightsMessage("In-person booking removed; its slot is available again.");
    await refreshBookingInsights();
    await refreshAirportBookingSlots();
  } catch (error) {
    showBookingInsightsMessage(error.message);
  }
}

function showBookingInsightsMessage(message) {
  const status = $("#booking-insights-status");
  status.replaceChildren(document.createTextNode(message));
  status.hidden = false;
}

function showPhysicalSlotAction(message, reservationId) {
  const status = $("#booking-insights-status");
  const undo = document.createElement("button");
  undo.type = "button";
  undo.className = "counter-undo-button";
  undo.textContent = "Undo";
  undo.addEventListener("click", () => undoInPersonBooking(reservationId), { once: true });
  status.replaceChildren(document.createTextNode(message), undo);
  status.hidden = false;
}

function showPhysicalSlotPending(label, airportCode, serviceDate, idempotencyKey) {
  const status = $("#booking-insights-status");
  const check = document.createElement("button");
  check.type = "button";
  check.className = "counter-undo-button";
  check.textContent = "Check status";
  check.addEventListener("click", () => checkInPersonBooking(label, airportCode, serviceDate, idempotencyKey), { once: true });
  status.replaceChildren(document.createTextNode(`${label} result is uncertain. `), check);
  status.hidden = false;
}

async function checkInPersonBooking(label, airportCode, serviceDate, idempotencyKey) {
  try {
    const result = await api(`/api/physical-slot-reservations/${encodeURIComponent(idempotencyKey)}/status`);
    showRequestTrace(result.trace);
    if (result.status === "CONFIRMED") {
      localStorage.removeItem(physicalOperationStorageKey(airportCode, serviceDate));
      showPhysicalSlotAction(`${label} recorded. `, idempotencyKey);
      await refreshBookingInsights();
      await refreshAirportBookingSlots();
      return;
    }
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "counter-undo-button";
    retry.textContent = "Retry same operation";
    retry.addEventListener("click", () => {
      const button = document.createElement("button");
      button.dataset.airportCode = airportCode;
      button.dataset.serviceDate = serviceDate;
      button.dataset.operationId = idempotencyKey;
      void recordInPersonBooking(button);
    }, { once: true });
    const status = $("#booking-insights-status");
    status.replaceChildren(document.createTextNode("No reservation was found for that operation. "), retry);
    status.hidden = false;
  } catch (error) {
    showBookingInsightsMessage(error.message);
  }
}

async function refreshBookingInsights() {
  const requestId = ++insightsRequestId;
  const status = $("#booking-insights-status");
  let message = "";
  try {
    const { insights } = await api("/api/booking-insights");
    if (requestId !== insightsRequestId) return;
    if (insights) renderBookingInsights(insights);
    else message = "Booking data isn't available from the operations gateway.";
  } catch {
    if (requestId !== insightsRequestId) return;
    message = "Could not load booking data. It will refresh automatically.";
  }
  if (message) showBookingInsightsMessage(message);
  else if (!status.querySelector(".counter-undo-button")) status.hidden = true;
  if (message) {
    $("#airport-slots-panel").replaceChildren();
    $("#daily-revenue-panel").replaceChildren();
  }
}

function bindBookingTabs() {
  const tabs = [...document.querySelectorAll("#booking-insights [role='tab']")];
  for (const [index, tab] of tabs.entries()) {
    tab.addEventListener("click", () => {
      for (const candidate of tabs) {
        const selected = candidate === tab;
        candidate.setAttribute("aria-selected", String(selected));
        candidate.tabIndex = selected ? 0 : -1;
        document.getElementById(candidate.getAttribute("aria-controls")).hidden = !selected;
      }
    });
    tab.addEventListener("keydown", event => {
      let next;
      switch (event.key) {
        case "ArrowLeft": next = (index - 1 + tabs.length) % tabs.length; break;
        case "ArrowRight": next = (index + 1) % tabs.length; break;
        case "Home": next = 0; break;
        case "End": next = tabs.length - 1; break;
        default: return;
      }
      event.preventDefault();
      tabs[next].focus();
      tabs[next].click();
    });
  }
}

function showNotice(message, isError = false) {
  const notice = $("#workflow-notice");
  notice.textContent = message;
  notice.classList.toggle("error", isError);
}

function traceEntity(handler) {
  if (/Policy & RAG Agent|Weighted Lexical Policy RAG/i.test(handler)) return "RAG";
  if (/ChatGPT Model|Ollama Model/i.test(handler)) return "Model";
  if (/MCP Client|MCP Server/i.test(handler)) return "Tool";
  if (/Agents SDK Runner/i.test(handler)) return "Agent runtime";
  if (/Provider|Responses API Adapter|Models API|OpenAI-compatible API/i.test(handler)) return "Model connection";
  if (/Agent/i.test(handler)) return "Agent";
  if (/UI|HTTP API|Traveler UI|Browser/i.test(handler)) return "UI";
  return "Workflow";
}

function traceDetails(label, value) {
  if (value === undefined) return "";
  return `<details class="trace-value"><summary>${label}</summary><pre>${escapeHtml(JSON.stringify(value, null, 2))}</pre></details>`;
}

function clearRequestTrace() {
  state.lastTrace = null;
  $("#request-trace-toggle").hidden = true;
  const dialog = $("#request-trace-dialog");
  if (dialog.open) dialog.close();
  $("#request-trace-sequence").replaceChildren();
  $("#request-trace-summary").textContent = "";
}

function showRequestTrace(trace) {
  if (!trace?.steps?.length) return;
  state.lastTrace = trace;
  $("#request-trace-toggle").hidden = false;
  const status = trace.status === "FAILED" ? "FAILED" : trace.steps.some(step => step.status === "failed") ? "COMPLETED WITH FALLBACK" : "COMPLETED";
  $("#request-trace-summary").textContent = `${trace.event} · ${status} · ${trace.stepCount} ordered events · run ${trace.runId.slice(0, 8)}`;
  const sequence = $("#request-trace-sequence");
  sequence.replaceChildren();
  for (const step of trace.steps) {
    const item = document.createElement("article");
    item.className = `request-trace-event ${step.status === "failed" ? "failed" : ""}`;
    const meta = document.createElement("div");
    meta.className = "request-trace-event-meta";
    for (const value of [new Date(step.timestamp || trace.startedAt).toLocaleString(), step.stage, (step.type || step.action).replaceAll("_", " "), (step.status || "completed").toUpperCase()]) {
      const label = document.createElement("span");
      label.textContent = value;
      meta.append(label);
    }
    const route = document.createElement("p");
    route.className = "request-trace-route";
    route.textContent = `${traceEntity(step.handler)} · ${step.handler} → ${step.forwardedTo ? `${traceEntity(step.forwardedTo)} · ${step.forwardedTo}` : "Response"}`;
    const summary = document.createElement("p");
    summary.className = "request-trace-event-summary";
    summary.textContent = step.action;
    const details = document.createElement("div");
    details.innerHTML = `${traceDetails("Input received", step.input)}${traceDetails("Output returned", step.output)}${traceDetails("Input passed to recipient", step.forwardedInput)}`;
    item.append(meta, route, summary, details);
    sequence.append(item);
  }
}

function updateTerminals() {
  const airportCode = $("#airportCode").value;
  const current = $("#terminal").value;
  const airport = state.reference.airports.find(item => item.code === airportCode);
  const hotel = state.reference.hotels.find(item => item.name === $("#hotelName").value);
  const supported = hotel?.serviceAirports[airportCode] ?? [];
  $("#terminal").innerHTML = (airport?.terminals ?? []).map(terminal => `<option value="${escapeHtml(terminal)}">Terminal ${escapeHtml(terminal)}</option>`).join("");
  $("#terminal").value = supported.includes(current) ? current : supported[0] ?? airport?.terminals[0] ?? "";
}

function collectRequest() {
  const pickupDate = $("#pickupDate").value;
  return {
    hotelName: $("#hotelName").value,
    airportCode: $("#airportCode").value,
    terminal: $("#terminal").value,
    pickupDate,
    flightDeparture: `${pickupDate}T${$("#flightTime").value}:00+09:00`,
    bagCount: Number($("#bagCount").value),
    totalWeightKg: Number($("#weight").value),
    requestedPickupTime: $("#pickupTime").value || undefined,
    arrivalDeadlineTime: $("#arrivalDeadlineTime").value || undefined
  };
}

function fillRequest(request) {
  if (request.hotelName) $("#hotelName").value = request.hotelName;
  if (request.airportCode) $("#airportCode").value = request.airportCode;
  if (request.terminal) { updateTerminals(); $("#terminal").value = request.terminal; }
  if (request.pickupDate) $("#pickupDate").value = request.pickupDate;
  if (request.flightDeparture) $("#flightTime").value = request.flightDeparture.slice(11, 16);
  if (request.requestedPickupTime) $("#pickupTime").value = request.requestedPickupTime;
  if (request.arrivalDeadlineTime) $("#arrivalDeadlineTime").value = request.arrivalDeadlineTime;
  if (request.bagCount) $("#bagCount").value = request.bagCount;
  if (request.totalWeightKg) $("#weight").value = request.totalWeightKg;
  void refreshAirportBookingSlots();
}

function resetBookStep() {
  state.request = null;
  state.quote = null;
  state.quoteOperationId = null;
  $("#check-state").textContent = "Ready";
  $("#step-book").classList.add("is-locked");
  $("#book-state").textContent = "Waiting for availability";
  $("#book-content").innerHTML = `<p class="step-placeholder">A booking option appears here only after the route is confirmed available.</p>`;
}

function renderAvailability(result, request, policyEvidenceStatus, policies = []) {
  state.request = request;
  state.quote = null;
  $("#check-state").textContent = result.available ? "Available" : "Not available";
  if (!result.available) {
    $("#step-book").classList.add("is-locked");
    $("#book-state").textContent = "Unavailable";
    $("#book-content").innerHTML = `<div class="availability-result unavailable"><span class="reason-tag warn">${escapeHtml(result.reasonCode)}</span><h3>This delivery cannot be booked</h3><p>${escapeHtml(result.explanation)}</p><p>No booking was created.</p></div>`;
    return;
  }
  $("#step-book").classList.remove("is-locked");
  $("#book-state").textContent = "Available to book";
  const pickup = result.pickupWindow ? `${new Date(result.pickupWindow.start).toLocaleTimeString("en-US", { timeZone: "Asia/Tokyo", hour: "numeric", minute: "2-digit" })}–${new Date(result.pickupWindow.end).toLocaleTimeString("en-US", { timeZone: "Asia/Tokyo", hour: "numeric", minute: "2-digit" })}` : "Not provided";
  const arrival = result.estimatedArrival ? new Date(result.estimatedArrival).toLocaleTimeString("en-US", { timeZone: "Asia/Tokyo", hour: "numeric", minute: "2-digit" }) : "Not provided";
  const courierCapacity = Number.isInteger(result.capacityRemaining) ? `<div>Courier capacity at check<strong>${escapeHtml(result.capacityRemaining)} bags left</strong></div>` : "";
  const policyEvidence = renderPolicyEvidence(policyEvidenceStatus, policies);
  $("#book-content").innerHTML = `<div class="availability-result available"><span class="reason-tag">${escapeHtml(result.reasonCode)}</span><h3>Delivery is available</h3><div class="result-facts"><div>Hotel pickup<strong>${escapeHtml(pickup)} Japan time</strong></div><div>Airport arrival<strong>${escapeHtml(arrival)} Japan time</strong></div><div>Bags<strong>${escapeHtml(request.bagCount)} · ${escapeHtml(request.totalWeightKg)} kg</strong></div><div>Destination<strong>${escapeHtml(request.airportCode)} Terminal ${escapeHtml(request.terminal)}</strong></div>${courierCapacity}</div>${policyEvidence}<button id="get-quote" class="button primary">Review quote <span>→</span></button></div>`;
  $("#get-quote").addEventListener("click", getQuote);
}

function renderPolicyEvidence(status, passages) {
  if (!status) return "";
  if (status === "CONTRADICTORY" && passages.length) {
    return `<p class="policy-evidence-note"><strong>Policy evidence conflicts.</strong> Availability is still determined by the operational tool.</p><details class="policy-evidence"><summary>Review conflicting policy passages (${escapeHtml(passages.length)})</summary>${passages.map(item => `<article><h4>${escapeHtml(item.section)}</h4><p>${escapeHtml(item.text)}</p><small>${escapeHtml(item.source)} · version ${escapeHtml(item.policyVersion)} · effective ${escapeHtml(item.effectiveDate)}</small></article>`).join("")}</details>`;
  }
  if (status !== "SUFFICIENT") {
    const description = status === "CONTRADICTORY" ? "Applicable policy sources conflict; the operational availability result is separate." : "No sufficiently strong applicable passage was found; the operational availability result is separate.";
    return `<p class="policy-evidence-note"><strong>Policy evidence: ${escapeHtml(status.toLowerCase().replaceAll("_", " "))}.</strong> ${escapeHtml(description)}</p>`;
  }
  return `<details class="policy-evidence"><summary>Supporting policy passages (${escapeHtml(passages.length)})</summary>${passages.map(item => `<article><h4>${escapeHtml(item.section)}</h4><p>${escapeHtml(item.text)}</p><small>${escapeHtml(item.source)} · version ${escapeHtml(item.policyVersion)} · effective ${escapeHtml(item.effectiveDate)}</small></article>`).join("")}</details>`;
}

async function checkAvailability(event) {
  event.preventDefault();
  state.tripDraft = null;
  clearRequestTrace();
  const button = $("#check-button");
  const request = collectRequest();
  resetBookStep();
  button.disabled = true;
  $("#check-state").textContent = "Checking…";
  showNotice("");
  try {
    const result = await api("/api/availability", { method: "POST", body: JSON.stringify(request) });
    showRequestTrace(result.trace);
    renderAvailability(result.availability, request, result.policyEvidenceStatus, result.policies);
    $("#step-book").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    showRequestTrace(error.trace);
    $("#check-state").textContent = "Check failed";
    showNotice(error.message, true);
  } finally { button.disabled = false; }
}

async function submitTripPrompt() {
  const input = $("#trip-prompt-input");
  const message = input.value.trim();
  const button = $("#submit-trip-prompt");
  const status = $("#trip-prompt-status");
  if (!message) { status.textContent = "Enter a trip request first."; status.classList.add("error"); return; }
  button.disabled = true;
  status.classList.remove("error");
  status.textContent = "Understanding your request and checking the route…";
  clearRequestTrace();
  resetBookStep();
  try {
    const result = await api("/api/chat", { method: "POST", body: JSON.stringify({ message, draft: state.tripDraft }) });
    showRequestTrace(result.trace);
    if (result.draft) {
      state.tripDraft = result.draft;
      fillRequest({
        hotelName: result.draft.hotelName,
        airportCode: result.draft.airportCode,
        terminal: result.draft.terminal,
        pickupDate: result.draft.pickupDate,
        flightDeparture: result.draft.pickupDate && result.draft.flightTime ? `${result.draft.pickupDate}T${result.draft.flightTime}:00+09:00` : undefined,
        requestedPickupTime: result.draft.requestedPickupTime,
        arrivalDeadlineTime: result.draft.arrivalDeadlineTime,
        bagCount: result.draft.bagCount,
        totalWeightKg: result.draft.totalWeightKg
      });
    }
    if (result.availability && result.request) {
      state.tripDraft = null;
      fillRequest(result.request);
      renderAvailability(result.availability, result.request, result.policyEvidenceStatus, result.policies);
      status.textContent = result.modelNotice || "Trip details filled from your request; availability was checked.";
      $("#trip-prompt-dialog").close();
      $("#step-book").scrollIntoView({ behavior: "smooth", block: "start" });
    } else {
      status.textContent = `${result.modelNotice ? `${result.modelNotice} ` : ""}${result.response || "Please add the missing trip details."}`;
      input.value = "";
      input.placeholder = "Add the missing details to continue…";
      input.focus();
    }
  } catch (error) {
    showRequestTrace(error.trace);
    status.textContent = error.message;
    status.classList.add("error");
  } finally { button.disabled = false; }
}

async function getQuote() {
  if (!state.request) return;
  state.quoteOperationId ||= crypto.randomUUID();
  clearRequestTrace();
  const button = $("#get-quote") || $("#check-quote-status");
  if (button) button.disabled = true;
  $("#book-state").textContent = "Checking quote…";
  try {
    const quote = await api("/api/quote", { method: "POST", body: JSON.stringify({ idempotencyKey: state.quoteOperationId, request: state.request }) });
    showRequestTrace(quote.trace);
    if (quote.outcome === "UNKNOWN") {
      $("#book-state").textContent = "Quote result pending";
      $("#book-content").innerHTML = `<div class="availability-result unavailable"><h3>We are checking the original quote request</h3><p>${escapeHtml(quote.message)}</p><button id="check-quote-status" class="button primary" type="button">Check quote status</button></div>`;
      $("#check-quote-status").addEventListener("click", getQuote);
      return;
    }
    if (!quote.available) {
      state.quote = null;
      $("#book-state").textContent = "No longer available";
      $("#book-content").innerHTML = `<div class="availability-result unavailable"><span class="reason-tag warn">${escapeHtml(quote.eligibility.reasonCode)}</span><h3>This delivery is no longer available</h3><p>${escapeHtml(quote.eligibility.explanation)}</p></div>`;
      return;
    }
    state.quote = quote;
    $("#book-state").textContent = "Quote ready";
    $("#book-content").innerHTML = `<div class="quote-result"><div><p class="eyebrow">DELIVERY QUOTE</p><h3>Review before booking</h3><p>${escapeHtml(state.request.bagCount)} bags from ${escapeHtml(state.request.hotelName)} to ${escapeHtml(state.request.airportCode)} Terminal ${escapeHtml(state.request.terminal)}.</p></div><strong class="quote-price">${escapeHtml(quote.amount.toLocaleString())} ${escapeHtml(quote.currency)}</strong><p class="quote-note">No booking is created until you confirm below.</p><button id="book-delivery" class="button primary">Book delivery <span>→</span></button></div>`;
    $("#book-delivery").addEventListener("click", bookDelivery);
  } catch (error) {
    showRequestTrace(error.trace);
    if (button) button.disabled = false;
    $("#book-state").textContent = "Quote failed";
    showNotice(error.message, true);
  }
}

async function bookDelivery() {
  if (!state.quote || !state.request) return;
  clearRequestTrace();
  const button = $("#book-delivery");
  button.disabled = true;
  $("#book-state").textContent = "Booking…";
  try {
    const result = await api("/api/bookings", { method: "POST", body: JSON.stringify({ quoteId: state.quote.quoteId, request: state.request }) });
    showRequestTrace(result.trace);
    if (result.outcome === "UNKNOWN") {
      state.pendingBookingKey = result.idempotencyKey;
      localStorage.setItem("gatecarry.pendingBookingKey", state.pendingBookingKey);
      $("#book-state").textContent = "Confirmation pending";
      $("#book-content").innerHTML = `<div class="availability-result unavailable"><h3>We are checking your booking</h3><p>${escapeHtml(result.message)}</p><button id="check-booking-status" class="button primary" type="button">Check booking status</button></div>`;
      $("#check-booking-status").addEventListener("click", checkPendingBooking);
      showNotice("The original booking request is saved. Please check its status before trying again.");
      return;
    }
    $("#book-state").textContent = "Booked";
    $("#book-content").insertAdjacentHTML("beforeend", `<div class="success-banner">Delivery booked · reference <strong>${escapeHtml(result.booking.bookingId)}</strong>. ${escapeHtml(result.booking.pickupInstructions)}</div>`);
    $("#complete-state").textContent = "Ready to confirm";
    showNotice("Booking confirmed. After the baggage reaches the airport, confirm completion in Step 3.");
    await loadDeliveries();
    $("#step-complete").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    showRequestTrace(error.trace);
    button.disabled = false;
    $("#book-state").textContent = "Booking failed";
    showNotice(error.message, true);
  } finally {
    void refreshAirportBookingSlots();
    void refreshBookingInsights();
  }
}

async function checkPendingBooking() {
  if (!state.pendingBookingKey) return;
  const button = $("#check-booking-status");
  if (button) button.disabled = true;
  try {
    const result = await api(`/api/booking-operations/${encodeURIComponent(state.pendingBookingKey)}`);
    showRequestTrace(result.trace);
    if (result.status === "CONFIRMED" && result.booking) {
      state.pendingBookingKey = null;
      localStorage.removeItem("gatecarry.pendingBookingKey");
      $("#book-state").textContent = "Booked";
      $("#book-content").innerHTML = `<div class="success-banner">Delivery booked · reference <strong>${escapeHtml(result.booking.bookingId)}</strong>. ${escapeHtml(result.booking.pickupInstructions)}</div>`;
      showNotice("Booking confirmed. After the baggage reaches the airport, confirm completion in Step 3.");
      await loadDeliveries();
      return;
    }
    showNotice("The booking is still being reconciled. Check again shortly.");
    if (button) button.disabled = false;
  } catch (error) {
    showNotice(error.message, true);
    if (button) button.disabled = false;
  }
}

function renderDeliveries() {
  const visible = state.deliveries.filter(item => item.status !== "CANCELLED");
  $("#complete-state").textContent = visible.some(item => item.status !== "DELIVERED") ? "Action needed" : visible.length ? "Complete" : "Waiting for a booking";
  if (!visible.length) {
    $("#deliveries-list").innerHTML = `<div class="step-placeholder">A confirmed booking appears here. Use the completion button only after the baggage reaches the airport.</div>`;
    return;
  }
  $("#deliveries-list").innerHTML = visible.slice().reverse().map(booking => `<article class="delivery-card"><div><p class="eyebrow">${escapeHtml(booking.request.hotelName)} → ${escapeHtml(booking.request.airportCode)} TERMINAL ${escapeHtml(booking.request.terminal)}</p><h3>Booking ${escapeHtml(booking.bookingId)}</h3><p>${escapeHtml(booking.request.pickupDate)} · ${escapeHtml(booking.request.bagCount)} bag(s) · status <strong>${escapeHtml(booking.status)}</strong></p></div>${booking.status === "DELIVERED" ? `<span class="completion-badge">Handling complete</span>` : `<button type="button" class="button primary" data-complete-booking="${escapeHtml(booking.bookingId)}">Confirm handling complete</button>`}</article>`).join("");
  document.querySelectorAll("[data-complete-booking]").forEach(button => button.addEventListener("click", () => confirmHandlingComplete(button.dataset.completeBooking)));
}

async function loadDeliveries() {
  try {
    const result = await api("/api/bookings?record=0");
    state.deliveries = result.bookings ?? [];
    renderDeliveries();
  } catch (error) { showNotice(error.message, true); }
}

async function confirmHandlingComplete(bookingId) {
  const button = document.querySelector(`[data-complete-booking="${CSS.escape(bookingId)}"]`);
  if (!button) return;
  clearRequestTrace();
  button.disabled = true;
  showNotice("Saving your completion confirmation…");
  try {
    const result = await api(`/api/bookings/${encodeURIComponent(bookingId)}/status`, {
      method: "PATCH",
      body: JSON.stringify({ status: "DELIVERED", note: "Traveler confirmed baggage handling is complete." })
    });
    showRequestTrace(result.trace);
    if (result.outcome === "UNKNOWN") {
      button.disabled = false;
      button.textContent = "Check completion status";
      showNotice(result.message);
      return;
    }
    state.deliveries = state.deliveries.map(item => item.bookingId === bookingId ? result.booking : item);
    renderDeliveries();
    showNotice(`Handling completion confirmed for booking ${bookingId}.`);
  } catch (error) {
    showRequestTrace(error.trace);
    button.disabled = false;
    showNotice(error.message, true);
  }
}

async function initialize() {
  try {
    state.reference = await api("/api/reference-data");
    $("#hotelName").innerHTML = state.reference.hotels.map(item => `<option value="${escapeHtml(item.name)}">${escapeHtml(item.name)} · ${escapeHtml(item.city)}</option>`).join("");
    $("#airportCode").innerHTML = state.reference.airports.map(item => `<option value="${escapeHtml(item.code)}">${escapeHtml(item.name)} (${escapeHtml(item.code)})</option>`).join("");
    $("#pickupDate").value = tokyoDate();
    updateTerminals();
    void refreshAirportBookingSlots();
    await loadDeliveries();
    if (state.pendingBookingKey) {
      $("#book-state").textContent = "Confirmation pending";
      $("#book-content").innerHTML = `<div class="availability-result unavailable"><h3>Booking confirmation needs checking</h3><p>GateCarry saved the original request ID. Check its status before making another booking attempt.</p><button id="check-booking-status" class="button primary" type="button">Check booking status</button></div>`;
      $("#step-book").classList.remove("is-locked");
      $("#check-booking-status").addEventListener("click", checkPendingBooking);
    }
  } catch (error) { showNotice(error.message, true); }
}

$("#trip-form").addEventListener("submit", checkAvailability);
$("#airportCode").addEventListener("change", updateTerminals);
$("#airportCode").addEventListener("change", refreshAirportBookingSlots);
$("#pickupDate").addEventListener("input", refreshAirportBookingSlots);
$("#hotelName").addEventListener("change", updateTerminals);
$("#trip-form").addEventListener("input", () => {
  state.tripDraft = null;
  resetBookStep();
  showNotice("");
});
$("#trip-form").addEventListener("change", () => {
  state.tripDraft = null;
  resetBookStep();
  showNotice("");
});
$("#request-trace-toggle").addEventListener("click", () => { if (state.lastTrace) $("#request-trace-dialog").showModal(); });
$("#request-trace-close").addEventListener("click", () => $("#request-trace-dialog").close());
$("#request-trace-dialog").addEventListener("click", event => { if (event.target === event.currentTarget) event.currentTarget.close(); });
$("#open-trip-prompt").addEventListener("click", () => { $("#trip-prompt-status").textContent = ""; $("#trip-prompt-status").classList.remove("error"); $("#trip-prompt-dialog").showModal(); $("#trip-prompt-input").focus(); });
$("#close-trip-prompt").addEventListener("click", () => $("#trip-prompt-dialog").close());
$("#cancel-trip-prompt").addEventListener("click", () => $("#trip-prompt-dialog").close());
$("#submit-trip-prompt").addEventListener("click", submitTripPrompt);
function refreshVisibleBookingData() {
  if (document.hidden) return;
  void refreshAirportBookingSlots();
  void refreshBookingInsights();
}

document.addEventListener("visibilitychange", refreshVisibleBookingData);
setInterval(refreshVisibleBookingData, 15_000);
bindBookingTabs();
void refreshBookingInsights();
initialize();
