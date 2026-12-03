/** === Vobiz Calling for Microsoft Dynamics 365 — the panel ===
 *
 * A softphone in Dynamics 365's phone slot (Microsoft's Channel Integration
 * Framework, CIF). An agent signs in to Vobiz here, the panel registers over
 * SIP, and from then on it places calls when the agent dials or clicks a phone
 * number anywhere in Dynamics (CIF's onclicktoact), rings when a caller is
 * waiting, pops the caller's record, and writes every call — answered, missed,
 * declined or failed — to Dynamics as a Phone Call activity on the matching
 * record, through CIF and under the agent's own Dynamics identity. No Dynamics
 * credential exists anywhere else.
 *
 * Who the agent is comes from Dynamics itself (CIF getEnvironment), never from
 * a setting shared by the whole installation, so every agent has their own line.
 *
 * This page is a client of the calling backend that serves it (backend/). It
 * holds no Vobiz credentials of its own: sign-in returns a session token the
 * panel keeps in memory only, and every backend request carries it.
 *
 * Derived from Vobiz Calling for Freshsales' panel (vobiz-ai, MIT), with the
 * Freshworks-specific parts replaced.
 */
let REGISTRAR_URL = "wss://registrar.vobiz.ai:5063/";
let SIP_DOMAIN = "registrar.vobiz.ai";
let DEFAULT_COUNTRY_CODE = "91";
let CREATE_CONTACTS = true;

/** Microsoft.CIFramework, once loaded from the org that frames this page. */
let cif = null;
/**
 * True in the multisession app (Copilot Service workspace), whose CIF 2.0
 * library has session and notification methods: an incoming call is then
 * announced with Dynamics' own toast and, once answered, opens a session (a
 * tab) with the caller's record. Sales Hub and Customer Service Hub (CIF 1.0)
 * get the panel's own banner and a plain record pop.
 */
let cifV2 = false;
/** What CIF's getEnvironment said: org, app, user. */
let dynamics = null;
/** The Dynamics user this panel belongs to: { id, name }. */
let agent = null;
/**
 * The Vobiz sign-in: { token, mode, numbers, selected, authId, sipUser }.
 * In memory only — never in localStorage, sessionStorage or a cookie — so a
 * reload means signing in again, and nothing that can place calls is left
 * behind in the browser.
 */
let session = null;
let vobizUA = null;
let currentRTCSession = null;
/** The call on screen, from the moment it is started or accepted until it is logged. */
let activeCall = null;

// Calling requires BOTH a signed-in session (whose number and balance) and a
// live SIP registration (where the audio lands). Gating the Call button on
// sign-in alone lets an agent dial while SIP is down, which rings the customer
// and then connects them to silence.
let accountReady = false;
let sipRegistered = false;
// True only while an incoming call rings here, before it is accepted, declined
// or withdrawn. The keyboard shortcuts are gated on this.
let incomingPending = false;
/** Set when this panel was signed out from elsewhere during a call: applied once the call ends. */
let signOutAfterCall = null;

/** Missed calls already logged from this panel. */
const loggedMissed = new Set();

/*
 * Nothing here polls the backend while the panel waits for calls: an incoming
 * call arrives as a SIP INVITE. What the panel does ask, it asks about one
 * call, a bounded number of times, and lets the backend hold each answer until
 * there is news (?wait=).
 */
/** How long the backend may hold an answer. */
const ASK_WAIT_S = 10;
/** An answer that took this long was held: ask again at once. */
const ASK_HELD_MS = 5000;
/** The backend said "too many requests": wait this long, then ask again. */
const RATE_LIMITED_MS = 10000;
/** While an outbound call rings: pauses after answers that came at once (a backend that does not hold), the last repeating. */
const CALL_STATE_DELAYS_MS = [1500, 2000, 3000, 4000, 5000];
const CALL_STATE_MAX_ASKS = 60;
/** After an inbound call that rang here ends unanswered here: the same, for how it ended. */
const OUTCOME_DELAYS_MS = [1000, 2000, 3000, 5000, 8000, 10000];
const OUTCOME_MAX_ASKS = 20;

const AUDIO = { audio: true, video: false };
// Without a STUN server the offer carries only host candidates: Vobiz logs
// "PrivateIP … Detected in SDP", and the call is torn down before any audio
// flows. These are the values Vobiz's own SDK uses.
const PC_CONFIG = { iceServers: [{ urls: ["stun:stun.l.google.com:19302"] }] };

/**
 * The backend serves this page, so its routes are next to it: /login beside
 * /index.html, whatever path prefix the reverse proxy gave the service.
 */
const BACKEND = new URL(".", window.location.href).href.replace(/\/+$/, "");

/** The backend's routes, by the names the rest of this file asks for them. */
const ROUTES = {
  vobizLogin: ["POST", "/login"],
  vobizLoginSip: ["POST", "/login-sip"],
  vobizLogout: ["POST", "/logout"],
  vobizSipToken: ["POST", "/sip-token"],
  vobizSelectNumber: ["POST", "/select-number"],
  vobizSetupInbound: ["POST", "/setup-inbound"],
  vobizCalls: ["POST", "/calls"],
  vobizCallState: ["GET", "/call-state"],
  vobizInboundCall: ["GET", "/inbound-call"],
  vobizInboundAnswered: ["POST", "/inbound-call/answered"],
  vobizInboundOutcome: ["POST", "/inbound-call/outcome"],
};

/**
 * Every backend request goes through here. `context` values become the query
 * string (a call reference, a ?wait=), `body` the JSON body. The session token
 * travels as `Authorization: Bearer`: none with no session, so no credential
 * is sent that the panel does not have. A 401 means the session is over —
 * signed out, replaced by a sign-in somewhere else, or expired — and the panel
 * signs out with the backend's explanation.
 *
 * Resolves with { ok, status, data } whether the backend accepted the request
 * or refused it. Only a request that got no answer at all throws. `token`
 * names the session explicitly, for a sign-out sent after the panel has
 * already forgotten it.
 */
async function api(name, { context = {}, body, token = session && session.token } = {}) {
  const [method, route] = ROUTES[name];
  const url = new URL(BACKEND + route);
  for (const [k, v] of Object.entries(context)) if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
  const headers = {};
  if (token && PLAIN_TOKEN.test(token)) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let response;
  try {
    response = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: "omit", cache: "no-store" });
  } catch (err) {
    console.warn(`[Vobiz] ${name} did not reach the calling backend:`, err && err.message);
    throw new Error("could not reach the calling backend — check your connection and try again; if it keeps happening, contact Vobiz support");
  }
  const status = response.status;
  let data = {};
  try { data = (await response.json()) || {}; } catch { data = {}; }
  if (typeof data !== "object") data = {};
  if (status === 401 && token) {
    // The explanation the panel shows is the sign-out's, not whatever the
    // caller would have said about its own request failing.
    const reason = data.error || "Your Vobiz session ended. Sign in again.";
    if (session && session.token === token) signedOut(reason);
    throw Object.assign(new Error(reason), { signedOut: true });
  }
  return { ok: status >= 200 && status < 300, status, data };
}

const PLAIN_TOKEN = /^[A-Za-z0-9._~-]{1,512}$/;

/**
 * A line for the backend's log about this page's start-up (stage, short
 * detail), so a load that goes wrong inside Dynamics can be read on the server.
 * Nothing secret goes in it; a failure to send is ignored.
 */
function report(stage, detail) {
  try {
    fetch(`${BACKEND}/panel-report`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stage, detail: String(detail == null ? "" : detail).slice(0, 300) }),
      keepalive: true,
    }).catch(() => {});
  } catch { /* nothing to do */ }
}

async function init() {
  try {
    await initInsideDynamics();
  } catch (err) {
    report("init-error", err && err.message);
    setStatus(`The panel could not start: ${err && err.message}`);
  }
}

async function initInsideDynamics() {
  // The org that frames this page, and Microsoft's library from it. Outside
  // Dynamics there is nothing to attach to.
  const org = VobizCifHost.detectOrg();
  const ancestors = location.ancestorOrigins ? location.ancestorOrigins.length : "n/a";
  report("start", `org=${org || "none"} ancestors=${ancestors} referrer=${document.referrer ? new URL(document.referrer).origin : "none"}`);
  if (!org) {
    setStatus("Open this panel inside Dynamics 365 — it works in the phone slot of Sales Hub and Customer Service Hub.");
    setLoginStatus("Not inside Dynamics 365.");
    return;
  }
  try {
    cif = await VobizCifHost.load(org);
  } catch (err) {
    report("library-error", err.message);
    setStatus(`Could not load Microsoft's phone-slot library from ${org}: ${err.message}`);
    return;
  }
  cifV2 = typeof cif.createSession === "function" && typeof cif.notifyEvent === "function";
  console.info(`[Vobiz] Channel Integration Framework ${cifV2 ? "2.0 (multisession)" : "1.0"} from ${org}`);
  report("library", `${cifV2 ? "2.0" : "1.0"} createSession=${typeof cif.createSession} notifyEvent=${typeof cif.notifyEvent} setMode=${typeof cif.setMode} requestFocusSession=${typeof cif.requestFocusSession} getAllSessions=${typeof cif.getAllSessions}`);

  agent = await whoAmI();
  report("agent", agent ? "known" : "unknown");
  report("env-keys", Object.keys(dynamics || {}).sort().join(",").slice(0, 300) || "none");
  if (!agent) {
    setStatus("Could not tell which Dynamics 365 user you are — reload Dynamics and try again.");
    return;
  }
  readSettings();

  cif.addHandler("onclicktoact", onClickToAct);
  if (cifV2) {
    cif.addHandler("onSessionClosed", onSessionClosed);
    cif.addHandler("onpagenavigate", onPageNavigate);
    cif.addHandler("onSessionSwitched", onSessionSwitched);
    cif.addHandler("onmodechanged", onModeChanged);
    cif.addHandler("onsizechanged", onSizeChanged);
    restoreOwnSessions();
    showPanelV2().then(startPanelWatch);
  }
  on("dialbtn", "click", onDialButtonClick);
  on("vobiz-login-btn", "click", vobizLogin);
  on("vobiz-number-select", "change", vobizSelectNumber);
  on("setup-inbound-btn", "click", setupInboundCalling);
  on("mode-account-tab", "click", () => setAuthMode("account"));
  on("mode-sip-tab", "click", () => setAuthMode("sip"));
  on("sip-connect-btn", "click", sipDirectConnect);
  on("signout-btn", "click", signOut);
  on("hangupbtn", "click", hangUp);
  on("acceptbtn", "click", acceptCall);
  on("declinebtn", "click", declineCall);

  // Enter and Escape while a call is ringing: an agent already reaching for the
  // keyboard should not have to find the mouse to pick up. Gated on
  // incomingPending rather than on the banner, because this listener sees every
  // keystroke in the panel. Enter in the number box dials.
  document.addEventListener("keydown", e => {
    if (pageGone) return;
    if (incomingPending) {
      if (e.key === "Enter") { e.preventDefault(); acceptCall(); }
      else if (e.key === "Escape") { e.preventDefault(); declineCall(); }
      return;
    }
    if (e.key === "Enter" && e.target && e.target.id === "dialnumber") {
      e.preventDefault();
      onDialButtonClick();
    }
  });

  // Leave cleanly: unregister, so inbound calls stop routing to a dead leg,
  // and ask the backend to end the session, so the account's token leaves its
  // memory and this sign-in's line is no longer accepted. That request may not
  // get out of a closing tab (see leavePage); unregistering does not depend on it.
  window.addEventListener("beforeunload", leavePage);
  window.addEventListener("pagehide", leavePage);
  // Back from the browser's back/forward cache: the session was ended on the
  // way out, so say so rather than show a sign-in that no longer works.
  window.addEventListener("pageshow", e => {
    if (!e.persisted || !pageGone) return;
    pageGone = false;
    if (session) signedOut("You were signed out when the page was left. Sign in again.");
  });

  restoreAuthMode();
  setStatus("Signed out — sign in below to start calling.");
  refreshDialState();
}

/**
 * Settings an admin can put in the provider record's Custom Parameters, as
 * JSON, which CIF hands over in getEnvironment: {"defaultCountryCode": "91",
 * "createContacts": true, "registrarUrl": "wss://..."}. Anything missing or
 * malformed keeps the default.
 */
function readSettings() {
  let custom = {};
  try { custom = JSON.parse(dynamics && dynamics.customParams ? dynamics.customParams : "{}") || {}; } catch { custom = {}; }
  const cc = String(custom.defaultCountryCode || "").replace(/\D/g, "").slice(0, 3);
  if (cc) DEFAULT_COUNTRY_CODE = cc;
  if (custom.createContacts === false) CREATE_CONTACTS = false;
  const url = String(custom.registrarUrl || "").trim();
  if (/^wss:\/\/[a-z0-9.-]+(:\d+)?\/?$/i.test(url)) REGISTRAR_URL = url;
  SIP_DOMAIN = sipDomainOf(REGISTRAR_URL);
}

function on(id, event, handler) {
  const el = document.getElementById(id);
  if (el) el.addEventListener(event, handler);
}

/** The SIP domain is the registrar's host: wss://registrar.vobiz.ai:5063/ registers users @registrar.vobiz.ai. */
function sipDomainOf(url) {
  try { return new URL(url).hostname || "registrar.vobiz.ai"; } catch { return "registrar.vobiz.ai"; }
}

/**
 * The Dynamics user signed in to this browser, from CIF's getEnvironment: the
 * org's unique name and the user's id make the agent id, so two orgs' users
 * never collide in one Vobiz account, and the user's name is what the line is
 * registered as. Each user gets their own Vobiz line.
 */
async function whoAmI() {
  try {
    const env = VobizCifHost.parseEvent(await cif.getEnvironment());
    dynamics = env && typeof env === "object" ? env : {};
    const org = String(dynamics.orgUniqueName || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 32);
    const user = String(dynamics.userId || "").replace(/[^A-Za-z0-9]/g, "").toLowerCase().slice(0, 12);
    if (!org || !user) return null;
    return {
      id: `d365-${org}-${user}`,
      name: String(dynamics.username || `Dynamics user ${user}`).slice(0, 64),
    };
  } catch (err) {
    console.warn("[Vobiz] could not read the signed-in Dynamics user:", err && err.message);
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * Signing in: two ways
 *
 * "account"  The Vobiz account's Auth ID and Auth Token. The backend checks
 *            them with Vobiz, lists the account's numbers for the caller ID,
 *            and returns this sign-in's own SIP identity with a short-lived
 *            access token, which the panel registers and calls with and
 *            renews before it expires. No SIP password is involved. The Auth
 *            Token is sent once, over HTTPS, and is never stored by the panel.
 *
 * "sip"      One SIP endpoint's username and password. The password goes to
 *            the Vobiz registrar only; the backend is told the username and
 *            the caller ID so it can place this panel's calls. Outbound only:
 *            receiving calls needs the account tab.
 * ------------------------------------------------------------------ */

// The panel's localStorage slots. Names only: what is kept under them is the
// chosen tab, the Auth ID, and a SIP username and caller ID — never a secret.
const MODE_SLOT = "vobiz.authMode";
const SIGNIN_SLOT = "vobiz.account";
const SIP_SLOT = "vobiz.sipDirect";
let authMode = "account";

/** localStorage throws in a private window, and losing a saved username is never worth a broken panel. */
function readStore(key) {
  try { return JSON.parse(localStorage.getItem(key) || "null"); } catch { return null; }
}
function writeStore(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch { /* the panel works without it */ }
}

function setLoginStatus(text) {
  const el = document.getElementById("vobiz-login-status");
  if (el) el.textContent = text;
}

function setAuthMode(mode) {
  // Switching while signed in would leave the old line registered under the
  // other tab's rules. Sign out first; the tabs are disabled meanwhile.
  if (session) return;
  authMode = mode === "sip" ? "sip" : "account";
  writeStore(MODE_SLOT, authMode);

  const isSip = authMode === "sip";
  show("mode-account", !isSip);
  show("mode-sip", isSip);
  // Picking from the account's numbers needs account credentials, so signed
  // in SIP direct the caller ID is a field inside that tab instead.
  show("step-caller-id", !isSip);
  // Receiving calls needs the account tab.
  show("step-inbound", !isSip);

  const tab = (id, active) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.toggle("is-active", active);
    el.setAttribute("aria-selected", String(active));
  };
  tab("mode-account-tab", !isSip);
  tab("mode-sip-tab", isSip);
}

function show(id, visible) {
  const el = document.getElementById(id);
  if (el) el.hidden = !visible;
}

function setTabsEnabled(enabled) {
  for (const id of ["mode-account-tab", "mode-sip-tab"]) {
    const el = document.getElementById(id);
    if (!el) continue;
    if (enabled) el.removeAttribute("disabled");
    else el.setAttribute("disabled", true);
  }
}

/** Put back what the agent chose last time — never a secret. */
function restoreAuthMode() {
  setAuthMode(readStore(MODE_SLOT) || "account");
  const set = (id, v) => { const el = document.getElementById(id); if (el && v) el.value = v; };
  const account = readStore(SIGNIN_SLOT);
  if (account && account.authId) set("vobiz-auth-id", account.authId);
  const sip = readStore(SIP_SLOT);
  if (sip && sip.username) {
    set("sip-username", sip.username);
    set("sip-caller-id", sip.callerId);
    const box = document.getElementById("sip-remember");
    if (box) box.checked = true;
  }
}

function busyOnCall() {
  return Boolean(activeCall || currentRTCSession || incomingPending);
}

async function vobizLogin() {
  if (session) return;
  if (busyOnCall()) { setLoginStatus("Finish the call before signing in."); return; }
  const idEl = document.getElementById("vobiz-auth-id");
  const tokenEl = document.getElementById("vobiz-auth-token");
  const authId = idEl ? idEl.value.trim() : "";
  const authToken = tokenEl ? tokenEl.value.trim() : "";
  if (!authId || !authToken) {
    setLoginStatus("Enter both an Auth ID and an Auth Token.");
    return;
  }
  setLoginStatus("Signing in and setting up your phone line…");
  setButtonBusy("vobiz-login-btn", true);
  try {
    const { ok, status, data } = await api("vobizLogin", {
      body: { agentId: agent.id, displayName: agent.name, authId, authToken },
    });
    if (!ok) throw new Error(data.error || `sign-in failed (${status})`);
    // An account sign-in's line is an identity and an access token — never a password.
    const line = data.sip || {};
    if (!data.token || !line.user || !JWT_RE.test(String(line.accessToken || "")) || !(Number(line.accessTokenExpiresAt) > 0)) {
      throw new Error("the backend did not return a phone line");
    }
    // The token has done its job; it does not stay in the page.
    if (tokenEl) tokenEl.value = "";
    writeStore(SIGNIN_SLOT, { authId });
    session = {
      token: data.token, mode: "account", authId: data.authId || authId,
      numbers: data.numbers || [], selected: data.selected || null,
    };
    renderNumberOptions(session.numbers, session.selected);
    showSignedIn((session.numbers.length)
      ? `Signed in as ${agent.name} — Vobiz account ${session.authId}`
      : `Signed in as ${agent.name} — this Vobiz account has no phone numbers yet`);
    setDialEnabled(Boolean(session.selected));
    startSipUA({ user: line.user, accessToken: line.accessToken, accessTokenExpiresAt: Number(line.accessTokenExpiresAt) }, agent.name);
    // Calls the team missed that no panel has logged yet — perhaps while
    // nobody was signed in. The backend hands each to one panel only.
    logMissedCalls(data.missed);
  } catch (err) {
    console.error("[Vobiz] sign-in failed:", err && err.message);
    setLoginStatus(`Sign-in failed: ${err.message}`);
  } finally {
    setButtonBusy("vobiz-login-btn", false);
  }
}

/** The caller ID to dial out as, when signed in as an endpoint. */
function sipDirectCallerId() {
  const el = document.getElementById("sip-caller-id");
  return el ? el.value.trim() : "";
}

async function sipDirectConnect() {
  if (session) return;
  if (busyOnCall()) { setLoginStatus("Finish the call before signing in."); return; }
  const userEl = document.getElementById("sip-username");
  const passEl = document.getElementById("sip-password");
  const username = userEl ? userEl.value.trim() : "";
  const password = passEl ? passEl.value : "";
  const remember = Boolean((document.getElementById("sip-remember") || {}).checked);

  if (!username || !password) {
    setLoginStatus("Enter the endpoint's SIP username and password.");
    return;
  }
  // Refused here rather than at dial time: carriers reject a call with no
  // caller ID, and the failure that produces says nothing about why.
  const callerId = normalizeNumber(sipDirectCallerId());
  if (!callerId) {
    setLoginStatus("Enter the number to call from, with its country code — carriers reject a call without one.");
    return;
  }

  setLoginStatus(`Signing in as ${username}…`);
  setButtonBusy("sip-connect-btn", true);
  try {
    const { ok, status, data } = await api("vobizLoginSip", {
      body: { agentId: agent.id, displayName: agent.name, sipUser: username, callerId },
    });
    if (!ok) throw new Error(data.error || `sign-in failed (${status})`);
    // The username and caller ID, if asked — never the password.
    writeStore(SIP_SLOT, remember ? { username, callerId } : null);
    if (passEl) passEl.value = "";
    session = { token: data.token, mode: "sip", sipUser: username, numbers: [callerId], selected: callerId, authId: null };
    showSignedIn(`Signed in as ${agent.name} — SIP user ${username}, calling from ${callerId}`);
    setDialEnabled(true);
    const sipUser = username.includes("@") ? username : `${username}@${SIP_DOMAIN}`;
    startSipUA({ user: sipUser, password }, agent.name);
  } catch (err) {
    console.error("[Vobiz] SIP direct sign-in failed:", err && err.message);
    setLoginStatus(`Sign-in failed: ${err.message}`);
  } finally {
    setButtonBusy("sip-connect-btn", false);
  }
}

function setButtonBusy(id, busy) {
  const el = document.getElementById(id);
  if (!el) return;
  if (busy) el.setAttribute("disabled", true);
  else el.removeAttribute("disabled");
}

function showSignedIn(text) {
  show("signin-forms", false);
  show("signed-in", true);
  const el = document.getElementById("signed-in-as");
  if (el) el.textContent = text;
  setLoginStatus("");
  setTabsEnabled(false);
}

/** The Sign out button: end the session everywhere and leave nothing behind. */
function signOut() {
  if (busyOnCall()) { setLoginStatus("Hang up before signing out."); return; }
  const token = session && session.token;
  resetSignedIn();
  // On a shared computer nothing should survive a sign-out, not even a username.
  writeStore(SIGNIN_SLOT, null);
  writeStore(SIP_SLOT, null);
  for (const id of ["vobiz-auth-id", "sip-username", "sip-caller-id"]) {
    const el = document.getElementById(id);
    if (el) el.value = "";
  }
  const box = document.getElementById("sip-remember");
  if (box) box.checked = false;
  if (token) {
    api("vobizLogout", { body: {}, token })
      .catch(err => console.warn("[Vobiz] sign-out did not reach the backend:", err && err.message));
  }
  setLoginStatus("Signed out.");
  setStatus("Signed out — sign in below to start calling.");
}

/** The backend ended the session (401). During a call, the call is allowed to finish first. */
function signedOut(reason) {
  if (currentRTCSession || activeCall) {
    signOutAfterCall = reason;
    session = null;
    // The call is allowed to finish, but an access-token line stops
    // registering now: unlike a password, its token would keep it registered
    // until it expires. The phone itself stops when the call ends.
    if (accessToken.value) {
      forgetAccessToken();
      try { vobizUA.unregister(); } catch { /* already down */ }
    }
    setLoginStatus(`${reason} This panel signs out when the call ends.`);
    return;
  }
  resetSignedIn();
  setLoginStatus(reason);
  setStatus("Signed out — sign in below to start calling.");
}

function resetSignedIn() {
  signOutAfterCall = null;
  stopSipUA();
  session = null;
  accountReady = false;
  sipRegistered = false;
  if (incomingPending) endIncoming();
  renderNumberOptions([], null);
  setText("inbound-setup-status", "");
  show("signed-in", false);
  show("signin-forms", true);
  setTabsEnabled(true);
  refreshDialState();
}

/** Set once the page is going away: nothing should react to anything after that. */
let pageGone = false;

function leavePage() {
  pageGone = true;
  stopCallTimer();
  stopRingtone();
  // Nothing is coming back for the call on screen; stop anything that follows it.
  if (activeCall) activeCall.finished = true;
  // Ask the backend to end the session, as far as a page on its way out can:
  // the request method has no beacon, so a closed tab may not get this out.
  // Then the session ends when the agent next signs in, or expires on its own;
  // its token was only ever in this page's memory, which is gone.
  if (session && session.token) {
    api("vobizLogout", { body: {}, token: session.token }).catch(() => { /* nothing useful to do on the way out */ });
  }
  forgetAccessToken();
  try { if (vobizUA) vobizUA.stop(); } catch { /* already down */ }
}

function renderNumberOptions(numbers, selected) {
  const select = document.getElementById("vobiz-number-select");
  if (!select) return;
  select.innerHTML = "";
  (numbers || []).forEach(n => {
    const opt = document.createElement("option");
    opt.value = n;
    opt.textContent = n;
    if (n === selected) opt.selected = true;
    select.appendChild(opt);
  });
  const hasNumbers = (numbers || []).length > 0;
  select.hidden = !hasNumbers;
  const label = document.getElementById("vobiz-number-label");
  if (label) label.hidden = !hasNumbers;
}

async function vobizSelectNumber() {
  const select = document.getElementById("vobiz-number-select");
  const number = select ? select.value : "";
  if (!session || !number) return;
  try {
    const { ok, status, data } = await api("vobizSelectNumber", { body: { number } });
    if (!ok) throw new Error(data.error || `could not switch numbers (${status})`);
    session.selected = data.selected;
    // What the inbound step said was about the old number.
    setText("inbound-setup-status", "");
    setLoginStatus(`Calling from ${data.selected}.`);
  } catch (err) {
    if (err.signedOut) return;
    console.error("[Vobiz] could not switch numbers:", err && err.message);
    setLoginStatus(`Could not switch numbers: ${err.message}`);
    if (select && session) select.value = session.selected || "";
  }
}

/**
 * "Enable inbound calls": route the selected number to this panel — a number
 * no other Vobiz application uses. A number another application uses (perhaps
 * the company's IVR) is never moved from here, because one click would change
 * where everyone's calls to it go: the panel says which application has it,
 * and an admin moves it in the Vobiz Console.
 */
async function setupInboundCalling() {
  const statusEl = document.getElementById("inbound-setup-status");
  const btn = document.getElementById("setup-inbound-btn");
  if (!session || session.mode !== "account") {
    setText("inbound-setup-status", "Sign in with the Vobiz account tab first — routing a number is an account-level change.");
    return;
  }
  setText("inbound-setup-status", "Setting up inbound routing…");
  if (statusEl) statusEl.classList.remove("is-ok", "is-error");
  if (btn) btn.setAttribute("disabled", true);
  try {
    const { ok, status, data } = await api("vobizSetupInbound", { body: {} });
    if (status === 409 && data.code === "in-use") {
      const app = data.currentApplication || {};
      const here = (data.inboundApplication && data.inboundApplication.name) || "VobizDynamics365_in";
      setText("inbound-setup-status",
        `${data.number} is used by the Vobiz application "${app.name || app.id}", so nothing was changed. ` +
        `To have its calls ring here, a Vobiz admin moves it to "${here}" in the Vobiz Console (Voice → Applications).`);
      return;
    }
    if (!ok) throw new Error(data.error || `setup failed (${status})`);
    setText("inbound-setup-status", data.alreadyHere ? `Calls to ${data.number} already ring this panel.` : `Calls to ${data.number} now ring this panel.`);
    if (statusEl) statusEl.classList.add("is-ok");
  } catch (err) {
    if (err.signedOut) { setText("inbound-setup-status", ""); return; }
    console.error("[Vobiz] inbound setup failed:", err && err.message);
    setText("inbound-setup-status", `Setup failed: ${err.message}`);
    if (statusEl) statusEl.classList.add("is-error");
  } finally {
    if (btn) btn.removeAttribute("disabled");
  }
}

function setText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

function setDialEnabled(enabled) {
  accountReady = Boolean(enabled);
  refreshDialState();
}

function refreshDialState() {
  const btn = document.getElementById("dialbtn");
  if (!btn) return;
  const onCall = Boolean(activeCall || currentRTCSession || incomingPending);
  const ready = Boolean(session) && accountReady && sipRegistered && !onCall;
  if (ready) btn.removeAttribute("disabled");
  else btn.setAttribute("disabled", true);

  const hint = document.getElementById("dial-hint");
  if (!hint) return;
  if (ready || onCall) hint.textContent = "";
  else if (!session) hint.textContent = "Sign in to start calling.";
  else if (!accountReady) hint.textContent = "Choose a number to call from to enable calling.";
  else hint.textContent = "Not registered — calling is disabled until the panel reconnects.";
}

function setSipRegistered(isRegistered) {
  sipRegistered = Boolean(isRegistered);
  refreshDialState();
}

/* ------------------------------------------------------------------ *
 * Phone numbers
 *
 * One normaliser for everything: what an agent types, what Dynamics hands
 * over on click-to-call, what Vobiz reports. A number without a country code
 * is in the installation's default country, so 98765 43210 and 098765 43210
 * both mean +91 98765 43210 when that is 91.
 * ------------------------------------------------------------------ */

function normalizeNumber(raw, cc = DEFAULT_COUNTRY_CODE) {
  let s = String(raw || "").trim();
  if (/^sips?:/i.test(s)) s = s.replace(/^sips?:/i, "").split("@")[0];
  const international = s.startsWith("+");
  let d = s.replace(/\D/g, "");
  if (!d) return "";
  if (!international) {
    if (d.startsWith("00")) d = d.slice(2);
    else if (cc && /^0\d{10}$/.test(d)) d = cc + d.slice(1);
    else if (cc && /^\d{10}$/.test(d)) d = cc + d;
  }
  return /^[1-9]\d{7,14}$/.test(d) ? `+${d}` : "";
}

/** "+919876543210" -> "+91 98765 43210"-ish, for reading, not for dialling. */
function displayNumber(e164) {
  return e164 || "unknown number";
}

/* ------------------------------------------------------------------ *
 * Calls on screen
 * ------------------------------------------------------------------ */

function newCall(fields) {
  return {
    direction: "outbound",
    number: "",
    contact: null,
    // The backend's reference for the call: outbound, what POST /calls
    // returned; inbound, what the INVITE carried (none for a call that did not
    // come from the backend).
    ref: null,
    callUuid: null,
    session: null,
    startedAt: Date.now(),
    connectedAt: null,
    // Outbound: the moment the destination answered, on the backend's clock,
    // and the difference between the two clocks.
    answeredAtServer: null,
    skewMs: 0,
    outcome: null,
    // Inbound: Accept or Decline clicked, and what the agent asked of the
    // recording when they took it; recorded is only what the backend confirmed.
    answering: false,
    declined: false,
    recordWanted: false,
    recorded: false,
    // A microphone the panel handed to answer(), which only the panel stops.
    localStream: null,
    cancelled: false,
    finished: false,
    ...fields,
  };
}

function setCallLine(text, { hideAfterMs } = {}) {
  const el = document.getElementById("callnum");
  if (!el) return;
  el.textContent = text;
  el.hidden = !text;
  if (hideAfterMs) {
    const shown = text;
    setTimeout(() => { if (el.textContent === shown) el.hidden = true; }, hideAfterMs);
  }
}

function callLabel(call) {
  const name = call.contact && call.contact.name;
  return name ? `${name} (${displayNumber(call.number)})` : displayNumber(call.number);
}

let callTimer = null;
function startCallTimer(call) {
  stopCallTimer();
  const tick = () => {
    if (activeCall !== call || call.finished) return stopCallTimer();
    setCallLine(`On a call with ${callLabel(call)} · ${clock(talkSeconds(call))}`);
  };
  tick();
  callTimer = setInterval(tick, 1000);
}
function stopCallTimer() {
  if (callTimer) { clearInterval(callTimer); callTimer = null; }
}

function clock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** Talk time so far: from the destination answering (outbound) or the agent answering (inbound). */
function talkSeconds(call, at = Date.now()) {
  if (call.answeredAtServer) return (at - call.skewMs - call.answeredAtServer) / 1000;
  if (call.connectedAt && call.direction === "inbound") return (at - call.connectedAt) / 1000;
  return 0;
}

/** The call is over: put the panel back to Ready and let the next one start. */
function finishCall(call, text) {
  if (!call || call.finished) return;
  call.finished = true;
  if (activeCall === call) activeCall = null;
  // Only the session this call owns: a different, live one must not lose its
  // reference — which is what left a second call impossible to hang up.
  if (call.session && currentRTCSession === call.session) currentRTCSession = null;
  stopCallTimer();
  // JsSIP stops only a microphone it took itself; one handed to answer() would
  // keep the browser's recording indicator lit after the call.
  if (call.localStream) stopStream(call.localStream);
  call.localStream = null;
  releaseWarmMic();
  setHangupVisible(false);
  call.endText = text || "";
  if (text) setCallLine(text, { hideAfterMs: 6000 });
  if (signOutAfterCall) {
    const reason = signOutAfterCall;
    resetSignedIn();
    setLoginStatus(reason);
    setStatus("Signed out — sign in below to start calling.");
    return;
  }
  setStatus(sipRegistered ? "Ready" : "Not registered — reconnecting…");
  refreshDialState();
}

/** JsSIP's cause, in words an agent can act on. */
const CAUSES = {
  "User Denied Media Access": "the microphone is blocked — allow it from the browser's address bar",
  Busy: "busy",
  Rejected: "declined",
  "No Answer": "no answer",
  Canceled: "cancelled",
  Unavailable: "unavailable",
  "Not Found": "the number was not found",
  "Request Timeout": "Vobiz did not respond",
  "Connection Error": "the connection to Vobiz dropped",
  "Incompatible SDP": "the audio could not be set up",
  "WebRTC Error": "the audio could not be set up",
  "SIP Failure Code": "Vobiz refused the call",
  "Authentication Error": "this panel is not signed in to Vobiz",
};
function causeText(e) {
  const cause = (e && e.cause) || "unknown";
  return CAUSES[cause] || String(cause).toLowerCase();
}

function hangUp() {
  const call = activeCall;
  if (call && !call.session && call.direction === "outbound") {
    // Still asking the backend for the call: it is never placed.
    call.cancelled = true;
    finishCall(call, "Call cancelled");
    return;
  }
  if (!currentRTCSession) return;
  try {
    currentRTCSession.terminate();
  } catch (err) {
    console.warn("[Vobiz] hangup failed:", err && err.message);
    // The session is already gone; nothing else will tidy the panel up.
    if (call) finishCall(call, "Call ended");
  }
}

/* ------------------------------------------------------------------ *
 * Incoming calls
 *
 * The backend rings every signed-in panel of the account at once, straight
 * over SIP: one Vobiz <Dial> with a <User> for each panel's line. Vobiz
 * answers the caller only when a panel answers, so the caller hears ringing,
 * and nothing is billed, until an agent clicks Accept; the first to answer
 * takes the call, and Vobiz stops ringing the others. Nothing asks the backend
 * whether a call is waiting: the INVITE is the call. Accept is the user
 * gesture the microphone needs, and what an agent expects — nothing is
 * answered without a click.
 *
 * The INVITE carries the backend's reference for the call, as the header
 * X-VH-CallX-VH, and the caller's number as its display name: its From number
 * is the Vobiz number called, which Vobiz requires. A call that did not come
 * from the backend — anything dialling this line directly — still rings, can
 * be answered or declined, and is logged by this panel.
 * ------------------------------------------------------------------ */

/** The backend's reference for an inbound call. */
const INBOUND_REF_RE = /^[a-f0-9]{32}$/;

/**
 * The reference on the INVITE ringing in `sess`, or "". Vobiz hands a
 * <User>'s sipHeaders to the browser as X-VH-<key> and promises no casing —
 * JsSIP itself files the header as "X-Vh-Callx-Vh" — so it is found by the end
 * of its name.
 */
function inboundRefOf(sess) {
  const request = sess && sess.request;
  const headers = (request && request.headers) || {};
  for (const [name, values] of Object.entries(headers)) {
    if (!/(^|-)callx-vh$/i.test(name)) continue;
    const value = String((Array.isArray(values) && values[0] && values[0].raw) || "").trim().toLowerCase();
    if (INBOUND_REF_RE.test(value)) return value;
  }
  return "";
}

/** Who is calling, as a SIP call shows it: the From user, or its display name. */
function callerOf(sess) {
  try {
    const uri = sess && sess.remote_identity && sess.remote_identity.uri;
    const user = uri && uri.user;
    if (user) return String(user).startsWith("+") ? String(user) : `+${user}`;
    return (sess && sess.remote_identity && sess.remote_identity.display_name) || "unknown";
  } catch {
    return "unknown";
  }
}

/** The caller's number on a call the backend rang here: the INVITE's display name. */
function callerNameOf(sess) {
  const identity = (sess && sess.remote_identity) || {};
  return normalizeNumber(identity.display_name);
}

/**
 * Who an incoming INVITE is from: the number to look up and log, and what to
 * show. The backend names the caller in the display name, and its From is the
 * Vobiz number called, so the display name comes first, with or without a
 * reference; From is for a call dialled to this line directly. A caller who
 * withheld their number has none; a direct call may show a name.
 */
function incomingCaller(sess, ref) {
  const named = callerNameOf(sess);
  if (ref) return { number: named, shown: named || "unknown number" };
  return { number: named || normalizeNumber(callerOf(sess)) || "", shown: named || callerOf(sess) };
}

/** The ringing banner, and the status line above it: both name the same caller, and change together. */
function showIncoming(from, name) {
  setText("incoming-from", from);
  const nameEl = document.getElementById("incoming-name");
  if (nameEl) {
    nameEl.textContent = name || "";
    nameEl.hidden = !name;
  }
  show("incoming", true);
  setStatus(`Incoming call from ${name ? `${name} (${from})` : from}`);
  refreshDialState();
}

/** Clear the banner and stop ringing. */
function endIncoming(status) {
  incomingPending = false;
  // Nothing is going to use it now, and a held microphone keeps the browser's
  // recording indicator lit for a call that is over.
  releaseWarmMic();
  stopRingtone();
  show("incoming", false);
  if (status) setStatus(status);
  refreshDialState();
}

/**
 * An INVITE for this line: the backend ringing this panel for a caller, or a
 * call dialled to the line directly. It rings until the agent accepts or
 * declines it, the caller gives up, a colleague answers first, or the ring
 * time runs out. A second one during a call is turned away busy, which leaves
 * it ringing for the agent's colleagues.
 */
function onIncomingSession(sess) {
  if (busyOnCall()) {
    try { sess.terminate({ status_code: 486, reason_phrase: "Busy Here" }); } catch { /* already gone */ }
    return;
  }
  const ref = inboundRefOf(sess);
  const caller = incomingCaller(sess, ref);
  const call = newCall({ direction: "inbound", session: sess, ref: ref || null, number: caller.number });
  activeCall = call;
  currentRTCSession = sess;
  incomingPending = true;
  showIncoming(caller.shown);
  startRingtone();
  // Not awaited: the banner and ringtone must not wait on a permission prompt.
  warmUpMic();
  if (call.number) lookUpCaller(call);
  if (cifV2) raiseIncomingToast(call);
  // Which call this is, when the INVITE did not say: asked of the backend once.
  call.refReady = ref ? Promise.resolve(ref) : learnInboundCall(call);

  sess.on("confirmed", () => {
    call.connectedAt = Date.now();
    setStatus("On a call");
    startCallTimer(call);
    popForCall(call);
    // Taken: the other panels learn so from the backend, and the caller's call
    // is recorded if this agent asked for it.
    call.answeredReport = call.refReady.then(r => (r ? reportAnswered(call, r) : null));
  });
  // Never connected here: declined, given up by the caller, answered by a
  // colleague, ringing out, or a microphone that was refused.
  sess.on("failed", e => {
    incomingPending = false;
    stopRingtone();
    show("incoming", false);
    dismissToast(call);
    const text = call.declined ? "Declined"
      : call.answerError ? `Could not answer — ${call.answerError}`
        : e && e.cause === "Canceled" ? "The call ended before it was answered here."
          : `Missed call — ${causeText(e)}`;
    finishCall(call, text);
    call.refReady.then(r => {
      // The backend's call: it decides which one panel logs it, if anyone.
      if (r) return followInboundOutcome(call, r);
      return logCall({ ...call, outcome: call.declined ? "declined" : "missed", durationSec: 0 });
    });
  });
  sess.on("ended", () => {
    const seconds = talkSeconds(call);
    finishCall(call, `Call ended · ${clock(seconds)}`);
    // Once the backend has said what it knows — the call ID, whether the
    // recording started — which a very short call can outrun.
    Promise.resolve(call.answeredReport).then(() => logCall({ ...call, outcome: "answered", durationSec: seconds }));
  });
}

/** Look the caller up, and show their name while it still rings. */
function lookUpCaller(call) {
  const number = call.number;
  findContact(number).then(contact => {
    if (!contact || call.number !== number) return;
    call.contact = contact;
    if (incomingPending && activeCall === call) showIncoming(number, contact.name || "");
  });
}

/**
 * The backend's reference for an INVITE that came without one — should Vobiz
 * not pass the header on — and the caller it rang for: the call ringing this
 * panel's line now. Null when there is none, so the call did not come from the
 * backend; a SIP-direct sign-in is never rung by it, and is not asked.
 */
async function learnInboundCall(call) {
  if (!session || session.mode !== "account") return null;
  try {
    const { ok, data } = await api("vobizInboundCall");
    if (!ok || !INBOUND_REF_RE.test(String(data.ref || ""))) return null;
    call.ref = data.ref;
    if (data.callUuid) call.callUuid = data.callUuid;
    // The caller the backend rang for: the one its record of the call has.
    call.number = normalizeNumber(data.from);
    call.contact = null;
    if (incomingPending && activeCall === call) showIncoming(call.number || "unknown number");
    if (call.number) lookUpCaller(call);
    return data.ref;
  } catch {
    return null;
  }
}

/**
 * Take the microphone while the banner is still ringing, so Accept does not
 * wait for one: JsSIP only starts gathering ICE once it has a stream, and the
 * caller hears ringing for all of it. Best-effort — without it, answering asks
 * for the microphone the normal way.
 *
 * A generation number guards the slow case: if the call is accepted, declined
 * or withdrawn before the browser hands the stream over, the late stream is
 * stopped rather than kept with the recording indicator lit.
 */
const warmMic = { stream: null, generation: 0 };

async function warmUpMic() {
  if (warmMic.stream) return;
  const generation = ++warmMic.generation;
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
    const stream = await navigator.mediaDevices.getUserMedia(AUDIO);
    if (generation !== warmMic.generation || !incomingPending) {
      stopStream(stream);
      return;
    }
    warmMic.stream = stream;
  } catch (err) {
    console.warn("[Vobiz] could not pre-acquire the microphone:", err && err.name);
  }
}

function stopStream(stream) {
  try { stream.getTracks().forEach(t => t.stop()); } catch { /* already stopped */ }
}

/** Let the microphone go when no ringing call needs it. */
function releaseWarmMic() {
  warmMic.generation += 1;
  if (warmMic.stream) stopStream(warmMic.stream);
  warmMic.stream = null;
}

/** Hand the warmed stream to a call, which owns it from then on. */
function takeWarmMic() {
  warmMic.generation += 1;
  const stream = warmMic.stream;
  warmMic.stream = null;
  return stream;
}

/** Accept: answer the ringing leg. Vobiz then answers the caller and connects them here. */
function acceptCall() {
  const call = activeCall;
  if (!call || call.direction !== "inbound" || !call.session || call.connectedAt || call.answering || call.declined) return;
  call.answering = true;
  incomingPending = false;
  stopRingtone();
  show("incoming", false);
  dismissToast(call);
  setCallLine(`Connecting to ${call.number || "the caller"}…`);
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("no microphone is available in this frame");
    }
    // This agent's choice, read as they take the call; the backend starts the
    // recording once the call has connected.
    call.recordWanted = wantsRecording();
    attachRemoteAudio(call.session);
    capIceGathering(call.session, "answer");
    // The microphone taken while it rang, so answering does not stop to ask.
    const warmed = takeWarmMic();
    call.localStream = warmed;
    // pcConfig matters here exactly as much as on an outbound call: without
    // STUN the answer carries host-only candidates and the leg never connects.
    call.session.answer({
      ...(warmed ? { mediaStream: warmed } : { mediaConstraints: AUDIO }),
      pcConfig: PC_CONFIG,
      sessionTimersExpires: 300,
    });
    setHangupVisible(true);
  } catch (err) {
    console.error("[Vobiz] could not answer:", err && err.message);
    // Said by the session's own `failed` handler, which terminating it fires.
    call.answerError = err.message;
    try { call.session.terminate(); } catch { /* already gone */ }
    finishCall(call, `Could not answer — ${err.message}`);
  }
}

/**
 * Decline: reject the ringing leg with 486 Busy Here. The colleagues it also
 * rings ring on; once every panel has declined, or the ring time runs out, the
 * caller is offered voicemail.
 */
function declineCall() {
  const call = activeCall;
  if (!call || call.direction !== "inbound" || !call.session || call.connectedAt || call.answering || call.declined) return;
  call.declined = true;
  incomingPending = false;
  dismissToast(call);
  try {
    call.session.terminate({ status_code: 486, reason_phrase: "Busy Here" });
  } catch (err) {
    console.warn("[Vobiz] decline failed:", err && err.message);
    finishCall(call, "Declined");
  }
  endIncoming("Ready");
}

/**
 * Tell the backend this panel answered: the other panels learn the call was
 * taken, and the caller's call is recorded if the agent ticked Record.
 * `recorded` is set only when the backend says the recording started.
 */
async function reportAnswered(call, ref) {
  try {
    const { ok, data } = await api("vobizInboundAnswered", { body: { ref, record: call.recordWanted === true } });
    if (!ok) return;
    if (data.callUuid) call.callUuid = data.callUuid;
    call.recorded = data.recording === true;
    if (call.recordWanted && !call.recorded && activeCall === call) {
      setStatus("On a call — this call is not being recorded: Vobiz did not start the recording.");
    }
  } catch (err) {
    if (!err.signedOut) console.warn("[Vobiz] could not tell the backend the call was answered:", err && err.message);
  }
}

/** When to ask again: later after "too many requests", at once after a held answer, else after a growing pause. */
function pacer(delays) {
  let step = 0;
  return (status, askedAt) => {
    if (status === 429) return RATE_LIMITED_MS;
    if (Date.now() - askedAt >= ASK_HELD_MS) {
      step = 0;
      return 0;
    }
    return delays[Math.min(step++, delays.length - 1)];
  };
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * A call the backend rang here, and that was not answered here. The backend
 * says how it ended: taken by a colleague — nothing to log here — or nobody's,
 * and then whether this panel is the one to log it, which it does once the
 * caller has gone and any voicemail is saved. A call this panel stops asking
 * about is not lost: the backend hands it to a panel's next sign-in or token
 * renewal instead.
 */
async function followInboundOutcome(call, ref) {
  const token = session && session.token;
  const next = pacer(OUTCOME_DELAYS_MS);
  for (let ask = 0; ask < OUTCOME_MAX_ASKS; ask += 1) {
    if (pageGone || !session || session.token !== token) return;
    const askedAt = Date.now();
    let reply = null;
    try {
      reply = await api("vobizInboundOutcome", { context: { wait: String(ASK_WAIT_S) }, body: call.declined ? { ref, declined: true } : { ref } });
    } catch (err) {
      if (err.signedOut) return;
    }
    // Over, or not this panel's to ask about.
    if (reply && !reply.ok && reply.status !== 429 && reply.status < 500) return;
    const data = (reply && reply.ok && reply.data) || {};
    if (data.state === "answered") {
      if (!data.byYou) saidAfterCall(call, "Answered by another agent.");
      return;
    }
    if (data.state === "missed" && !data.log) return;
    if (data.state === "missed" && data.settled) {
      logMissedCalls([data.call]);
      return;
    }
    await pause(next(reply ? reply.status : 0, askedAt));
  }
}

/** Replace what the call line says about a call that is over, unless something newer is on it. */
function saidAfterCall(call, text) {
  const el = document.getElementById("callnum");
  if (!activeCall && el && !el.hidden && el.textContent === call.endText) setCallLine(text, { hideAfterMs: 6000 });
}

/** A ringtone, synthesised — nothing to ship and nothing to fail to load. */
let ringCtx = null;
let ringTimer = null;

function startRingtone() {
  stopRingtone();
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    ringCtx = new Ctx();
    const beep = () => {
      if (!ringCtx) return;
      const osc = ringCtx.createOscillator();
      const gain = ringCtx.createGain();
      osc.frequency.value = 440;
      gain.gain.setValueAtTime(0.0001, ringCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.12, ringCtx.currentTime + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, ringCtx.currentTime + 0.9);
      osc.connect(gain).connect(ringCtx.destination);
      osc.start();
      osc.stop(ringCtx.currentTime + 0.95);
    };
    beep();
    ringTimer = setInterval(beep, 2000);
  } catch (err) {
    // A silent ring is not worth failing the call over — the banner is on screen either way.
    console.warn("[Vobiz] could not start the ringtone:", err && err.message);
  }
}

function stopRingtone() {
  if (ringTimer) { clearInterval(ringTimer); ringTimer = null; }
  if (ringCtx) {
    try { ringCtx.close(); } catch { /* already closed */ }
    ringCtx = null;
  }
}

function setHangupVisible(visible) {
  show("hangupbtn", visible);
}

/* ------------------------------------------------------------------ *
 * Outbound calls
 *
 * The browser is the A leg. The panel first asks the backend for the call
 * (POST /calls), which checks the destination and hands back a reference; the
 * INVITE carries it as X-VH-Call-Ref, and the backend refuses any call without
 * a live one. The agent's leg then waits in a conference while the destination
 * is dialled into it. That leg is answered at once, so "connected" in JsSIP is
 * not the customer answering: talk time starts when /call-state says so.
 * ------------------------------------------------------------------ */

function onDialButtonClick() {
  const input = document.getElementById("dialnumber");
  placeCall(input ? input.value.trim() : "");
}

async function placeCall(raw, fromRecord = null) {
  if (!raw) return;
  if (busyOnCall()) {
    // Refused rather than queued: a second call would orphan the first.
    setCallLine("Finish the current call before starting another.", { hideAfterMs: 6000 });
    return;
  }
  if (!session || !accountReady) {
    const message = "Sign in and choose a number to call from first.";
    setCallLine(message);
    setLoginStatus(message);
    return;
  }
  if (!vobizUA || !sipRegistered) {
    const message = "Not registered yet — wait for the badge to go green.";
    setCallLine(message);
    setLoginStatus(message);
    return;
  }
  const number = normalizeNumber(raw);
  if (!number) {
    setCallLine("That does not look like a phone number. Include the country code, like +91 98765 43210.");
    return;
  }

  const call = newCall({ direction: "outbound", number, recorded: wantsRecording(), contact: fromRecord });
  activeCall = call;
  refreshDialState();
  setHangupVisible(true);
  setCallLine(`Calling ${callLabel(call)}…`);
  setStatus("Connecting…");
  if (!call.contact) findContact(number).then(contact => { if (contact && !call.contact) call.contact = contact; });

  try {
    const { ok, status, data } = await api("vobizCalls", { body: { to: number, record: call.recorded } });
    if (call.cancelled || call.finished) return;
    if (!ok) throw new Error(data.error || `the calling backend refused it (${status})`);
    call.ref = data.ref;
    const sess = vobizUA.call(`sip:${data.to || number}@${SIP_DOMAIN}`, {
      extraHeaders: [`X-VH-Call-Ref: ${data.ref}`, ...tokenHeaders()],
      mediaConstraints: AUDIO,
      pcConfig: PC_CONFIG,
      sessionTimersExpires: 300,
    });
    call.session = sess;
    currentRTCSession = sess;
    capIceGathering(sess, "call");
    attachRemoteAudio(sess);
    if (cifV2) popForCall(call);

    sess.on("progress", () => { if (!call.answeredAtServer) setCallLine(`Ringing ${callLabel(call)}…`); });
    sess.on("confirmed", () => {
      call.connectedAt = Date.now();
      setStatus("On a call");
      if (!call.answeredAtServer) setCallLine(`Ringing ${callLabel(call)}…`);
      followCallState(call);
    });
    sess.on("failed", e => {
      const outcome = outcomeFromCause(e);
      finishCall(call, `Call failed — ${causeText(e)}`);
      logCall({ ...call, outcome, durationSec: 0, detail: causeText(e) });
    });
    sess.on("ended", async () => {
      const endedAt = Date.now();
      setCallLine("Call ended");
      await refreshCallState(call);
      if (call.answeredAtServer) {
        const seconds = talkSeconds(call, endedAt);
        finishCall(call, `Call ended · ${clock(seconds)}`);
        logCall({ ...call, outcome: "answered", durationSec: seconds });
      } else if (call.serverOutcome === undefined) {
        // The backend never answered /call-state, so whether the customer
        // picked up is not known. Said so, rather than guessed either way.
        const seconds = call.connectedAt ? (endedAt - call.connectedAt) / 1000 : 0;
        finishCall(call, "Call ended");
        logCall({ ...call, outcome: "unknown", durationSec: seconds });
      } else {
        const outcome = call.serverOutcome && !["ringing", "dialling"].includes(call.serverOutcome) ? call.serverOutcome : "no-answer";
        finishCall(call, `Call ended — ${outcomeText(outcome)}`);
        logCall({ ...call, outcome, durationSec: 0 });
      }
    });
  } catch (err) {
    console.error("[Vobiz] could not start the call:", err && err.message);
    finishCall(call, `Could not start the call — ${err.message}`);
  }
}

function outcomeFromCause(e) {
  const cause = (e && e.cause) || "";
  if (cause === "Busy") return "busy";
  if (cause === "Rejected") return "rejected";
  if (cause === "Canceled") return "cancelled";
  if (cause === "No Answer") return "no-answer";
  return "failed";
}

const OUTCOMES = {
  answered: "answered",
  "no-answer": "no answer",
  busy: "busy",
  rejected: "declined",
  cancelled: "cancelled",
  failed: "could not be connected",
};
const outcomeText = o => OUTCOMES[o] || String(o || "not answered");

/**
 * Ask /call-state while the destination rings, to learn the moment it
 * answers. Each ask lets the backend hold its answer until the call's state
 * changes (?wait=), so the panel asks again at once after a held answer, and
 * after a growing pause after one that came straight back. A bounded number of
 * asks: the backend ends an unanswered call long before they run out.
 */
async function followCallState(call) {
  const next = pacer(CALL_STATE_DELAYS_MS);
  for (let ask = 0; ask < CALL_STATE_MAX_ASKS && !call.finished && activeCall === call; ask += 1) {
    const askedAt = Date.now();
    const status = await refreshCallState(call, ASK_WAIT_S);
    if (call.finished || activeCall !== call) return;
    if (call.answeredAtServer) {
      // Talk time is known from here; JsSIP's `ended` says when it stops.
      startCallTimer(call);
      return;
    }
    if (call.serverOutcome && !["ringing", "dialling"].includes(call.serverOutcome)) return;
    await pause(next(status, askedAt));
  }
}

/** Ask /call-state (vobizCallState) once, held up to `wait` seconds for news; resolves to the HTTP status, or 0 for no answer. */
async function refreshCallState(call, wait = 0) {
  // The reference goes into a request template: only the backend's own 32 hex digits.
  if (!INBOUND_REF_RE.test(String(call.ref || "")) || !session) return 0;
  try {
    const { ok, status, data } = await api("vobizCallState", { context: { ref: call.ref, wait: String(wait || 0) } });
    if (!ok || !data.call) return status;
    call.serverOutcome = data.call.outcome;
    if (data.call.callUuid) call.callUuid = data.call.callUuid;
    if (data.call.answeredAt && !call.answeredAtServer) {
      call.answeredAtServer = data.call.answeredAt;
      // The backend's clock and this one differ; correct by the difference
      // measured now rather than assume there is none.
      call.skewMs = Date.now() - data.now;
    }
    return status;
  } catch {
    // The call carries on; talk time falls back to what is known.
    return 0;
  }
}

/* ------------------------------------------------------------------ *
 * Recording
 *
 * Decided per call, by the agent. Outbound, the choice goes with the call
 * request, and the backend puts <Record> in that call's XML only when the box
 * is ticked. Inbound, it is read when the agent accepts, and goes with the
 * panel's word that it answered: the backend then has Vobiz record the
 * caller's call. Recordings are played in the Vobiz Console (Voice →
 * Recordings); the call's note in Dynamics says when there is one.
 * ------------------------------------------------------------------ */
function wantsRecording() {
  const box = document.getElementById("record-call");
  return Boolean(box && box.checked);
}

/**
 * Status is two things, not one: a short STATE in the header badge, and the
 * full sentence in a message row beneath it, where there is room to read it.
 */
function statusState(text) {
  if (/^ready/i.test(text)) return { label: "Ready", tone: "ok" };
  if (/^on a call/i.test(text)) return { label: "On a call", tone: "busy" };
  if (/^incoming call/i.test(text)) return { label: "Ringing", tone: "busy" };
  if (/^connecting/i.test(text)) return { label: "Connecting", tone: "pending" };
  if (/reconnecting/i.test(text)) return { label: "Reconnecting", tone: "pending" };
  if (/^signed out/i.test(text)) return { label: "Signed out", tone: "pending" };
  return { label: "Offline", tone: "error" };
}

function setStatus(text) {
  const el = document.getElementById("status");
  const msg = document.getElementById("status-message");
  const { label, tone } = statusState(text);
  if (el) {
    el.textContent = label;
    el.className = `status-badge is-${tone}`;
  }
  if (msg) {
    // Only show the sentence when it says more than the badge already does.
    const redundant = label.toLowerCase() === text.trim().toLowerCase();
    msg.textContent = redundant ? "" : text;
    msg.hidden = redundant;
    msg.className = `status-message is-${tone}`;
  }
}

/**
 * For an INCOMING session JsSIP has not built the RTCPeerConnection yet —
 * session.connection is null until the call is answered — so bind through the
 * "peerconnection" event and fall back to session.connection only when one
 * already exists.
 */
function attachRemoteAudio(sess) {
  const audioEl = document.getElementById("vobiz-remote-audio");
  if (!audioEl) return;
  const bindTrack = pc => {
    if (!pc) return;
    pc.addEventListener("track", event => {
      audioEl.srcObject = event.streams[0];
      audioEl.play().catch(err => console.warn("[Vobiz] audio autoplay blocked:", err));
    });
  };
  sess.on("peerconnection", e => bindTrack(e.peerconnection));
  bindTrack(sess.connection);
}

/**
 * How long to wait for ICE gathering before sending the offer anyway. JsSIP
 * holds the INVITE until gathering finishes, which was measured at 40.2 s on
 * one leg; one server-reflexive candidate is all the media server needs.
 */
const ICE_CAP_MS = 2500;

/**
 * Send the offer as soon as ICE has something usable. JsSIP hands every
 * candidate a `ready` callback, and calling it releases the INVITE. Worth more
 * than the latency: candidates carry STUN bindings that age, so an offer held
 * back for tens of seconds can describe a path that has already lapsed — a
 * call that connects and bills with no audio either way.
 */
function capIceGathering(sess, label) {
  const started = Date.now();
  let settled = false;
  let lastReady = null;
  const go = why => {
    if (settled || !lastReady) return;
    settled = true;
    console.log(`[Vobiz] ${label}: sending after ${Date.now() - started}ms (${why})`);
    try { lastReady(); } catch { /* gathering already finished on its own */ }
  };
  sess.on("icecandidate", ({ candidate, ready }) => {
    lastReady = ready;
    const c = (candidate && candidate.candidate) || "";
    if ((candidate && candidate.type === "srflx") || c.includes(" typ srflx")) go("have a reflexive candidate");
  });
  setTimeout(() => go("gathering took too long"), ICE_CAP_MS);
}

/* ------------------------------------------------------------------ *
 * SIP
 * ------------------------------------------------------------------ */

/**
 * An account sign-in's access token (a JWT) and its exp, in Unix seconds. Kept
 * in memory only, like the session token: never in browser storage, a cookie
 * or the FDK store, and never logged. Gone when the line stops.
 */
const accessToken = { value: null, expiresAt: 0, timer: null, retries: 0, notYetTries: 0, forced: false, refused: false };

/** A JWT in compact form: three base64 or base64url parts. It goes into a SIP header. */
const JWT_RE = /^[A-Za-z0-9_\-+/=]+\.[A-Za-z0-9_\-+/=]+\.[A-Za-z0-9_\-+/=]+$/;
/** Renewed this long before it expires; never sooner than RENEW_MIN_MS from now. */
const RENEW_BEFORE_S = 60;
const RENEW_MIN_MS = 5000;
/** A renewal that could not reach the backend is tried again after these, the last repeating. */
const RENEW_RETRY_S = [5, 10, 20, 40];
/** "Not valid yet" (10005): the registrar's clock is behind. The same token again, this often. */
const NOT_YET_RETRY_MS = 3000;
const NOT_YET_TRIES = 3;
/** The registrar's X-vobiz-Jwt-Error-Code values, named as Vobiz's web SDK names them. */
const TOKEN_ERRORS = {
  10001: "INVALID_ACCESS_TOKEN",
  10002: "INVALID_ACCESS_TOKEN_HEADER",
  10003: "INVALID_ACCESS_TOKEN_ISSUER",
  10004: "INVALID_ACCESS_TOKEN_SUBJECT",
  10005: "ACCESS_TOKEN_NOT_VALID_YET",
  10006: "ACCESS_TOKEN_EXPIRED",
  10007: "INVALID_ACCESS_TOKEN_SIGNATURE",
  10008: "INVALID_ACCESS_TOKEN_GRANTS",
  10009: "EXPIRATION_EXCEEDS_MAX_ALLOWED_TIME",
  10010: "MAX_ALLOWED_LOGIN_REACHED",
};

/** The header an access-token line's REGISTERs and INVITEs carry; none for SIP direct. */
function tokenHeaders() {
  return accessToken.value ? [`X-Vobiz-Jwt: ${accessToken.value}`] : [];
}

/** Stop renewing and forget the token: sign-out, the session ending, the line being replaced. */
function forgetAccessToken() {
  if (accessToken.timer) clearTimeout(accessToken.timer);
  Object.assign(accessToken, { value: null, expiresAt: 0, timer: null, retries: 0, notYetTries: 0, forced: false, refused: false });
}

/** Renew a minute before the token expires, or after `ms` when given. */
function scheduleRenewal(ms) {
  if (accessToken.timer) clearTimeout(accessToken.timer);
  const due = ms !== undefined ? ms : Math.max(RENEW_MIN_MS, (accessToken.expiresAt - RENEW_BEFORE_S) * 1000 - Date.now());
  accessToken.timer = setTimeout(() => {
    accessToken.timer = null;
    renewAccessToken();
  }, due);
}

/**
 * Ask the backend for the line's next access token (`force`: a new one, even
 * if the current one has time left) and present it: the registrator's header
 * is swapped and the line registers again at once. A call in progress is not
 * touched. JsSIP emits no `registered` for a line that already was, so
 * nothing here waits for one. When the backend cannot be reached, it is tried
 * again after 5, 10, 20, then every 40 s, until it works or the token has
 * expired — after which the registrar's refusal forces a renewal of its own.
 * A 401 is the session ending: api() has signed the panel out, which stopped
 * the phone. A 403 is treated the same. Resolves to true once a token is in
 * place. A renewal also brings any missed calls the backend has queued for
 * this panel to log: nothing polls for them.
 */
async function renewAccessToken({ force = false } = {}) {
  const ua = vobizUA;
  if (!ua || !accessToken.value || !session) return false;
  let reply = null;
  try {
    reply = await api("vobizSipToken", { body: force ? { renew: true } : {} });
  } catch (err) {
    if (err.signedOut) return false;
  }
  if (vobizUA !== ua || !accessToken.value) return false;
  if (reply && reply.status === 403) {
    signedOut(reply.data.error || "The calling backend refused this panel. Sign in again.");
    return false;
  }
  const line = reply && reply.ok ? reply.data.sip || {} : {};
  if (!JWT_RE.test(String(line.accessToken || "")) || !(Number(line.accessTokenExpiresAt) > 0)) {
    const left = accessToken.expiresAt * 1000 - Date.now();
    const wait = RENEW_RETRY_S[Math.min(accessToken.retries, RENEW_RETRY_S.length - 1)] * 1000;
    accessToken.retries += 1;
    if (left > 0) scheduleRenewal(Math.min(wait, left));
    return false;
  }
  logMissedCalls(reply.data.missed);
  const changed = line.accessToken !== accessToken.value;
  accessToken.value = line.accessToken;
  accessToken.expiresAt = Number(line.accessTokenExpiresAt);
  accessToken.retries = 0;
  if (changed) accessToken.notYetTries = 0;
  // Forced: the registrar refused the line, so it registers again even if the
  // backend handed back the same token.
  if (changed || force) {
    ua.registrator().setExtraHeaders(tokenHeaders());
    ua.register();
  }
  scheduleRenewal();
  return true;
}

/** The registrar's refusal code when it refused the access token, else null. */
function tokenRefusal(e) {
  const response = accessToken.value && e && e.response;
  const code = Number(response && typeof response.getHeader === "function" ? response.getHeader("X-vobiz-Jwt-Error-Code") : "");
  return TOKEN_ERRORS[code] ? code : null;
}

/**
 * The registrar refused the token. Not valid yet (10005): the same token
 * again after 3 s, three times. Anything else: one forced renewal, which
 * registers again with the new token. If that does not do it either, the
 * panel says so, by the code's name.
 */
function onTokenRefused(ua, code) {
  setSipRegistered(false);
  if (code === 10005 && accessToken.notYetTries < NOT_YET_TRIES) {
    accessToken.notYetTries += 1;
    setStatus("Not registered — reconnecting: Vobiz does not accept this panel's access token yet…");
    setTimeout(() => { if (vobizUA === ua && accessToken.value) ua.register(); }, NOT_YET_RETRY_MS);
    return;
  }
  if (code !== 10005 && !accessToken.forced) {
    accessToken.forced = true;
    setStatus("Not registered — reconnecting with a new access token…");
    renewAccessToken({ force: true }).then(ok => { if (!ok && vobizUA === ua && accessToken.value) showTokenRefused(code); });
    return;
  }
  showTokenRefused(code);
}

function showTokenRefused(code) {
  accessToken.refused = true;
  const text = `Registration refused: ${TOKEN_ERRORS[code]} (${code})`;
  setStatus(text);
  if (session) setLoginStatus(`${text}. Sign out and in again.`);
}

/**
 * Bring up the SIP stack for one line, replacing any previous one. An account
 * sign-in's line is { user, accessToken, accessTokenExpiresAt }: no password —
 * it registers and calls with the token in an X-Vobiz-Jwt header, as Vobiz's
 * own web SDK does. SIP direct's is { user, password }, registering as it
 * always has.
 */
function startSipUA(line, displayName) {
  setStatus(`Connecting as ${displayName}…`);
  stopSipUA();

  const byToken = Boolean(line.accessToken);
  const ua = new JsSIP.UA({
    sockets: [new JsSIP.WebSocketInterface(REGISTRAR_URL)],
    uri: `sip:${line.user}`,
    ...(byToken ? {} : { password: line.password }),
    register: true,
    // No space in the User-Agent, deliberately: Vobiz stores it and later
    // interpolates it into a gateway URI, where JsSIP's default "JsSIP 3.10.1"
    // breaks the URI and the INVITE is dropped.
    user_agent: "VobizDynamics365Calling/0.2.13",
    // Vobiz's media server rejects JsSIP's default session-timer proposal with
    // "422 Session Interval Too Small", which surfaces as the opaque cause "SIP
    // Failure Code" and writes no CDR. Vobiz's own SDK sets this same flag.
    session_timers: false,
  });
  vobizUA = ua;
  if (byToken) {
    accessToken.value = line.accessToken;
    accessToken.expiresAt = line.accessTokenExpiresAt;
    // Before start(): the very first REGISTER carries it.
    ua.registrator().setExtraHeaders(tokenHeaders());
    scheduleRenewal();
  }

  // A handler only speaks for the UA it was attached to. Anything from a
  // superseded one — a late event, a retry already in flight — is about a
  // connection nobody is using any more.
  const isCurrent = () => vobizUA === ua;
  const reportSignIn = text => { if (session) setLoginStatus(text); };

  ua.on("registered", () => {
    if (!isCurrent()) return;
    Object.assign(accessToken, { notYetTries: 0, forced: false, refused: false });
    setStatus(`Ready — registered as ${displayName}`);
    reportSignIn("");
    setSipRegistered(true);
  });
  ua.on("registrationFailed", e => {
    if (!isCurrent()) return;
    const code = tokenRefusal(e);
    if (code) {
      onTokenRefused(ua, code);
      return;
    }
    const cause = (e && e.cause) || "unknown";
    setStatus(`Registration failed: ${cause}`);
    // JsSIP reports a rejected password as an authentication cause, which on
    // its own does not tell an agent what to do about it.
    reportSignIn(/auth/i.test(cause)
      ? (session && session.mode === "sip"
        ? `Vobiz rejected this SIP password (${cause}). Check it, or set a new one with Change on that endpoint in the Vobiz Console.`
        : `Vobiz rejected this panel's phone line (${cause}). Sign out and in again.`)
      : `Could not register: ${cause}`);
    setSipRegistered(false);
  });
  // Without these two, a dropped transport leaves the panel showing "Ready"
  // while the line cannot be reached.
  ua.on("unregistered", () => {
    if (!isCurrent()) return;
    // Not over a refusal already on screen, nor after a sign-out mid-call,
    // which unregisters the line on purpose.
    if (session && !accessToken.refused) setStatus("Not registered — reconnecting…");
    setSipRegistered(false);
  });
  ua.on("disconnected", () => {
    if (!isCurrent()) return;
    setStatus("Disconnected from the registrar — reconnecting…");
    setSipRegistered(false);
  });
  ua.on("newRTCSession", data => {
    if (!isCurrent() || data.originator !== "remote") return;
    onIncomingSession(data.session);
  });

  ua.start();

  // Surface a dead microphone path at startup rather than mid-call.
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    console.error("[Vobiz] navigator.mediaDevices is unavailable in this frame.");
    setStatus("No microphone access in this frame — calls will ring but cannot connect.");
  }
}

function stopSipUA() {
  forgetAccessToken();
  if (!vobizUA) return;
  const previous = vobizUA;
  vobizUA = null;
  // Listeners come off FIRST: stop() unregisters and closes the socket
  // asynchronously, and the old UA's `unregistered` and `disconnected` would
  // otherwise land on top of whatever the panel is showing by then.
  try { previous.removeAllListeners(); } catch { /* not an emitter after all */ }
  try { previous.stop(); } catch { /* already down */ }
  sipRegistered = false;
}

/* ------------------------------------------------------------------ *
 * Dynamics 365: finding the record, popping it, and logging the call
 *
 * All of it goes through Microsoft's Channel Integration Framework, which runs
 * in the agent's own Dynamics session: searchAndOpenRecords looks a number up,
 * openForm pops a record, createRecord and updateRecord write the Phone Call
 * activity. So every log is attributed to the agent, the customer's data never
 * leaves their Dynamics, and Vobiz holds no Dynamics credential anywhere.
 *
 * Numbers are stored in Dynamics however someone typed them ("+91 98765
 * 43210", "098765 43210", "9876543210"), so the lookup matches on the national
 * digits with contains(), across the phone fields of contacts, accounts and
 * leads, most likely first, and stops at the first match. Results are
 * remembered for a while.
 * ------------------------------------------------------------------ */

const LOOKUP_KEEP_MS = 10 * 60 * 1000;
const lookupCache = new Map();

/** The record types a number is looked up in, their phone fields, and how their records are named. */
const RECORD_TYPES = [
  { type: "contact", set: "contacts", id: "contactid", name: "fullname", phones: ["mobilephone", "telephone1", "telephone2"] },
  { type: "account", set: "accounts", id: "accountid", name: "name", phones: ["telephone1", "telephone2"] },
  { type: "lead", set: "leads", id: "leadid", name: "fullname", phones: ["mobilephone", "telephone1"] },
];

/** The digits worth matching on: the number without its country code, or its last 8 at least. */
function nationalDigits(e164) {
  const digits = String(e164 || "").replace(/\D/g, "");
  if (DEFAULT_COUNTRY_CODE && digits.startsWith(DEFAULT_COUNTRY_CODE) && digits.length - DEFAULT_COUNTRY_CODE.length >= 8) {
    return digits.slice(DEFAULT_COUNTRY_CODE.length);
  }
  return digits.length > 10 ? digits.slice(-10) : digits;
}

/** CIF answers with a JSON string, sometimes an object: either way, the records it holds, as an array. */
function recordsOf(result) {
  let v = result;
  if (typeof v === "string") { try { v = JSON.parse(v); } catch { return []; } }
  if (!v || typeof v !== "object") return [];
  if (Array.isArray(v)) return v;
  if (Array.isArray(v.value)) return v.value;
  return Object.keys(v).filter(k => /^\d+$/.test(k)).map(k => v[k]).filter(r => r && typeof r === "object");
}

/** The record this number belongs to — { id, type, set, name } — or null. A miss is not an error. */
async function findContact(number) {
  const e164 = normalizeNumber(number);
  if (!e164 || !cif) return null;
  const cached = lookupCache.get(e164);
  if (cached && Date.now() - cached.at < LOOKUP_KEEP_MS) return cached.contact;
  const digits = nationalDigits(e164);
  let contact = null;
  if (digits.length >= 8) {
    for (const kind of RECORD_TYPES) {
      contact = await lookupOnce(kind, digits);
      if (contact) break;
    }
  }
  lookupCache.set(e164, { contact, at: Date.now() });
  if (lookupCache.size > 200) lookupCache.delete(lookupCache.keys().next().value);
  return contact;
}

async function lookupOnce(kind, digits) {
  // Digits only, so nothing an agent or a caller typed can shape the query.
  const filter = kind.phones.map(f => `contains(${f},'${digits}')`).join(" or ");
  const query = `?$select=${kind.id},${kind.name}&$filter=${filter}&$top=1`;
  try {
    const found = recordsOf(await cif.searchAndOpenRecords(kind.type, query, true));
    const r = found[0];
    const id = r && String(r[kind.id] || "").replace(/[{}]/g, "").toLowerCase();
    if (!id) return null;
    return { id, type: kind.type, set: kind.set, name: String(r[kind.name] || "").slice(0, 100) };
  } catch (err) {
    noteCrmError("look up a record", err);
    return null;
  }
}

function talkTime(seconds) {
  const s = Math.max(0, Math.round(seconds || 0));
  return s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

const MISSED_REASONS = {
  declined: "declined",
  busy: "every panel it rang was on another call",
  "no-answer": "nobody answered",
  "caller-hung-up": "the caller hung up while it rang",
  unreachable: "no panel could be reached",
  "no-panel": "nobody's panel was open",
};

/** The description on the Phone Call activity: what happened, in one line. */
function callNote(call) {
  const inbound = call.direction === "inbound";
  const parts = [`Vobiz call ${inbound ? "from" : "to"} ${call.number}`];
  if (call.outcome === "answered") {
    parts.push(`${inbound ? "Answered" : "Placed"} by ${agent ? agent.name : "an agent"}`);
    parts.push(`Talk time ${talkTime(call.durationSec)}`);
    if (call.recorded) parts.push("Recorded — play it in the Vobiz Console under Voice → Recordings");
  } else if (call.outcome === "unknown") {
    parts.push(`Placed by ${agent ? agent.name : "an agent"}`);
    parts.push(`Outcome unknown — the calling backend could not be reached; ${talkTime(call.durationSec)} includes any ringing`);
  } else if (call.outcome === "missed" && call.reason) {
    let line = `Missed — ${MISSED_REASONS[call.reason] || call.reason}`;
    if (call.reason === "declined" && call.declinedBy) line = `Missed — declined by ${call.declinedBy}`;
    parts.push(line);
    if (call.voicemailSeconds) parts.push(`The caller left a ${call.voicemailSeconds}s voicemail — play it in the Vobiz Console under Voice → Recordings`);
  } else {
    parts.push(inbound ? `Missed — ${call.outcome === "declined" ? "declined" : "not answered"}` : `Not connected — ${outcomeText(call.outcome)}`);
    if (!inbound) parts.push(`Placed by ${agent ? agent.name : "an agent"}`);
  }
  if (call.callUuid) parts.push(`Vobiz call ID ${call.callUuid}`);
  return parts.join(" · ");
}

/** The subject line of the activity, as the timeline shows it. */
function callSubject(call) {
  const who = call.contact && call.contact.name ? call.contact.name : call.number;
  const what = call.outcome === "answered" ? "call" : call.direction === "inbound" ? "missed call" : "unanswered call";
  return `Vobiz ${call.direction === "inbound" ? "incoming" : "outgoing"} ${what} — ${who}`.slice(0, 200);
}

/**
 * Write the call to Dynamics as a Phone Call activity on the record the number
 * matched (or that click-to-call came from), completed, with the outcome and
 * talk time in its description. A number no record has gets a contact created
 * for it first, unless the installation turned that off. Best effort by design
 * — a Dynamics that is slow or refuses must not surface as a calling error —
 * but a failure is shown in the panel, because calls silently not being logged
 * is worse.
 */
async function logCall(call) {
  const number = normalizeNumber(call.number);
  if (!number || !cif) {
    if (!number) console.info("[Vobiz] not logging a call with no caller number");
    return null;
  }
  let contact = call.contact || await findContact(number);
  if (!contact && CREATE_CONTACTS) contact = await createContact(number);
  const inbound = call.direction === "inbound";
  const startedAt = new Date(call.startedAt || Date.now());
  const seconds = Math.max(0, Math.round(call.durationSec || 0));
  const data = {
    subject: callSubject({ ...call, number, contact }),
    phonenumber: number,
    // true is outgoing, false incoming: Dynamics' own convention.
    directioncode: !inbound,
    actualdurationminutes: seconds ? Math.max(1, Math.round(seconds / 60)) : 0,
    description: callNote({ ...call, number }),
    actualstart: startedAt.toISOString(),
    actualend: new Date(startedAt.getTime() + seconds * 1000).toISOString(),
  };
  if (contact) data[`regardingobjectid_${contact.type}@odata.bind`] = `/${contact.set}(${contact.id})`;
  let id = null;
  try {
    id = idOf(await cif.createRecord("phonecall", JSON.stringify(data)));
  } catch (err) {
    noteCrmError("log the call", err);
    return null;
  }
  // Completed, so it reads as a call that happened, not one still to make:
  // Made for a call out, Received for a call in. A state cannot be set on
  // create, so it is a second write; one that fails leaves an Open activity.
  if (id) {
    try {
      await cif.updateRecord("phonecall", id, JSON.stringify({ statecode: 1, statuscode: inbound ? 4 : 2 }));
    } catch (err) {
      console.warn("[Vobiz] the Phone Call was logged but could not be marked completed:", crmSays(err));
    }
  }
  return contact ? contact.id : null;
}

/** A contact for a number nobody has, so the call has somewhere to go. */
async function createContact(number) {
  try {
    const id = idOf(await cif.createRecord("contact", JSON.stringify({ firstname: "Unknown caller", lastname: number, mobilephone: number })));
    if (!id) return null;
    lookupCache.delete(number);
    return { id, type: "contact", set: "contacts", name: `Unknown caller ${number}` };
  } catch (err) {
    noteCrmError("create a contact", err);
    return null;
  }
}

/** The id in what createRecord resolved with: {"id": "..."} as a string or an object. */
function idOf(result) {
  let v = result;
  if (typeof v === "string") { try { v = JSON.parse(v); } catch { v = null; } }
  const id = v && typeof v === "object" ? (v.id || v.entityId || v.contactid || v.activityid) : "";
  const clean = String(id || "").replace(/[{}]/g, "").toLowerCase();
  return /^[0-9a-f-]{36}$/.test(clean) ? clean : null;
}

/**
 * Missed calls the backend handed this panel to log — each once, for the
 * whole team: with sign-in, with a token renewal, or as the answer to how a
 * call that rang here ended.
 */
function logMissedCalls(items) {
  for (const m of Array.isArray(items) ? items : []) {
    if (!m || !m.id || loggedMissed.has(m.id)) continue;
    loggedMissed.add(m.id);
    if (!m.from) continue;
    logCall({
      direction: "inbound", number: m.from, outcome: "missed", reason: m.reason, declinedBy: m.declinedBy,
      voicemailSeconds: m.voicemailSeconds, durationSec: 0, startedAt: m.at, callUuid: m.callUuid,
    });
  }
}

/** Dynamics' own words for a refusal, or "". CIF rejects with a string, an Error, or a JSON string. */
function crmSays(err) {
  let v = err instanceof Map ? Object.fromEntries(err) : err;
  if (v && typeof v === "object" && typeof v.message === "string" && v.message) v = v.message;
  if (typeof v === "string") { try { const j = JSON.parse(v); v = j; } catch { /* plain text */ } }
  if (v && typeof v === "object") {
    v = v.message || (v.error && v.error.message) || v.errorMessage || v.errorMsg || describeObject(v);
  }
  return String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, 160);
}

/**
 * An object with nothing readable in it, spelled out by its own properties
 * (an Error's message is not enumerable, a Map has no properties at all), so
 * the log says more than "{}".
 */
function describeObject(o) {
  const names = Object.getOwnPropertyNames(o).filter(k => k !== "stack").slice(0, 8);
  if (!names.length) return Object.prototype.toString.call(o);
  return names.map(k => {
    let x;
    try { x = o[k]; } catch { x = "?"; }
    if (x instanceof Map) x = Object.fromEntries(x);
    let s;
    try { s = typeof x === "string" ? x : JSON.stringify(x); } catch { s = String(x); }
    return `${k}=${s}`;
  }).join(" ");
}

/** Problems already shown: one line in the panel, replaced by the newest. */
function noteCrmError(what, err) {
  const said = crmSays(err);
  console.warn(`[Vobiz] could not ${what} in Dynamics:`, said);
  const el = document.getElementById("crm-warning");
  if (el) {
    el.textContent = `Could not ${what} in Dynamics${said ? `: ${said}` : ""}. Calls still connect; check that your Dynamics role can create Phone Call activities.`;
    el.hidden = false;
  }
}

/** Bring the agent to the record the caller matched. */
function openContact(contact) {
  if (!contact || !contact.id || !cif) return;
  cif.openForm(JSON.stringify({ entityName: contact.type, entityId: contact.id }))
    .catch(err => console.debug("[Vobiz] Dynamics declined to open the record:", crmSays(err)));
}

/* ------------------------------------------------------------------ *
 * Copilot Service workspace (CIF 2.0)
 *
 * The multisession app announces a call with its own toast (notifyEvent on a
 * notification template) and works in sessions: tabs, one per customer, built
 * from a session template whose anchor tab shows the caller's record. The
 * templates ship with the Vobiz solution, under these unique names; an admin
 * who renames them breaks nothing but the pop, which falls back to a plain
 * record pop, and the toast, which falls back to the panel's banner.
 *
 * The panel's own banner stays up as well: the agent may answer from either,
 * and each dismisses the other. Nothing here applies in Sales Hub or Customer
 * Service Hub, which have no sessions.
 * ------------------------------------------------------------------ */

const V2_TEMPLATES = {
  notification: "vobiz_incoming_call",
  session: "vobiz_call_session",
  sessionUnknown: "vobiz_call_session_unknown",
  home: "vobiz_phone_session",
};
/** The idle session's id while it is open, so its closing can be told from a call session's. */
let homeSessionId = null;
/** How long the toast waits for the caller lookup, so it can show a name rather than a bare number. */
const TOAST_LOOKUP_WAIT_MS = 1500;

/** What the templates' slugs are filled with: {callerName}, {number}, {entityName}, {entityId}, {recordTitle}. */
function templateParameters(call) {
  const contact = call.contact || {};
  return {
    callerName: contact.name || call.number || "Unknown caller",
    number: call.number || "withheld",
    entityName: contact.type || "",
    entityId: contact.id || "",
    recordTitle: contact.name || call.number || "Caller",
  };
}

/** The answer to notifyEvent, as the docs show it ({"value": {...}}) or as the sample reads it (flat). */
function toastAction(result) {
  let v = result;
  if (typeof v === "string") { try { v = JSON.parse(v); } catch { v = {}; } }
  if (v && v.value && typeof v.value === "object") v = v.value;
  return String((v && v.actionName) || "");
}

/**
 * Dynamics' incoming-call toast. Raised once the caller lookup has had a
 * moment, so it can carry the name. Accept answers the call; Decline declines
 * it; a timeout leaves it ringing in the panel until the ring time runs out. A
 * toast still showing when the call ends is cancelled.
 */
function raiseIncomingToast(call) {
  if (!cifV2 || call.toast) return;
  const cancellationToken = `vobiz-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  call.toast = { cancellationToken, shown: false, done: false };
  const lookup = call.number ? Promise.resolve(call.contact || findContact(call.number)).catch(() => null) : Promise.resolve(null);
  Promise.race([lookup, pause(TOAST_LOOKUP_WAIT_MS)]).then(contact => {
    if (contact && !call.contact) call.contact = contact;
    if (call.toast.done || !incomingPending || activeCall !== call) return;
    call.toast.shown = true;
    const input = { templateName: V2_TEMPLATES.notification, templateParameters: templateParameters(call), cancellationToken };
    return cif.notifyEvent(input).then(result => {
      if (call.toast.done || activeCall !== call) return;
      const action = toastAction(result);
      console.info(`[Vobiz] Dynamics toast: ${action || "no action"}`);
      if (action === "Accept" && incomingPending) acceptCall();
      else if (action === "Reject" && incomingPending) declineCall();
      // Timeout, or a queue refusal: the panel's banner is still ringing.
    });
  }).catch(err => {
    // Taken down by this panel itself (answered from its banner, declined or
    // withdrawn): Dynamics then rejects the pending toast with "Notification
    // cancelled on request", which is no error.
    if (call.toast.done) return;
    console.warn("[Vobiz] Dynamics could not show the incoming-call toast:", crmSays(err));
    report("toast-error", crmSays(err));
  });
}

/** Take the toast down: the call was answered, declined or withdrawn. */
function dismissToast(call) {
  const toast = call && call.toast;
  if (!toast || toast.done) return;
  toast.done = true;
  if (!toast.shown || typeof cif.cancelEvent !== "function") return;
  try {
    const r = cif.cancelEvent(toast.cancellationToken);
    if (r && typeof r.catch === "function") r.catch(() => { /* already gone */ });
  } catch { /* already gone */ }
}

/**
 * How often Dynamics told the panel about page navigations and session
 * switches. Counted for the call-time report only: the retest of 2026-12-02
 * showed that going from a record the agent opened by hand to Home raises
 * neither event, so a record remembered from them goes stale. The decision
 * below asks Dynamics what is on screen at the moment of the call instead.
 */
let navCount = 0;
let switchCount = 0;

function onPageNavigate() {
  navCount++;
  return Promise.resolve(true);
}

function onSessionSwitched() {
  switchCount++;
  return Promise.resolve(true);
}

/** What the panel last learned about the focused session, short, for the report. */
let screenNote = "unasked";

/**
 * The sessions this panel created, by session id, each with the record it
 * was anchored on ({type, id}; empty for the home or search session). Kept
 * because Dynamics answers session questions only for the provider's own
 * sessions, and tells the panel when one of them closes.
 */
const ourSessions = new Map();

/**
 * The record anchoring the focused session when this panel created that
 * session, else null. In Copilot Service workspace getEnvironment carries
 * no page fields and the session events skip sessions the agent opened by
 * hand (tested 2026-12-02), so this is the one thing the panel can know for
 * sure about what the agent is looking at.
 */
async function focusedOwnRecord() {
  let id = "";
  try {
    id = String((await cif.getFocusedSession()) || "").replace(/"/g, "");
  } catch (err) {
    screenNote = `focus-error ${crmSays(err)}`;
    return null;
  }
  if (!id || id === "null") { screenNote = "focus: not one of ours"; return null; }
  const own = ourSessions.get(id);
  screenNote = own ? `focus: own session ${own.type || "no record"}` : `focus: unknown session ${id.slice(0, 12)}`;
  return own || null;
}

/** A record id as the panel compares it: lower case, no braces; "" when it is not a GUID. */
function recordId(value) {
  const id = String(value || "").replace(/[{}]/g, "").toLowerCase();
  return /^[0-9a-f-]{36}$/.test(id) ? id : "";
}

/** True when the record on screen is the caller's: the same id, and the same type when both are known. */
function isCallers(shown, contact) {
  if (!shown || !contact || !shown.id || shown.id !== recordId(contact.id)) return false;
  const type = String(contact.type || "").toLowerCase();
  return !shown.type || !type || shown.type === type;
}

/**
 * Where the agent lands when a call connects. Multisession: Dynamics shows a
 * provider's panel on Home and in the sessions that provider created, and
 * hides it (mode 2, enforced within a second of any attempt to dock) while a
 * session the agent opened by hand has focus (tested 2026-12-02). So a call
 * keeps the current tab only when the focused session is this panel's own
 * and anchored on the caller's record (a call back from someone just talked
 * to; getFocusedSession answers only for the provider's sessions). Every
 * other call, click-to-call from a hand-opened record included, opens a
 * session built from the Vobiz template, anchored on the caller's record (or
 * on search when no record matched): the one place the agent can see the
 * call controls. A record opened by hand therefore gets a second tab. When
 * no session can be created (ten is the limit), the record itself.
 */
function popForCall(call) {
  if (!cifV2) { if (call.contact) openContact(call.contact); return; }
  const seen = `navs=${navCount} switches=${switchCount}`;
  focusedOwnRecord().then(shown => {
    if (isCallers(shown, call.contact)) {
      console.info(`[Vobiz] the caller's ${call.contact.type} is the focused session; no new session`);
      report("call-pop", `kept the open ${call.contact.type} session; ${seen}`);
      return undefined;
    }
    // The caller's own session is open but not in front (a repeat caller): mark
    // it rather than open a second one (tester's choice, 2026-12-03). Dynamics
    // has no call that switches the agent there; its indicator asks them to.
    const existing = ownSessionFor(call.contact);
    if (!existing) return openSessionFor(call, seen);
    return markSession(existing).then(marked => {
      if (marked) {
        call.sessionId = existing;
        console.info(`[Vobiz] marked the caller's open session ${existing}; no new session`);
        report("call-pop", `marked the caller's open ${call.contact.type} session; ${screenNote}; ${seen}`);
        return undefined;
      }
      ourSessions.delete(existing);
      return openSessionFor(call, seen);
    });
  }).catch(err => {
    console.warn("[Vobiz] could not open a session for the call, opening the record instead:", crmSays(err));
    report("call-session-error", crmSays(err));
    if (call.contact) openContact(call.contact);
  });
}

/** A session built from the Vobiz template, anchored on the caller's record (or on search when none matched). */
function openSessionFor(call, seen) {
  const templateName = call.contact ? V2_TEMPLATES.session : V2_TEMPLATES.sessionUnknown;
  const input = { templateName, templateParameters: templateParameters(call) };
  return cif.canCreateSession().then(ok => {
    if (ok !== true && ok !== "true") throw new Error("no more sessions can be opened");
    return cif.createSession(input);
  }).then(sessionId => {
    call.sessionId = String(sessionId || "").replace(/"/g, "");
    const anchor = call.contact ? { type: String(call.contact.type || "").toLowerCase(), id: recordId(call.contact.id) } : { type: "", id: "" };
    if (call.sessionId) ourSessions.set(call.sessionId, anchor);
    console.info(`[Vobiz] opened session ${call.sessionId} for the call`);
    report("call-pop", `opened ${templateName}; ${screenNote}; ${seen}`);
  });
}

/** The newest of this panel's open sessions anchored on the contact's record, else null. */
function ownSessionFor(contact) {
  if (!contact || !recordId(contact.id)) return null;
  let found = null;
  for (const [id, anchor] of ourSessions) if (id !== homeSessionId && isCallers(anchor, contact)) found = id;
  return found;
}

/**
 * Dynamics' notification indicator on one of this panel's sessions. CIF 2.0's
 * requestFocusSession "shows a notification indicator on the session … if the
 * session belongs to the channel provider"; it does not switch sessions.
 * False when Dynamics refuses, say for a session closed meanwhile.
 */
function markSession(sessionId) {
  if (typeof cif.requestFocusSession !== "function") return Promise.resolve(false);
  let r;
  try { r = cif.requestFocusSession(sessionId); } catch (err) { r = Promise.reject(err); }
  return Promise.resolve(r).then(() => true).catch(err => {
    console.warn(`[Vobiz] Dynamics would not mark session ${sessionId}:`, crmSays(err));
    report("mark-error", crmSays(err));
    return false;
  });
}

/**
 * After a reload Dynamics restores the sessions, but this panel's memory of
 * which were its own went with the page. CIF 2.0 lists the provider's sessions
 * still open (getAllSessions) and each one's context (getSession), which for
 * a session built from the Vobiz template should carry the parameters it was
 * created with, the anchor record among them. Best effort: what Dynamics
 * answers is logged, and a session whose record is not in its context is
 * remembered without one.
 */
async function restoreOwnSessions() {
  if (!cifV2 || typeof cif.getAllSessions !== "function") return;
  try {
    let ids = await cif.getAllSessions();
    const answer = shapeOf(ids);
    if (typeof ids === "string") { try { ids = JSON.parse(ids); } catch { ids = []; } }
    if (ids && !Array.isArray(ids) && Array.isArray(ids.value)) ids = ids.value;
    if (!Array.isArray(ids)) ids = [];
    let restored = 0;
    let keys = "";
    lastSessionShape = "";
    for (const raw of ids) {
      const id = String(raw || "").replace(/"/g, "");
      if (!id || ourSessions.has(id)) continue;
      const ctx = await sessionContext(id);
      if (!keys) keys = Object.keys(ctx).sort().join(",").slice(0, 200);
      ourSessions.set(id, { type: String(ctx.entityName || "").toLowerCase(), id: recordId(ctx.entityId) });
      restored++;
    }
    report("sessions", `restored ${restored} of ${ids.length} listed; answer ${answer}; context keys: ${keys || "none"}; session ${lastSessionShape || "not read"}`);
  } catch (err) {
    report("sessions-error", crmSays(err));
  }
}

/** What Dynamics answered, for the log: its type and its first characters (session ids and template names, no record data). */
function shapeOf(value) {
  let text = "";
  try { text = typeof value === "string" ? value : JSON.stringify(value); } catch { text = String(value); }
  const kind = Array.isArray(value) ? `array[${value.length}]` : typeof value;
  return `${kind} ${String(text == null ? "" : text).replace(/\s+/g, " ").slice(0, 160)}`.trim();
}

let lastSessionShape = "";

/** The context a session of ours was created with, as an object; {} when Dynamics gives none. */
async function sessionContext(id) {
  if (typeof cif.getSession !== "function") return {};
  let s = await cif.getSession(id);
  if (!lastSessionShape) lastSessionShape = shapeOf(s);
  if (typeof s === "string") { try { s = JSON.parse(s); } catch { return {}; } }
  if (s && s.value && typeof s.value === "object") s = s.value;
  let ctx = s && s.context;
  if (typeof ctx === "string") { try { ctx = JSON.parse(ctx); } catch { ctx = {}; } }
  if (ctx && ctx.templateParameters && typeof ctx.templateParameters === "object") ctx = { ...ctx, ...ctx.templateParameters };
  return ctx && typeof ctx === "object" ? ctx : {};
}

/**
 * Whether Dynamics is drawing this panel. getMode answers 0 (minimized), 1
 * (docked) or, despite its documentation, 2 (hidden): Dynamics sets 2 itself
 * while a session that is not this panel's has focus, and flips any dock
 * request back within a second, so mode 2 is left alone. The frame's own
 * size catches the other case, a frame of no size while Dynamics says
 * docked, and then the panel asks to be docked once more, unless the agent
 * just toggled it by hand (onmodechanged) or the panel started seconds ago
 * (the frame has no size for a moment at start-up). Every change goes to the
 * log with what the panel knows about the focused session.
 */
let lastWatch = "";
let lastModeEventAt = 0;
let redockPending = false;

function onModeChanged(data) {
  const p = VobizCifHost.parseEvent(data);
  const value = String(p && p.value != null ? p.value : "?");
  // Dynamics itself raises "docked" at start-up; only a change away from docked can be the agent's hand.
  if (value !== "1") lastModeEventAt = Date.now();
  report("mode-event", value);
  return Promise.resolve(true);
}

let lastSizeEvent = "";

function onSizeChanged(data) {
  const p = VobizCifHost.parseEvent(data);
  const value = String(p && p.value != null ? p.value : "?");
  if (value !== lastSizeEvent) {
    lastSizeEvent = value;
    report("size-event", value);
  }
  return Promise.resolve(true);
}

function frameDrawn() {
  return window.innerWidth > 0 && window.innerHeight > 0;
}

function frameSize() {
  return `${window.innerWidth}x${window.innerHeight}`;
}

let watchStartedAt = 0;

function startPanelWatch() {
  if (!cifV2) return;
  watchStartedAt = Date.now();
  window.addEventListener("resize", () => { watchPanel(); });
  setInterval(watchPanel, 2000);
  watchPanel();
}

async function currentMode() {
  try { return String(await cif.getMode()).replace(/"/g, ""); } catch { return "error"; }
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function watchPanel() {
  const drawn = frameDrawn();
  const mode = await currentMode();
  // Mode 2 = hidden by Dynamics on purpose (a session that is not this panel's has focus); left alone,
  // except in the first seconds after start (see considerHeal).
  const state = `drawn=${drawn} size=${frameSize()} mode=${mode} vis=${document.visibilityState}`;
  if (state !== lastWatch) {
    lastWatch = state;
    await focusedOwnRecord();
    report("watch", `${state} ${screenNote}`);
  }
  considerHeal(mode);
  if (drawn || mode !== "1" || redockPending || Date.now() - lastModeEventAt < 5000) return;
  if (Date.now() - watchStartedAt < 5000) return;
  redockPending = true;
  setTimeout(async () => {
    let result;
    try { result = crmSays(await cif.setMode(1)) || "ok"; } catch (err) { result = `error ${crmSays(err)}`; }
    setTimeout(() => {
      report("redock", `${result}; drawn=${frameDrawn()} size=${frameSize()}`);
      redockPending = false;
    }, 1500);
  }, 1500);
}

/**
 * Dynamics' restore quirk (seen on video, 2026-12-02): on a reload with a
 * session the agent opened by hand restored, the panel is docked, visible
 * for about a second, hidden (mode 2) when the restore finishes, and not
 * shown again when the agent clicks Home. A hide in the first seconds after
 * start is taken for that quirk (a later hide is Dynamics' rule for a
 * hand-opened session in front, which clears itself on Home): dock again a
 * few times, and when Dynamics keeps the panel hidden, open the phone
 * session, where a provider's panel is always shown.
 */
let healState = "idle";
let healTries = 0;
const HEAL_WINDOW_MS = 15000;
const HEAL_DELAYS_MS = [3000, 7000, 15000];

function considerHeal(mode) {
  if (healState !== "idle" || mode !== "2") return;
  if (Date.now() - watchStartedAt > HEAL_WINDOW_MS) return;
  healState = "pending";
  healTries = 0;
  setTimeout(healPanel, HEAL_DELAYS_MS[0]);
}

async function healPanel() {
  const before = await currentMode();
  if (before !== "2") {
    healState = "done";
    report("heal", `not needed: mode ${before}`);
    return;
  }
  healTries++;
  let result;
  try { result = crmSays(await cif.setMode(1)) || "ok"; } catch (err) { result = `error ${crmSays(err)}`; }
  await wait(2000);
  const after = await currentMode();
  await focusedOwnRecord();
  report("heal", `try ${healTries}: setMode(1) -> ${result}; mode after 2 s = ${after}; ${screenNote}`);
  if (after === "1") { healState = "done"; return; }
  if (healTries < HEAL_DELAYS_MS.length) {
    setTimeout(healPanel, HEAL_DELAYS_MS[healTries]);
    return;
  }
  healState = "done";
  report("heal", "Dynamics keeps the panel hidden; opening the phone session");
  await openHomeSession();
}

/**
 * The multisession app keeps a provider's panel hidden until the provider asks
 * for it. Microsoft's guidance for an org with one channel provider: dock the
 * panel (setMode 1) at the end of initialization, and again when the last
 * session closes. An org with several providers cannot show a panel on its
 * Home tab at all, so a session has to be opened (Microsoft's own sample opens
 * one at start-up): the panel does that only when docking did not leave it
 * visible. Each step is reported, so an install where the panel stays hidden
 * can be read on the server.
 */
async function showPanelV2() {
  if (!cifV2) return;
  let docked = false;
  try {
    const result = await cif.setMode(1);
    docked = true;
    report("dock", crmSays(result) || "ok");
  } catch (err) {
    report("dock-error", crmSays(err));
  }
  let mode = "unknown";
  try {
    mode = String(await cif.getMode()).replace(/"/g, "");
  } catch (err) {
    report("mode-error", crmSays(err));
  }
  report("mode", mode);
  // 1 = docked, 0 = minimized (still on screen, one click from open).
  if (docked && (mode === "1" || mode === "0")) return;
  await openHomeSession();
}

/**
 * The idle "Vobiz phone" session: a tab anchored on the contact list, where the
 * agent signs in and dials from, for an install whose Home tab will not show
 * the panel. A closed idle session is not reopened uninvited: the next call
 * opens its own session, and the panel is back.
 */
function openHomeSession() {
  if (!cifV2 || homeSessionId) return Promise.resolve(null);
  const input = { templateName: V2_TEMPLATES.home, templateParameters: {} };
  return cif.canCreateSession().then(ok => {
    if (ok !== true && ok !== "true") throw new Error("no more sessions can be opened");
    return cif.createSession(input);
  }).then(sessionId => {
    homeSessionId = String(sessionId || "").replace(/"/g, "") || null;
    if (homeSessionId) ourSessions.set(homeSessionId, { type: "", id: "" });
    console.info(`[Vobiz] opened the phone session ${homeSessionId}`);
    report("home-session", `opened ${homeSessionId}`);
    return homeSessionId;
  }).catch(err => {
    console.warn(`[Vobiz] could not open the phone session (is the session template "${V2_TEMPLATES.home}" there?):`, crmSays(err));
    report("home-session-error", crmSays(err));
    return null;
  });
}

/**
 * A session of ours closed: forget the idle session's id so it can be opened
 * again later, and dock the panel so it stays on screen without a session.
 */
function onSessionClosed(data) {
  const p = VobizCifHost.parseEvent(data);
  const id = String((p && p.sessionId) || "").replace(/"/g, "");
  if (id && id === homeSessionId) homeSessionId = null;
  if (id) ourSessions.delete(id);
  try {
    const r = cif.setMode(1);
    if (r && typeof r.catch === "function") r.catch(() => { /* another session has focus */ });
  } catch { /* not available */ }
  return Promise.resolve(true);
}

/**
 * Click-to-call: CIF fires onclicktoact when an agent clicks a phone number on
 * a record, with the number, the field, and — as seen live on CIF 1.0 — the
 * record's type, id and title, so the call is logged on that record without a
 * lookup. The panel is brought forward, and the number is shown and editable,
 * so a refused call can be retried or corrected.
 */
function onClickToAct(data) {
  const p = VobizCifHost.parseEvent(data);
  showPanel();
  const number = normalizeNumber(p.value);
  if (!number) {
    setCallLine(`Dynamics gave a number this panel cannot dial: ${String(p.value || "").slice(0, 40)}`, { hideAfterMs: 6000 });
    return Promise.resolve(false);
  }
  const input = document.getElementById("dialnumber");
  if (input) input.value = number;
  const kind = RECORD_TYPES.find(k => k.type === String(p.entityLogicalName || "").toLowerCase());
  const id = String(p.entityId || "").replace(/[{}]/g, "").toLowerCase();
  const fromRecord = kind && /^[0-9a-f-]{36}$/.test(id)
    ? { id, type: kind.type, set: kind.set, name: String(p.recordTitle || "").slice(0, 100) }
    : null;
  placeCall(number, fromRecord);
  return Promise.resolve(true);
}

/** Open the panel: CIF 1.0's docked mode. Best effort; the host may decline. */
function showPanel() {
  if (cifV2 || !cif || typeof cif.setMode !== "function") return;
  try {
    const r = cif.setMode(1);
    if (r && typeof r.catch === "function") r.catch(() => { /* already open, or not allowed */ });
  } catch { /* not a CIF that has it */ }
}

// Last, so every declaration above exists before init() can reach it.
init();
