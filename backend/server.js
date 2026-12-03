#!/usr/bin/env node
/**
 * Vobiz Calling for Microsoft Dynamics 365 — the calling backend.
 *
 * The panel in panel/ runs inside Dynamics 365, framed by Microsoft's Channel
 * Integration Framework, and is served by this same process. It cannot hold a
 * Vobiz account's Auth Token, it cannot answer Vobiz's webhooks, and a browser
 * cannot drive the Vobiz REST API. This service does those three things, for
 * any Vobiz account:
 *
 *  - Sign-in. An agent signs in with their Vobiz account's Auth ID and Auth
 *    Token, which are checked with Vobiz and then held in this process's memory
 *    only, or with one SIP endpoint's username (SIP direct), which involves no
 *    account credentials at all. Every sign-in gets a random session token. The
 *    panel keeps it in memory and sends it as `Authorization: Bearer`, and it is
 *    the only thing that identifies anyone: an agent id on its own gets nothing.
 *  - One SIP line per sign-in. In account mode no endpoint and no SIP password
 *    are involved: every sign-in gets its own SIP identity and a short-lived
 *    access token (a JWT Vobiz mints for it), which the panel registers and
 *    calls with and renews before it expires. A token cannot be revoked, so it
 *    is short (JWT_TTL_SECONDS), and only identities of live sessions are
 *    routed. SIP direct registers with the endpoint's own password, as typed.
 *  - Calls. A call only goes out if the panel asked for it first (POST /calls),
 *    and Vobiz's webhook for it carries the reference that request returned, so
 *    nobody can spend an account's balance by posting to /answer. Outbound, the
 *    agent waits in a conference and the destination is dialled into it over the
 *    REST API, a shape measured to carry audio reliably. Inbound, one <Dial>
 *    rings every signed-in panel of the account straight over SIP, and the
 *    first to answer takes the call. The panel never polls: the INVITE is the
 *    call.
 *
 * Call logging is not done here: the panel writes each call to Dynamics as a
 * Phone Call activity through the Channel Integration Framework, under the
 * agent's own Dynamics identity, so no Dynamics credential ever exists on this
 * side.
 *
 * Derived from Vobiz Calling for Freshsales' backend (vobiz-ai, MIT), with the
 * Freshworks-specific parts replaced. Zero dependencies: Node 20.12 or later.
 * Configuration is by environment variable, or backend/.env — see .env.example.
 *
 * One process, sessions and calls in memory: a restart signs every agent out.
 */
"use strict";

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const VERSION = "0.2.11";

/* ------------------------------------------------------------------ *
 * Configuration
 * ------------------------------------------------------------------ */

function list(value) {
  return String(value || "").split(",").map(s => s.trim()).filter(Boolean);
}

function bounded(value, fallback, min, max) {
  const n = Number(value);
  return Number.isFinite(n) && value !== "" && value !== undefined ? Math.min(Math.max(n, min), max) : fallback;
}

function config(env = process.env) {
  const mode = String(env.VOBIZ_WEBHOOK_SIGNATURE || "auto").toLowerCase();
  // How long an access token lasts, from its nbf. A token cannot be revoked
  // — signing out cannot take back one already handed out, it lapses at its
  // exp — so it is short, and the panel renews it a minute before then.
  // Vobiz accepts 180 s to 24 h. Whole seconds: exp is a Unix time.
  const jwtTtlSeconds = Math.floor(bounded(env.JWT_TTL_SECONDS, 900, 180, 86400));
  return {
    port: bounded(env.PORT, 8080, 1, 65535),
    // Loopback by default: put a reverse proxy or tunnel in front. A container
    // that must listen on every interface sets BIND_HOST=0.0.0.0.
    host: env.BIND_HOST || env.HOST || "127.0.0.1",
    // Who may frame the panel: Dynamics 365 online pages live under *.dynamics.com.
    frameAncestors: String(env.FRAME_ANCESTORS || "'self' https://*.dynamics.com").trim(),
    // The public HTTPS address Vobiz reaches this service at. Every webhook URL
    // handed to Vobiz is built from it, and webhook signatures are checked
    // against it, so it must be exactly what Vobiz is given.
    publicBaseUrl: String(env.PUBLIC_BASE_URL || "").trim().replace(/\/+$/, ""),
    apiBase: String(env.VOBIZ_API_BASE || "https://api.vobiz.ai").replace(/\/+$/, ""),
    // The SIP domain the panel registers under. The panel derives the same one
    // from its registrar URL setting.
    sipDomain: String(env.SIP_DOMAIN || "registrar.vobiz.ai").trim(),
    // Which account owns which inbound number, and each agent's chosen caller
    // ID. Never a token or a password. Git-ignored.
    dataDir: env.DATA_DIR || path.join(__dirname, "data"),
    // Origins, beyond this backend's own (the panel is served from it), that
    // may call the panel routes: exact origins, or https://*.example.com. A
    // panel served from somewhere else during development is listed here.
    allowedOrigins: list(env.ALLOWED_ORIGINS),
    // auto | require | off. See webhookAllowed().
    webhookSignature: ["auto", "require", "off"].includes(mode) ? mode : "auto",
    // Destinations agents may dial, as E.164 prefixes ("+91,+1"). Empty allows
    // every destination; set it to keep a stolen session from calling premium
    // or international numbers on the account's balance.
    dialAllowPrefixes: list(env.DIAL_ALLOW_PREFIXES).map(p => `+${p.replace(/\D/g, "")}`).filter(p => p.length > 1),
    inboundRingSeconds: bounded(env.INBOUND_RING_SECONDS, 40, 10, 120),
    outboundRingSeconds: bounded(env.OUTBOUND_RING_SECONDS, 45, 10, 120),
    // Never shorter than an access token's life plus five minutes. Nothing
    // polls, so an agent waiting for calls is kept signed in by the panel's
    // token renewals alone, which come a minute before each token expires; an
    // idle limit below that would quietly stop their panel ringing.
    sessionIdleMs: Math.max(bounded(env.SESSION_IDLE_MINUTES, 120, 5, 24 * 60) * 60_000, (jwtTtlSeconds + 300) * 1000),
    sessionMaxMs: bounded(env.SESSION_MAX_HOURS, 16, 1, 72) * 3600 * 1000,
    // How long after a caller hangs up a missed call is handed to a panel, so
    // a voicemail that is still being saved can be included.
    missedSettleMs: bounded(env.MISSED_SETTLE_MS, 2000, 0, 60000),
    voicemailWaitMs: bounded(env.VOICEMAIL_WAIT_MS, 20000, 0, 120000),
    // Once a missed call has settled, the panel picked to log it has this long
    // to collect it before it goes to the account's queue instead.
    missedClaimMs: 30_000,
    vobizTimeoutMs: bounded(env.VOBIZ_TIMEOUT_MS, 8000, 1000, 30000),
    jwtTtlSeconds,
    // Behind a proxy, the client address is the first X-Forwarded-For entry.
    trustProxy: /^(1|true|yes)$/i.test(String(env.TRUST_PROXY || "")),
    // Phone numbers in the log are masked unless this is set.
    logFullNumbers: /^(1|true|yes)$/i.test(String(env.LOG_FULL_NUMBERS || "")),
  };
}

/* ------------------------------------------------------------------ *
 * Limits and formats
 * ------------------------------------------------------------------ */

/** A call reference the panel was handed is good for this long. */
const INTENT_MS = 60_000;
/** Answers given to an agent leg, kept so a repeated fetch gets the same one. */
const ANSWER_KEEP_MS = 5 * 60_000;
/** Calls stay readable from /call-state and /inbound-call this long after they end. */
const CALL_KEEP_MS = 2 * 3600_000;
/** A missed call nobody signed in to pick up is dropped after a day. */
const MISSED_KEEP_MS = 24 * 3600_000;
const MISSED_MAX_PER_ACCOUNT = 200;
/** At most this many queued missed calls ride on one sign-in or renewal, so a backlog is logged a few at a time. */
const MISSED_PER_RESPONSE = 10;
/** A missed call whose caller's hangup never arrived is settled for logging this long after it started. */
const MISSED_SETTLE_MAX_MS = 15 * 60_000;
/**
 * ?wait=N holds an answer until there is news, N seconds at most: well under
 * the timeouts of the proxies in front of this service. Checked every
 * HOLD_STEP_MS; the state is in memory, so that costs nothing. A session holds
 * at most HOLDS_PER_SESSION at once; beyond that it is answered at once.
 */
const MAX_WAIT_S = 12;
const HOLD_STEP_MS = 250;
const HOLDS_PER_SESSION = 4;
/**
 * Vobiz stops a recording after 60 seconds unless told otherwise: the REST
 * API's time_limit and <Record>'s maxLength both default to 60, and that
 * default ends a whole-call recordSession too, though Vobiz's docs say it lasts
 * until hangup. A call may last its whole timeLimit, so every recording asks
 * for that.
 */
const RECORD_TIME_LIMIT_S = 14400;
/** Who a missed call was handed to, when it was nobody's panel but the account's queue. */
const QUEUE = "queue";
/** A signature nonce is remembered this long, to refuse a tampered replay. */
const NONCE_KEEP_MS = 15 * 60_000;
/** A signed-out session token is remembered this long, so the panel can say why. */
const REVOKED_KEEP_MS = 3600_000;
/** A room outlives its timeLimit by no more than this; one still held after is forgotten. */
const ROOM_MAX_AGE_MS = (14400 + 300) * 1000;

const LOGIN_WINDOW_MS = 5 * 60_000;
const LOGIN_MAX_PER_IP = 20;
const LOGIN_MAX_FAILURES_PER_ACCOUNT = 8;
const CALLS_PER_MINUTE = 20;

/**
 * An access token's nbf is set this far in the past: Vobiz's registrar clock
 * was seen a second behind, and refused a token whose nbf was "now" with
 * 10005 (not valid yet).
 */
const JWT_NBF_SKEW_S = 60;
/** POST /sip-token hands back the cached token while it has more than this left. */
const JWT_REUSE_MIN_LEFT_S = 120;
/** At most one forced renewal ({ renew: true }) per session in this long. */
const JWT_FORCED_RENEW_MS = 10_000;

// The panel sends "d365-<org unique name>-<start of the Dynamics user id>".
const AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const AUTH_ID_RE = /^[A-Za-z0-9_]{4,64}$/;
// What SIP direct accepts as an endpoint's username. An account sign-in's SIP
// identity, "<sub>_<Auth ID>", has a "_" and "-"s, and is never checked
// against this.
const SIP_USER_RE = /^[A-Za-z0-9]{3,64}$/;
const CALL_REF_RE = /^[a-f0-9]{32}$/;
const TOKEN_RE = /^[a-f0-9]{64}$/;
// A JWT in compact form: three non-empty base64 or base64url parts. Nothing
// else is handed to the panel, which puts it in a SIP header: no whitespace,
// no line break, no ":" or ";".
const JWT_RE = /^[A-Za-z0-9_\-+/=]+\.[A-Za-z0-9_\-+/=]+\.[A-Za-z0-9_\-+/=]+$/;

/* ------------------------------------------------------------------ *
 * State — in memory, one process
 *
 * Any Vobiz account can sign in, and several at once. Everything about an
 * account-mode agent is keyed by ACCOUNT and agent together
 * ("<authId>:<agentId>"), never by the agent id alone.
 * ------------------------------------------------------------------ */

function freshState() {
  return {
    /** authId -> { authId, authToken, numbers, numberApps }. The only place a token lives. */
    accounts: new Map(),
    /** sha256(session token) -> session. The token itself is never stored. */
    sessions: new Map(),
    /** agent key -> hash of that agent's current session */
    sessionByAgent: new Map(),
    /** hash of an ended session -> { reason, at }, so a 401 can say why */
    revoked: new Map(),
    /** SIP identity "<sub>_<authId>" of a live account session -> agent key */
    sipUsers: new Map(),
    /** agent key -> the caller ID that agent last picked */
    lastCallerId: new Map(),
    /** inbound call reference -> call record; and caller CallUUID -> the same record */
    calls: new Map(),
    callsByUuid: new Map(),
    /** outbound call reference -> what the panel asked for */
    intents: new Map(),
    /** agent-leg CallUUID -> { xml, at }: Vobiz can fetch an answer URL twice */
    answered: new Map(),
    /** outbound room -> { authId, key, agentLeg, legs, answered, closed, timer, call } */
    outboundRooms: new Map(),
    /** call reference -> outbound call record, for /call-state */
    outbound: new Map(),
    /** SIP-direct agent-leg CallUUID -> outbound call record */
    directLegs: new Map(),
    /** authId -> missed inbound calls waiting for one of the account's panels to log them */
    missed: new Map(),
    /** "<header>:<nonce>" -> { fingerprint, at } */
    nonces: new Map(),
    /** "<authId>:<path>" Vobiz has signed before: from then on, unsigned is refused */
    signedSeen: new Set(),
    stats: { valid: 0, absent: 0, invalid: 0, replayed: 0, unverifiable: 0, refused: 0 },
    /** ip -> [ms] and authId -> [ms of failures] */
    loginAttempts: new Map(),
    loginFailures: new Map(),
    /** session hash -> [ms of /calls requests] */
    callAttempts: new Map(),
    refusedOrigins: new Set(),
    stores: new Map(),
    sweeper: null,
  };
}
let state = freshState();

const agentKey = (authId, agentId) => `${authId}:${agentId}`;

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

let logSink = (...a) => console.log("[backend]", ...a);
let warnSink = (...a) => console.warn("[backend]", ...a);
const log = (...a) => logSink(...a);
const warn = (...a) => warnSink(...a);

const sha256 = v => crypto.createHash("sha256").update(String(v)).digest("hex");
const digitsOnly = v => String(v || "").replace(/\D/g, "");

/** A strict E.164 number, or "": "+", a non-zero first digit, 8 to 15 digits in all. */
function cleanPhone(v) {
  const s = String(v || "").trim().replace(/[\s().-]/g, "");
  const e = s.startsWith("+") ? s : `+${s}`;
  return /^\+[1-9]\d{7,14}$/.test(e) ? e : "";
}

/**
 * A caller's number as an inbound webhook gives it. Vobiz reports a caller in
 * the number's own country as national digits: 98765 43210, with no 91 and no
 * +. Only the panel knows the installation's default country, and its
 * normaliser adds it, so a national number (ten digits, or a 0 and ten) is
 * passed on as it came. cleanPhone() would put a bare + in front and make it a
 * different, wrong number, which matches no contact. A number that already
 * carries its country code is put in E.164 form, as before.
 */
function callerNumber(v) {
  const s = String(v || "").trim().replace(/[\s().-]/g, "");
  return /^0?\d{10}$/.test(s) ? s : cleanPhone(s);
}

/** "+9198****3210" — enough to recognise a number in a log, not enough to dial it. */
function maskFor(cfg) {
  return v => {
    const s = String(v || "");
    if (cfg.logFullNumbers) return s;
    const d = digitsOnly(s);
    if (d.length < 8) return s ? "(withheld)" : "?";
    return `+${d.slice(0, 4)}${"*".repeat(Math.max(d.length - 8, 2))}${d.slice(-4)}`;
  };
}

function escapeXml(value) {
  return String(value).replace(/[<>&'"]/g, c => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" }[c]));
}

/** Case-insensitive read of a webhook field. Vobiz promises no casing for X-VH-* headers. */
function field(body, name) {
  const wanted = name.toLowerCase();
  const key = Object.keys(body || {}).find(k => k.toLowerCase() === wanted);
  return key === undefined ? "" : String(body[key]);
}

/** An X-VH-* SIP header as the answer webhook delivers it: top-level, sometimes prefixed SIPHeader_. */
const vhField = (body, name) => field(body, name) || field(body, `SIPHeader_${name}`);
/** The end-of-call notification, which Vobiz posts to the answer URL as well. */
const isHangup = body => field(body, "Event") === "Hangup" || field(body, "CallStatus").toLowerCase() === "completed";
/**
 * The SIP user in a From: "play123456789" in "sip:play123456789@registrar.vobiz.ai"
 * (SIP direct), "d365-0123456789ab-k3x9q2_MA_XXXXXXXX" for an account
 * sign-in's identity. Everything before the "@", "_" and "-" included.
 */
const sipUserOf = from => String(from || "").replace(/^sips?:/i, "").split("@")[0];
const roomFor = (prefix, uuid) => `${prefix}${String(uuid || crypto.randomUUID()).replace(/[^A-Za-z0-9]/g, "")}`;

/** A name to show: printable, trimmed, at most 64 characters. */
function cleanName(raw, fallback) {
  const s = String(raw || "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, 64);
  return s || fallback;
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", c => {
      size += c.length;
      if (size > limit) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Vobiz's webhook fields: a form body on POST, the query string on GET. */
function webhookFields(req, url, raw) {
  if (req.method === "GET") return Object.fromEntries(url.searchParams);
  const type = String(req.headers["content-type"] || "");
  if (type.includes("application/json")) {
    try { const v = JSON.parse(raw || "{}"); return v && typeof v === "object" ? v : {}; } catch { return {}; }
  }
  return Object.fromEntries(new URLSearchParams(raw || ""));
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function sendXml(res, xml) {
  // Vobiz treats text/html or text/plain as a parse error.
  res.writeHead(200, { "Content-Type": "text/xml; charset=utf-8" });
  res.end(xml.startsWith("<?xml") ? xml : `<?xml version="1.0" encoding="UTF-8"?>\n${xml}`);
}

const EMPTY = "<Response></Response>";
const HANGUP = "<Response><Hangup/></Response>";
const sayAndHangUp = text => `<Response><Speak>${escapeXml(text)}</Speak><Hangup/></Response>`;

/* ------------------------------------------------------------------ *
 * CORS
 *
 * The panel is served by this backend, so its requests come from this
 * backend's own origin (the origin of PUBLIC_BASE_URL), which is always
 * allowed. Browsers send an Origin header on every POST, same-origin or not,
 * so it is checked rather than ignored. Anything else must be listed in
 * ALLOWED_ORIGINS; a refused origin is logged once, with the line to add.
 *
 * CORS is not what protects the routes — the bearer token is — but no other
 * page gets to read a response either.
 * ------------------------------------------------------------------ */

/** The origin of a URL, or "" for anything that is not one. */
function originOf(url) {
  try { return new URL(url).origin; } catch { return ""; }
}

function originAllowed(origin, extra = [], own = "") {
  if (!origin || origin === "null") return false;
  if (own && origin.toLowerCase() === own.toLowerCase()) return true;
  return extra.some(rule => {
    if (!rule.includes("*")) return rule.toLowerCase() === origin.toLowerCase();
    const m = /^(https?):\/\/\*\.(.+)$/i.exec(rule);
    if (!m) return false;
    const escaped = m[2].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`^${m[1]}://[a-z0-9-]+(\\.[a-z0-9-]+)*\\.${escaped}$`, "i").test(origin);
  });
}

/* ------------------------------------------------------------------ *
 * Vobiz REST API
 *
 * Application ids are 17 digits — past Number.MAX_SAFE_INTEGER — so an id is
 * never allowed to become a JavaScript number. Responses are parsed with every
 * id field turned into a string first, and an id sent to Vobiz (an access
 * token's `app`, a number's application_id) goes as a JSON string.
 * ------------------------------------------------------------------ */

const ID_FIELDS = /("(?:app_id|application_id|application)"\s*:\s*)(-?\d+)(?=\s*[,}\]])/g;

function parseVobizJson(text) {
  return JSON.parse(String(text).replace(ID_FIELDS, '$1"$2"'));
}

async function vobiz(cfg, creds, method, suffix, body) {
  const url = `${cfg.apiBase}/api/v1/Account/${encodeURIComponent(creds.authId)}${suffix}`;
  const init = {
    method,
    headers: { "X-Auth-ID": creds.authId, "X-Auth-Token": creds.authToken, Accept: "application/json" },
    signal: AbortSignal.timeout(cfg.vobizTimeoutMs),
  };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  try {
    const res = await fetch(url, init);
    const text = await res.text().catch(() => "");
    let json = null;
    try { json = text ? parseVobizJson(text) : null; } catch { json = { raw: text.slice(0, 200) }; }
    return { ok: res.ok, status: res.status, json, text };
  } catch (err) {
    return { ok: false, status: 0, json: { error: err.message }, text: "" };
  }
}

const isId = v => /^\d+$/.test(String(v || ""));

async function listAll(cfg, creds, suffix) {
  const out = [];
  for (let page = 0; page < 20; page++) {
    const r = await vobiz(cfg, creds, "GET", `${suffix}?limit=100&offset=${page * 100}`);
    if (!r.ok) throw new Error(`listing ${suffix} returned ${r.status}`);
    const objects = (r.json && r.json.objects) || [];
    out.push(...objects);
    if (objects.length < 100) break;
  }
  return out;
}

/**
 * This integration's application in the account, found by its answer URL and
 * created when absent. An application with any other answer URL is someone
 * else's and is never touched. `apps` is the account's application list when
 * the caller has it already.
 */
async function ensureApplication(cfg, creds, appName, answerUrl, apps) {
  const existing = (apps || await listAll(cfg, creds, "/Application/")).find(a => a.answer_url === answerUrl);
  if (existing && isId(existing.app_id)) return String(existing.app_id);
  const created = await vobiz(cfg, creds, "POST", "/Application/", {
    app_name: appName, answer_url: answerUrl, answer_method: "POST", hangup_url: answerUrl, hangup_method: "POST",
  });
  const appId = created.json && created.json.app_id;
  if (!created.ok || !isId(appId)) throw new Error(`Vobiz returned ${created.status} creating the ${appName} application`);
  log(`created application ${appName} (${appId}) in ${creds.authId}`);
  return String(appId);
}

/* ---- files on disk: inbound-number owners and agents' caller IDs ---- */

function dataStore(cfg, name) {
  const cached = state.stores.get(name);
  if (cached && cached.dir === cfg.dataDir) return cached;
  let map = {};
  try { map = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, `${name}.json`), "utf8")) || {}; } catch { /* first run */ }
  const store = { dir: cfg.dataDir, map };
  state.stores.set(name, store);
  return store;
}

function saveDataStore(cfg, name) {
  const store = dataStore(cfg, name);
  fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(cfg.dataDir, `${name}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store.map, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* not every filesystem has modes */ }
}

/* ---- access tokens: an account sign-in's SIP line ---- */

/**
 * The `sub` of one account sign-in: "d365-<agent>-<sign-in>", where
 * <agent> is the first 12 hex characters of sha256(Auth ID + "
" + agent id)
 * and <sign-in> is 6 random [a-z0-9] chosen when the session is created; every
 * renewal in the session keeps it. Its SIP identity is "<sub>_<Auth ID>",
 * registered as sip:<sub>_<Auth ID>@registrar.vobiz.ai: no endpoint exists for
 * it, and none is needed.
 *
 * Why one identity per sign-in rather than one per agent: an access token
 * cannot be revoked. It registers and places calls until its exp, whatever
 * happens to the session it was minted for. So each sign-in gets an identity
 * of its own, and the backend routes calls only to and from identities of
 * live sessions — /answer carries out a call only with a call reference issued
 * to the live session that identity belongs to. A tab left open after a
 * sign-out or a sign-in elsewhere, or a token that leaked, can then neither
 * take this agent's calls nor place a call the backend accepts. It also stops
 * two tabs of one agent evicting each other's registration, as two
 * registrations of one SIP user would.
 */
function sessionSub(authId, agentId) {
  const agent = sha256(`${authId}
${agentId}`).slice(0, 12);
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const signIn = Array.from({ length: 6 }, () => alphabet[crypto.randomInt(alphabet.length)]).join("");
  return `d365-${agent}-${signIn}`;
}

/**
 * An access token (JWT) for one sign-in's SIP identity, minted by Vobiz with
 * the account's own credentials: POST /Account/{auth_id}/JWT/Token/, with the
 * claims as the body. Two traps, both met on Vobiz's registrar:
 *
 *  - `app` is always sent: without it the registrar refused tokens with 10001.
 *    It is the application whose answer URL is this backend's /answer, where
 *    Vobiz then posts the identity's calls — never the inbound-numbers one —
 *    and it goes as a string: a 17-digit id does not survive being a number.
 *  - `nbf` is a minute in the past. The registrar's clock ran a second behind
 *    and refused a token valid from "now" with 10005 (not valid yet).
 *
 * exp − nbf is JWT_TTL_SECONDS, which Vobiz requires to be 180 to 86400.
 * Resolves to { token, expiresAt }, expiresAt being the exp, in Unix seconds.
 * A refusal or a malformed reply throws an Error that names Vobiz's HTTP
 * status and nothing else: never the token, never the Auth Token. The token is
 * never logged and never put in a URL.
 */
async function mintAccessToken(cfg, creds, { sub, appId }) {
  const nbf = Math.floor(Date.now() / 1000) - JWT_NBF_SKEW_S;
  const exp = nbf + cfg.jwtTtlSeconds;
  const r = await vobiz(cfg, creds, "POST", "/JWT/Token/", {
    iss: creds.authId,
    sub,
    nbf,
    exp,
    app: String(appId),
    per: { voice: { incoming_allow: true, outgoing_allow: true } },
  });
  const token = r.json && r.json.token;
  if (!r.ok || typeof token !== "string" || !JWT_RE.test(token)) {
    throw new Error(`Vobiz returned ${r.status} minting an access token${r.ok ? ", without a usable token" : ""}`);
  }
  return { token, expiresAt: exp };
}

/**
 * A session's access token: the one it has while that has more than
 * JWT_REUSE_MIN_LEFT_S left, otherwise a new one. `force` asks for a new one
 * regardless — what the panel does when the registrar refuses its token — but
 * only once in JWT_FORCED_RENEW_MS; within that, it is treated as a plain
 * request. One mint at a time per session: a request that arrives during one
 * waits for it. Resolves to the session's line.
 */
function sessionToken(cfg, creds, s, { force = false } = {}) {
  const line = s.sip;
  if (line.minting) return line.minting;
  const now = Date.now();
  const forced = force && now - line.forcedAt >= JWT_FORCED_RENEW_MS;
  if (!forced && line.expiresAt - now / 1000 > JWT_REUSE_MIN_LEFT_S) return Promise.resolve(line);
  if (forced) line.forcedAt = now;
  line.minting = mintAccessToken(cfg, creds, { sub: line.sub, appId: line.appId })
    .then(fresh => {
      line.token = fresh.token;
      line.expiresAt = fresh.expiresAt;
      return line;
    })
    .finally(() => { line.minting = null; });
  return line.minting;
}

/** An account session's line as the panel registers with it: an identity and a token, never a password. */
function lineView(cfg, s) {
  return { user: `${s.sip.username}@${cfg.sipDomain}`, accessToken: s.sip.token, accessTokenExpiresAt: s.sip.expiresAt };
}

async function endConference(cfg, creds, room) {
  if (!creds || !room) return;
  const r = await vobiz(cfg, creds, "DELETE", `/Conference/${encodeURIComponent(room)}/`);
  // 404: nobody is in it any more, which is what was wanted.
  if (!r.ok && r.status !== 404) warn(`ending room ${room} returned ${r.status}`);
}

/**
 * The account's numbers that can carry a call: every page of
 * GET /numbers?page=N&per_page=100, keeping active, voice-enabled numbers, each
 * with the application it is attached to. The first page doubles as the check
 * that the Auth ID and Auth Token are real.
 */
async function listNumbers(cfg, creds) {
  const numbers = [];
  const numberApps = {};
  let seen = 0;
  for (let page = 1; page <= 50; page++) {
    const r = await vobiz(cfg, creds, "GET", `/numbers?page=${page}&per_page=100`);
    if (!r.ok) return page === 1 ? { ok: false, status: r.status } : { ok: true, numbers, numberApps };
    const items = (r.json && (r.json.items || r.json.objects)) || [];
    seen += items.length;
    for (const n of items) {
      const e164 = cleanPhone(n && (n.e164 || n.number));
      if (!e164 || n.status !== "active" || n.voice_enabled === false || numbers.includes(e164)) continue;
      numbers.push(e164);
      numberApps[e164] = isId(n.application_id) ? String(n.application_id) : null;
    }
    const total = Number(r.json && r.json.total);
    if (items.length === 0 || items.length < 100 || (Number.isFinite(total) && seen >= total)) break;
  }
  return { ok: true, numbers, numberApps };
}

/* ------------------------------------------------------------------ *
 * Webhook signatures
 *
 * Vobiz signs a callback over the callback URL without its query string and a
 * nonce — never over the body:
 *   V3 = base64(HMAC-SHA256(authToken, baseUrl + "." + nonce))
 *   V2 = the same without the "."
 * MA-V2 and MA-V3 are the same signatures made with the parent account's token,
 * sent for sub-account callbacks. Vobiz only sends them when the callback URL
 * has credentials configured, and "coverage also varies by callback type"
 * (docs: concepts/validating-callbacks), so the policy is:
 *
 *   auto (default)  a present signature must be valid; once a valid one has
 *                   been seen for an account and path, an unsigned callback
 *                   there is refused
 *   require         unsigned is refused whenever the account's token is known
 *   off             not checked (local development only)
 *
 * Where the account's token is not known — its agents are all signed out —
 * nothing can be checked, so those callbacks only ever get answers with no side
 * effects (voicemail, a hang-up) or act on ids nobody could guess.
 * ------------------------------------------------------------------ */

const SIGNATURES = [
  ["x-vobiz-signature-v3", "x-vobiz-signature-v3-nonce", "."],
  ["x-vobiz-signature-ma-v3", "x-vobiz-signature-v3-nonce", "."],
  ["x-vobiz-signature-v2", "x-vobiz-signature-v2-nonce", ""],
  ["x-vobiz-signature-ma-v2", "x-vobiz-signature-v2-nonce", ""],
];

function signatureStatus(cfg, req, url, raw, creds) {
  const present = SIGNATURES.filter(([h]) => req.headers[h]);
  if (!present.length) return "absent";
  if (!creds) return "unverifiable";
  const base = `${cfg.publicBaseUrl}${url.pathname}`;
  for (const [header, nonceHeader, sep] of present) {
    const nonce = String(req.headers[nonceHeader] || "");
    const given = Buffer.from(String(req.headers[header]));
    const expected = Buffer.from(crypto.createHmac("sha256", creds.authToken).update(`${base}${sep}${nonce}`).digest("base64"));
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) continue;
    // The signature covers neither the query string nor the body, so the same
    // nonce on a different request is somebody replaying a signature onto
    // their own parameters. An identical request is Vobiz retrying.
    const fingerprint = sha256(`${req.method} ${url.pathname}${url.search} ${raw || ""}`);
    const seenKey = `${header}:${nonce}`;
    const seen = state.nonces.get(seenKey);
    if (seen && seen.fingerprint !== fingerprint) return "replayed";
    state.nonces.set(seenKey, { fingerprint, at: Date.now() });
    return "valid";
  }
  return "invalid";
}

/** True when the webhook may go ahead. */
function webhookAllowed(cfg, req, url, raw, creds) {
  if (cfg.webhookSignature === "off") return true;
  const status = signatureStatus(cfg, req, url, raw, creds);
  state.stats[status] += 1;
  const seenKey = creds ? `${creds.authId}:${url.pathname}` : "";
  if (status === "valid") { state.signedSeen.add(seenKey); return true; }
  if (status === "invalid" || status === "replayed") {
    state.stats.refused += 1;
    warn(`${url.pathname}: signature ${status} — refused. If every call fails this way, PUBLIC_BASE_URL is not the address Vobiz was given.`);
    return false;
  }
  if (!creds) return true;
  if (cfg.webhookSignature === "require" || state.signedSeen.has(seenKey)) {
    state.stats.refused += 1;
    warn(`${url.pathname}: unsigned callback for ${creds.authId} refused (${cfg.webhookSignature === "require" ? "VOBIZ_WEBHOOK_SIGNATURE=require" : "Vobiz has signed this callback before"})`);
    return false;
  }
  return true;
}

/* ------------------------------------------------------------------ *
 * Sessions
 * ------------------------------------------------------------------ */

function bearer(req) {
  const h = String(req.headers.authorization || "");
  const token = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  return TOKEN_RE.test(token) ? token : "";
}

function live(s, now = Date.now()) {
  if (!s) return false;
  if (now > s.expiresAt) return false;
  return s.mode !== "account" || now - s.lastSeen <= s.idleMs;
}

/**
 * End a session, remembering why so its panel can be told. Nothing changes in
 * Vobiz: an account session's access token cannot be revoked and lapses at its
 * exp, but its identity is no longer mapped here — so no inbound call rings it
 * — and its call references go with it, so /answer accepts no call from it.
 */
function dropSession(cfg, hash, reason) {
  const s = state.sessions.get(hash);
  if (!s) return;
  state.sessions.delete(hash);
  state.revoked.set(hash, { reason, at: Date.now() });
  if (s.sip) state.sipUsers.delete(s.sip.username);
  if (state.sessionByAgent.get(s.key) === hash) state.sessionByAgent.delete(s.key);
  for (const [ref, intent] of state.intents) if (intent.sessionHash === hash) state.intents.delete(ref);
  state.callAttempts.delete(hash);
}

const REVOKED_TEXT = {
  "signed-out": "You signed out.",
  replaced: "You signed in from another tab or window, so this panel was signed out.",
  expired: "Your session expired. Sign in again.",
};

/** The 401 for a session token that is not (or no longer) a live session, saying why. */
function sendSessionOver(res, hash) {
  const revoked = hash && state.revoked.get(hash);
  const reason = revoked ? revoked.reason : "signed-out";
  sendJson(res, 401, {
    error: revoked ? REVOKED_TEXT[reason] || REVOKED_TEXT.expired : "Sign in first.",
    code: revoked ? reason : "signed-out",
  });
}

/** The live session a request carries, or a 401 already sent. */
function requireSession(cfg, req, res) {
  const token = bearer(req);
  const hash = token ? sha256(token) : "";
  const s = hash && state.sessions.get(hash);
  if (s && live(s)) {
    s.lastSeen = Date.now();
    return s;
  }
  if (s) dropSession(cfg, hash, "expired");
  sendSessionOver(res, hash);
  return null;
}

function clientIp(cfg, req) {
  if (cfg.trustProxy) {
    const first = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    if (first) return first;
  }
  return req.socket.remoteAddress || "?";
}

/** Sliding-window limiter: false when `key` has used up `max` in `windowMs`. */
function allow(map, key, max, windowMs) {
  const now = Date.now();
  const hits = (map.get(key) || []).filter(t => now - t < windowMs);
  if (hits.length >= max) { map.set(key, hits); return false; }
  hits.push(now);
  map.set(key, hits);
  return true;
}

/** Forget what nobody will come back for. Runs on every request and on a timer. */
function sweep(cfg) {
  const now = Date.now();
  for (const [hash, s] of state.sessions) if (!live(s, now)) dropSession(cfg, hash, "expired");
  for (const [hash, r] of state.revoked) if (now - r.at > REVOKED_KEEP_MS) state.revoked.delete(hash);
  for (const [ref, i] of state.intents) if (now > i.expires) state.intents.delete(ref);
  for (const [uuid, a] of state.answered) if (now - a.at > ANSWER_KEEP_MS) state.answered.delete(uuid);
  for (const [k, n] of state.nonces) if (now - n.at > NONCE_KEEP_MS) state.nonces.delete(k);
  for (const [ref, c] of state.outbound) if ((c.endedAt && now - c.endedAt > CALL_KEEP_MS) || now - c.placedAt > 12 * CALL_KEEP_MS) state.outbound.delete(ref);
  for (const [uuid, c] of state.directLegs) if (!state.outbound.has(c.ref)) state.directLegs.delete(uuid);
  for (const [id, c] of state.calls) {
    // Vobiz's word on how the call ended never came: settle it from the clock.
    expireRinging(cfg, c, now);
    if (c.state === "missed" && !c.settled && now - c.startedAt > MISSED_SETTLE_MAX_MS) settleMissed(cfg, c);
    if ((c.endedAt && now - c.endedAt > CALL_KEEP_MS) || now - c.startedAt > 12 * CALL_KEEP_MS) {
      clearCallTimers(c);
      state.calls.delete(id);
      if (state.callsByUuid.get(c.callUuid) === c) state.callsByUuid.delete(c.callUuid);
    }
  }
  for (const [authId, items] of state.missed) {
    const keep = items.filter(m => now - m.at < MISSED_KEEP_MS);
    if (keep.length) state.missed.set(authId, keep); else state.missed.delete(authId);
  }
  // Rooms whose last callback never came. Each would otherwise keep its
  // account's token in memory for good.
  for (const [room, r] of state.outboundRooms) {
    if (now - r.createdAt > ROOM_MAX_AGE_MS) { if (r.timer) clearTimeout(r.timer); state.outboundRooms.delete(room); }
  }
  for (const map of [state.loginAttempts, state.loginFailures, state.callAttempts]) {
    for (const [k, hits] of map) if (!hits.some(t => now - t < LOGIN_WINDOW_MS)) map.delete(k);
  }
  // An account's Auth Token stays only while something needs it: a live
  // session, an outbound call still in a room, or an inbound caller still on
  // the line — whose callbacks are checked with it.
  for (const authId of [...state.accounts.keys()]) {
    const used = [...state.sessions.values()].some(s => s.authId === authId)
      || [...state.outboundRooms.values()].some(r => r.authId === authId)
      || [...state.calls.values()].some(c => c.authId === authId && !c.endedAt && now - c.startedAt < ROOM_MAX_AGE_MS);
    if (!used) {
      state.accounts.delete(authId);
      log(`${authId}: nobody signed in — Auth Token dropped from memory`);
    }
  }
}

/* ------------------------------------------------------------------ *
 * Inbound calls
 *
 * One <Dial> rings every signed-in panel of the account, each on its own SIP
 * identity, and the backend keeps a record of the call under a reference of
 * its own, which every ringing INVITE carries: the identities it rang, and how
 * it ended.
 *
 * An answered call is logged by the panel that took it, which knows the talk
 * time. A call nobody answered was seen by several panels, or none, so the
 * backend decides who logs it, and hands it out once: to the first panel it
 * rang that asks how it ended, as soon as the caller has gone and any
 * voicemail is saved; or, when no such panel collects it in time, to the
 * account's queue, which rides on the next sign-in or token renewal of any of
 * the account's panels — even hours later.
 * ------------------------------------------------------------------ */

function newInboundCall(fields) {
  const call = {
    // The reference the panels see, in the X-VH header and in /inbound-call.
    id: crypto.randomBytes(16).toString("hex"),
    authId: null,
    callUuid: "",
    from: "",
    to: "",
    /** The SIP identities this call rang. */
    identities: new Set(),
    startedAt: Date.now(),
    answeredAt: null,
    endedAt: null,
    /** ringing | answered | missed */
    state: "ringing",
    answeredBy: null,
    /** Why it was not answered: declined | no-answer | caller-hung-up | unreachable | no-panel (and busy: see reasonOf) */
    reason: null,
    /** identity -> display name of each panel that declined, in the order they did */
    decliners: new Map(),
    voicemailStarted: false,
    voicemail: null,
    /** The caller has gone and any voicemail is saved: a missed call can be handed out. */
    settled: false,
    /** The identity picked to log a missed call: the first that asked how it ended. */
    logger: null,
    /** Who the missed call was handed to: that identity, or QUEUE. Once, and for good. */
    handedTo: null,
    /** Vobiz has said how the Dial ended (its action): that word is final. */
    dialEnded: false,
    /** The agent's recording of an answered call: { by, started (a promise of true or false) }. */
    recording: null,
    missedTimer: null,
    claimTimer: null,
    ...fields,
  };
  state.calls.set(call.id, call);
  if (call.callUuid) state.callsByUuid.set(call.callUuid, call);
  return call;
}

function clearCallTimers(call) {
  if (call.missedTimer) clearTimeout(call.missedTimer);
  if (call.claimTimer) clearTimeout(call.claimTimer);
  call.missedTimer = null;
  call.claimTimer = null;
}

/**
 * Nobody took it. The first reason Vobiz gives is the one kept; every missed
 * call has one. `final` is Vobiz's own result for the Dial, which overrules a
 * panel's word that it answered: a caller Vobiz says is still unanswered gets
 * voicemail, whatever a panel claimed.
 */
function markMissed(call, reason, { final = false } = {}) {
  if (final) call.dialEnded = true;
  if (call.state === "answered" && final) {
    call.state = "ringing";
    call.answeredBy = null;
    call.answeredAt = null;
  }
  if (call.state !== "ringing") return;
  call.state = "missed";
  call.reason = reason;
}

/**
 * Somebody took it: `identity` when that is known and is one the call rang.
 * The first word on who answered stands, unless `definite` — Vobiz's
 * "connected", which settles answers that collided. A missed call can still
 * turn out to have been answered, until Vobiz has said how the Dial ended or
 * the call has been handed out to be logged as missed.
 */
function markInboundAnswered(call, identity, { definite = false } = {}) {
  if (call.state === "missed" && (call.dialEnded || call.handedTo)) return;
  const known = identity && call.identities.has(identity) ? identity : null;
  if (call.state !== "answered") {
    call.state = "answered";
    call.reason = null;
    clearCallTimers(call);
  }
  if (!call.answeredAt) call.answeredAt = Date.now();
  if (known && (definite || !call.answeredBy)) call.answeredBy = known;
}

/** A call still "ringing" long after the ring time ran out was not answered: Vobiz's word on it never came. */
function expireRinging(cfg, call, now = Date.now()) {
  if (call.state === "ringing" && now - call.startedAt > (cfg.inboundRingSeconds + 15) * 1000) markMissed(call, "no-answer");
}

const lastDecliner = call => [...call.decliners.values()].pop() || null;

/**
 * Why a missed call was missed, as it is logged. Vobiz ends a Dial the same
 * way whether every panel declined it or every panel was on another call and
 * turned it away busy; only a panel that declined says so. So a call "declined"
 * by nobody was met by busy panels alone.
 */
const reasonOf = call => (call.reason === "declined" && !call.decliners.size ? "busy" : call.reason);

/** A missed call as a panel logs it. */
function missedItem(call) {
  const v = call.voicemail;
  return {
    id: call.id,
    callUuid: call.callUuid,
    from: call.from,
    to: call.to,
    at: call.startedAt,
    endedAt: call.endedAt || Date.now(),
    reason: reasonOf(call),
    declinedBy: lastDecliner(call),
    voicemailSeconds: v && v.seconds !== null && v.seconds >= 2 ? v.seconds : null,
  };
}

/** Nobody's panel collected it: the account's queue hands it out instead. */
function queueMissed(cfg, call) {
  if (call.handedTo || call.state !== "missed" || !call.authId) return;
  call.handedTo = QUEUE;
  clearCallTimers(call);
  const items = state.missed.get(call.authId) || [];
  items.push(missedItem(call));
  state.missed.set(call.authId, items.slice(-MISSED_MAX_PER_ACCOUNT));
  log(`missed call from ${maskFor(cfg)(call.from)} (${reasonOf(call)}) queued for ${call.authId}`);
}

/**
 * The caller has gone and any voicemail is saved: the missed call can be
 * logged. A call that rang no panel goes to the queue now; otherwise the panel
 * picked to log it has cfg.missedClaimMs to collect it — and if no panel has
 * asked yet, the first to ask in that time is picked.
 */
function settleMissed(cfg, call) {
  if (call.settled || call.state !== "missed") return;
  call.settled = true;
  clearCallTimers(call);
  if (!call.identities.size) { queueMissed(cfg, call); return; }
  call.claimTimer = setTimeout(() => queueMissed(cfg, call), cfg.missedClaimMs);
  call.claimTimer.unref();
}

/** The caller's leg is over. A call still ringing was missed; an unanswered one settles once any voicemail is saved. */
function inboundEnded(cfg, call) {
  if (!call || call.endedAt) return;
  call.endedAt = Date.now();
  markMissed(call, "caller-hung-up");
  if (call.state !== "missed") return;
  const wait = call.voicemailStarted && !call.voicemail ? cfg.voicemailWaitMs : cfg.missedSettleMs;
  call.missedTimer = setTimeout(() => settleMissed(cfg, call), wait);
  call.missedTimer.unref();
}

/** Up to MISSED_PER_RESPONSE of the account's queued missed calls, handed to the panel being answered — and to no other. */
function takeMissed(authId) {
  const queue = state.missed.get(authId) || [];
  const ready = queue.slice(0, MISSED_PER_RESPONSE);
  const rest = queue.slice(ready.length);
  if (rest.length) state.missed.set(authId, rest); else state.missed.delete(authId);
  const now = Date.now();
  return ready.map(m => ({ ...m, ageSec: Math.round((now - m.at) / 1000) }));
}

/* ------------------------------------------------------------------ *
 * VobizXML documents
 * ------------------------------------------------------------------ */

const recordTag = record => record
  // The agent's leg of an outbound call. A sibling BEFORE <Conference>, never
  // nested: nested, the whole document is rejected and the caller hears a
  // bogus "busy". maxLength: without it the recording stops after 60 seconds.
  ? `  <Record recordSession="true" maxLength="${RECORD_TIME_LIMIT_S}" redirect="false" playBeep="false" fileFormat="mp3"/>\n`
  : "";

function voicemailBody(cfg, callId) {
  const q = `call=${encodeURIComponent(callId)}`;
  return `  <Speak>Sorry, nobody is available to take your call. Please leave a message after the beep.</Speak>
  <Record maxLength="120" timeout="10" finishOnKey="#" playBeep="true" fileFormat="mp3" redirect="false"
    action="${escapeXml(`${cfg.publicBaseUrl}/record-event?${q}`)}" method="POST"
    callbackUrl="${escapeXml(`${cfg.publicBaseUrl}/recording?${q}`)}" callbackMethod="POST"/>
  <Hangup/>
`;
}

const xmlVoicemail = (cfg, callId) => `<Response>\n${voicemailBody(cfg, callId)}</Response>`;

/**
 * Ring every signed-in panel of the account at once: one <Dial>, one <User>
 * per SIP identity. The first to answer takes the call, and Vobiz cancels the
 * others. Vobiz answers the caller only when a panel answers, so until then
 * the caller hears ringing and nothing is billed. Three things Vobiz insists
 * on, all seen live:
 *
 *  - callerId is the number the caller dialled, which the account owns. Left
 *    out, Vobiz takes the caller's own number, refuses to create the panels'
 *    legs (486 USER_BUSY), and nothing rings. So the caller's number travels
 *    as callerName, the INVITE's display name.
 *  - Every sipHeaders key ends in "X-VH", or Vobiz silently drops them all.
 *    "CallX-VH=<ref>" reaches the browser as the header X-VH-CallX-VH.
 *  - Nothing follows </Dial>: Vobiz runs that after a call that was taken
 *    too, once the agent hangs up. redirect="true" hands the end of the Dial
 *    to /dial-status, whose answer is what the caller gets.
 */
function xmlRingPanels(cfg, call, identities) {
  const q = `call=${encodeURIComponent(call.id)}`;
  const name = call.from ? ` callerName="${escapeXml(call.from)}"` : "";
  const users = identities
    .map(user => `    <User sipHeaders="${escapeXml(`CallX-VH=${call.id}`)}">sip:${escapeXml(user)}@${escapeXml(cfg.sipDomain)}</User>`)
    .join("\n");
  return `<Response>
  <Dial callerId="${escapeXml(call.to)}"${name} timeout="${cfg.inboundRingSeconds}" timeLimit="14400"
    action="${escapeXml(`${cfg.publicBaseUrl}/dial-status?${q}`)}" method="POST" redirect="true"
    callbackUrl="${escapeXml(`${cfg.publicBaseUrl}/dial-event?${q}`)}" callbackMethod="POST">
${users}
  </Dial>
</Response>`;
}

function xmlAgentWaits(cfg, room, record) {
  const cb = `${cfg.publicBaseUrl}/conf-event?room=${encodeURIComponent(room)}&role=agent`;
  return `<Response>
${recordTag(record)}  <Conference stayAlone="true" startConferenceOnEnter="false" endConferenceOnExit="true"
    waitSound="${escapeXml(`${cfg.publicBaseUrl}/outbound-wait`)}" timeLimit="14400"
    callbackUrl="${escapeXml(cb)}" callbackMethod="POST">${escapeXml(room)}</Conference>
  <Hangup/>
</Response>`;
}

function xmlDestinationJoins(cfg, room) {
  const cb = `${cfg.publicBaseUrl}/conf-event?room=${encodeURIComponent(room)}&role=destination`;
  return `<Response>
  <Conference startConferenceOnEnter="true" stayAlone="false" endConferenceOnExit="true" timeLimit="14400"
    callbackUrl="${escapeXml(cb)}" callbackMethod="POST">${escapeXml(room)}</Conference>
  <Hangup/>
</Response>`;
}

/**
 * SIP direct has no account credentials, so it cannot place the REST leg the
 * conference needs: the destination is dialled by the XML itself. Recording
 * starts when the destination answers. Vobiz refuses a callerId the
 * endpoint's account does not own, and reports the moment of answer to
 * callbackUrl, which is how /call-state knows talk time.
 */
function xmlDirectDial(cfg, ref, to, callerId, record) {
  const q = `ref=${encodeURIComponent(ref)}`;
  return `<Response>
${record ? `  <Record recordSession="true" maxLength="${RECORD_TIME_LIMIT_S}" startOnDialAnswer="true" redirect="false" playBeep="false" fileFormat="mp3"/>\n` : ""}  <Dial callerId="${escapeXml(callerId)}" timeout="${cfg.outboundRingSeconds}" timeLimit="14400"
    action="${escapeXml(`${cfg.publicBaseUrl}/dial-status?${q}`)}" method="POST" redirect="false"
    callbackUrl="${escapeXml(`${cfg.publicBaseUrl}/dial-event?${q}`)}" callbackMethod="POST">
    <Number>${escapeXml(to.slice(1))}</Number>
  </Dial>
</Response>`;
}

/* ------------------------------------------------------------------ *
 * Outbound calls, as /call-state reports them
 * ------------------------------------------------------------------ */

function markAnswered(call) {
  if (call && !call.answeredAt && !call.endedAt) call.answeredAt = Date.now();
}

function markEnded(call, cause) {
  if (!call || call.endedAt) return;
  call.endedAt = Date.now();
  if (cause && !call.hangupCause) call.hangupCause = cause;
}

function outcomeOf(call) {
  if (call.answeredAt) return "answered";
  if (!call.endedAt) return call.agentLeg ? "ringing" : "dialling";
  if (call.failed) return "failed";
  if (call.cancelled) return "cancelled";
  const cause = String(call.hangupCause || "").toLowerCase();
  if (/busy/.test(cause)) return "busy";
  if (/reject|declin/.test(cause)) return "rejected";
  if (/unallocated|invalid|not.?found|incompatible|failure|unavailable|congestion|barred/.test(cause)) return "failed";
  return "no-answer";
}

/* ------------------------------------------------------------------ *
 * Panel routes
 * ------------------------------------------------------------------ */

function sessionView(cfg, s) {
  return {
    mode: s.mode,
    agentId: s.agentId,
    displayName: s.displayName,
    authId: s.authId,
    numbers: s.numbers,
    selected: s.from,
    expiresAt: s.expiresAt,
  };
}

/**
 * Sign in with a Vobiz account. Any account may: the pair is checked against
 * Vobiz, not against an account this backend was configured for. The agent's
 * SIP line comes back in the same response: the sign-in's own SIP identity
 * and an access token for it — no endpoint is created and no SIP password
 * exists. POST /sip-token renews the token; nothing else hands one out.
 */
async function handleLogin(cfg, req, res, body) {
  if (!allow(state.loginAttempts, clientIp(cfg, req), LOGIN_MAX_PER_IP, LOGIN_WINDOW_MS)) {
    return sendJson(res, 429, { error: "Too many sign-in attempts from here. Wait a few minutes and try again." });
  }
  const agentId = String(body.agentId || "").trim();
  const authId = String(body.authId || "").trim();
  const authToken = String(body.authToken || "").trim();
  if (!AGENT_ID_RE.test(agentId)) return sendJson(res, 400, { error: "The panel did not say which Dynamics 365 user you are. Reload Dynamics and try again." });
  if (!authId || !authToken) return sendJson(res, 400, { error: "Enter both an Auth ID and an Auth Token." });
  if (!AUTH_ID_RE.test(authId) || authToken.length > 256 || /\s/.test(authToken)) {
    return sendJson(res, 401, { error: "Vobiz did not accept that Auth ID and Auth Token. Copy both again from the Vobiz Console dashboard." });
  }
  if (!/^https:\/\//.test(cfg.publicBaseUrl)) {
    return sendJson(res, 500, { error: "The calling backend has no public HTTPS address (PUBLIC_BASE_URL). Ask whoever runs it to set one." });
  }
  const failures = state.loginFailures.get(authId) || [];
  if (failures.filter(t => Date.now() - t < LOGIN_WINDOW_MS).length >= LOGIN_MAX_FAILURES_PER_ACCOUNT) {
    return sendJson(res, 429, { error: "Too many failed sign-ins for this Auth ID. Wait a few minutes and try again." });
  }

  const creds = { authId, authToken };
  const listed = await listNumbers(cfg, creds);
  if (!listed.ok) {
    if (listed.status === 0 || listed.status >= 500) {
      return sendJson(res, 502, { error: "Could not reach Vobiz to check those credentials. Try again in a moment." });
    }
    allow(state.loginFailures, authId, Infinity, LOGIN_WINDOW_MS);
    warn(`sign-in for "${agentId}" refused by Vobiz (${listed.status})`);
    return sendJson(res, 401, { error: "Vobiz did not accept that Auth ID and Auth Token. Copy both again from the Vobiz Console dashboard." });
  }
  const { numbers, numberApps } = listed;

  const sub = sessionSub(authId, agentId);
  let appId;
  let access;
  let inboundAppId = null;
  try {
    const apps = await listAll(cfg, creds, "/Application/");
    // The token's `app`: the application whose answer URL is this backend's
    // /answer, which Vobiz then posts this identity's calls to. Never the
    // inbound-numbers application below.
    appId = await ensureApplication(cfg, creds, "VobizDynamics365", `${cfg.publicBaseUrl}/answer`, apps);
    access = await mintAccessToken(cfg, creds, { sub, appId });
    const inbound = apps.find(a => a.answer_url === `${cfg.publicBaseUrl}/inbound-answer`);
    if (inbound && isId(inbound.app_id)) {
      inboundAppId = String(inbound.app_id);
      learnInboundNumbers(cfg, authId, numberApps, inboundAppId);
    }
  } catch (err) {
    warn(`setting up "${agentId}" in ${authId} failed: ${err.message}`);
    return sendJson(res, 502, { error: `Signed in, but your phone line could not be set up: ${err.message}` });
  }

  state.accounts.set(authId, { authId, authToken, numbers, numberApps });
  const key = agentKey(authId, agentId);
  // One session per (account, agent): an older session of this agent is
  // replaced, and its panel is told so on its next request and stops its
  // phone. Its token works until it expires, but its identity is no longer
  // routed — and it is not this sign-in's identity.
  const previous = state.sessionByAgent.get(key);
  if (previous) dropSession(cfg, previous, "replaced");

  const token = crypto.randomBytes(32).toString("hex");
  const hash = sha256(token);
  const now = Date.now();
  const session = {
    hash, mode: "account", authId, agentId, key,
    displayName: cleanName(body.displayName, agentId),
    numbers, from: defaultCallerId(cfg, key, numbers, numberApps, inboundAppId),
    // The access token is kept here, in memory, to hand back on renewal; it
    // is never logged or written anywhere.
    sip: { username: `${sub}_${authId}`, sub, appId, token: access.token, expiresAt: access.expiresAt, minting: null, forcedAt: 0 },
    createdAt: now, lastSeen: now, idleMs: cfg.sessionIdleMs, expiresAt: now + cfg.sessionMaxMs,
  };
  state.sessions.set(hash, session);
  state.sessionByAgent.set(key, hash);
  state.sipUsers.set(session.sip.username, key);
  log(`"${agentId}" signed in to ${authId} as ${sub}: ${numbers.length} number(s)`);
  sendJson(res, 200, {
    token,
    ...sessionView(cfg, session),
    numberApps,
    sip: lineView(cfg, session),
    // Missed calls no panel collected — perhaps while nobody was signed in —
    // for this panel to log. Nothing polls for them.
    missed: takeMissed(authId),
  });
}

/**
 * SIP direct: the agent typed an existing endpoint's SIP username, password
 * and caller ID. The password never comes here — the panel registers with it
 * directly, and the registrar is what checks it. The session only lets that
 * panel place calls (POST /calls) and read their state; the endpoint and the
 * caller ID must already belong to an account whose application answers at
 * this backend. Inbound calls need account sign-in (see docs/architecture.md).
 */
function handleLoginSip(cfg, req, res, body) {
  if (!allow(state.loginAttempts, clientIp(cfg, req), LOGIN_MAX_PER_IP, LOGIN_WINDOW_MS)) {
    return sendJson(res, 429, { error: "Too many sign-in attempts from here. Wait a few minutes and try again." });
  }
  const agentId = String(body.agentId || "").trim();
  const sipUser = sipUserOf(String(body.sipUser || "").trim());
  const callerId = cleanPhone(body.callerId);
  if (!AGENT_ID_RE.test(agentId)) return sendJson(res, 400, { error: "The panel did not say which Dynamics 365 user you are. Reload Dynamics and try again." });
  // The SIP identity of a live account sign-in ("<sub>_<Auth ID>") is not an
  // endpoint anyone can sign in to directly. Checked before the format, which
  // it does not meet, so the answer says what it is.
  if (state.sipUsers.has(sipUser)) return sendJson(res, 409, { error: "That is the line of an agent signed in with a Vobiz account. Use the Vobiz account tab." });
  if (!SIP_USER_RE.test(sipUser)) return sendJson(res, 400, { error: "A Vobiz SIP username is letters and digits only." });
  if (!callerId) return sendJson(res, 400, { error: "Enter the number to call from in international format, like +91 98765 43210." });
  // Sessions are not exclusive per SIP user: nothing proves a typed username is
  // the typist's, so one sign-in must not be able to sign another out. A cap
  // keeps the count bounded.
  const others = [...state.sessions.values()].filter(s => s.mode === "sip" && s.sipUser === sipUser);
  if (others.length >= 5) return sendJson(res, 429, { error: "That SIP user is signed in on too many panels. Sign out of one first." });

  const token = crypto.randomBytes(32).toString("hex");
  const hash = sha256(token);
  const now = Date.now();
  const session = {
    hash, mode: "sip", authId: null, agentId, key: `sip:${sipUser}:${hash.slice(0, 12)}`,
    displayName: cleanName(body.displayName, agentId),
    sipUser, numbers: [callerId], from: callerId, sip: null,
    // No account token behind it and nothing to refresh, so no idle timeout:
    // an agent who makes no calls for an afternoon is still signed in.
    createdAt: now, lastSeen: now, idleMs: Infinity, expiresAt: now + cfg.sessionMaxMs,
  };
  state.sessions.set(hash, session);
  log(`"${agentId}" signed in SIP direct as ${sipUser}, calling from ${maskFor(cfg)(callerId)}`);
  sendJson(res, 200, { token, ...sessionView(cfg, session), sipUser });
}

function handleLogout(cfg, req, res, raw) {
  // navigator.sendBeacon cannot set headers, so a closing tab sends its token
  // in a text/plain body instead.
  let token = bearer(req);
  if (!token) {
    try { token = String(JSON.parse(raw || "{}").token || ""); } catch { token = ""; }
  }
  const hash = TOKEN_RE.test(token) ? sha256(token) : "";
  const s = hash && state.sessions.get(hash);
  if (s) {
    dropSession(cfg, hash, "signed-out");
    log(`"${s.agentId}" signed out`);
  }
  sendJson(res, 200, { ok: true });
}

/**
 * The panel renews its access token here, a minute before it expires, and
 * when the registrar refuses it ({"renew": true}: a new one regardless, at most
 * once in ten seconds). The answer is the line, as sign-in returned it, with
 * the token the session has while that has more than two minutes left, or a
 * new one — and, as at sign-in, any queued missed calls for this panel to log.
 * Account sign-in only: SIP direct registers with a password.
 */
async function handleSipToken(cfg, res, s, body) {
  if (s.mode !== "account") {
    return sendJson(res, 400, { error: "Signed in SIP direct, this panel registers with the endpoint's own password: there is no access token to renew." });
  }
  try {
    await sessionToken(cfg, state.accounts.get(s.authId), s, { force: body.renew === true });
  } catch (err) {
    warn(`renewing the access token of "${s.agentId}" failed: ${err.message}`);
    return sendJson(res, 502, { error: `Could not renew this panel's access token: ${err.message}.` });
  }
  // Signed out, replaced or expired while Vobiz minted it: not handed out.
  if (state.sessions.get(s.hash) !== s) return sendSessionOver(res, s.hash);
  sendJson(res, 200, { sip: lineView(cfg, s), missed: takeMissed(s.authId) });
}

function handleSelectNumber(cfg, res, s, body) {
  if (s.mode !== "account") return sendJson(res, 400, { error: "Signed in SIP direct, the caller ID is the one you typed. Sign out to change it." });
  const number = cleanPhone(body.number);
  if (!number || !s.numbers.includes(number)) return sendJson(res, 400, { error: "That number is not on this Vobiz account." });
  s.from = number;
  state.lastCallerId.set(s.key, number);
  // On disk too, so a restart of the backend does not put the agent back on
  // the account's first number - which may belong to something else.
  dataStore(cfg, "callerids").map[s.key] = number;
  saveDataStore(cfg, "callerids");
  sendJson(res, 200, { selected: number });
}

/**
 * The caller ID an agent starts with: the one they last picked (remembered on
 * disk across restarts), else a number routed to this integration's inbound
 * application - so a customer who calls back reaches the team - else the
 * account's first number.
 */
function defaultCallerId(cfg, key, numbers, numberApps, inboundAppId) {
  const last = state.lastCallerId.get(key) || dataStore(cfg, "callerids").map[key];
  if (last && numbers.includes(last)) return last;
  const routedHere = inboundAppId ? numbers.find(n => numberApps[n] === inboundAppId) : null;
  return routedHere || numbers[0] || null;
}

const INBOUND_APP_NAME = "VobizDynamics365_in";

/**
 * "Enable inbound calls": attach the selected number to this integration's
 * inbound application — but only a number no other application uses. One
 * click in an agent's panel must not change where everyone's calls to a number
 * go, so a number on another application (perhaps the company's IVR, or
 * another integration) is never moved from here: the answer says which
 * application has it, and an admin moves it in the Vobiz Console, where
 * numbers are managed. The Console's own attach dialog likewise offers only
 * numbers with no link, or already linked to that application.
 */
async function handleSetupInbound(cfg, res, s) {
  if (s.mode !== "account") return sendJson(res, 400, { error: "Routing a number is an account-level change. Sign in with the Vobiz account tab." });
  const creds = state.accounts.get(s.authId);
  if (!creds) return sendJson(res, 401, { error: "Sign in again.", code: "expired" });
  if (!s.from) return sendJson(res, 400, { error: "This account has no number to receive calls on." });
  let appId;
  try {
    appId = await ensureApplication(cfg, creds, INBOUND_APP_NAME, `${cfg.publicBaseUrl}/inbound-answer`);
  } catch (err) {
    return sendJson(res, 502, { error: err.message });
  }
  const currentId = (creds.numberApps && creds.numberApps[s.from]) || null;
  if (currentId && currentId !== appId) {
    const apps = await listAll(cfg, creds, "/Application/").catch(() => []);
    const app = apps.find(a => String(a.app_id) === currentId);
    const name = app && app.app_name ? String(app.app_name).slice(0, 80) : null;
    return sendJson(res, 409, {
      code: "in-use",
      error: `${s.from} is used by the Vobiz application "${name || currentId}". Nothing was changed: an admin can move it to "${INBOUND_APP_NAME}" in the Vobiz Console.`,
      number: s.from,
      currentApplication: { id: currentId, name },
      inboundApplication: { id: appId, name: INBOUND_APP_NAME },
    });
  }
  const alreadyHere = currentId === appId;
  if (!alreadyHere) {
    const attach = await vobiz(cfg, creds, "POST", `/numbers/%2B${digitsOnly(s.from)}/application`, { application_id: appId });
    if (!attach.ok) return sendJson(res, 502, { error: `Vobiz returned ${attach.status} attaching ${s.from}.` });
    if (creds.numberApps) creds.numberApps[s.from] = appId;
  }
  // Remembered so a call to it still reaches voicemail, and still ends up in
  // the missed-call log, while nobody from the account is signed in.
  dataStore(cfg, "inbound").map[digitsOnly(s.from)] = { authId: s.authId, at: new Date().toISOString() };
  saveDataStore(cfg, "inbound");
  log(`inbound calls to ${maskFor(cfg)(s.from)} ${alreadyHere ? "already ring" : "now ring"} ${s.authId}'s panels`);
  sendJson(res, 200, { number: s.from, applicationId: appId, alreadyHere });
}

/**
 * The account's numbers that an admin routed to this integration's inbound
 * application in the Vobiz Console, rather than with "Enable inbound calls",
 * are learned at sign-in: a call to one still reaches voicemail, and the
 * missed-call log, while nobody from the account is signed in. A number of the
 * account since moved to another application is forgotten.
 */
function learnInboundNumbers(cfg, authId, numberApps, inboundAppId) {
  const store = dataStore(cfg, "inbound");
  let changed = false;
  for (const [number, appId] of Object.entries(numberApps || {})) {
    const key = digitsOnly(number);
    const known = store.map[key];
    if (appId === inboundAppId && (!known || known.authId !== authId)) {
      store.map[key] = { authId, at: new Date().toISOString() };
      changed = true;
    } else if (appId !== inboundAppId && known && known.authId === authId) {
      delete store.map[key];
      changed = true;
    }
  }
  if (changed) saveDataStore(cfg, "inbound");
}

/**
 * The panel asks before it dials. What comes back is the reference the call
 * must carry (X-VH-Call-Ref); /answer refuses a call without a live one. So a
 * call can only go out because a signed-in panel asked for it — never because
 * someone posted to /answer — and only to a destination this backend allows.
 */
function handleCalls(cfg, res, s, body) {
  if (!allow(state.callAttempts, s.hash, CALLS_PER_MINUTE, 60_000)) {
    return sendJson(res, 429, { error: "Too many calls in a minute. Wait a moment." });
  }
  const to = cleanPhone(body.to);
  if (!to) return sendJson(res, 400, { error: "That is not a phone number Vobiz can dial. Include the country code, like +91 98765 43210." });
  if (cfg.dialAllowPrefixes.length && !cfg.dialAllowPrefixes.some(p => to.startsWith(p))) {
    return sendJson(res, 403, { error: "Calls to that destination are not allowed on this calling backend." });
  }
  const callerId = s.from;
  if (!callerId || (s.mode === "account" && !s.numbers.includes(callerId))) {
    return sendJson(res, 400, { error: "Choose a number to call from first." });
  }
  const sipUser = s.mode === "account" ? s.sip.username : s.sipUser;
  const ref = crypto.randomBytes(16).toString("hex");
  const now = Date.now();
  state.intents.set(ref, {
    kind: "outbound", ref, sessionHash: s.hash, key: s.key, mode: s.mode, authId: s.authId,
    sipUser, to, callerId, record: body.record === true, expires: now + INTENT_MS,
  });
  state.outbound.set(ref, {
    ref, key: s.key, mode: s.mode, authId: s.authId, to, callerId, placedAt: now,
    answeredAt: null, endedAt: null, agentLeg: "", hangupCause: "", failed: null, cancelled: false,
  });
  sendJson(res, 200, { ref, to, callerId });
}

/** The seconds a request may be held for news: its ?wait=, 0 to MAX_WAIT_S. */
function waitSeconds(url) {
  const n = Number.parseInt(String(url.searchParams.get("wait") ?? ""), 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, 0), MAX_WAIT_S) : 0;
}

/**
 * Hold a request while `unchanged()` says there is nothing new, for up to
 * `seconds`: until there is news, the session ends, or the asker gives up.
 * One held request answers what several quick ones would.
 */
async function holdWhile(res, s, seconds, unchanged) {
  if (seconds <= 0 || s.holds >= HOLDS_PER_SESSION) return;
  s.holds = (s.holds || 0) + 1;
  try {
    const until = Date.now() + seconds * 1000;
    while (unchanged() && Date.now() < until && !res.destroyed && state.sessions.get(s.hash) === s) {
      await new Promise(resolve => setTimeout(resolve, HOLD_STEP_MS));
    }
  } finally {
    s.holds -= 1;
  }
}

/**
 * Talk time starts when the destination answers, which only the backend sees.
 * With ?wait=N the answer is held until the call's state changes — the
 * destination answers, or the call ends — or N seconds pass.
 */
async function handleCallState(cfg, res, s, url) {
  const ref = String(url.searchParams.get("ref") || "");
  const call = CALL_REF_RE.test(ref) ? state.outbound.get(ref) : null;
  if (!call || call.key !== s.key) return sendJson(res, 404, { error: "No such call." });
  const snapshot = () => `${outcomeOf(call)} ${call.answeredAt} ${call.endedAt}`;
  const before = snapshot();
  await holdWhile(res, s, waitSeconds(url), () => snapshot() === before);
  if (res.destroyed) return;
  sendJson(res, 200, {
    // This server's clock, so the panel can correct for the difference.
    now: Date.now(),
    call: {
      ref: call.ref, to: call.to, callerId: call.callerId, placedAt: call.placedAt,
      answeredAt: call.answeredAt, endedAt: call.endedAt, outcome: outcomeOf(call), callUuid: call.agentLeg || null,
    },
  });
}

/* ---- inbound calls, as a panel the call rang sees them ---- */

/** An inbound call this panel's SIP identity was rung for, by its reference; null for any other. */
function callForPanel(s, ref) {
  if (s.mode !== "account") return null;
  const id = String(ref || "");
  const call = CALL_REF_RE.test(id) ? state.calls.get(id) : null;
  return call && call.authId === s.authId && call.identities.has(s.sip.username) ? call : null;
}

/**
 * The inbound call ringing this panel: by ?ref=, the reference its INVITE
 * carried, or — for an INVITE that arrived without one — the newest call
 * still ringing this panel's identity. Only a panel the call rang learns of it.
 */
function handleInboundCall(cfg, res, s, url) {
  const ref = url.searchParams.get("ref");
  let call = null;
  if (ref) call = callForPanel(s, ref);
  else if (s.mode === "account") {
    call = [...state.calls.values()]
      .filter(c => c.state === "ringing" && c.authId === s.authId && c.identities.has(s.sip.username))
      .sort((a, b) => b.startedAt - a.startedAt)[0] || null;
  }
  if (!call) return sendJson(res, 404, { error: "No call is ringing this panel." });
  sendJson(res, 200, {
    ref: call.id, callUuid: call.callUuid || null, from: call.from, to: call.to, startedAt: call.startedAt, state: call.state,
  });
}

/**
 * The agent's own recording of a call they answered, which each agent decides
 * with their panel's Record box: Vobiz's REST API records the caller's leg,
 * with the agent bridged to it. time_limit is sent: Vobiz otherwise stops at
 * 60 seconds. Resolves to whether Vobiz started it; a refusal is logged, and
 * the call goes on unrecorded.
 */
function startRecording(cfg, call, identity) {
  const creds = state.accounts.get(call.authId);
  const started = !creds || !call.callUuid
    ? Promise.resolve(false)
    : vobiz(cfg, creds, "POST", `/Call/${encodeURIComponent(call.callUuid)}/Record/`, {
      time_limit: RECORD_TIME_LIMIT_S,
      file_format: "mp3",
      callback_url: `${cfg.publicBaseUrl}/recording?call=${encodeURIComponent(call.id)}`,
    }).then(r => {
      if (r.ok) {
        log(`recording inbound ${call.id}, as ${identity} asked`);
        return true;
      }
      warn(`starting the recording of inbound ${call.id} returned ${r.status}: the call goes on unrecorded`);
      return false;
    });
  call.recording = { by: identity, started };
  return started;
}

/**
 * The panel answered: its leg is connected. It tells the backend so that the
 * other panels learn the call was taken — Vobiz's DialAnswer says the same,
 * when it comes — and, when the agent ticked Record, so the call is recorded.
 * The first panel to answer is the one that took the call.
 */
async function handleInboundAnswered(cfg, res, s, body) {
  const call = callForPanel(s, body.ref);
  if (!call) return sendJson(res, 404, { error: "No such call." });
  const me = s.sip.username;
  markInboundAnswered(call, me);
  const byYou = call.answeredBy === me;
  let recording = false;
  if (byYou && body.record === true) {
    recording = await (call.recording ? call.recording.started : startRecording(cfg, call, me));
  }
  sendJson(res, 200, { ok: true, byYou, callUuid: call.callUuid || null, from: call.from, recording });
}

/**
 * Whether a panel asking how a call ended should be kept waiting: the call
 * still rings, or it is this panel's to log and the caller has not gone yet.
 * The first panel to ask about a missed call is the one picked to log it.
 */
function outcomePending(cfg, call, me) {
  expireRinging(cfg, call);
  if (call.state === "ringing") return true;
  if (call.state !== "missed") return false;
  if (!call.logger && !call.handedTo) call.logger = me;
  return call.logger === me && !call.handedTo && !call.settled;
}

/** What a panel the call rang is told about how it ended. Handing the missed call out happens here, once. */
function outcomeView(cfg, call, me) {
  outcomePending(cfg, call, me);
  if (call.state === "ringing") return { state: "ringing" };
  if (call.state === "answered") return { state: "answered", byYou: call.answeredBy === me };
  // Missed, so markMissed gave it a reason.
  const reason = reasonOf(call);
  if (call.logger !== me || (call.handedTo && call.handedTo !== me)) return { state: "missed", log: false, reason };
  if (!call.settled) return { state: "missed", log: true, settled: false, reason };
  if (!call.handedTo) {
    call.handedTo = me;
    clearCallTimers(call);
  }
  return { state: "missed", log: true, settled: true, reason, call: missedItem(call) };
}

/**
 * A panel the call rang, and that did not answer it, asks how it ended: the
 * bounded asking that follows a call, never idle polling. {"declined": true}
 * says this panel declined it, so a call every panel declined says by whom.
 * With ?wait=N the answer is held while there is nothing new to say. Asking
 * again, after a lost answer, gets the same answer.
 */
async function handleInboundOutcome(cfg, res, s, url, body) {
  const call = callForPanel(s, body.ref);
  if (!call) return sendJson(res, 404, { error: "No such call." });
  const me = s.sip.username;
  if (body.declined === true && call.state !== "answered") call.decliners.set(me, s.displayName);
  await holdWhile(res, s, waitSeconds(url), () => outcomePending(cfg, call, me));
  if (res.destroyed) return;
  sendJson(res, 200, outcomeView(cfg, call, me));
}

/* ------------------------------------------------------------------ *
 * Webhooks Vobiz calls
 * ------------------------------------------------------------------ */

/** The signed-in account a dialled number belongs to. */
function accountForNumber(number) {
  const wanted = digitsOnly(number);
  if (!wanted) return null;
  for (const account of state.accounts.values()) {
    if (account.numbers.some(n => digitsOnly(n) === wanted)) return account;
  }
  return null;
}

/** The SIP identities of the account's live sign-ins: the panels an inbound call rings. */
function ringableIdentities(authId) {
  const now = Date.now();
  return [...state.sessions.values()]
    .filter(s => s.mode === "account" && s.authId === authId && live(s, now) && state.sessionByAgent.get(s.key) === s.hash)
    .map(s => s.sip.username);
}

/**
 * A phone caller reached a number on the inbound application. The account is
 * named by ParentAuthID on the webhook, with the dialled number as the
 * fallback. Every signed-in panel of that account rings at once, straight over
 * SIP; with nobody signed in, the caller is offered voicemail. A panel already
 * on a call turns its ring away busy, and the others ring on.
 */
function handleInboundAnswer(cfg, req, res, url, raw, parsed) {
  const body = parsed || webhookFields(req, url, raw);
  const mask = maskFor(cfg);
  const callUuid = field(body, "CallUUID");
  const from = callerNumber(field(body, "From"));
  const rawTo = field(body, "To");
  const to = cleanPhone(rawTo);
  const parentAuthId = field(body, "ParentAuthID");

  if (isHangup(body)) {
    // The caller hung up. A call still ringing was missed; an unanswered one is
    // settled for logging once any voicemail is saved.
    const call = state.callsByUuid.get(callUuid);
    if (!webhookAllowed(cfg, req, url, raw, call ? state.accounts.get(call.authId) : null)) return sendXml(res, EMPTY);
    if (call) inboundEnded(cfg, call);
    return sendXml(res, EMPTY);
  }

  const account = (parentAuthId && state.accounts.get(parentAuthId)) || accountForNumber(rawTo);
  if (!webhookAllowed(cfg, req, url, raw, account)) return sendXml(res, HANGUP);

  // Nobody of the account is signed in: a number "Enable inbound" was used on
  // still answers — with voicemail — and the call is still logged once
  // someone signs in. That answer has no side effects, so it needs no token.
  const owner = account ? account.authId : (dataStore(cfg, "inbound").map[digitsOnly(rawTo)] || {}).authId;
  if (!owner || (!account && parentAuthId && parentAuthId !== owner)) {
    log(`inbound from ${mask(from)} to ${mask(rawTo)}: no account here owns that number — hanging up`);
    return sendXml(res, sayAndHangUp("Sorry, this number cannot take calls right now. Please try again later."));
  }

  // One record per call, however many times Vobiz fetches this URL for it.
  let call = callUuid ? state.callsByUuid.get(callUuid) : null;
  if (!call) call = newInboundCall({ authId: owner, callUuid, from, to });
  // Fetched again once it was sent to voicemail: the same answer.
  if (call.state !== "ringing") return sendXml(res, xmlVoicemail(cfg, call.id));

  const identities = account ? ringableIdentities(account.authId) : [];
  if (!identities.length) {
    markMissed(call, "no-panel");
    log(`inbound from ${mask(from)} to ${mask(to)} (${owner}): nobody signed in — voicemail`);
    return sendXml(res, xmlVoicemail(cfg, call.id));
  }
  // The panels' legs must come from the number dialled: without it nothing rings.
  if (!to) {
    markMissed(call, "unreachable");
    warn(`inbound ${call.id}: Vobiz did not say which number was dialled, so no panel can be rung — voicemail`);
    return sendXml(res, xmlVoicemail(cfg, call.id));
  }
  // An agent who signed in between two fetches is rung by the second.
  for (const identity of identities) call.identities.add(identity);
  log(`inbound from ${mask(from)} to ${mask(to)}: ringing ${identities.length} panel(s) of ${account.authId}`);
  sendXml(res, xmlRingPanels(cfg, call, identities));
}

/**
 * The browser placed a call. It is only carried out if it bears the reference
 * of an outbound call its own signed-in panel asked for (POST /calls). A
 * browser never places a leg for an inbound call: those ring it directly.
 */
async function handleAnswer(cfg, req, res, url, raw) {
  const body = webhookFields(req, url, raw);
  const mask = maskFor(cfg);
  const callUuid = field(body, "CallUUID");
  const from = field(body, "From");

  // The hangup notification arrives at this same URL. Answering it with call
  // XML would start a new leg after the call has ended.
  if (isHangup(body)) {
    for (const [room, r] of state.outboundRooms) {
      if (r.agentLeg !== callUuid) continue;
      if (!webhookAllowed(cfg, req, url, raw, state.accounts.get(r.authId))) return sendXml(res, EMPTY);
      if (!r.answered) {
        // The agent gave up while it rang: stop ringing the destination.
        r.closed = true;
        if (r.call && !r.call.endedAt) r.call.cancelled = true;
        endConference(cfg, state.accounts.get(r.authId), room);
      }
      markEnded(r.call, field(body, "HangupCause"));
      // The agent's member ends the room on exit, so nothing more will happen in it.
      if (r.timer) clearTimeout(r.timer);
      state.outboundRooms.delete(room);
    }
    const direct = state.directLegs.get(callUuid);
    if (direct) markEnded(direct, field(body, "HangupCause"));
    // A phone caller on a number that shares this application hangs up here too.
    if (state.callsByUuid.has(callUuid)) return handleInboundAnswer(cfg, req, res, url, raw, body);
    return sendXml(res, EMPTY);
  }

  const browserIsALeg = /^sips?:/i.test(from) || field(body, "RouteType").toLowerCase() === "sip";
  if (!browserIsALeg) return handleInboundAnswer(cfg, req, res, url, raw, body);

  // Vobiz can fetch an answer URL twice for one call: the same answer again.
  const repeat = callUuid && state.answered.get(callUuid);
  if (repeat) return sendXml(res, repeat.xml);

  const caller = sipUserOf(from);
  const ref = vhField(body, "X-VH-Call-Ref").trim().toLowerCase();
  const intent = CALL_REF_RE.test(ref) ? state.intents.get(ref) : null;
  const session = intent ? state.sessions.get(intent.sessionHash) : null;
  if (!intent || Date.now() > intent.expires || intent.sipUser !== caller || !live(session)) {
    warn(`/answer: a call from SIP user "${caller}" that no signed-in panel asked for — refused`);
    return sendXml(res, sayAndHangUp("This call was not started from the Vobiz panel. Sign in to the panel and try again."));
  }
  const creds = intent.mode === "account" ? state.accounts.get(intent.authId) : null;
  if (intent.mode === "account" && !creds) return sendXml(res, sayAndHangUp("Please sign in to the Vobiz panel again."));
  if (creds && !webhookAllowed(cfg, req, url, raw, creds)) return sendXml(res, HANGUP);
  state.intents.delete(ref);
  const remember = xml => { if (callUuid) state.answered.set(callUuid, { xml, at: Date.now() }); return sendXml(res, xml); };

  // The destination dialled must be the one asked for. Vobiz
  // may hand the number over with or without its country code, so the digits
  // are compared, not the strings — and only the number the panel asked for is
  // ever dialled.
  let dialled = digitsOnly(field(body, "To").replace(/^sips?:/i, "").split("@")[0]);
  // An international (00) or trunk (0) prefix is not part of the number.
  dialled = dialled.startsWith("00") ? dialled.slice(2) : dialled.replace(/^0/, "");
  const wanted = digitsOnly(intent.to);
  if (dialled.length < 8 || !wanted.endsWith(dialled)) {
    warn(`/answer: ${caller} dialled ${mask(dialled)}, but the panel asked to call ${mask(intent.to)} — refused`);
    return remember(sayAndHangUp("That number could not be dialled."));
  }
  const call = state.outbound.get(ref);
  if (call) call.agentLeg = callUuid;

  if (intent.mode === "sip") {
    if (call) state.directLegs.set(callUuid, call);
    log(`SIP direct ${caller}: dialling ${mask(intent.to)} from ${mask(intent.callerId)}`);
    return remember(xmlDirectDial(cfg, ref, intent.to, intent.callerId, intent.record));
  }

  // The agent waits in a room; the destination is dialled into it over the REST API.
  const room = roomFor("ob", callUuid);
  const r = { authId: intent.authId, key: intent.key, agentLeg: callUuid, legs: new Set(), answered: false, closed: false, timer: null, call, createdAt: Date.now() };
  r.timer = setTimeout(() => {
    if (r.answered || r.closed) return;
    log(`outbound ${room}: no answer — ending the room`);
    r.closed = true;
    markEnded(call, "NO_ANSWER");
    endConference(cfg, state.accounts.get(r.authId), room);
  }, (cfg.outboundRingSeconds + 5) * 1000);
  r.timer.unref();
  state.outboundRooms.set(room, r);

  // Not awaited: the agent's leg must reach the room before the destination can answer into it.
  vobiz(cfg, creds, "POST", "/Call/", {
    from: intent.callerId,
    to: intent.to.slice(1),
    answer_url: `${cfg.publicBaseUrl}/outbound-join?room=${encodeURIComponent(room)}`,
    answer_method: "GET",
    hangup_url: `${cfg.publicBaseUrl}/outbound-hangup?room=${encodeURIComponent(room)}`,
    hangup_method: "POST",
    ring_timeout: String(cfg.outboundRingSeconds),
  }).then(result => {
    if (result.ok) { log(`outbound ${room}: dialling ${mask(intent.to)} from ${mask(intent.callerId)}`); return; }
    warn(`outbound ${room}: Vobiz refused to dial: ${result.status} ${JSON.stringify(result.json).slice(0, 200)}`);
    r.closed = true;
    if (call) call.failed = `Vobiz refused the call (${result.status})`;
    markEnded(call);
    endConference(cfg, state.accounts.get(r.authId), room);
  });
  remember(xmlAgentWaits(cfg, room, intent.record));
}

function handleOutboundJoin(cfg, req, res, url, raw) {
  const room = url.searchParams.get("room") || "";
  const r = state.outboundRooms.get(room);
  if (!r || !webhookAllowed(cfg, req, url, raw, state.accounts.get(r.authId))) return sendXml(res, HANGUP);
  // The agent gave up while this phone rang: do not seat them in an empty room.
  if (r.closed) return sendXml(res, HANGUP);
  // Vobiz fetches this when the destination picks up: talk time starts now.
  markAnswered(r.call);
  sendXml(res, xmlDestinationJoins(cfg, room));
}

function handleOutboundHangup(cfg, req, res, url, raw) {
  const body = webhookFields(req, url, raw);
  const room = url.searchParams.get("room") || "";
  const r = state.outboundRooms.get(room);
  if (r && webhookAllowed(cfg, req, url, raw, state.accounts.get(r.authId))) {
    if (r.call && !r.call.answeredAt) r.call.hangupCause = field(body, "HangupCause") || r.call.hangupCause;
    if (!r.answered && !r.closed) {
      // Busy, rejected or unanswered: release the agent rather than leave them waiting.
      log(`outbound ${room}: the destination's leg ended before answering — releasing the agent`);
      r.closed = true;
      markEnded(r.call);
      endConference(cfg, state.accounts.get(r.authId), room);
    }
  }
  sendXml(res, EMPTY);
}

/** Members entering and leaving an outbound call's room. */
function handleConfEvent(cfg, req, res, url, raw) {
  const body = webhookFields(req, url, raw);
  const room = url.searchParams.get("room") || field(body, "ConferenceName");
  const role = url.searchParams.get("role") || "";
  const action = field(body, "ConferenceAction").toLowerCase();
  const leg = field(body, "CallUUID");
  const r = state.outboundRooms.get(room);
  if (!r || !webhookAllowed(cfg, req, url, raw, state.accounts.get(r.authId))) return sendXml(res, EMPTY);

  // Correlated on the leg's CallUUID: callbacks can arrive out of order.
  if (action === "enter") {
    r.legs.add(leg || role);
    if (r.legs.size >= 2 && !r.answered) {
      r.answered = true;
      markAnswered(r.call);
      if (r.timer) clearTimeout(r.timer);
    }
  } else if (action === "exit") {
    r.legs.delete(leg || role);
    if (r.legs.size === 0) {
      if (r.timer) clearTimeout(r.timer);
      state.outboundRooms.delete(room);
      markEnded(r.call);
    }
  }
  sendXml(res, EMPTY);
}

/**
 * The inbound call a <Dial> callback is about: by ?call=, the reference the
 * backend put on that Dial's URLs; else, for a callback with neither that nor
 * a SIP-direct ?ref=, by the caller's CallUUID. Null for any other.
 */
function inboundCallOf(url, body) {
  if (url.searchParams.has("call")) return state.calls.get(String(url.searchParams.get("call"))) || null;
  if (url.searchParams.has("ref")) return null;
  return state.callsByUuid.get(field(body, "DialALegUUID") || field(body, "CallUUID")) || null;
}

/**
 * <Dial> lifecycle events. Inbound: a panel answered (DialAnswer, naming its
 * identity in DialBLegTo), which tells the other panels the call was taken.
 * When two panels answer at the same moment Vobiz reports an answer for each
 * but connects one, and says which with DialAction=connected. SIP direct
 * outbound: the destination answered, which starts talk time.
 */
function handleDialEvent(cfg, req, res, url, raw) {
  const body = webhookFields(req, url, raw);
  const inbound = inboundCallOf(url, body);
  if (inbound) {
    if (!webhookAllowed(cfg, req, url, raw, state.accounts.get(inbound.authId))) return sendXml(res, EMPTY);
    const action = field(body, "DialAction").toLowerCase();
    const leg = sipUserOf(field(body, "DialBLegTo")) || null;
    const connected = action === "connected";
    if (connected || action === "answer" || field(body, "Event") === "DialAnswer") {
      const before = `${inbound.state}/${inbound.answeredBy || ""}`;
      markInboundAnswered(inbound, leg, { definite: connected });
      // Vobiz posts one DialAnswer twice (seen 2026-12-03): a line per fact, not per post.
      if (`${inbound.state}/${inbound.answeredBy || ""}` !== before) log(`inbound ${inbound.id} answered by ${inbound.answeredBy || "a panel"}`);
    }
    return sendXml(res, EMPTY);
  }
  const call = state.outbound.get(String(url.searchParams.get("ref") || ""));
  // No account token exists for SIP direct, so this cannot be signature
  // checked. It is keyed by an unguessable reference, and the worst a forged
  // event could do is move one call's start time.
  if (call && call.mode === "sip") {
    const event = (field(body, "DialAction") || field(body, "Event")).toLowerCase();
    if (/answer|connected/.test(event)) markAnswered(call);
    else if (/hangup/.test(event)) markEnded(call, field(body, "DialHangupCause") || field(body, "HangupCause"));
  }
  sendXml(res, EMPTY);
}

/** Why an inbound <Dial> ended unanswered, from its DialStatus. */
function missedReason(status) {
  if (status === "busy" || status === "completed") return "declined";
  if (status === "cancel") return "caller-hung-up";
  if (status === "failed") return "unreachable";
  return "no-answer";
}

/**
 * The <Dial> action: it is over, whichever way it went. Inbound, with
 * redirect="true", what this answers is what the caller gets next: a hang-up
 * after a call that was taken, or else voicemail. The caller is still
 * unanswered (CallStatus=ringing) when every panel declined, the ring time
 * ran out, or no panel could be reached — a panel's decline (486) ends the
 * Dial "completed", seen live, with the caller still ringing. A caller who
 * hung up (cancel) is gone, and gets nothing. This is Vobiz's own result, so
 * it is final: a panel's word that it answered does not keep a caller Vobiz
 * says is unanswered from voicemail. SIP direct outbound uses
 * redirect="false": Vobiz ignores the answer.
 */
function handleDialStatus(cfg, req, res, url, raw) {
  const body = webhookFields(req, url, raw);
  const status = field(body, "DialStatus").toLowerCase();
  const callerWaiting = field(body, "CallStatus").toLowerCase() === "ringing";
  const taken = status === "completed" && !callerWaiting;
  const inbound = inboundCallOf(url, body);
  if (inbound) {
    if (!webhookAllowed(cfg, req, url, raw, state.accounts.get(inbound.authId))) return sendXml(res, HANGUP);
    if (taken) {
      markInboundAnswered(inbound, sipUserOf(field(body, "DialBLegTo")) || null);
      return sendXml(res, HANGUP);
    }
    markMissed(inbound, missedReason(status), { final: true });
    if (status === "cancel") return sendXml(res, HANGUP);
    log(`inbound ${inbound.id} not answered (${inbound.reason}) — voicemail`);
    return sendXml(res, xmlVoicemail(cfg, inbound.id));
  }
  const call = state.outbound.get(String(url.searchParams.get("ref") || ""));
  if (call && call.mode === "sip") {
    if (!call.answeredAt && status === "completed") markAnswered(call);
    markEnded(call, field(body, "DialHangupCause") || status);
  }
  if (!url.searchParams.has("call")) return sendXml(res, EMPTY);
  // An inbound call this backend no longer knows: it restarted while the call
  // rang. A caller still waiting can leave a message, which the Vobiz Console
  // keeps; nothing here waits for it, so nothing logs it.
  if (taken || status === "cancel") return sendXml(res, HANGUP);
  return sendXml(res, xmlVoicemail(cfg, crypto.randomBytes(16).toString("hex")));
}

/**
 * Recordings. Of a missed call: the voicemail <Record>'s action (recording
 * started) and callbackUrl (file ready), which the missed call waits for. Of
 * an answered call: the agent's recording, started over the REST API, whose
 * callback says the file is ready (its fields in snake_case, Vobiz's REST
 * style, or as <Record> sends them).
 */
function handleRecordingCallback(cfg, req, res, url, raw) {
  const body = webhookFields(req, url, raw);
  const call = state.calls.get(String(url.searchParams.get("call") || ""));
  if (call && webhookAllowed(cfg, req, url, raw, state.accounts.get(call.authId))) {
    const fileUrl = field(body, "RecordUrl") || field(body, "record_url") || field(body, "RecordFile");
    const rawSeconds = field(body, "RecordingDuration") || field(body, "recording_duration");
    const seconds = rawSeconds !== "" && Number.isFinite(Number(rawSeconds)) ? Number(rawSeconds) : null;
    if (call.state === "answered") {
      if (/^https?:\/\//i.test(fileUrl) && !call.recordingSaved) {
        call.recordingSaved = { seconds };
        log(`inbound ${call.id}: the agent's recording is saved${seconds === null ? "" : ` (${seconds}s)`}`);
      }
      return sendXml(res, EMPTY);
    }
    call.voicemailStarted = true;
    const done = url.pathname === "/recording" || field(body, "Event") === "RecordStop";
    if (done && /^https?:\/\//i.test(fileUrl) && !call.voicemail) {
      call.voicemail = { seconds };
      if (call.endedAt) {
        // The missed call was waiting for this: it can be handed out now.
        settleMissed(cfg, call);
      }
      if (call.handedTo === QUEUE) {
        // Queued already but not yet handed to a panel: add the voicemail to it.
        const item = (state.missed.get(call.authId) || []).find(m => m.id === call.id);
        if (item && seconds !== null && seconds >= 2) item.voicemailSeconds = seconds;
      }
    }
  }
  sendXml(res, EMPTY);
}

/* ------------------------------------------------------------------ *
 * Routing
 * ------------------------------------------------------------------ */

const PANEL_ROUTES = new Set([
  "/panel-report", "/login", "/login-sip", "/logout", "/sip-token", "/select-number", "/setup-inbound", "/calls", "/call-state",
  "/inbound-call", "/inbound-call/answered", "/inbound-call/outcome",
]);

/* ------------------------------------------------------------------ *
 * The panel's files
 *
 * Served from panel/ by this process: the softphone page at /, the slot-check
 * page at /slot-check, and their scripts and styles under /static/. Every
 * page carries frame-ancestors, so only Dynamics pages (and the panel itself)
 * can frame it; X-Frame-Options is never set, because it cannot express an
 * allow-list and would block Dynamics. Nothing outside panel/ is reachable.
 * ------------------------------------------------------------------ */

const PANEL_DIR = path.resolve(__dirname, "..", "panel");
const PANEL_PAGES = { "/": "index.html", "/index.html": "index.html", "/slot-check": "slot-check.html" };
const PANEL_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

/**
 * The panel's start-up report: a short stage name and detail, written to the
 * log, so what happened inside the Dynamics frame (which library version, did
 * a session open, which error) can be read on the server. No identity is
 * needed, as it is sent before sign-in; the origin check above keeps it to the
 * panel's own pages, and a cap keeps a looping page from flooding the log.
 */
const REPORT_STAGE = /^[a-z0-9-]{1,40}$/;
const REPORT_CAP_PER_MINUTE = 120;
function handlePanelReport(res, body) {
  const stage = String(body.stage || "");
  const detail = String(body.detail || "").replace(/[\r\n\t]+/g, " ").slice(0, 300);
  if (!REPORT_STAGE.test(stage)) return sendJson(res, 400, { error: "stage must be a short slug." });
  const minute = Math.floor(Date.now() / 60_000);
  if (state.reportMinute !== minute) { state.reportMinute = minute; state.reportCount = 0; }
  if (++state.reportCount <= REPORT_CAP_PER_MINUTE) log(`panel ${stage}: ${detail || "(no detail)"}`);
  res.writeHead(204);
  res.end();
}

function sendPanelFile(cfg, res, relative) {
  const file = path.resolve(PANEL_DIR, relative);
  const ext = path.extname(file).toLowerCase();
  const type = PANEL_TYPES[ext];
  if (!file.startsWith(PANEL_DIR + path.sep) || !type) return sendJson(res, 404, { error: "not found" });
  fs.readFile(file, (err, data) => {
    if (err) return sendJson(res, 404, { error: "not found" });
    res.setHeader("Content-Security-Policy", `frame-ancestors ${cfg.frameAncestors}`);
    // Scripts and styles may be cached briefly; the pages themselves never are.
    if (ext !== ".html") res.setHeader("Cache-Control", "public, max-age=300");
    res.writeHead(200, { "Content-Type": type, "Content-Length": data.length });
    res.end(data);
  });
}

function createServer(cfg = config()) {
  if (!state.sweeper) {
    state.sweeper = setInterval(() => sweep(cfg), 30_000);
    state.sweeper.unref();
  }
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://backend.local");
    const p = url.pathname.replace(/\/+$/, "") || "/";
    const m = req.method;
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    try {
      sweep(cfg);

      if ((m === "GET" || m === "HEAD") && (PANEL_PAGES[p] || p.startsWith("/static/"))) {
        // The page loads are logged (not the files), so the server shows when Dynamics framed the panel.
        if (PANEL_PAGES[p]) log(`panel page ${PANEL_PAGES[p]} served to a frame from ${originOf(req.headers.referer || "") || "an unknown origin"}`);
        return sendPanelFile(cfg, res, PANEL_PAGES[p] || p.slice("/static/".length));
      }

      if (PANEL_ROUTES.has(p)) {
        const origin = req.headers.origin;
        if (origin) {
          if (!originAllowed(origin, cfg.allowedOrigins, originOf(cfg.publicBaseUrl))) {
            if (!state.refusedOrigins.has(origin)) {
              state.refusedOrigins.add(origin);
              warn(`refused a request from ${origin}. If that is your Dynamics panel, add it: ALLOWED_ORIGINS=${origin}`);
            }
            return sendJson(res, 403, { error: "This calling backend does not accept requests from this page." });
          }
          res.setHeader("Access-Control-Allow-Origin", origin);
          res.setHeader("Vary", "Origin");
        }
        if (m === "OPTIONS") {
          res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
          res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
          res.setHeader("Access-Control-Max-Age", "600");
          res.writeHead(204);
          return res.end();
        }
        const raw = m === "POST" ? await readBody(req) : "";
        if (p === "/logout" && m === "POST") return handleLogout(cfg, req, res, raw);
        let body = {};
        if (m === "POST") {
          if (!String(req.headers["content-type"] || "").includes("application/json")) return sendJson(res, 415, { error: "Send JSON." });
          try { body = JSON.parse(raw || "{}") || {}; } catch { return sendJson(res, 400, { error: "That is not JSON." }); }
          if (typeof body !== "object" || Array.isArray(body)) body = {};
        }
        if (p === "/panel-report" && m === "POST") return handlePanelReport(res, body);
        if (p === "/login" && m === "POST") return await handleLogin(cfg, req, res, body);
        if (p === "/login-sip" && m === "POST") return handleLoginSip(cfg, req, res, body);

        const s = requireSession(cfg, req, res);
        if (!s) return;
        if (p === "/sip-token" && m === "POST") return await handleSipToken(cfg, res, s, body);
        if (p === "/select-number" && m === "POST") return handleSelectNumber(cfg, res, s, body);
        if (p === "/setup-inbound" && m === "POST") return await handleSetupInbound(cfg, res, s);
        if (p === "/calls" && m === "POST") return handleCalls(cfg, res, s, body);
        if (p === "/call-state" && m === "GET") return await handleCallState(cfg, res, s, url);
        if (p === "/inbound-call" && m === "GET") return handleInboundCall(cfg, res, s, url);
        if (p === "/inbound-call/answered" && m === "POST") return await handleInboundAnswered(cfg, res, s, body);
        if (p === "/inbound-call/outcome" && m === "POST") return await handleInboundOutcome(cfg, res, s, url, body);
        return sendJson(res, 405, { error: `${m} is not supported on ${p}.` });
      }

      if (p === "/health" && m === "GET") {
        return sendJson(res, 200, { ok: true, app: "vobiz-dynamics365-calling", version: VERSION, webhookSignatures: { mode: cfg.webhookSignature, ...state.stats } });
      }

      // Webhooks. GET or POST: Vobiz uses whichever method the URL was given
      // with, and requests a conference's waitSound with POST.
      if (m !== "GET" && m !== "POST") return sendJson(res, 405, { error: "GET or POST" });
      const raw = m === "POST" ? await readBody(req) : "";
      if (p === "/answer") return await handleAnswer(cfg, req, res, url, raw);
      if (p === "/inbound-answer") return handleInboundAnswer(cfg, req, res, url, raw);
      if (p === "/outbound-join") return handleOutboundJoin(cfg, req, res, url, raw);
      if (p === "/outbound-hangup") return handleOutboundHangup(cfg, req, res, url, raw);
      if (p === "/conf-event") return handleConfEvent(cfg, req, res, url, raw);
      if (p === "/dial-event") return handleDialEvent(cfg, req, res, url, raw);
      if (p === "/dial-status") return handleDialStatus(cfg, req, res, url, raw);
      if (p === "/record-event" || p === "/recording") return handleRecordingCallback(cfg, req, res, url, raw);
      // The agent's hold audio while the destination rings. No side effects, so nothing to verify.
      if (p === "/outbound-wait") return sendXml(res, `<Response><Wait length="3"/></Response>`);
      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      warn(`${m} ${p}: ${err && err.stack ? err.stack : err}`);
      if (!res.headersSent) sendJson(res, err && err.message === "body too large" ? 413 : 500, { error: "Internal error" });
    }
  });
}

function resetState() {
  if (state.sweeper) clearInterval(state.sweeper);
  for (const r of state.outboundRooms.values()) if (r.timer) clearTimeout(r.timer);
  for (const c of state.calls.values()) clearCallTimers(c);
  state = freshState();
}

/** For the tests: route log lines somewhere quieter. */
function setLoggers(logFn, warnFn) {
  logSink = logFn;
  warnSink = warnFn;
}

module.exports = { createServer, config, resetState, setLoggers, originAllowed, originOf, cleanPhone, parseVobizJson, VERSION };

/* v8 ignore start -- the command-line entry point runs as its own process; backend/test/server.test.js starts it as one */
if (require.main === module) {
  try { process.loadEnvFile(path.join(__dirname, ".env")); } catch { /* no .env: the real environment */ }
  const cfg = config();
  if (!/^https:\/\//.test(cfg.publicBaseUrl)) {
    console.error("PUBLIC_BASE_URL must be the public https:// address Vobiz reaches this service at.");
    process.exit(1);
  }
  createServer(cfg).listen(cfg.port, cfg.host, () => {
    log(`Vobiz Calling for Dynamics 365 — calling backend ${VERSION}`);
    log(`listening on ${cfg.host}:${cfg.port}, public at ${cfg.publicBaseUrl}`);
    log(`webhook signatures: ${cfg.webhookSignature}; dial prefixes: ${cfg.dialAllowPrefixes.join(", ") || "any"}`);
    log(`panel origin: ${originOf(cfg.publicBaseUrl)}; extra origins: ${cfg.allowedOrigins.join(", ") || "none"}`);
    log(`frame-ancestors: ${cfg.frameAncestors}`);
  });
}
/* v8 ignore stop */
