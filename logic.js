// What the page works out, with no screen and no network, so it can be tested.
// The page never does billing arithmetic: every amount comes from the statement
// the milkman's phone made (D36). It only formats them.

import { LANGUAGES, STRINGS, UNITS } from "./strings.js";

const LOCALES = { en: "en-IN", mr: "mr-IN", hi: "hi-IN" };
const MAX_AMOUNT_PAISE = 10_000_000; // ₹1,00,000, aligned with supabase/functions/_shared/link.ts
const MAX_QUANTITY_MILLI = 100_000;
const MAX_SUBUNIT_QUANTITY_MILLI = 50_000_000;
const MAX_ASK_NAME = 80;
export const WHOLE_ONLY_UNITS = new Set(["PACK", "BOTTLE", "PIECE"]);

/** Convert Devanagari digits (०–९) to ASCII digits (0–9). */
export function normalizeAsciiDigits(text) {
  return String(text ?? "").replace(/[\u0966-\u096F]/g, (ch) => String(ch.charCodeAt(0) - 0x0966));
}

/** Normalize an Indian phone number to digits suitable for wa.me (strips leading 0 on 11-digit numbers). */
export function normalizeIndiaPhone(raw) {
  let digits = normalizeAsciiDigits(raw).replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (digits.length === 10) return "91" + digits;
  return digits;
}

/** The saved choice, else the phone's language, else English. */
export function pickLanguage(saved, preferred = []) {
  if (LANGUAGES.includes(saved)) return saved;
  for (const tag of preferred) {
    const base = String(tag).toLowerCase().split("-")[0];
    if (LANGUAGES.includes(base)) return base;
  }
  return "en";
}

/** A string with {name} parts filled in. A missing key falls back to English. */
export function t(lang, key, vars = {}) {
  const text = STRINGS[lang]?.[key] ?? STRINGS.en[key] ?? key;
  return text.replace(/\{(\w+)\}/g, (_, name) => (name in vars ? String(vars[name]) : `{${name}}`));
}

/** Where the page was opened from: a personal link (#token) or the general one (?ask=phone). */
export function readAddress(hash, search) {
  const token = String(hash ?? "").replace(/^#/, "");
  if (/^[A-Za-z0-9_-]{22}$/.test(token)) return { token };
  const params = new URLSearchParams(search ?? "");
  let phone = normalizeAsciiDigits(params.get("ask") ?? "").replace(/\D/g, "");
  if (phone.length === 11 && phone.startsWith("0")) phone = phone.slice(1);
  if (phone.length >= 10 && phone.length <= 13) {
    const rawName = (params.get("name") ?? "").trim().slice(0, MAX_ASK_NAME);
    return { ask: phone, name: rawName };
  }
  return {};
}

const grouping = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 });

/** ₹3,075, or ₹3,075.50 when there are paise. Indian grouping, ASCII digits. */
export function formatMoney(paise) {
  const sign = paise < 0 ? "-" : "";
  const abs = Math.abs(paise);
  const rupees = grouping.format(Math.floor(abs / 100));
  const rest = abs % 100;
  return `${sign}₹${rupees}${rest ? "." + String(rest).padStart(2, "0") : ""}`;
}

/** Integer-only rupee input string for form prefill: 307500 -> "3075", 307550 -> "3075.50". */
export function formatPaiseForInput(paise) {
  if (!Number.isInteger(paise) || paise <= 0) return "";
  const rupees = Math.floor(paise / 100);
  const rest = paise % 100;
  return rest ? `${rupees}.${String(rest).padStart(2, "0")}` : String(rupees);
}

/** 1.5 L, 0.5 kg, 2 नग. With no unit, just the number. */
export function formatQuantity(milli, unit, lang) {
  const whole = Math.trunc(milli / 1000);
  const frac = String(Math.abs(milli % 1000)).padStart(3, "0").replace(/0+$/, "");
  const number = frac ? `${whole}.${frac}` : String(whole);
  return unit ? `${number} ${UNITS[lang]?.[unit] ?? UNITS.en[unit] ?? ""}`.trim() : number;
}

function utc(iso) {
  const d = new Date(iso + "T00:00:00Z");
  return Number.isNaN(d.getTime()) ? null : d;
}

export function addDays(iso, n) {
  const d = utc(iso);
  if (!d) return String(iso ?? "");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Wed, 26 Nov, with Today and Tomorrow said in words. ASCII digits in every language. */
export function formatDay(iso, lang, today) {
  if (today && iso === today) return t(lang, "today");
  if (today && iso === addDays(today, 1)) return t(lang, "tomorrow");
  const d = utc(iso);
  if (!d) return String(iso ?? "");
  return new Intl.DateTimeFormat(LOCALES[lang], {
    weekday: "short", day: "numeric", month: "short", timeZone: "UTC", numberingSystem: "latn",
  }).format(d);
}

/** 26 Nov, for periods. */
export function formatShortDay(iso, lang) {
  const d = utc(iso);
  if (!d) return String(iso ?? "");
  return new Intl.DateTimeFormat(LOCALES[lang], {
    day: "numeric", month: "short", timeZone: "UTC", numberingSystem: "latn",
  }).format(d);
}

/** When the phone last synced, in India's time. */
export function formatMoment(instant, lang) {
  const d = new Date(instant);
  if (Number.isNaN(d.getTime())) return String(instant ?? "");
  return new Intl.DateTimeFormat(LOCALES[lang], {
    day: "numeric", month: "short", hour: "numeric", minute: "2-digit",
    timeZone: "Asia/Kolkata", numberingSystem: "latn",
  }).format(d);
}

/** Today in India, from the device clock. Only for saying "Today"; the server checks the days. */
export function indiaToday(now = new Date()) {
  return new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

/** The next [count] days a customer may pick, from the first allowed day. */
export function dayChoices(firstDay, count = 7) {
  return Array.from({ length: count }, (_, i) => addDays(firstDay, i));
}

export function daysText(n, lang) {
  return n === 1 ? t(lang, "days_one") : t(lang, "days_other", { n });
}

/** How much one tap adds, and where the stepper starts, for each unit. */
export function quantitySteps(unit) {
  switch (unit) {
    case "LITRE": return { step: 500, start: 1000, max: MAX_QUANTITY_MILLI, wholeOnly: false };
    case "KILOGRAM": return { step: 250, start: 500, max: MAX_QUANTITY_MILLI, wholeOnly: false };
    case "GRAM": return { step: 1000, start: 1000, max: MAX_SUBUNIT_QUANTITY_MILLI, wholeOnly: false };
    case "MILLILITRE": return { step: 50_000, start: 200_000, max: MAX_SUBUNIT_QUANTITY_MILLI, wholeOnly: false };
    case "PACK":
    case "BOTTLE":
    case "PIECE":
      return { step: 1000, start: 1000, max: MAX_QUANTITY_MILLI, wholeOnly: true };
    default:
      return { step: 1000, start: 1000, max: MAX_QUANTITY_MILLI, wholeOnly: false };
  }
}

/** Parses ASCII or Devanagari custom quantity string into thousandths; null if invalid for unit. */
export function parseQuantityMilli(raw, unit) {
  const clean = normalizeAsciiDigits(raw).trim();
  if (!/^\d{1,6}(?:\.\d{1,3})?$/.test(clean)) return null;
  if (WHOLE_ONLY_UNITS.has(unit) && clean.includes(".")) return null;
  const [w, f = ""] = clean.split(".");
  const milli = Number(w) * 1000 + Number(f.padEnd(3, "0"));
  const max = (unit === "GRAM" || unit === "MILLILITRE") ? MAX_SUBUNIT_QUANTITY_MILLI : MAX_QUANTITY_MILLI;
  if (!Number.isSafeInteger(milli) || milli < 1 || milli > max) return null;
  if (WHOLE_ONLY_UNITS.has(unit) && milli % 1000 !== 0) return null;
  return milli;
}

/** Accepts strictly safe HTTPS image URLs for product photos rendered in the customer web page. */
export function safeHttpsImageUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("https://")) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

export function upsertCartItem(cart, productId, quantityMilli) {
  const list = Array.isArray(cart) ? [...cart] : [];
  if (!productId || !Number.isInteger(quantityMilli) || quantityMilli <= 0) return list;
  const idx = list.findIndex((i) => i.productId === productId);
  if (idx >= 0) {
    const prev = list[idx];
    // Preserve requestId when an earlier submit attempt may already have committed on the server.
    const nextId = prev.attempted || prev.quantityMilli === quantityMilli ? prev.requestId : newRequestId();
    list[idx] = { ...prev, quantityMilli, requestId: nextId, attempted: Boolean(prev.attempted) };
  } else {
    list.push({ productId, quantityMilli, requestId: newRequestId(), attempted: false });
  }
  return list;
}

export function removeCartItem(cart, productId) {
  return (Array.isArray(cart) ? cart : []).filter((i) => i.productId !== productId);
}

export function cartTotalPaise(cart, products) {
  const map = new Map((Array.isArray(products) ? products : []).map((p) => [p.productId, p.pricePaise || 0]));
  return (Array.isArray(cart) ? cart : []).reduce((sum, item) => {
    const unitPrice = map.get(item.productId) ?? 0;
    return sum + Math.round((unitPrice * item.quantityMilli) / 1000);
  }, 0);
}

/** "3075", "3,075.50" or Devanagari "३०७५" typed by the customer, as paise; null if invalid or above ₹1,00,000. */
export function parseRupees(text) {
  const clean = normalizeAsciiDigits(text).replace(/[,\s₹]/g, "");
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(clean)) return null;
  const [r, p = ""] = clean.split(".");
  const paise = Number(r) * 100 + Number(p.padEnd(2, "0"));
  return paise >= 100 && paise <= MAX_AMOUNT_PAISE ? paise : null;
}

/** A UPI reference as typed, cleaned; null if empty; false if it cannot be one. */
export function cleanReference(text) {
  const clean = normalizeAsciiDigits(text).trim();
  if (clean === "") return null;
  return /^[A-Za-z0-9 ]{1,40}$/.test(clean) ? clean : false;
}

/** A request id, made once per form so that sending twice stores once. */
export function newRequestId(crypto = globalThis.crypto) {
  if (crypto?.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("").replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
}

/** The product's name, or its id when the statement has none. */
export function productName(statement, productId) {
  return statement.productNames?.[productId] ?? productId;
}

/** The unit of any product the statement mentions, hidden ones included; null if unknown. */
export function unitOf(statement, productId) {
  return statement.productUnits?.[productId] ?? statement.orderable?.find((o) => o.productId === productId)?.unit ?? null;
}

/** One line for a request in "What you asked for". */
export function requestText(r, statement, lang, today) {
  const day = (d) => formatDay(d, lang, today);
  switch (r.kind) {
    case "ORDER": {
      return t(lang, "req_order", {
        day: day(r.date),
        qty: formatQuantity(r.quantityMilli, unitOf(statement, r.productId), lang),
        product: productName(statement, r.productId),
      });
    }
    case "SKIP":
      return t(lang, "req_skip", { day: day(r.date) });
    case "HOLIDAY":
      return r.endDate
        ? t(lang, "req_holiday", { from: day(r.date), to: day(r.endDate) })
        : t(lang, "req_holiday_open", { from: day(r.date) });
    case "PAYMENT_CLAIM":
      return t(lang, "req_payment", { amount: formatMoney(r.amountPaise) });
    default:
      return "";
  }
}

/** A day in "This month": what happened, with any extra. Days with nothing due are left out. */
export function dayLine(d, statement, lang) {
  if (d.status === "NOT_SCHEDULED" && !d.extraMilli) return null;
  const unit = unitOf(statement, d.productId);
  const parts = [];
  if (d.status !== "NOT_SCHEDULED") {
    const shown = d.status === "AS_PLANNED" || d.status === "CHANGED";
    parts.push(shown && d.deliveredMilli ? `${t(lang, "day_" + d.status)} ${formatQuantity(d.deliveredMilli, unit, lang)}` : t(lang, "day_" + d.status));
  }
  if (d.extraMilli) parts.push(t(lang, "plus_extra", { qty: formatQuantity(d.extraMilli, unit, lang) }));
  return { date: d.date, product: productName(statement, d.productId), text: parts.join(", ") };
}

/** What the customer may tap: kinds that make sense for this statement. */
export function choices(statement) {
  const products = catalogItems(statement);
  return {
    canOrder: products.length > 0,
    canPay: statement.amountDuePaise > 0,
    upiLink: statement.amountDuePaise > 0 && typeof statement.upiLink === "string" && /^upi:\/\/pay\?/i.test(statement.upiLink)
      ? statement.upiLink
      : null,
    products,
  };
}

/** Validated catalog items from `statement.orderable` for display on the customer page. */
export function catalogItems(s) {
  if (!s || !Array.isArray(s.orderable)) return [];
  return s.orderable
    .filter((o) => o && typeof o.productId === "string" && o.productId.length > 0)
    .map((o) => ({
      productId: o.productId,
      name: typeof o.name === "string" && o.name.trim() ? o.name : o.productId,
      unit: typeof o.unit === "string" ? o.unit : "LITRE",
      pricePaise: Number.isInteger(o.pricePaise) && o.pricePaise > 0 ? o.pricePaise : 0,
      category: typeof o.category === "string" ? o.category : "OTHER",
      description: typeof o.description === "string" && o.description.trim() ? o.description.trim() : null,
      isFestivalSpecial: o.isFestivalSpecial === true,
      availableUntil: typeof o.availableUntil === "string" ? o.availableUntil : null,
      imageUrl: safeHttpsImageUrl(o.imageUrl),
    }));
}

/** The server's error, as words for the customer. */
export function errorText(error, lang) {
  if (!error) return t(lang, "err_network");
  if (error.error === "not_found") return t(lang, "err_not_found");
  if (error.error === "too_many") return t(lang, "err_too_many");
  if (error.error === "server_error" || (typeof error.status === "number" && error.status >= 500)) return t(lang, "err_server");
  if (error.error === "invalid" && (error.field === "date" || error.field === "endDate")) return t(lang, "err_date");
  if (error.error === "invalid" && error.field === "amountPaise") return t(lang, "err_amount");
  if (error.error === "invalid" && error.field === "reference") return t(lang, "err_reference");
  return t(lang, "err_invalid");
}

/** The WhatsApp link for "Ask for my link". */
export function askLink(phone, lang) {
  const number = normalizeIndiaPhone(phone);
  return `https://wa.me/${number}?text=${encodeURIComponent(t(lang, "ask_message"))}`;
}
