// DairyClever Owner Admin Dashboard (v33, D60).
// Zero inline HTML/XSS: every node is built with DOM APIs + textContent.
// Authenticates via standard Supabase Auth JWT; server enforces ADMIN_EMAILS allowlist.

import { LINK_API, SUPABASE_ANON_KEY } from "./config.js";

const SUPABASE_URL = LINK_API.replace(/\/functions\/v1\/link\/?$/, "");
const ADMIN_API = `${SUPABASE_URL}/functions/v1/admin`;
const TOKEN_KEY = "dc_admin_jwt";
const EMAIL_KEY = "dc_admin_email";

const state = {
  token: sessionStorage.getItem(TOKEN_KEY) || "",
  email: sessionStorage.getItem(EMAIL_KEY) || "",
  overview: null,
  search: "",
  error: "",
  notice: "",
  busy: false,
  modalMilkman: null,
  modalIdempotencyKey: null,
  authMode: "otp",
  otpSent: false,
  recoveryBanner: false,
};

function adminPageUrl() {
  return `${window.location.origin}${window.location.pathname}`;
}

function newIdempotencyKey() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `recharge-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

const root = document.getElementById("admin-root");

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") node.className = v;
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === "disabled" && v === true) node.disabled = true;
    else if (k === "value") node.value = v;
    else node.setAttribute(k, String(v));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

function formatRupees(paise) {
  const n = Math.trunc(Number(paise || 0));
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  const whole = Math.floor(abs / 100);
  const rem = abs % 100;
  const formatted = whole.toLocaleString("en-IN");
  return rem === 0 ? `${sign}₹${formatted}` : `${sign}₹${formatted}.${String(rem).padStart(2, "0")}`;
}

function formatDateTime(iso) {
  if (!iso) return "Never";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function setSession(token, email) {
  state.token = token;
  state.email = (email || "").trim().toLowerCase();
  sessionStorage.setItem(TOKEN_KEY, state.token);
  sessionStorage.setItem(EMAIL_KEY, state.email);
}

async function fetchUserEmail(token) {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(SUPABASE_ANON_KEY ? { apikey: SUPABASE_ANON_KEY } : {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  return typeof data.email === "string" ? data.email.trim().toLowerCase() : "";
}

async function signIn(email, password) {
  if (!SUPABASE_ANON_KEY) {
    throw new Error("Admin dashboard config is missing SUPABASE_ANON_KEY.");
  }
  state.overview = null;
  state.modalMilkman = null;
  state.modalIdempotencyKey = null;
  const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: SUPABASE_ANON_KEY,
    },
    body: JSON.stringify({ email, password }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.msg || "Sign-in failed. Check email and password.");
  }
  setSession(data.access_token, data.user?.email || email);
}

async function sendEmailOtp(email) {
  if (!SUPABASE_ANON_KEY) {
    throw new Error("Admin dashboard config is missing SUPABASE_ANON_KEY.");
  }
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail || !cleanEmail.includes("@")) {
    throw new Error("Enter your owner email address first.");
  }
  const res = await fetch(
    `${SUPABASE_URL}/auth/v1/otp?redirect_to=${encodeURIComponent(adminPageUrl())}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: SUPABASE_ANON_KEY,
      },
      body: JSON.stringify({ email: cleanEmail, create_user: false }),
    },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error_description || data.msg || "Could not send login email.");
  }
  state.email = cleanEmail;
  state.otpSent = true;
}

async function verifyEmailOtp(email, code) {
  if (!SUPABASE_ANON_KEY) {
    throw new Error("Admin dashboard config is missing SUPABASE_ANON_KEY.");
  }
  const cleanEmail = email.trim().toLowerCase();
  const cleanCode = code.replace(/\s+/g, "");
  if (!/^\d{6,8}$/.test(cleanCode)) {
    throw new Error("Enter the 6-digit login code from your email.");
  }
  state.overview = null;
  state.modalMilkman = null;
  state.modalIdempotencyKey = null;

  let lastErr = "Invalid or expired code. Request a new code and try again.";
  for (const verifyType of ["email", "magiclink"]) {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/verify`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: SUPABASE_ANON_KEY,
      },
      body: JSON.stringify({ email: cleanEmail, token: cleanCode, type: verifyType }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.access_token) {
      setSession(data.access_token, data.user?.email || cleanEmail);
      state.otpSent = false;
      return;
    }
    if (data.error_description || data.msg) {
      lastErr = data.error_description || data.msg;
    }
  }
  throw new Error(lastErr);
}

async function updateOwnerPassword(newPassword) {
  if (!newPassword || newPassword.length < 8) {
    throw new Error("Password must be at least 8 characters.");
  }
  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${state.token}`,
      ...(SUPABASE_ANON_KEY ? { apikey: SUPABASE_ANON_KEY } : {}),
    },
    body: JSON.stringify({ password: newPassword }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error_description || data.msg || "Could not save password.");
  }
  state.recoveryBanner = false;
}

function signOut() {
  state.token = "";
  state.email = "";
  state.overview = null;
  state.modalMilkman = null;
  state.modalIdempotencyKey = null;
  state.otpSent = false;
  state.recoveryBanner = false;
  sessionStorage.removeItem(TOKEN_KEY);
  sessionStorage.removeItem(EMAIL_KEY);
  render();
}

async function callAdmin(payload, requestToken = state.token) {
  const res = await fetch(ADMIN_API, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${requestToken}`,
      ...(SUPABASE_ANON_KEY ? { apikey: SUPABASE_ANON_KEY } : {}),
    },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    if (state.token === requestToken) signOut();
    throw new Error("Session expired. Please sign in again.");
  }
  if (res.status === 403) {
    if (state.token === requestToken) state.overview = null;
    throw new Error("Access denied: this account is not listed in ADMIN_EMAILS.");
  }
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

async function refreshOverview(showNotice = "") {
  const requestToken = state.token;
  if (!requestToken) return;
  state.busy = true;
  state.error = "";
  if (showNotice) state.notice = showNotice;
  render();
  try {
    const overview = await callAdmin({ action: "overview" }, requestToken);
    if (state.token !== requestToken) return;
    state.overview = overview;
  } catch (err) {
    if (state.token !== requestToken) return;
    state.error = err instanceof Error ? err.message : "Could not load overview.";
  } finally {
    if (state.token === requestToken) {
      state.busy = false;
      render();
    }
  }
}

function renderLogin() {
  const emailInput = el("input", {
    class: "input",
    type: "email",
    placeholder: "owner@example.com",
    autocomplete: "email",
    value: state.email,
  });

  const tabs = el("div", { class: "auth-tabs" },
    el("button", {
      class: `auth-tab ${state.authMode === "otp" ? "auth-tab-active" : ""}`,
      type: "button",
      onClick: () => {
        state.authMode = "otp";
        state.error = "";
        render();
      },
    }, "Email Link / Code"),
    el("button", {
      class: `auth-tab ${state.authMode === "password" ? "auth-tab-active" : ""}`,
      type: "button",
      onClick: () => {
        state.authMode = "password";
        state.error = "";
        render();
      },
    }, "Password"),
  );

  let form;
  if (state.authMode === "otp") {
    if (!state.otpSent) {
      form = el("form", {
        onSubmit: async (e) => {
          e.preventDefault();
          state.busy = true;
          state.error = "";
          state.notice = "";
          render();
          try {
            await sendEmailOtp(emailInput.value);
            state.notice = `Login email sent to ${state.email}. Click the link in your inbox or enter the 6-digit code below.`;
          } catch (err) {
            state.error = err instanceof Error ? err.message : "Could not send login email.";
          } finally {
            state.busy = false;
            render();
          }
        },
      },
        el("div", { class: "field" }, el("label", {}, "Owner Email"), emailInput),
        el("button", { class: "btn btn-primary btn-full", type: "submit", disabled: state.busy },
          state.busy ? "Sending…" : "Send login link / code to email"),
      );
    } else {
      const codeInput = el("input", {
        class: "input",
        type: "text",
        inputmode: "numeric",
        placeholder: "6-digit code from email",
        autocomplete: "one-time-code",
      });
      form = el("form", {
        onSubmit: async (e) => {
          e.preventDefault();
          state.busy = true;
          state.error = "";
          render();
          try {
            await verifyEmailOtp(state.email, codeInput.value);
            await refreshOverview("Signed in to DairyClever Owner Admin.");
          } catch (err) {
            state.error = err instanceof Error ? err.message : "Verification failed.";
            state.busy = false;
            render();
          }
        },
      },
        el("p", { class: "muted mt-0" }, `Email: ${state.email}`),
        el("div", { class: "field" }, el("label", {}, "6-Digit Code (if shown in email)"), codeInput),
        el("div", { class: "row-actions" },
          el("button", { class: "btn btn-primary", type: "submit", disabled: state.busy },
            state.busy ? "Verifying…" : "Verify & Sign in"),
          el("button", {
            class: "btn",
            type: "button",
            disabled: state.busy,
            onClick: () => {
              state.otpSent = false;
              state.notice = "";
              state.error = "";
              render();
            },
          }, "Resend / Change email"),
        ),
      );
    }
  } else {
    const passInput = el("input", {
      class: "input",
      type: "password",
      placeholder: "Password",
      autocomplete: "current-password",
    });
    form = el("form", {
      onSubmit: async (e) => {
        e.preventDefault();
        state.busy = true;
        state.error = "";
        state.notice = "";
        render();
        try {
          await signIn(emailInput.value.trim(), passInput.value);
          await refreshOverview("Signed in to DairyClever Owner Admin.");
        } catch (err) {
          state.error = err instanceof Error ? err.message : "Sign-in failed.";
          state.busy = false;
          render();
        }
      },
    },
      el("div", { class: "field" }, el("label", {}, "Owner Email"), emailInput),
      el("div", { class: "field" }, el("label", {}, "Password"), passInput),
      el("button", { class: "btn btn-primary btn-full", type: "submit", disabled: state.busy }, state.busy ? "Signing in…" : "Sign in"),
    );
  }

  return el("section", { class: "card login-card" },
    el("div", { class: "brand mb-16" },
      el("h1", {}, "DairyClever Owner Admin"),
      el("p", {}, "Absomind Creative LLP · WhatsApp Bot Credits, Shared Routing & P&L"),
    ),
    tabs,
    state.error ? el("div", { class: "banner banner-err" }, state.error) : null,
    state.notice ? el("div", { class: "banner banner-ok" }, state.notice) : null,
    form,
  );
}

function renderCreditsModal(m) {
  let creditsVal = "1000";
  let rupeesVal = "199";
  let noteVal = "UPI Recharge";

  const creditsInput = el("input", { class: "input", type: "number", value: creditsVal });
  const rupeesInput = el("input", { class: "input", type: "number", value: rupeesVal });
  const noteInput = el("input", { class: "input", type: "text", value: noteVal, placeholder: "UPI ref / note" });

  const applyPreset = (credits, rupees, label) => () => {
    creditsInput.value = String(credits);
    rupeesInput.value = String(rupees);
    noteInput.value = label;
  };

  return el("div", { class: "modal-backdrop" },
    el("div", { class: "modal" },
      el("h3", {}, `Add Bot Credits — ${m.businessName}`),
      el("p", { class: "muted mt-0" }, `Current balance: ${m.creditsRemaining} replies left`),
      el("div", { class: "preset-row" },
        el("button", { class: "btn btn-sm", type: "button", onClick: applyPreset(400, 99, "₹99 Starter Pack (400)") }, "₹99 · +400"),
        el("button", { class: "btn btn-sm", type: "button", onClick: applyPreset(1000, 199, "₹199 Pro Pack (1,000)") }, "₹199 · +1,000"),
        el("button", { class: "btn btn-sm", type: "button", onClick: applyPreset(3000, 499, "₹499 Dairy Pack (3,000)") }, "₹499 · +3,000"),
        el("button", { class: "btn btn-sm", type: "button", onClick: applyPreset(50, 0, "Free bonus trial") }, "Free +50"),
      ),
      el("div", { class: "field" }, el("label", {}, "Credits to add (or negative to deduct)"), creditsInput),
      el("div", { class: "field" }, el("label", {}, "Amount collected from milkman (₹)"), rupeesInput),
      el("div", { class: "field" }, el("label", {}, "Note / UPI reference"), noteInput),
      el("div", { class: "row-actions modal-actions" },
        el("button", {
          class: "btn",
          type: "button",
          onClick: () => {
            state.modalMilkman = null;
            state.modalIdempotencyKey = null;
            render();
          },
        }, "Cancel"),
        el("button", {
          class: "btn btn-primary",
          type: "button",
          disabled: state.busy,
          onClick: async () => {
            const deltaCredits = Math.trunc(Number(creditsInput.value));
            const amountRupees = Number(rupeesInput.value || "0");
            const amountPaidPaise = Math.round(amountRupees * 100);
            if (!Number.isInteger(deltaCredits) || deltaCredits === 0) {
              state.error = "Enter a non-zero integer for credits.";
              render();
              return;
            }
            if (!state.modalIdempotencyKey) {
              state.modalIdempotencyKey = newIdempotencyKey();
            }
            state.busy = true;
            state.error = "";
            render();
            try {
              const res = await callAdmin({
                action: "add_credits",
                userId: m.userId,
                deltaCredits,
                amountPaidPaise: Math.max(0, amountPaidPaise),
                reason: amountPaidPaise > 0 ? "RECHARGE" : "ADJUSTMENT",
                note: noteInput.value.trim(),
                idempotencyKey: state.modalIdempotencyKey,
              });
              state.modalMilkman = null;
              state.modalIdempotencyKey = null;
              const applied = typeof res.appliedDelta === "number" ? res.appliedDelta : deltaCredits;
              await refreshOverview(`Updated ${m.businessName}: ${applied > 0 ? "+" : ""}${applied} credits.`);
            } catch (err) {
              state.error = err instanceof Error ? err.message : "Failed to update credits.";
              state.busy = false;
              render();
            }
          },
        }, state.busy ? "Saving…" : "Save credits"),
      ),
    ),
  );
}

function renderChannelSection(channels) {
  if (!channels || channels.length === 0) {
    return el("section", { class: "card" },
      el("div", { class: "section-head" }, el("h2", {}, "WhatsApp Channel")),
      el("p", { class: "muted" }, "No active WhatsApp channel row found in dc.whatsapp_channels yet."),
    );
  }
  const ch = channels[0];
  const modeSelect = el("select", { class: "select" },
    el("option", { value: "SHARED", selected: ch.mode === "SHARED" ? "selected" : null }, "SHARED (1 DairyClever number for all milkmen)"),
    el("option", { value: "DEDICATED", selected: ch.mode === "DEDICATED" ? "selected" : null }, "DEDICATED (Single milkman only)"),
  );
  const digitsInput = el("input", {
    class: "input",
    type: "text",
    value: ch.botWaDigits || "",
    placeholder: "e.g. 919822001122 (no +)",
  });
  const displayInput = el("input", {
    class: "input",
    type: "text",
    value: ch.botPhoneDisplay || "",
    placeholder: "e.g. +91 98220 01122",
  });

  return el("section", { class: "card" },
    el("div", { class: "section-head" },
      el("h2", {}, "Official WhatsApp Bot Channel"),
      el("span", { class: ch.mode === "SHARED" ? "pill pill-green" : "pill pill-blue" }, `${ch.mode} · ID ${ch.phoneNumberId}`),
    ),
    el("div", { class: "channel-grid" },
      el("div", { class: "field" }, el("label", {}, "Routing Mode"), modeSelect),
      el("div", { class: "field" }, el("label", {}, "Bot WhatsApp Digits (for wa.me link)"), digitsInput),
      el("div", { class: "field" }, el("label", {}, "Bot Display Number (shown in app)"), displayInput),
      el("div", { class: "field" },
        el("button", {
          class: "btn btn-primary",
          type: "button",
          disabled: state.busy,
          onClick: async () => {
            state.busy = true;
            state.error = "";
            render();
            try {
              await callAdmin({
                action: "set_channel",
                phoneNumberId: ch.phoneNumberId,
                mode: modeSelect.value,
                botWaDigits: digitsInput.value.trim() || null,
                botPhoneDisplay: displayInput.value.trim() || null,
                active: true,
              });
              await refreshOverview(`Channel updated to ${modeSelect.value} mode.`);
            } catch (err) {
              state.error = err instanceof Error ? err.message : "Failed to update channel.";
              state.busy = false;
              render();
            }
          },
        }, "Save channel"),
      ),
    ),
  );
}

function renderDashboard() {
  const ov = state.overview;
  const s = ov.summary;
  const q = state.search.trim().toLowerCase();
  const filtered = ov.milkmen.filter((m) =>
    !q ||
    m.businessName.toLowerCase().includes(q) ||
    m.email.toLowerCase().includes(q) ||
    m.userId.toLowerCase().includes(q)
  );

  const searchInput = el("input", {
    class: "input search-input",
    type: "search",
    placeholder: "Search dairy or email…",
    value: state.search,
    onInput: (e) => {
      state.search = e.target.value;
      render();
    },
  });

  const milkmenRows = filtered.map((m) => {
    const statusPill = m.ownerPaused
      ? el("span", { class: "pill pill-red" }, "Owner paused")
      : !m.botEnabled
      ? el("span", { class: "pill pill-amber" }, "Milkman off")
      : m.creditsRemaining <= 0
      ? el("span", { class: "pill pill-red" }, "0 credits (Stopped)")
      : m.creditsRemaining <= 15
      ? el("span", { class: "pill pill-amber" }, `Low (${m.creditsRemaining} left)`)
      : el("span", { class: "pill pill-green" }, "Active");

    return el("tr", {},
      el("td", {},
        el("strong", {}, m.businessName),
        el("span", { class: "sub-text" }, m.email || m.userId.slice(0, 8)),
      ),
      el("td", {},
        statusPill,
        m.missedNoCredits > 0
          ? el("span", { class: "sub-text text-red" }, `${m.missedNoCredits} missed at 0 credits`)
          : null,
      ),
      el("td", {}, el("strong", {}, String(m.creditsRemaining)), el("span", { class: "sub-text" }, "replies left")),
      el("td", {},
        `${m.usedThisMonth} (${formatRupees(m.estMetaCostThisMonthPaise)})`,
        el("span", { class: "sub-text" }, `Total: ${m.usedTotal}`),
      ),
      el("td", {}, `${m.phoneCount} phones`, el("span", { class: "sub-text" }, `${m.statementCount} statements`)),
      el("td", {}, formatDateTime(m.lastSyncAt)),
      el("td", {},
        el("div", { class: "row-actions" },
          el("button", {
            class: "btn btn-primary btn-sm",
            type: "button",
            onClick: () => {
              state.modalMilkman = m;
              state.modalIdempotencyKey = newIdempotencyKey();
              render();
            },
          }, "+ Credits"),
          el("button", {
            class: m.ownerPaused ? "btn btn-sm" : "btn btn-danger btn-sm",
            type: "button",
            disabled: state.busy,
            onClick: async () => {
              state.busy = true;
              state.error = "";
              render();
              try {
                await callAdmin({ action: "set_pause", userId: m.userId, paused: !m.ownerPaused });
                await refreshOverview(`${m.businessName} ${m.ownerPaused ? "resumed" : "paused"}.`);
              } catch (err) {
                state.error = err instanceof Error ? err.message : "Failed to toggle pause.";
                state.busy = false;
                render();
              }
            },
          }, m.ownerPaused ? "Resume" : "Pause"),
        ),
      ),
    );
  });

  const ledgerRows = ov.recentLedger.map((l) =>
    el("tr", {},
      el("td", {}, formatDateTime(l.createdAt)),
      el("td", {}, l.businessName),
      el("td", {}, el("span", { class: l.reason === "RECHARGE" ? "pill pill-green" : "pill pill-blue" }, l.reason)),
      el("td", {}, `${l.deltaCredits > 0 ? "+" : ""}${l.deltaCredits}`),
      el("td", {}, formatRupees(l.amountPaidPaise)),
      el("td", {}, l.note || "—"),
    )
  );

  return el("div", {},
    el("header", { class: "topbar" },
      el("div", { class: "brand" },
        el("h1", {}, "DairyClever Owner Admin"),
        el("p", {}, `Absomind Creative LLP · ${state.email} · Billing month ${ov.month}`),
      ),
      el("div", { class: "topbar-actions" },
        el("button", { class: "btn", type: "button", disabled: state.busy, onClick: () => refreshOverview() }, state.busy ? "Refreshing…" : "Refresh"),
        el("button", { class: "btn", type: "button", onClick: signOut }, "Sign out"),
      ),
    ),
    state.error ? el("div", { class: "banner banner-err" }, state.error) : null,
    state.notice ? el("div", { class: "banner banner-ok" }, state.notice) : null,
    state.recoveryBanner ? renderSetPasswordCard() : null,
    el("section", { class: "kpi-grid" },
      el("div", { class: "kpi" },
        el("div", { class: "kpi-label" }, "Active WhatsApp Bots"),
        el("div", { class: "kpi-value" }, `${s.activeBots} / ${s.totalMilkmen}`),
        el("div", { class: "kpi-sub" }, `${s.totalCreditsRemaining} total credits in wallets`),
      ),
      el("div", { class: "kpi" },
        el("div", { class: "kpi-label" }, `Bot Replies (${ov.month})`),
        el("div", { class: "kpi-value" }, String(s.usedThisMonth)),
        el("div", { class: "kpi-sub" }, `All-time: ${s.usedTotal} · Blocked at 0: ${s.missedNoCredits}`),
      ),
      el("div", { class: "kpi" },
        el("div", { class: "kpi-label" }, `Est. Meta Cost (${ov.month})`),
        el("div", { class: "kpi-value" }, formatRupees(s.estMetaCostThisMonthPaise)),
        el("div", { class: "kpi-sub" }, `All-time est: ${formatRupees(s.estMetaCostTotalPaise)} (@ ₹0.${ov.estCostPerReplyPaise}/msg)`),
      ),
      el("div", { class: "kpi" },
        el("div", { class: "kpi-label" }, "Collected Revenue & Net Profit"),
        el("div", { class: `kpi-value ${s.netProfitTotalPaise >= 0 ? "kpi-profit-pos" : "kpi-profit-neg"}` }, formatRupees(s.netProfitTotalPaise)),
        el("div", { class: "kpi-sub" }, `Collected total: ${formatRupees(s.collectedTotalPaise)} (${formatRupees(s.collectedThisMonthPaise)} this mo)`),
      ),
    ),
    renderChannelSection(ov.channels),
    el("section", { class: "card" },
      el("div", { class: "section-head" },
        el("h2", {}, `Milkmen (${filtered.length})`),
        searchInput,
      ),
      el("div", { class: "table-wrap" },
        el("table", {},
          el("thead", {},
            el("tr", {},
              el("th", {}, "Dairy"),
              el("th", {}, "Bot Status"),
              el("th", {}, "Credits"),
              el("th", {}, "Used (Month)"),
              el("th", {}, "Customers"),
              el("th", {}, "Last Sync"),
              el("th", {}, "Actions"),
            ),
          ),
          el("tbody", {}, milkmenRows.length ? milkmenRows : el("tr", {}, el("td", { colspan: 7, class: "muted" }, "No milkmen synced yet."))),
        ),
      ),
    ),
    el("section", { class: "card" },
      el("div", { class: "section-head" }, el("h2", {}, "Recent Recharges & Credit Ledger")),
      el("div", { class: "table-wrap" },
        el("table", {},
          el("thead", {},
            el("tr", {},
              el("th", {}, "Time"),
              el("th", {}, "Dairy"),
              el("th", {}, "Type"),
              el("th", {}, "Credits"),
              el("th", {}, "Collected"),
              el("th", {}, "Note"),
            ),
          ),
          el("tbody", {}, ledgerRows.length ? ledgerRows : el("tr", {}, el("td", { colspan: 6, class: "muted" }, "No credit entries yet."))),
        ),
      ),
    ),
    state.modalMilkman ? renderCreditsModal(state.modalMilkman) : null,
  );
}

function renderSetPasswordCard() {
  const newPassInput = el("input", {
    class: "input",
    type: "password",
    placeholder: "New password (min 8 characters)",
    autocomplete: "new-password",
  });
  return el("section", { class: "card" },
    el("div", { class: "section-head" }, el("h2", {}, "Set Your Owner Password (Optional)")),
    el("form", {
      class: "inline-form",
      onSubmit: async (e) => {
        e.preventDefault();
        state.busy = true;
        state.error = "";
        render();
        try {
          await updateOwnerPassword(newPassInput.value);
          state.notice = "Password saved! You can now sign in with either Email Link or Password.";
        } catch (err) {
          state.error = err instanceof Error ? err.message : "Could not save password.";
        } finally {
          state.busy = false;
          render();
        }
      },
    },
      newPassInput,
      el("button", { class: "btn btn-primary", type: "submit", disabled: state.busy }, "Save password"),
      el("button", {
        class: "btn",
        type: "button",
        onClick: () => {
          state.recoveryBanner = false;
          render();
        },
      }, "Skip"),
    ),
  );
}

function render() {
  root.replaceChildren(
    state.token && state.overview
      ? renderDashboard()
      : renderLogin(),
  );
}

async function initAuth() {
  const rawHash = window.location.hash.startsWith("#") ? window.location.hash.slice(1) : "";
  if (rawHash) {
    const params = new URLSearchParams(rawHash);
    const accessToken = params.get("access_token");
    const authType = params.get("type");
    const errDesc = params.get("error_description") || params.get("error");
    if (accessToken || errDesc) {
      history.replaceState(null, "", window.location.pathname);
    }
    if (errDesc) {
      state.error = errDesc;
      render();
      return;
    }
    if (accessToken) {
      const email = await fetchUserEmail(accessToken).catch(() => "");
      setSession(accessToken, email || state.email);
      state.recoveryBanner = authType === "recovery";
      await refreshOverview(
        authType === "recovery"
          ? "Signed in via recovery link. You can optionally set a password below."
          : "Signed in to DairyClever Owner Admin.",
      );
      return;
    }
  }
  if (state.token) {
    await refreshOverview();
  } else {
    render();
  }
}

initAuth();
