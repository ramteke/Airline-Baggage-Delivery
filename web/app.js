const $ = selector => document.querySelector(selector);
const state = { request: null, quote: null, reference: null, deliveries: [], lastTrace: null, tripDraft: null };

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[char]);
}

function tokyoDate() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

async function api(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { "content-type": "application/json", ...(options.headers || {}) } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status}).`);
  return body;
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
}

function resetBookStep() {
  state.request = null;
  state.quote = null;
  $("#check-state").textContent = "Ready";
  $("#step-book").classList.add("is-locked");
  $("#book-state").textContent = "Waiting for availability";
  $("#book-content").innerHTML = `<p class="step-placeholder">A booking option appears here only after the route is confirmed available.</p>`;
}

function renderAvailability(result, request) {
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
  $("#book-content").innerHTML = `<div class="availability-result available"><span class="reason-tag">${escapeHtml(result.reasonCode)}</span><h3>Delivery is available</h3><div class="result-facts"><div>Hotel pickup<strong>${escapeHtml(pickup)} Japan time</strong></div><div>Airport arrival<strong>${escapeHtml(arrival)} Japan time</strong></div><div>Bags<strong>${escapeHtml(request.bagCount)} · ${escapeHtml(request.totalWeightKg)} kg</strong></div><div>Destination<strong>${escapeHtml(request.airportCode)} Terminal ${escapeHtml(request.terminal)}</strong></div></div><button id="get-quote" class="button primary">Review quote <span>→</span></button></div>`;
  $("#get-quote").addEventListener("click", getQuote);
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
    renderAvailability(result.availability, request);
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
      renderAvailability(result.availability, result.request);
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
  clearRequestTrace();
  const button = $("#get-quote");
  button.disabled = true;
  $("#book-state").textContent = "Checking quote…";
  try {
    const quote = await api("/api/quote", { method: "POST", body: JSON.stringify(state.request) });
    showRequestTrace(quote.trace);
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
    button.disabled = false;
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
    await loadDeliveries();
  } catch (error) { showNotice(error.message, true); }
}

$("#trip-form").addEventListener("submit", checkAvailability);
$("#airportCode").addEventListener("change", updateTerminals);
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
initialize();
