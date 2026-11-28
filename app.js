// The customer's page: what the milkman recorded, a way to pay him by UPI, and
// a way to ask for an extra, a day off or a holiday. Everything shown comes from
// the statement his phone made; every request waits for him to accept it.
//
// Text from the statement is always set as text, never as HTML.

import { LINK_API } from "./config.js";
import {
  askLink, cartTotalPaise, catalogItems, choices, cleanReference, dayChoices, dayLine, daysText, errorText, formatDay, formatMoment,
  formatMoney, formatPaiseForInput, formatQuantity, formatShortDay, indiaToday, newRequestId, normalizeIndiaPhone,
  parseQuantityMilli, parseRupees, pickLanguage, productName, quantitySteps, readAddress, removeCartItem, requestText, t, unitOf,
  upsertCartItem,
} from "./logic.js";
import { LANGUAGES } from "./strings.js";
import qrcode from "./vendor/qrcode.mjs";

const SVG = "http://www.w3.org/2000/svg";
/** Days shown in "This month" before the customer asks for all of them. */
const RECENT_DAYS = 7;
const REQUEST_TIMEOUT_MS = 15_000;

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v === null || v === undefined) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function qrSvg(text, label) {
  try {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    const quiet = 4;
    let d = "";
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + quiet} ${r + quiet}h1v1h-1z`;
    }
    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("viewBox", `0 0 ${n + 2 * quiet} ${n + 2 * quiet}`);
    svg.setAttribute("shape-rendering", "crispEdges");
    svg.setAttribute("role", "img");
    if (label) svg.setAttribute("aria-label", label);
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", d);
    path.setAttribute("fill", "#000");
    svg.append(path);
    return svg;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ state

const state = {
  lang: "en",
  address: {},
  page: null, // {statement, syncedAt, firstOrderDay, requests}
  failure: null, // an error from the server, or "network"
  open: null, // "pay" | "ORDER" | "SKIP" | "HOLIDAY"
  form: {},
  note: null, // {kind: "ok" | "bad", text, where}
  busy: false,
  allDays: false,
  catalogCategory: null,
  qtyDrafts: {},
  cart: [], // [{ productId, quantityMilli, requestId }]
  cartDate: null,
};

let loadController = null;
let sendController = null;
let navGeneration = 0;

function savedLanguage() {
  try {
    return localStorage.getItem("dc-lang");
  } catch {
    return null;
  }
}

function setLanguage(lang) {
  state.lang = lang;
  try {
    localStorage.setItem("dc-lang", lang);
  } catch { /* private mode: the choice lasts for this visit */ }
  render();
}

async function call(body, externalSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      return { aborted: true };
    }
    externalSignal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    let res;
    try {
      res = await fetch(LINK_API, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch {
      if (externalSignal?.aborted) return { aborted: true };
      return { error: null };
    }

    let json = null;
    try {
      json = await res.json();
    } catch {
      if (externalSignal?.aborted) return { aborted: true };
      if (controller.signal.aborted) return { error: null };
      /* not JSON: treated as a network or server failure */
    }
    if (res.ok && json) return { ok: json };
    if (json && json.error) return { error: { ...json, status: res.status } };
    return { error: res.status >= 500 ? { error: "server_error", status: res.status } : null };
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onAbort);
  }
}

async function load({ preserveOnError = false } = {}) {
  const gen = navGeneration;
  loadController?.abort();
  const controller = new AbortController();
  loadController = controller;
  const result = await call({ token: state.address.token, action: "view" }, controller.signal);
  if (result.aborted || controller !== loadController || gen !== navGeneration) return;
  if (result.ok) {
    state.page = result.ok;
    state.failure = null;
  } else if (!preserveOnError) {
    state.failure = result.error ?? "network";
  }
  render();
}

function openPanel(name, preselectProductId = null, preselectQtyMilli = null) {
  const s = state.page.statement;
  state.open = (state.open === name && !preselectProductId && preselectQtyMilli === null) ? null : name;
  state.note = null;
  const first = state.page.firstOrderDay;
  const list = s.orderable ?? [];
  const product = (preselectProductId && list.find((p) => p.productId === preselectProductId)) || list[0];
  state.form = {
    id: newRequestId(),
    date: first,
    endDate: first,
    open: false,
    productId: product?.productId ?? null,
    quantityMilli: preselectQtyMilli ?? (product ? quantitySteps(product.unit).start : 1000),
    amount: formatPaiseForInput(s.amountDuePaise),
    reference: "",
  };
  render();
}

async function send(request, where) {
  if (state.busy) return;
  const gen = navGeneration;
  const controller = new AbortController();
  sendController = controller;
  state.busy = true;
  state.note = null;
  render();
  const result = await call({ token: state.address.token, action: "request", request }, controller.signal);
  if (result.aborted || gen !== navGeneration) return;
  state.busy = false;
  if (result.ok) {
    const business = state.page?.statement?.businessName || t(state.lang, "your_milkman");
    state.note = { kind: "ok", where, text: t(state.lang, request.kind === "PAYMENT_CLAIM" ? "sent_payment" : "sent_request", { business }) };
    state.open = null;
    if (result.ok.request && state.page) {
      const existing = state.page.requests ?? [];
      if (!existing.some((r) => r.id === result.ok.request.id)) {
        state.page = { ...state.page, requests: [result.ok.request, ...existing] };
      }
    }
    render();
    if (gen !== navGeneration) return;
    // Refresh in background without wiping the page or confirmation if the follow-up read drops.
    await load({ preserveOnError: true });
  } else {
    state.note = { kind: "bad", where, text: errorText(result.error, state.lang) };
    render();
  }
}

// ----------------------------------------------------------------- render

function languageButtons() {
  return h("div", { class: "langs", role: "group" },
    LANGUAGES.map((l) =>
      h("button", { type: "button", lang: l, "aria-pressed": state.lang === l ? "true" : "false", onclick: () => setLanguage(l) },
        t(l, "lang_name"))));
}

function note(where) {
  if (!state.note || state.note.where !== where) return null;
  return h("p", { class: `note ${state.note.kind}`, role: state.note.kind === "bad" ? "alert" : "status" }, state.note.text);
}

function chips(items, selected, pick) {
  return h("div", { class: "chips" }, items.map((it) =>
    h("button", { type: "button", class: "chip", "aria-pressed": it.value === selected ? "true" : "false", onclick: () => pick(it.value) },
      it.label, it.sub ? h("small", {}, it.sub) : null)));
}

function dayChips(selected, pick) {
  const L = state.lang;
  const today = indiaToday();
  return chips(dayChoices(state.page.firstOrderDay).map((d) => ({ value: d, label: formatDay(d, L, today) })), selected, pick);
}

function formButtons(onSend) {
  const L = state.lang;
  return [
    h("button", { type: "button", class: "btn primary", disabled: state.busy, onclick: onSend }, t(L, "send")),
    h("button", { type: "button", class: "btn plain", disabled: state.busy, onclick: () => { state.open = null; render(); } }, t(L, "cancel")),
  ];
}

function payPanel() {
  const L = state.lang;
  const f = state.form;
  const amount = h("input", { type: "text", inputmode: "decimal", autocomplete: "off", id: "paid", value: f.amount });
  amount.addEventListener("input", () => (f.amount = amount.value));
  const ref = h("input", { type: "text", inputmode: "numeric", autocomplete: "off", id: "ref", maxlength: 40, value: f.reference });
  ref.addEventListener("input", () => (f.reference = ref.value));
  return h("div", {},
    h("label", { for: "paid" }, t(L, "paid_amount")), amount,
    h("label", { for: "ref" }, t(L, "paid_reference")), ref,
    h("p", { class: "muted" }, t(L, "paid_reference_hint")),
    note("pay"),
    formButtons(() => {
      const paise = parseRupees(f.amount);
      const reference = cleanReference(f.reference);
      if (paise === null) return showBad("pay", "err_amount");
      if (reference === false) return showBad("pay", "err_reference");
      send({ id: f.id, kind: "PAYMENT_CLAIM", amountPaise: paise, reference }, "pay");
    }));
}

function showBad(where, key) {
  state.note = { kind: "bad", where, text: t(state.lang, key) };
  render();
}

function orderPanel() {
  const L = state.lang;
  const s = state.page.statement;
  const f = state.form;
  const unit = unitOf(s, f.productId);
  const steps = quantitySteps(unit);
  const step = (dir) => {
    const min = steps.wholeOnly ? 1000 : 1;
    f.quantityMilli = Math.min(steps.max, Math.max(min, f.quantityMilli + dir * steps.step));
    f.customQty = "";
    render();
  };
  const customInput = h("input", {
    type: "text",
    inputmode: steps.wholeOnly ? "numeric" : "decimal",
    autocomplete: "off",
    placeholder: t(L, "custom_qty"),
    value: f.customQty ?? "",
  });
  customInput.addEventListener("input", () => {
    f.customQty = customInput.value;
    const parsed = parseQuantityMilli(customInput.value, unit);
    if (parsed !== null) f.quantityMilli = parsed;
  });
  return h("div", {},
    h("label", {}, t(L, "which_product")),
    chips(s.orderable.map((o) => ({
      value: o.productId, label: o.name, sub: `${formatMoney(o.pricePaise)}/${formatQuantity(1000, o.unit, L).replace(/^1 /, "")}`,
    })), f.productId, (v) => {
      f.productId = v;
      f.quantityMilli = quantitySteps(unitOf(s, v)).start;
      f.customQty = "";
      render();
    }),
    h("label", {}, t(L, "how_much")),
    h("div", { class: "stepper" },
      h("button", { type: "button", "aria-label": t(L, "qty_less"), onclick: () => step(-1) }, "−"),
      h("output", {}, formatQuantity(f.quantityMilli, unit, L)),
      h("button", { type: "button", "aria-label": t(L, "qty_more"), onclick: () => step(1) }, "+")),
    customInput,
    h("label", {}, t(L, "which_day")),
    dayChips(f.date, (d) => { f.date = d; render(); }),
    note("ORDER"),
    formButtons(() => {
      if (f.customQty && f.customQty.trim() !== "") {
        const parsed = parseQuantityMilli(f.customQty, unit);
        if (parsed === null) return showBad("ORDER", "err_qty");
        f.quantityMilli = parsed;
      }
      send({ id: f.id, kind: "ORDER", productId: f.productId, date: f.date, quantityMilli: f.quantityMilli }, "ORDER");
    }));
}

function skipPanel() {
  const L = state.lang;
  const f = state.form;
  return h("div", {},
    h("label", {}, t(L, "which_day")),
    dayChips(f.date, (d) => { f.date = d; render(); }),
    note("SKIP"),
    formButtons(() => send({ id: state.form.id, kind: "SKIP", date: f.date }, "SKIP")));
}

function awayPanel() {
  const L = state.lang;
  const f = state.form;
  const last = h("input", { type: "date", id: "last", min: f.date, value: f.endDate < f.date ? f.date : f.endDate, disabled: f.open });
  last.addEventListener("change", () => (f.endDate = last.value));
  const open = h("input", { type: "checkbox", checked: f.open });
  open.addEventListener("change", () => { f.open = open.checked; render(); });
  return h("div", {},
    h("label", {}, t(L, "first_day_away")),
    dayChips(f.date, (d) => { f.date = d; if (f.endDate < d) f.endDate = d; render(); }),
    h("label", { for: "last" }, t(L, "last_day_away")), last,
    h("label", { class: "check" }, open, t(L, "until_i_tell")),
    note("HOLIDAY"),
    formButtons(() => send({ id: f.id, kind: "HOLIDAY", date: f.date, endDate: f.open ? null : (f.endDate || f.date) }, "HOLIDAY")));
}

function summary() {
  const L = state.lang;
  const s = state.page.statement;
  const c = choices(s);
  const due = s.amountDuePaise;
  const business = s.businessName || t(L, "your_milkman");
  const qrEl = c.upiLink ? qrSvg(c.upiLink, t(L, "qr_label")) : null;
  return h("section", {},
    h("div", { class: "muted" }, t(L, "hello", { name: s.customerName })),
    h("div", {}, t(L, due > 0 ? "to_pay" : due < 0 ? "paid_ahead" : "nothing_to_pay")),
    due !== 0 ? h("div", { class: due < 0 ? "amount ahead" : "amount" }, formatMoney(Math.abs(due))) : null,
    h("div", { class: "muted" }, t(L, "updated", { when: formatMoment(state.page.syncedAt, L) })),
    qrEl ? h("div", { class: "qr" }, qrEl, h("div", { class: "muted" }, t(L, "scan_to_pay"))) : null,
    c.upiLink ? h("a", { class: "btn primary", href: c.upiLink }, t(L, "pay_button", { amount: formatMoney(due) })) : null,
    c.canPay && !c.upiLink ? h("p", {}, t(L, "pay_as_usual", { business })) : null,
    h("button", { type: "button", class: "btn secondary", "aria-expanded": state.open === "pay" ? "true" : "false", onclick: () => openPanel("pay") },
      t(L, "i_have_paid")),
    state.open === "pay" ? payPanel() : null,
    state.note?.where === "pay" && state.note.kind === "ok" ? note("pay") : null);
}

function askSection() {
  const L = state.lang;
  const s = state.page.statement;
  const c = choices(s);
  const business = s.businessName || t(L, "your_milkman");
  const firstProduct = c.products?.[0]?.productId ?? null;
  const firstDayLabel = formatDay(state.page.firstOrderDay, L, indiaToday());
  const button = (kind, key) =>
    h("button", { type: "button", class: "btn secondary", "aria-expanded": state.open === kind ? "true" : "false", onclick: () => openPanel(kind) }, t(L, key));
  const okNote = (kind) => (state.note?.where === kind && state.note.kind === "ok" ? note(kind) : null);
  const quickPills = h("div", { class: "quick-row" },
    h("button", { type: "button", class: "chip", onclick: () => openPanel("SKIP") }, t(L, "quick_skip_tomorrow", { day: firstDayLabel })),
    c.canOrder && firstProduct
      ? h("button", { type: "button", class: "chip", onclick: () => openPanel("ORDER", firstProduct, 1000) }, t(L, "quick_extra_milk", { day: firstDayLabel }))
      : null,
    h("button", { type: "button", class: "chip", onclick: () => openPanel("HOLIDAY") }, t(L, "quick_going_away")));
  return h("section", {},
    h("h2", {}, t(L, "ask_heading", { business })),
    h("p", { class: "muted" }, t(L, "quick_actions_label")),
    quickPills,
    c.canOrder ? button("ORDER", "order_extra") : null,
    state.open === "ORDER" ? orderPanel() : okNote("ORDER"),
    button("SKIP", "not_needed"),
    state.open === "SKIP" ? skipPanel() : okNote("SKIP"),
    button("HOLIDAY", "going_away"),
    state.open === "HOLIDAY" ? awayPanel() : okNote("HOLIDAY"));
}

async function sendCart() {
  if (state.busy || !state.cart.length) return;
  const gen = navGeneration;
  state.busy = true;
  state.note = null;
  const date = state.cartDate || state.page.firstOrderDay;
  const snapshot = [...state.cart];
  let remaining = snapshot.map((item) => ({ ...item }));
  let sentCount = 0;
  render();
  for (const item of snapshot) {
    remaining = remaining.map((c) => (c.productId === item.productId ? { ...c, attempted: true } : c));
    state.cart = remaining;
    const req = {
      id: item.requestId,
      kind: "ORDER",
      productId: item.productId,
      date,
      quantityMilli: item.quantityMilli,
    };
    const res = await call({ token: state.address.token, action: "request", request: req });
    if (res.aborted || gen !== navGeneration) return;
    if (res.ok) {
      sentCount++;
      remaining = remaining.filter((c) => c.productId !== item.productId);
      if (res.ok.request && state.page) {
        const existing = state.page.requests ?? [];
        if (!existing.some((r) => r.id === res.ok.request.id)) {
          state.page = { ...state.page, requests: [res.ok.request, ...existing] };
        }
      }
    } else {
      state.busy = false;
      state.cart = remaining;
      state.note = { kind: "bad", where: "CATALOG", text: errorText(res.error, state.lang) };
      render();
      return;
    }
  }
  state.busy = false;
  state.cart = remaining;
  const business = state.page?.statement?.businessName || t(state.lang, "your_milkman");
  state.note = { kind: "ok", where: "CATALOG", text: t(state.lang, "sent_cart", { n: sentCount, business }) };
  render();
  await load({ preserveOnError: true });
}

function catalogSection() {
  const L = state.lang;
  const s = state.page.statement;
  const allItems = catalogItems(s);
  if (!allItems.length) return null;

  const categories = [...new Set(allItems.map((it) => it.category).filter(Boolean))];
  const visibleItems = state.catalogCategory
    ? allItems.filter((it) => it.category === state.catalogCategory)
    : allItems;
  const cartTotal = cartTotalPaise(state.cart, allItems);
  const selectedCartDate = state.cartDate || state.page.firstOrderDay;

  return h("section", {},
    h("h2", {}, t(L, "catalog_heading")),
    categories.length > 1
      ? chips(
        [{ value: "ALL", label: t(L, "cat_all") }, ...categories.map((c) => ({ value: c, label: c.replace(/_/g, " ") }))],
        state.catalogCategory ?? "ALL",
        (val) => {
          state.catalogCategory = val === "ALL" ? null : val;
          render();
        },
      )
      : null,
    h("ul", { class: "rows" }, visibleItems.map((item) => {
      const steps = quantitySteps(item.unit);
      const draftVal = state.qtyDrafts[item.productId] ?? formatQuantity(steps.start, null, L);
      const inputEl = h("input", {
        type: "text",
        inputmode: steps.wholeOnly ? "numeric" : "decimal",
        autocomplete: "off",
        "aria-label": `${item.name} ${t(L, "custom_qty")}`,
        value: draftVal,
      });
      inputEl.addEventListener("input", () => {
        state.qtyDrafts[item.productId] = inputEl.value;
      });
      return h("li", { class: "catalog-row" },
        item.imageUrl ? h("img", { class: "catalog-thumb", src: item.imageUrl, alt: item.name, loading: "lazy" }) : null,
        h("span", { class: "what" },
          item.name,
          item.isFestivalSpecial ? h("span", { class: "festival-pill" }, t(L, "festival_badge")) : null,
          item.description ? h("div", { class: "muted" }, item.description) : null,
          item.pricePaise > 0
            ? h("div", { class: "muted" }, `${formatMoney(item.pricePaise)} / ${formatQuantity(1000, item.unit, L).replace(/^1\s*/, "")}`)
            : null,
          h("div", { class: "qty-inline" },
            inputEl,
            h("span", { class: "muted" }, formatQuantity(1000, item.unit, L).replace(/^1\s*/, "")),
            h("button", {
              type: "button",
              class: "chip chip-cta",
              disabled: state.busy,
              onclick: () => {
                if (state.busy) return;
                const raw = state.qtyDrafts[item.productId] ?? draftVal;
                const milli = parseQuantityMilli(raw, item.unit);
                if (milli === null) return showBad("CATALOG", "err_qty");
                state.cart = upsertCartItem(state.cart, item.productId, milli);
                state.note = null;
                render();
              },
            }, t(L, "add_to_cart")),
          )),
        h("button", {
          type: "button",
          class: "chip",
          disabled: state.busy,
          onclick: () => openPanel("ORDER", item.productId),
        }, t(L, "catalog_order_btn")));
    })),
    state.cart.length > 0
      ? h("div", { class: "cart-box" },
        h("h3", {}, t(L, "cart_heading", { n: state.cart.length })),
        h("ul", { class: "rows" }, state.cart.map((c) => {
          const item = allItems.find((x) => x.productId === c.productId);
          return h("li", {},
            h("span", { class: "what" }, `${item?.name ?? c.productId} · ${formatQuantity(c.quantityMilli, item?.unit ?? null, L)}`),
            h("button", {
              type: "button",
              class: "chip",
              disabled: state.busy,
              onclick: () => {
                if (state.busy) return;
                state.cart = removeCartItem(state.cart, c.productId);
                render();
              },
            }, "×"));
        })),
        dayChips(selectedCartDate, (d) => { state.cartDate = d; render(); }),
        h("button", { type: "button", class: "btn primary", disabled: state.busy, onclick: () => sendCart() },
          t(L, "cart_submit", { amount: formatMoney(cartTotal) })),
        h("button", { type: "button", class: "btn plain", disabled: state.busy, onclick: () => { state.cart = []; render(); } },
          t(L, "cart_clear")))
      : null,
    note("CATALOG"));
}

function requestsSection() {
  const L = state.lang;
  const { requests, statement } = state.page;
  if (!requests?.length) return null;
  const today = indiaToday();
  return h("section", {},
    h("h2", {}, t(L, "my_requests")),
    h("ul", { class: "rows" }, requests.map((r) =>
      h("li", {}, h("span", { class: "what" }, requestText(r, statement, L, today)),
        h("span", { class: `pill ${r.status}` }, t(L, "status_" + r.status))))));
}

function monthSection() {
  const L = state.lang;
  const s = state.page.statement;
  const lines = (s.days ?? []).map((d) => dayLine(d, s, L)).filter(Boolean).reverse();
  const several = new Set((s.days ?? []).map((d) => d.productId)).size > 1;
  const recent = new Set([...new Set(lines.map((l) => l.date))].slice(0, RECENT_DAYS));
  const shown = state.allDays ? lines : lines.filter((l) => recent.has(l.date));
  return h("section", {},
    h("h2", {}, t(L, "this_month")),
    lines.length === 0 ? h("p", { class: "muted" }, t(L, "nothing_yet")) : h("ul", { class: "rows" }, shown.map((l) =>
      h("li", {}, h("span", { class: "what" }, formatDay(l.date, L), several ? h("div", { class: "muted" }, l.product) : null),
        h("span", { class: "right" }, l.text)))),
    shown.length < lines.length
      ? h("button", { type: "button", class: "btn plain", onclick: () => { state.allDays = true; render(); } }, t(L, "whole_month"))
      : null);
}

function billSection() {
  const L = state.lang;
  const s = state.page.statement;
  const b = s.runningBill;
  if (!b) return null;
  const row = (what, amount, cls) => h("li", { class: cls }, h("span", { class: "what" }, what), h("span", { class: "right" }, amount));
  const counts = [
    b.holidayDays ? t(L, "days_away", { days: daysText(b.holidayDays, L) }) : null,
    b.notNeededDays ? t(L, "days_not_needed", { days: daysText(b.notNeededDays, L) }) : null,
    b.couldNotDeliverDays ? t(L, "days_missed", { days: daysText(b.couldNotDeliverDays, L) }) : null,
  ].filter(Boolean);
  const totalLabel = b.totalDuePaise < 0 ? t(L, "paid_ahead") : t(L, "total_to_pay");
  const totalAmount = b.totalDuePaise < 0 ? formatMoney(Math.abs(b.totalDuePaise)) : formatMoney(b.totalDuePaise);
  return h("section", {},
    h("h2", {}, t(L, "bill_so_far", { from: formatShortDay(b.from, L), to: formatShortDay(b.to, L) })),
    h("ul", { class: "rows" },
      b.previousBalancePaise > 0 ? row(t(L, "from_before"), formatMoney(b.previousBalancePaise)) : null,
      b.previousBalancePaise < 0 ? row(t(L, "paid_ahead_before"), formatMoney(b.previousBalancePaise)) : null,
      b.lines.map((l) => {
        const unit = unitOf(s, l.productId);
        return row(
          [productName(s, l.productId), h("div", { class: "muted" },
            `${formatQuantity(l.quantityMilli, unit, L)} × ${formatMoney(l.ratePaise)}`)],
          formatMoney(l.amountPaise));
      }),
      b.adjustmentsPaise ? row(t(L, "other_changes"), formatMoney(b.adjustmentsPaise)) : null,
      b.paymentsPaise ? row(t(L, "paid_in_period"), formatMoney(-Math.abs(b.paymentsPaise))) : null,
      row(totalLabel, totalAmount, "total")),
    counts.length ? h("p", { class: "muted" }, counts.join(" · ")) : null);
}

function pastSection() {
  const L = state.lang;
  const s = state.page.statement;
  const bills = s.bills ?? [];
  const payments = s.payments ?? [];
  return [
    bills.length ? h("section", {}, h("h2", {}, t(L, "past_bills")), h("ul", { class: "rows" }, bills.map((b) =>
      h("li", {}, h("span", { class: "what" }, t(L, "bill_period", { from: formatShortDay(b.from, L), to: formatShortDay(b.to, L) }),
        h("div", { class: "muted" }, t(L, "bill_issued", { day: formatShortDay(b.issuedOn, L) }))),
        h("span", { class: "right" }, b.totalDuePaise < 0 ? `${t(L, "paid_ahead")} ${formatMoney(Math.abs(b.totalDuePaise))}` : formatMoney(b.totalDuePaise)))))) : null,
    payments.length ? h("section", {}, h("h2", {}, t(L, "payments")), h("ul", { class: "rows" }, payments.map((p) =>
      h("li", {}, h("span", { class: "what" }, formatShortDay(p.date, L), p.method ? h("div", { class: "muted" }, t(L, "method_" + p.method)) : null),
        h("span", { class: "right" }, formatMoney(p.amountPaise)))))) : null,
  ];
}

function footer() {
  const L = state.lang;
  const s = state.page.statement;
  const business = s.businessName || t(L, "your_milkman");
  const wa = normalizeIndiaPhone(s.businessPhone ?? "");
  return h("footer", {},
    wa ? h("div", { class: "grid" },
      h("a", { class: "btn plain", href: `tel:+${wa}` }, t(L, "call_business", { business })),
      h("a", { class: "btn plain", href: `https://wa.me/${wa}` }, t(L, "whatsapp_business", { business }))) : null,
    h("p", { class: "muted" }, t(L, "private_note")),
    h("p", { class: "muted" }, t(L, "privacy", { business })));
}

function failureView() {
  const L = state.lang;
  const notFound = state.failure !== "network" && state.failure?.error === "not_found";
  return h("section", {},
    h("p", { role: "alert" }, notFound ? t(L, "err_not_found") : errorText(state.failure === "network" ? null : state.failure, L)),
    notFound ? null : h("button", { type: "button", class: "btn primary", onclick: () => { state.failure = null; render(); load(); } }, t(L, "try_again")));
}

function askView() {
  const L = state.lang;
  const business = state.address.name || t(L, "your_milkman");
  return h("section", {},
    h("h2", {}, t(L, "ask_title")),
    h("p", {}, t(L, "ask_text", { business })),
    h("a", { class: "btn primary", href: askLink(state.address.ask, L) }, t(L, "ask_button")));
}

function render() {
  const L = state.lang;
  document.documentElement.lang = L;
  const app = document.getElementById("app");
  const title = state.page?.statement?.businessName || state.address.name || "DairyClever";
  document.title = title;
  let body;
  if (state.address.ask) body = [askView()];
  else if (!state.address.token) body = [h("section", {}, h("p", {}, t(L, "err_not_found")))];
  else if (state.failure) body = [failureView()];
  else if (!state.page) body = [h("p", { class: "muted" }, t(L, "loading"))];
  else body = [summary(), catalogSection(), askSection(), requestsSection(), billSection(), monthSection(), ...pastSection(), footer()];
  app.textContent = "";
  app.append(h("header", {}, h("h1", {}, title), languageButtons()), ...body.filter(Boolean));
}

state.lang = pickLanguage(savedLanguage(), navigator.languages ?? [navigator.language]);
state.address = readAddress(location.hash, location.search);
render();
if (state.address.token) load();
addEventListener("hashchange", () => {
  navGeneration++;
  loadController?.abort();
  sendController?.abort();
  state.address = readAddress(location.hash, location.search);
  state.page = null;
  state.failure = null;
  state.open = null;
  state.note = null;
  state.allDays = false;
  state.busy = false;
  render();
  if (state.address.token) load();
});
