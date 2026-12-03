// @vitest-environment node
/**
 * The calling backend, driven end to end against a fake Vobiz REST API that
 * knows two accounts: sign-in and access tokens for any account, both call
 * directions as Vobiz drives them, the missed-call hand-off, and the requests
 * an attacker would try. Every id, number and token here is a fake.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const backend = require("../backend/server.js");

const PUBLIC = "https://calling.test";
const A = "MA_TESTONE01";
const B = "MA_TESTTWO02";
const ACCOUNTS = {
  [A]: { token: "token-account-one", numbers: ["+910000000001", "+910000000002"], outApp: "43919358318796814", inApp: "43919358318796815" },
  [B]: { token: "token-account-two", numbers: ["+910000000003"], outApp: "43919358318796900", inApp: "43919358318796901" },
};
const CUSTOMER = "+910000000077";
const PANEL = PUBLIC;

let vobiz, vobizUrl, fake, apiCalls, server, base, dataDir, logs;

const listen = srv => new Promise(r => srv.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${srv.address().port}`)));
const sleep = ms => new Promise(r => setTimeout(r, ms));

function freshFake() {
  const accounts = {};
  for (const id of Object.keys(ACCOUNTS)) {
    accounts[id] = {
      apps: [{ app_id: "43919358318700777", app_name: "Main IVR", answer_url: "https://ivr.example.com/answer" }],
      numbers: [
        ...ACCOUNTS[id].numbers.map((n, i) => ({ e164: n.slice(1), status: "active", voice_enabled: true, application_id: i === 0 ? "43919358318700777" : null })),
        { e164: "910000000050", status: "inactive", voice_enabled: true },
        { e164: "910000000051", status: "active", voice_enabled: false },
      ],
    };
  }
  // fail: { "<METHOD> <path suffix>": status } makes those requests fail.
  // minted: access tokens handed out so far; mintDelayMs holds each mint's
  // answer back; badToken answers a mint with something that is not a JWT.
  return { accounts, refuseCalls: false, fail: {}, minted: 0, mintDelayMs: 0, badToken: false };
}

/** A fake JWT the way Vobiz shapes one: base64url header, claims and signature. */
const part = obj => Buffer.from(JSON.stringify(obj)).toString("base64url");
const fakeJwt = (claims, n) => `${part({ alg: "HS256", typ: "JWT" })}.${part(claims)}.fakesig${n}`;

beforeAll(async () => {
  vobiz = http.createServer((req, res) => {
    let raw = "";
    req.on("data", c => { raw += c; });
    req.on("end", () => {
      const url = new URL(req.url, "http://x");
      const authId = req.headers["x-auth-id"];
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
      apiCalls.push({ method: req.method, path: url.pathname, query: url.search, raw, body, authId, authToken: req.headers["x-auth-token"] });
      const send = (status, text) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(text); };
      const json = (status, obj) => send(status, JSON.stringify(obj));
      const acct = ACCOUNTS[authId];
      if (!acct || req.headers["x-auth-token"] !== acct.token) return json(401, { error: "auth" });
      const prefix = `/api/v1/Account/${authId}`;
      if (!url.pathname.startsWith(prefix)) return json(403, { error: "wrong account in path" });
      const p = url.pathname.slice(prefix.length);
      const st = fake.accounts[authId];
      const injected = Object.keys(fake.fail).find(k => {
        const [m, suffix] = k.split(" ");
        return req.method === m && (p === suffix || (suffix.endsWith("*") && p.startsWith(suffix.slice(0, -1))));
      });
      if (injected) return json(fake.fail[injected], { error: "injected" });

      if (req.method === "GET" && p === "/numbers") {
        const page = Number(url.searchParams.get("page") || 1);
        const per = Number(url.searchParams.get("per_page") || 20);
        if (page > 1 && fake.fail["GET /numbers?page>1"]) return json(500, { error: "injected" });
        return json(200, { items: st.numbers.slice((page - 1) * per, page * per), page, per_page: per, total: st.numbers.length });
      }
      if (req.method === "GET" && p === "/Application/") {
        // Ids as bare 17-digit integers, the way a careless API would send them.
        const objs = st.apps.map(a => `{"app_id":${a.app_id},"app_name":"${a.app_name}","answer_url":"${a.answer_url}"}`);
        return send(200, `{"objects":[${objs.join(",")}]}`);
      }
      if (req.method === "POST" && p === "/Application/") {
        const app_id = body.answer_url.endsWith("/inbound-answer") ? acct.inApp : acct.outApp;
        st.apps.push({ app_id, app_name: body.app_name, answer_url: body.answer_url });
        return send(201, `{"message":"created","app_id":${app_id}}`);
      }
      if (req.method === "POST" && p === "/JWT/Token/") {
        const n = (fake.minted += 1);
        const reply = () => json(200, { api_id: `api-${n}`, token: fake.badToken ? "not a jwt" : fakeJwt(body, n) });
        if (fake.mintDelayMs) return setTimeout(reply, fake.mintDelayMs);
        return reply();
      }
      if (req.method === "POST" && p.startsWith("/numbers/")) {
        const digits = decodeURIComponent(p.split("/")[2]).replace(/\D/g, "");
        const n = st.numbers.find(x => x.e164 === digits);
        if (n) n.application_id = body.application_id;
        return json(200, { message: "ok" });
      }
      if (req.method === "POST" && p === "/Call/") return fake.refuseCalls ? json(402, { error: "insufficient balance" }) : json(201, { request_uuid: "req-1" });
      if (req.method === "POST" && /^\/Call\/[^/]+\/Record\/$/.test(p)) return json(202, { message: "call recording started", recording_id: "rec-1" });
      if (req.method === "DELETE") {
        if (fake.deleteStatus) return json(fake.deleteStatus, { error: "injected" });
        res.writeHead(204); return res.end();
      }
      json(404, { error: "unmocked" });
    });
  });
  vobizUrl = await listen(vobiz);
});

afterAll(() => new Promise(r => vobiz.close(r)));

function cfgWith(overrides = {}) {
  return {
    ...backend.config({}),
    publicBaseUrl: PUBLIC,
    apiBase: vobizUrl,
    dataDir,
    inboundRingSeconds: 30,
    outboundRingSeconds: 30,
    missedSettleMs: 0,
    voicemailWaitMs: 200,
    ...overrides,
  };
}

async function start(overrides) {
  if (server) await new Promise(r => server.close(r));
  backend.resetState();
  server = backend.createServer(cfgWith(overrides));
  base = await listen(server);
}

beforeEach(async () => {
  fake = freshFake();
  apiCalls = [];
  logs = [];
  backend.setLoggers((...a) => logs.push(a.join(" ")), (...a) => logs.push(a.join(" ")));
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "vfs-backend-"));
  await start();
});

afterEach(async () => {
  // The REST leg of an outbound call is not awaited by /answer; let any still
  // in flight land here rather than in the next test's records.
  await sleep(40);
  if (server) await new Promise(r => server.close(r));
  server = null;
  backend.resetState();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** A request from the panel. */
async function api(p, { method = "GET", body, token, origin = PANEL, headers = {}, raw } = {}) {
  const h = { ...headers };
  if (origin) h.Origin = origin;
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await fetch(`${base}${p}`, { method, headers: h, body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text, headers: res.headers };
}

function signature(p, token, { nonce = crypto.randomBytes(10).toString("hex"), ma = false, v2 = false } = {}) {
  const msg = `${PUBLIC}${p}${v2 ? "" : "."}${nonce}`;
  const sig = crypto.createHmac("sha256", token).update(msg).digest("base64");
  const name = `X-Vobiz-Signature-${ma ? "MA-" : ""}${v2 ? "V2" : "V3"}`;
  return { [name]: sig, [`X-Vobiz-Signature-${v2 ? "V2" : "V3"}-Nonce`]: nonce };
}

/** A webhook from Vobiz, signed with `token` unless told otherwise. */
async function hook(p, fields = {}, { token, query = "", headers = {}, method = "POST" } = {}) {
  const h = { "Content-Type": "application/x-www-form-urlencoded", ...(token ? signature(p, token) : {}), ...headers };
  const url = `${base}${p}${query ? `?${query}` : ""}`;
  const res = await fetch(method === "GET" ? `${url}${query ? "&" : "?"}${new URLSearchParams(fields)}` : url, {
    method, headers: h, body: method === "POST" ? new URLSearchParams(fields).toString() : undefined,
  });
  return { status: res.status, text: await res.text() };
}

async function login(agentId = "fs4012-abc123", authId = A, extra = {}) {
  const r = await api("/login", { method: "POST", body: { agentId, displayName: "Priya S", authId, authToken: ACCOUNTS[authId].token, ...extra } });
  return { ...r, token: r.json && r.json.token, sip: r.json && r.json.sip };
}

const sipUserOf = s => s.user.split("@")[0];
const tokenOf = authId => ACCOUNTS[authId].token;
const restCalls = (method, suffix) => apiCalls.filter(c => c.method === method && c.path.endsWith(suffix));
const xmlRoom = xml => (/>(ob[A-Za-z0-9]+)<\/Conference>/.exec(xml) || [])[1];
/** The backend's reference for an inbound call, from the XML that rang the panels. */
const refOf = xml => (/sipHeaders="CallX-VH=([a-f0-9]{32})"/.exec(xml) || [])[1];
/** The SIP identities an inbound call's XML rings. */
const usersOf = xml => [...xml.matchAll(/<User sipHeaders="CallX-VH=[a-f0-9]{32}">sip:([^@<]+)@registrar\.vobiz\.ai<\/User>/g)].map(m => m[1]);
/** Every access token the backend asked Vobiz for. */
const mints = () => restCalls("POST", "/JWT/Token/");
/** A sign-in's identity is "d365-<12 hex of the agent>-<6 of the sign-in>_<Auth ID>". */
const IDENTITY_RE = /^d365-([0-9a-f]{12})-([a-z0-9]{6})_(MA_[A-Z0-9]+)$/;

describe("health and routing", () => {
  it("answers /health with the signature counts and nothing about accounts", async () => {
    const r = await api("/health", { origin: null });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, webhookSignatures: { mode: "auto" } });
    expect(r.text).not.toMatch(/MA_/);
  });

  it("sends the safe headers on everything", async () => {
    const r = await api("/health", { origin: null });
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("cache-control")).toBe("no-store");
  });

  it("404s an unknown path and 405s a wrong method", async () => {
    expect((await api("/nope", { origin: null })).status).toBe(404);
    expect((await api("/calls", { method: "GET", token: "x" })).status).toBe(401);
    const { token } = await login();
    expect((await api("/calls", { method: "PUT", token })).status).toBe(405);
    expect((await api("/answer", { method: "PUT", origin: null })).status).toBe(405);
  });
});

describe("CORS", () => {
  it("answers the panel's own origin, which is the backend's", async () => {
    for (const origin of [PANEL, PANEL.toUpperCase()]) {
      const r = await api("/login", { method: "OPTIONS", origin });
      expect(r.status).toBe(204);
      expect(r.headers.get("access-control-allow-origin")).toBe(origin);
      expect(r.headers.get("access-control-allow-headers")).toMatch(/Authorization/);
    }
    expect(backend.originOf("https://calling.test/dynamics/")).toBe("https://calling.test");
    expect(backend.originOf("nonsense")).toBe("");
  });

  it("refuses any other page, and says which origin to add", async () => {
    const r = await api("/login", { method: "POST", origin: "https://evil.example", body: {} });
    expect(r.status).toBe(403);
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
    expect(logs.join("\n")).toMatch(/ALLOWED_ORIGINS=https:\/\/evil\.example/);
  });

  it("never answers with a wildcard", async () => {
    const r = await api("/login", { method: "OPTIONS" });
    expect(r.headers.get("access-control-allow-origin")).not.toBe("*");
  });

  it("adds exact and wildcard origins from ALLOWED_ORIGINS", () => {
    const extra = ["http://localhost:10001", "https://*.example.org"];
    expect(backend.originAllowed("http://localhost:10001", extra)).toBe(true);
    expect(backend.originAllowed("https://a.b.example.org", extra)).toBe(true);
    expect(backend.originAllowed("https://example.org", extra)).toBe(false);
    expect(backend.originAllowed("http://localhost:10002", extra)).toBe(false);
    expect(backend.originAllowed("https://evil-example.org", extra)).toBe(false);
    expect(backend.originAllowed("https://calling.test", [], "https://calling.test")).toBe(true);
    expect(backend.originAllowed("https://calling.test.evil", [], "https://calling.test")).toBe(false);
    expect(backend.originAllowed("null", extra)).toBe(false);
    expect(backend.originAllowed("", extra)).toBe(false);
    expect(backend.originAllowed("https://x.example.org", ["ftp://*.example.org"])).toBe(false);
  });
});

describe("signing in with a Vobiz account", () => {
  it("checks the credentials with Vobiz, and refuses ones it rejects", async () => {
    const r = await api("/login", { method: "POST", body: { agentId: "fs1-abc123", authId: A, authToken: "wrong" } });
    expect(r.status).toBe(401);
    expect(r.json.error).toMatch(/did not accept/i);
    expect(r.json.token).toBeUndefined();
  });

  it("refuses incomplete or malformed requests", async () => {
    expect((await api("/login", { method: "POST", body: { authId: A, authToken: "x" } })).status).toBe(400);
    expect((await api("/login", { method: "POST", body: { agentId: "fs1-abc123", authId: A } })).status).toBe(400);
    expect((await api("/login", { method: "POST", body: { agentId: "fs1-abc123", authId: "bad id!", authToken: "x" } })).status).toBe(401);
    expect((await api("/login", { method: "POST", raw: "{nope", headers: { "Content-Type": "application/json" } })).status).toBe(400);
    expect((await api("/login", { method: "POST", raw: "a=b", headers: { "Content-Type": "application/x-www-form-urlencoded" } })).status).toBe(415);
  });

  it("refuses to sign anyone in without a public HTTPS address", async () => {
    await start({ publicBaseUrl: "" });
    // With no public address the backend has no origin of its own, so a page
    // is refused outright; a request with no Origin reaches the explanation.
    expect((await login()).status).toBe(403);
    const r = await api("/login", { method: "POST", origin: null, body: { agentId: "fs4012-abc123", displayName: "Priya S", authId: A, authToken: ACCOUNTS[A].token } });
    expect(r.status).toBe(500);
    expect(r.json.error).toMatch(/PUBLIC_BASE_URL/);
  });

  it("returns the sign-in's own SIP identity and an access token: no password, no endpoint", async () => {
    const r = await login();
    expect(r.status).toBe(200);
    expect(r.json.token).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.keys(r.sip).sort()).toEqual(["accessToken", "accessTokenExpiresAt", "user"]);
    expect(r.sip.user).toMatch(/^d365-[0-9a-f]{12}-[a-z0-9]{6}_MA_TESTONE01@registrar\.vobiz\.ai$/);
    const [mint] = mints();
    expect(r.sip.accessToken).toBe(fakeJwt(mint.body, 1));
    expect(r.sip.accessTokenExpiresAt).toBe(mint.body.exp);
    expect(r.text).not.toMatch(/password/i);
    // Nothing is created or changed for the line in the customer's account.
    expect(apiCalls.filter(c => /\/Endpoint\//.test(c.path))).toHaveLength(0);
    expect(fs.existsSync(path.join(dataDir, "endpoints.json"))).toBe(false);
  });

  it("mints the token with the account's own credentials and exactly the claims Vobiz needs", async () => {
    const before = Math.floor(Date.now() / 1000);
    const r = await login();
    const after = Math.floor(Date.now() / 1000);
    const [mint] = mints();
    expect(mints()).toHaveLength(1);
    expect(mint.path).toBe(`/api/v1/Account/${A}/JWT/Token/`);
    expect([mint.authId, mint.authToken]).toEqual([A, tokenOf(A)]);
    const c = mint.body;
    expect(Object.keys(c).sort()).toEqual(["app", "exp", "iss", "nbf", "per", "sub"]);
    expect(c.iss).toBe(A);
    expect(c.sub).toMatch(/^d365-[0-9a-f]{12}-[a-z0-9]{6}$/);
    expect(c.sub).toMatch(/^[A-Za-z0-9_-]{1,50}$/);
    // A minute in the past: a registrar clock a second behind refused nbf = now.
    expect(c.nbf).toBeGreaterThanOrEqual(before - 60);
    expect(c.nbf).toBeLessThanOrEqual(after - 60);
    expect(c.exp - c.nbf).toBe(900);
    // Always an app, as a string: all 17 digits of the application at /answer.
    expect(c.app).toBe(ACCOUNTS[A].outApp);
    expect(mint.raw).toContain(`"app":"${ACCOUNTS[A].outApp}"`);
    expect(c.per).toEqual({ voice: { incoming_allow: true, outgoing_allow: true } });
    expect(sipUserOf(r.sip)).toBe(`${c.sub}_${A}`);
  });

  it("names the agent in the identity by a hash of the account and agent, never the agent id itself", async () => {
    const r = await login("fs4012-abc123");
    const [, agentPart] = IDENTITY_RE.exec(sipUserOf(r.sip));
    expect(agentPart).toBe(crypto.createHash("sha256").update(`${A}\nfs4012-abc123`).digest("hex").slice(0, 12));
    expect(r.sip.user).not.toContain("4012");
  });

  it("points the token at the application answering at /answer, never the inbound one", async () => {
    fake.accounts[A].apps.push(
      { app_id: ACCOUNTS[A].inApp, app_name: "VobizDynamics365_in", answer_url: `${PUBLIC}/inbound-answer` },
      { app_id: "43919358318796899", app_name: "Renamed by an admin", answer_url: `${PUBLIC}/answer` },
    );
    await login();
    expect(mints()[0].body.app).toBe("43919358318796899");
    expect(restCalls("POST", "/Application/")).toHaveLength(0);
  });

  it("lasts JWT_TTL_SECONDS from its nbf", async () => {
    await start({ jwtTtlSeconds: 3600 });
    const r = await login();
    const c = mints()[0].body;
    expect(c.exp - c.nbf).toBe(3600);
    expect(r.sip.accessTokenExpiresAt).toBe(c.exp);
  });

  it("lists only numbers that can carry a call", async () => {
    const r = await login();
    expect(r.json.numbers).toEqual(ACCOUNTS[A].numbers);
    expect(r.json.selected).toBe(ACCOUNTS[A].numbers[0]);
  });

  it("keeps 17-digit application ids exact", async () => {
    await login();
    const created = fake.accounts[A].apps.find(a => a.app_name === "VobizDynamics365");
    expect(created.app_id).toBe("43919358318796814");
    expect(backend.parseVobizJson('{"app_id":43919358318796814}').app_id).toBe("43919358318796814");
  });

  it("gives every sign-in an identity of its own: per agent, and new each time", async () => {
    const one = await login("fs1-abc123");
    const two = await login("fs2-abc123");
    const again = await login("fs1-abc123");
    const [a, b, c] = [one, two, again].map(s => IDENTITY_RE.exec(sipUserOf(s.sip)));
    for (const m of [a, b, c]) expect(m[3]).toBe(A);
    // Another agent: another agent part.
    expect(b[1]).not.toBe(a[1]);
    // The same agent signing in again: the same agent part, a new sign-in part,
    // and a token of its own.
    expect(c[1]).toBe(a[1]);
    expect(c[2]).not.toBe(a[2]);
    expect(again.sip.accessToken).not.toBe(one.sip.accessToken);
    expect(mints()).toHaveLength(3);
  });

  it("signs the agent's previous session out, and tells that panel why", async () => {
    const one = await login();
    await login();
    const r = await api("/inbound-call", { token: one.token });
    expect(r.status).toBe(401);
    expect(r.json.code).toBe("replaced");
    expect(r.json.error).toMatch(/another tab/i);
  });

  it("limits sign-in attempts", async () => {
    let last;
    for (let i = 0; i < 9; i += 1) last = await api("/login", { method: "POST", body: { agentId: "fs1-abc123", authId: A, authToken: `wrong${i}` } });
    expect(last.status).toBe(429);
    for (let i = 0; i < 12; i += 1) last = await api("/login", { method: "POST", body: { agentId: "fs1-abc123", authId: B, authToken: `wrong${i}` } });
    expect(last.status).toBe(429);
    expect(last.json.error).toMatch(/too many/i);
  });

  it("reports Vobiz being unreachable as such, not as bad credentials", async () => {
    await start({ apiBase: "http://127.0.0.1:1" });
    const r = await login();
    expect(r.status).toBe(502);
  });
});

describe("sessions", () => {
  it("require the bearer token on every panel route", async () => {
    const routes = [
      ["GET", "/inbound-call"], ["POST", "/inbound-call/answered"], ["POST", "/inbound-call/outcome"],
      ["POST", "/calls"], ["POST", "/select-number"], ["POST", "/setup-inbound"], ["GET", "/call-state"], ["POST", "/sip-token"],
    ];
    for (const [method, p] of routes) {
      const r = await api(p, { method, body: method === "POST" ? {} : undefined });
      expect(r.status).toBe(401);
      expect(r.json.code).toBe("signed-out");
    }
    const r = await api("/inbound-call", { token: "f".repeat(64) });
    expect(r.status).toBe(401);
  });

  it("end on sign-out, with nothing to change in Vobiz: the token simply lapses", async () => {
    const { token } = await login();
    const before = apiCalls.length;
    const out = await api("/logout", { method: "POST", token });
    expect(out.json.ok).toBe(true);
    expect((await api("/inbound-call", { token })).json.code).toBe("signed-out");
    await sleep(50);
    expect(apiCalls.length).toBe(before);
  });

  it("end on a closing tab's beacon, which carries the token in its body", async () => {
    const { token } = await login();
    const r = await api("/logout", { method: "POST", raw: JSON.stringify({ token }), headers: { "Content-Type": "text/plain" } });
    expect(r.status).toBe(200);
    expect((await api("/inbound-call", { token })).status).toBe(401);
    // Anything else in a beacon is ignored.
    expect((await api("/logout", { method: "POST", raw: "garbage", headers: { "Content-Type": "text/plain" } })).status).toBe(200);
  });

  it("expire when idle, and the account's token leaves memory with the last one", async () => {
    await start({ sessionIdleMs: 150 });
    const { token } = await login();
    await sleep(250);
    const r = await api("/inbound-call", { token });
    expect(r.status).toBe(401);
    expect(r.json.code).toBe("expired");
    expect(logs.join("\n")).toMatch(/Auth Token dropped from memory/);
  });

  it("keep a busy panel signed in", async () => {
    await start({ sessionIdleMs: 200 });
    const { token } = await login();
    for (let i = 0; i < 4; i += 1) {
      await sleep(80);
      expect((await api("/sip-token", { method: "POST", token, body: {} })).status).toBe(200);
    }
  });

  it("stay signed in between token renewals, with nothing polling: the idle limit is never shorter than a token's life", () => {
    // The panel's renewals, a minute before each token expires, are all it
    // sends while it waits for calls.
    expect(backend.config({ SESSION_IDLE_MINUTES: "5", JWT_TTL_SECONDS: "3600" }).sessionIdleMs).toBe((3600 + 300) * 1000);
    expect(backend.config({ SESSION_IDLE_MINUTES: "5" }).sessionIdleMs).toBe((900 + 300) * 1000);
    expect(backend.config({ SESSION_IDLE_MINUTES: "180" }).sessionIdleMs).toBe(180 * 60_000);
  });
});

/*
 * POST /sip-token: the panel renews its access token here a minute before it
 * expires, and with {"renew": true} when the registrar refuses it.
 */
describe("renewing the access token", () => {
  afterEach(() => vi.useRealTimers());

  const renew = (token, body = {}) => api("/sip-token", { method: "POST", token, body });
  /** Move the clock on, as far as the backend can tell. */
  const later = seconds => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + seconds * 1000 });
  };

  it("needs the session token", async () => {
    const r = await api("/sip-token", { method: "POST", body: {} });
    expect(r.status).toBe(401);
    expect(r.json.code).toBe("signed-out");
    expect(r.text).not.toMatch(/accessToken/);
  });

  it("hands back the token the session has while it has more than two minutes left", async () => {
    const { token, sip } = await login();
    const r = await renew(token);
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ sip, missed: [] });
    expect(mints()).toHaveLength(1);
  });

  it("mints a new one, for the same identity, once two minutes or less are left", async () => {
    const { token, sip } = await login();
    // Minted with nbf a minute back, so it has 840 s left: 721 s on, 119 s.
    later(721);
    const r = await renew(token);
    expect(r.status).toBe(200);
    expect(r.json.sip.user).toBe(sip.user);
    expect(r.json.sip.accessToken).not.toBe(sip.accessToken);
    expect(r.json.sip.accessTokenExpiresAt).toBeGreaterThan(sip.accessTokenExpiresAt);
    const [first, second] = mints().map(m => m.body);
    expect(second.sub).toBe(first.sub);
    expect(second.app).toBe(first.app);
    expect(second.exp - second.nbf).toBe(900);
    // The new one is the session's from now on.
    expect((await renew(token)).json).toEqual(r.json);
    expect(mints()).toHaveLength(2);
  });

  it("mints a new one when asked to renew, but only once in ten seconds", async () => {
    const { token, sip } = await login();
    const forced = await renew(token, { renew: true });
    expect(forced.json.sip.accessToken).not.toBe(sip.accessToken);
    // Asked again at once: the one just minted.
    const again = await renew(token, { renew: true });
    expect(again.json).toEqual(forced.json);
    expect(mints()).toHaveLength(2);
    later(11);
    const third = await renew(token, { renew: true });
    expect(third.json.sip.accessToken).not.toBe(forced.json.sip.accessToken);
    expect(mints()).toHaveLength(3);
  });

  it("mints one token for requests that arrive while it is being minted", async () => {
    const { token } = await login();
    later(800);
    fake.mintDelayMs = 80;
    const [a, b] = await Promise.all([renew(token), renew(token, { renew: true })]);
    expect(a.status).toBe(200);
    expect(b.json).toEqual(a.json);
    expect(mints()).toHaveLength(2);
  });

  it("says why when Vobiz will not mint one, and keeps the session and its token", async () => {
    const { token, sip } = await login();
    fake.fail = { "POST /JWT/Token/": 503 };
    const r = await renew(token, { renew: true });
    expect(r.status).toBe(502);
    expect(r.json.error).toBe("Could not renew this panel's access token: Vobiz returned 503 minting an access token.");
    expect(logs.join("\n")).toMatch(/renewing the access token of "fs4012-abc123" failed: Vobiz returned 503/);
    fake.fail = {};
    const still = await renew(token);
    expect(still.status).toBe(200);
    expect(still.json.sip.accessToken).toBe(sip.accessToken);
  });

  it("does not hand out a token minted for a session that ended meanwhile", async () => {
    const { token } = await login();
    fake.mintDelayMs = 80;
    const pending = renew(token, { renew: true });
    await sleep(20);
    await api("/logout", { method: "POST", token });
    const r = await pending;
    expect(r.status).toBe(401);
    expect(r.json.code).toBe("signed-out");
    expect(r.text).not.toMatch(/accessToken/);
  });

  it("is refused to SIP direct, which has no token", async () => {
    const { json } = await api("/login-sip", { method: "POST", body: { agentId: "fs9-abc123", sipUser: "play123", callerId: "+910000000003" } });
    const r = await renew(json.token);
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/SIP direct/);
    expect(apiCalls).toHaveLength(0);
  });

  it("is a panel route: CORS-checked, and POST only", async () => {
    const { token } = await login();
    expect((await api("/sip-token", { method: "POST", token, body: {}, origin: "https://evil.example" })).status).toBe(403);
    expect((await api("/sip-token", { method: "OPTIONS" })).status).toBe(204);
    expect((await api("/sip-token", { token })).status).toBe(405);
  });
});

/*
 * /answer carries out a call only for the live session whose identity it
 * comes from: a token cannot be revoked, so a tab left open after a sign-out,
 * or a leaked token, still registers until it expires — and must get nothing.
 */
describe("the line's identity", () => {
  it("is accepted at /answer, \"_\" and \"-\" and all", async () => {
    const { token, sip } = await login();
    expect(sipUserOf(sip)).toMatch(IDENTITY_RE);
    const { answer } = await placeCall(token, sipUserOf(sip));
    expect(answer.text).toMatch(/<Conference stayAlone="true"/);
  });

  it("is refused once its session is signed out, even with a reference it was given", async () => {
    const { token, sip } = await login();
    const asked = await api("/calls", { method: "POST", token, body: { to: CUSTOMER } });
    await api("/logout", { method: "POST", token });
    const r = await hook("/answer", { CallUUID: "stale-1", From: `sip:${sipUserOf(sip)}@registrar.vobiz.ai`, To: "910000000077", "X-VH-Call-Ref": asked.json.ref }, { token: tokenOf(A) });
    expect(r.text).toMatch(/not started from the Vobiz panel/);
    expect(logs.join("\n")).toMatch(new RegExp(`a call from SIP user "${sipUserOf(sip)}" that no signed-in panel asked for`));
    await sleep(20);
    expect(restCalls("POST", "/Call/")).toHaveLength(0);
  });

  it("of a replaced session is refused, and the new one cannot use the old one's reference", async () => {
    const old = await login();
    const asked = await api("/calls", { method: "POST", token: old.token, body: { to: CUSTOMER } });
    const now = await login();
    expect(sipUserOf(now.sip)).not.toBe(sipUserOf(old.sip));
    for (const sip of [old.sip, now.sip]) {
      const r = await hook("/answer", { CallUUID: `leg-${sipUserOf(sip)}`, From: `sip:${sipUserOf(sip)}@registrar.vobiz.ai`, To: "910000000077", "X-VH-Call-Ref": asked.json.ref }, { token: tokenOf(A) });
      expect(r.text).toMatch(/not started from the Vobiz panel/);
    }
    // The new sign-in's own calls go through.
    expect((await placeCall(now.token, sipUserOf(now.sip))).answer.text).toMatch(/<Conference/);
  });

  it("is rung for inbound calls only while its session is live", async () => {
    const one = await login("fs1-abc123");
    expect(usersOf((await callIn({ callUuid: "live-1" })).text)).toEqual([sipUserOf(one.sip)]);
    await api("/logout", { method: "POST", token: one.token });
    const two = await login("fs2-abc123");
    expect(usersOf((await callIn({ callUuid: "live-2" })).text)).toEqual([sipUserOf(two.sip)]);
  });
});

describe("caller ID and inbound routing", () => {
  it("lets the agent pick only the account's own numbers", async () => {
    const { token } = await login();
    expect((await api("/select-number", { method: "POST", token, body: { number: "+910000000002" } })).json.selected).toBe("+910000000002");
    expect((await api("/select-number", { method: "POST", token, body: { number: "+910000000003" } })).status).toBe(400);
  });

  it("remembers the agent's pick for their next sign-in", async () => {
    const { token } = await login();
    await api("/select-number", { method: "POST", token, body: { number: "+910000000002" } });
    const again = await login();
    expect(again.json.selected).toBe("+910000000002");
  });

  it("remembers the agent's pick across a restart of the backend", async () => {
    const { token } = await login();
    await api("/select-number", { method: "POST", token, body: { number: "+910000000002" } });
    await start();
    expect((await login()).json.selected).toBe("+910000000002");
    // Another agent of the account has no pick, so starts on the first number.
    expect((await login("fs2-abc123")).json.selected).toBe("+910000000001");
  });

  it("starts an agent with no pick on a number routed here, so call-backs reach the team", async () => {
    fake.accounts[A].apps.push({ app_id: ACCOUNTS[A].inApp, app_name: "VobizDynamics365_in", answer_url: `${PUBLIC}/inbound-answer` });
    fake.accounts[A].numbers[1].application_id = ACCOUNTS[A].inApp;
    expect((await login()).json.selected).toBe("+910000000002");
  });

  it("ignores a remembered pick that is no longer on the account", async () => {
    const { token } = await login();
    await api("/select-number", { method: "POST", token, body: { number: "+910000000002" } });
    await start();
    fake.accounts[A].numbers.splice(1, 1);
    expect((await login()).json.selected).toBe("+910000000001");
  });

  it("never moves a number off another application, and says which one has it", async () => {
    const { token } = await login();
    for (const body of [{}, { confirm: true }]) {
      const r = await api("/setup-inbound", { method: "POST", token, body });
      expect(r.status).toBe(409);
      expect(r.json).toMatchObject({
        code: "in-use",
        number: "+910000000001",
        currentApplication: { id: "43919358318700777", name: "Main IVR" },
        inboundApplication: { id: ACCOUNTS[A].inApp, name: "VobizDynamics365_in" },
      });
      expect(r.json.error).toMatch(/Nothing was changed/);
    }
    expect(restCalls("POST", "/application")).toHaveLength(0);
    expect(fake.accounts[A].numbers[0].application_id).toBe("43919358318700777");
    expect(fs.existsSync(path.join(dataDir, "inbound.json"))).toBe(false);
  });

  it("routes a number that is on no application straight away, and remembers who owns it", async () => {
    const { token } = await login();
    await api("/select-number", { method: "POST", token, body: { number: "+910000000002" } });
    const r = await api("/setup-inbound", { method: "POST", token, body: {} });
    expect(r.json).toEqual({ number: "+910000000002", applicationId: ACCOUNTS[A].inApp, alreadyHere: false });
    const attach = restCalls("POST", "/application")[0];
    expect(attach.path).toBe(`/api/v1/Account/${A}/numbers/%2B910000000002/application`);
    expect(attach.body).toEqual({ application_id: ACCOUNTS[A].inApp });
    const owners = JSON.parse(fs.readFileSync(path.join(dataDir, "inbound.json"), "utf8"));
    expect(owners["910000000002"].authId).toBe(A);
  });

  it("says when a number already rings here, without attaching it again", async () => {
    const { token } = await login();
    await api("/select-number", { method: "POST", token, body: { number: "+910000000002" } });
    await api("/setup-inbound", { method: "POST", token, body: {} });
    const again = await api("/setup-inbound", { method: "POST", token, body: {} });
    expect(again.json).toMatchObject({ number: "+910000000002", alreadyHere: true });
    expect(restCalls("POST", "/application")).toHaveLength(1);
  });

  it("learns at sign-in a number an admin routed here in the Vobiz Console", async () => {
    fake.accounts[A].apps.push({ app_id: ACCOUNTS[A].inApp, app_name: "VobizDynamics365_in", answer_url: `${PUBLIC}/inbound-answer` });
    fake.accounts[A].numbers[1].application_id = ACCOUNTS[A].inApp;
    const { token } = await login();
    const owners = JSON.parse(fs.readFileSync(path.join(dataDir, "inbound.json"), "utf8"));
    expect(owners["910000000002"].authId).toBe(A);
    expect(owners["910000000001"]).toBeUndefined();

    // So with everyone signed out, a caller still reaches voicemail rather than "cannot take calls".
    await api("/logout", { method: "POST", token });
    await sleep(20);
    const r = await callIn({ to: "+910000000002", callUuid: "console-1", token: null });
    expect(r.text).toMatch(/leave a message after the beep/);
  });

  it("forgets a number an admin moved to another application", async () => {
    const { token } = await login();
    await api("/select-number", { method: "POST", token, body: { number: "+910000000002" } });
    await api("/setup-inbound", { method: "POST", token, body: {} });
    fake.accounts[A].numbers[1].application_id = "43919358318700777";
    await login();
    const owners = JSON.parse(fs.readFileSync(path.join(dataDir, "inbound.json"), "utf8"));
    expect(owners["910000000002"]).toBeUndefined();
  });

  it("is an account-level change that SIP direct cannot make", async () => {
    const { json } = await api("/login-sip", { method: "POST", body: { agentId: "fs1-abc123", sipUser: "play123", callerId: "+910000000001" } });
    expect((await api("/setup-inbound", { method: "POST", token: json.token, body: {} })).status).toBe(400);
    expect((await api("/select-number", { method: "POST", token: json.token, body: { number: "+910000000001" } })).status).toBe(400);
    expect((await api("/inbound-call", { token: json.token })).status).toBe(404);
  });
});

/** Ask for a call, then have Vobiz fetch /answer for the browser's INVITE. */
async function placeCall(token, sipUser, to = CUSTOMER, { callUuid = "agent-leg-1", record = false } = {}) {
  const asked = await api("/calls", { method: "POST", token, body: { to, record } });
  const answer = await hook("/answer", {
    CallUUID: callUuid, From: `sip:${sipUser}@registrar.vobiz.ai`, To: to.slice(1), "X-VH-Call-Ref": asked.json.ref,
  }, { token: tokenOf(A) });
  return { ref: asked.json.ref, asked, answer };
}

describe("outbound calls", () => {
  it("only go out when the panel asked for them", async () => {
    const { sip } = await login();
    const r = await hook("/answer", { CallUUID: "x1", From: `sip:${sipUserOf(sip)}@registrar.vobiz.ai`, To: "910000000077" }, { token: tokenOf(A) });
    expect(r.text).toMatch(/not started from the Vobiz panel/);
    expect(restCalls("POST", "/Call/")).toHaveLength(0);
  });

  it("put the agent in a room and dial the destination into it, from the agent's number", async () => {
    const { token, sip } = await login();
    const { answer } = await placeCall(token, sipUserOf(sip));
    expect(answer.text).toMatch(/<Conference stayAlone="true"/);
    expect(answer.text).not.toMatch(/<Record/);
    await sleep(30);
    const call = restCalls("POST", "/Call/")[0];
    expect(call.body).toMatchObject({ from: "+910000000001", to: "910000000077", answer_method: "GET", hangup_method: "POST" });
    expect(call.body.answer_url).toBe(`${PUBLIC}/outbound-join?room=${xmlRoom(answer.text)}`);
  });

  it("record only when the agent asked", async () => {
    const { token, sip } = await login();
    const { answer } = await placeCall(token, sipUserOf(sip), CUSTOMER, { record: true });
    expect(answer.text).toMatch(/<Record recordSession="true"[^>]*\/>\s*<Conference/);
  });

  it("record the whole call, not Vobiz's default first minute", async () => {
    // Without maxLength, Vobiz stops even a recordSession recording at 60 seconds.
    const { token, sip } = await login();
    const { answer } = await placeCall(token, sipUserOf(sip), CUSTOMER, { record: true });
    expect(answer.text.match(/<Record [^>]*\/>/g)).toEqual([expect.stringContaining('maxLength="14400"')]);
  });

  it("refuse a reference used by another SIP user, or for another number", async () => {
    const one = await login("fs1-abc123");
    const two = await login("fs2-abc123");
    const asked = await api("/calls", { method: "POST", token: one.token, body: { to: CUSTOMER } });
    const stolen = await hook("/answer", { CallUUID: "x2", From: `sip:${sipUserOf(two.sip)}@registrar.vobiz.ai`, To: "910000000077", "X-VH-Call-Ref": asked.json.ref }, { token: tokenOf(A) });
    expect(stolen.text).toMatch(/not started from the Vobiz panel/);
    const swapped = await hook("/answer", { CallUUID: "x3", From: `sip:${sipUserOf(one.sip)}@registrar.vobiz.ai`, To: "910000000098", "X-VH-Call-Ref": asked.json.ref }, { token: tokenOf(A) });
    expect(swapped.text).toMatch(/could not be dialled/);
    await sleep(30);
    expect(restCalls("POST", "/Call/")).toHaveLength(0);
  });

  it("accept the destination without its country code", async () => {
    const { token, sip } = await login();
    const asked = await api("/calls", { method: "POST", token, body: { to: CUSTOMER } });
    const r = await hook("/answer", { CallUUID: "x4", From: `sip:${sipUserOf(sip)}@registrar.vobiz.ai`, To: "sip:0000000077@registrar.vobiz.ai", "SIPHeader_X-VH-Call-Ref": asked.json.ref }, { token: tokenOf(A) });
    expect(r.text).toMatch(/<Conference/);
  });

  it("answer a repeated fetch for the same leg the same way, dialling once", async () => {
    const { token, sip } = await login();
    const { ref, answer } = await placeCall(token, sipUserOf(sip));
    const again = await hook("/answer", { CallUUID: "agent-leg-1", From: `sip:${sipUserOf(sip)}@registrar.vobiz.ai`, To: "910000000077", "X-VH-Call-Ref": ref }, { token: tokenOf(A) });
    expect(again.text).toBe(answer.text);
    await sleep(30);
    expect(restCalls("POST", "/Call/")).toHaveLength(1);
  });

  it("refuse destinations outside DIAL_ALLOW_PREFIXES, and anything that is not a number", async () => {
    await start({ dialAllowPrefixes: ["+91"] });
    const { token } = await login();
    expect((await api("/calls", { method: "POST", token, body: { to: "+14155550123" } })).status).toBe(403);
    expect((await api("/calls", { method: "POST", token, body: { to: "12345" } })).status).toBe(400);
    expect((await api("/calls", { method: "POST", token, body: { to: CUSTOMER } })).status).toBe(200);
  });

  it("are rate limited per session", async () => {
    const { token } = await login();
    let last;
    for (let i = 0; i < 21; i += 1) last = await api("/calls", { method: "POST", token, body: { to: CUSTOMER } });
    expect(last.status).toBe(429);
  });

  it("report the moment the destination answers, and only to the agent who placed them", async () => {
    const one = await login("fs1-abc123");
    const two = await login("fs2-abc123");
    const { ref, answer } = await placeCall(one.token, sipUserOf(one.sip));
    const room = xmlRoom(answer.text);
    let state = await api(`/call-state?ref=${ref}`, { token: one.token });
    expect(state.json.call).toMatchObject({ outcome: "ringing", answeredAt: null, callUuid: "agent-leg-1" });
    const join = await hook("/outbound-join", { CallUUID: "dest-leg" }, { token: tokenOf(A), query: `room=${room}` });
    expect(join.text).toMatch(/<Conference startConferenceOnEnter="true"/);
    state = await api(`/call-state?ref=${ref}`, { token: one.token });
    expect(state.json.call.outcome).toBe("answered");
    expect(state.json.call.answeredAt).toBeGreaterThan(0);
    expect(state.json.now).toBeGreaterThan(0);
    expect((await api(`/call-state?ref=${ref}`, { token: two.token })).status).toBe(404);
    expect((await api("/call-state?ref=nope", { token: one.token })).status).toBe(404);
  });

  // The panel asks through Freshworks' request method, 50 requests a minute
  // for a whole Freshsales account, so it lets the backend hold its answer.
  it("hold a /call-state answer with ?wait= until the destination answers", async () => {
    const { token, sip } = await login();
    const { ref, answer } = await placeCall(token, sipUserOf(sip));
    const asked = Date.now();
    const pending = api(`/call-state?ref=${ref}&wait=5`, { token });
    await sleep(300);
    await hook("/outbound-join", { CallUUID: "dest-leg" }, { token: tokenOf(A), query: `room=${xmlRoom(answer.text)}` });
    expect((await pending).json.call.outcome).toBe("answered");
    expect(Date.now() - asked).toBeLessThan(2000);
  });

  it("hold it until the call ends, or the wait runs out", async () => {
    const { token, sip } = await login();
    const { ref, answer } = await placeCall(token, sipUserOf(sip));
    let asked = Date.now();
    expect((await api(`/call-state?ref=${ref}&wait=1`, { token })).json.call.outcome).toBe("ringing");
    expect(Date.now() - asked).toBeGreaterThanOrEqual(900);
    asked = Date.now();
    const pending = api(`/call-state?ref=${ref}&wait=5`, { token });
    await sleep(300);
    await hook("/outbound-hangup", { HangupCause: "USER_BUSY" }, { token: tokenOf(A), query: `room=${xmlRoom(answer.text)}` });
    expect((await pending).json.call.outcome).toBe("busy");
    expect(Date.now() - asked).toBeLessThan(2000);
  });

  it("answer /call-state at once without a usable ?wait=, as before", async () => {
    const { token, sip } = await login();
    const { ref } = await placeCall(token, sipUserOf(sip));
    const asked = Date.now();
    expect((await api(`/call-state?ref=${ref}`, { token })).json.call.outcome).toBe("ringing");
    expect((await api(`/call-state?ref=${ref}&wait=soon`, { token })).json.call.outcome).toBe("ringing");
    expect((await api(`/call-state?ref=${ref}&wait=-3`, { token })).json.call.outcome).toBe("ringing");
    expect(Date.now() - asked).toBeLessThan(500);
  });

  it("stop holding /call-state for a session that has ended", async () => {
    const { token, sip } = await login();
    const { ref } = await placeCall(token, sipUserOf(sip));
    const asked = Date.now();
    const pending = api(`/call-state?ref=${ref}&wait=5`, { token });
    await sleep(300);
    await api("/logout", { method: "POST", token });
    expect((await pending).status).toBe(200);
    expect(Date.now() - asked).toBeLessThan(2000);
  });

  it("let a held /call-state go when the asker gives up", async () => {
    const { token, sip } = await login();
    const { ref } = await placeCall(token, sipUserOf(sip));
    const controller = new AbortController();
    const pending = fetch(`${base}/call-state?ref=${ref}&wait=3`, { headers: { Authorization: `Bearer ${token}`, Origin: PANEL }, signal: controller.signal })
      .then(() => "answered", () => "gave up");
    await sleep(200);
    controller.abort();
    expect(await pending).toBe("gave up");
    await sleep(400);
    // Its place was freed: four more can be held at once.
    const held = [1, 2, 3, 4].map(() => api(`/call-state?ref=${ref}&wait=1`, { token }));
    const asked = Date.now();
    await Promise.all(held);
    expect(Date.now() - asked).toBeGreaterThanOrEqual(900);
    expect(logs.join("\n")).not.toMatch(/Internal error|ERR_/);
  });

  it("count the second member entering the room as an answer too", async () => {
    const { token, sip } = await login();
    const { ref, answer } = await placeCall(token, sipUserOf(sip));
    const room = xmlRoom(answer.text);
    await hook("/conf-event", { ConferenceAction: "enter", CallUUID: "agent-leg-1" }, { token: tokenOf(A), query: `room=${room}&role=agent` });
    await hook("/conf-event", { ConferenceAction: "enter", CallUUID: "dest-leg" }, { token: tokenOf(A), query: `room=${room}&role=destination` });
    expect((await api(`/call-state?ref=${ref}`, { token })).json.call.outcome).toBe("answered");
    await hook("/conf-event", { ConferenceAction: "exit", CallUUID: "dest-leg" }, { token: tokenOf(A), query: `room=${room}&role=destination` });
    await hook("/conf-event", { ConferenceAction: "exit", CallUUID: "agent-leg-1" }, { token: tokenOf(A), query: `room=${room}&role=agent` });
    expect((await api(`/call-state?ref=${ref}`, { token })).json.call.endedAt).toBeGreaterThan(0);
  });

  it("release the agent when the destination is busy", async () => {
    const { token, sip } = await login();
    const { ref, answer } = await placeCall(token, sipUserOf(sip));
    const room = xmlRoom(answer.text);
    await hook("/outbound-hangup", { HangupCause: "USER_BUSY" }, { token: tokenOf(A), query: `room=${room}` });
    expect(restCalls("DELETE", `/Conference/${room}/`)).toHaveLength(1);
    expect((await api(`/call-state?ref=${ref}`, { token })).json.call.outcome).toBe("busy");
    // A destination that answers after all is not seated in a closed room.
    expect((await hook("/outbound-join", {}, { token: tokenOf(A), query: `room=${room}` })).text).toMatch(/<Hangup\/>/);
  });

  it("stop ringing the destination when the agent hangs up first", async () => {
    const { token, sip } = await login();
    const { ref, answer } = await placeCall(token, sipUserOf(sip));
    const room = xmlRoom(answer.text);
    const r = await hook("/answer", { Event: "Hangup", CallUUID: "agent-leg-1", HangupCause: "ORIGINATOR_CANCEL" }, { token: tokenOf(A) });
    expect(r.text).toMatch(/<Response><\/Response>/);
    expect(restCalls("DELETE", `/Conference/${room}/`)).toHaveLength(1);
    expect((await api(`/call-state?ref=${ref}`, { token })).json.call.outcome).toBe("cancelled");
  });

  it("give up when nobody answers", async () => {
    await start({ outboundRingSeconds: -4.9 });
    const { token, sip } = await login();
    const { ref, answer } = await placeCall(token, sipUserOf(sip));
    await sleep(250);
    expect(restCalls("DELETE", `/Conference/${xmlRoom(answer.text)}/`)).toHaveLength(1);
    expect((await api(`/call-state?ref=${ref}`, { token })).json.call.outcome).toBe("no-answer");
  });

  it("end the agent's wait when Vobiz refuses to dial", async () => {
    fake.refuseCalls = true;
    const { token, sip } = await login();
    const { ref, answer } = await placeCall(token, sipUserOf(sip));
    await sleep(50);
    expect(restCalls("DELETE", `/Conference/${xmlRoom(answer.text)}/`)).toHaveLength(1);
    expect((await api(`/call-state?ref=${ref}`, { token })).json.call.outcome).toBe("failed");
  });
});

describe("SIP direct", () => {
  async function loginSip(body = {}) {
    return api("/login-sip", { method: "POST", body: { agentId: "fs9-abc123", displayName: "Sam", sipUser: "play123456789", callerId: "+910000000003", ...body } });
  }

  it("signs in without any credential reaching the backend", async () => {
    const r = await loginSip();
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ mode: "sip", selected: "+910000000003", sipUser: "play123456789" });
    expect(apiCalls).toHaveLength(0);
  });

  it("refuses a bad username or caller ID, and a live account sign-in's line", async () => {
    expect((await loginSip({ sipUser: "not valid!" })).status).toBe(400);
    expect((await loginSip({ callerId: "123" })).status).toBe(400);
    expect((await loginSip({ agentId: "" })).status).toBe(400);
    const { token, sip } = await login();
    const taken = await loginSip({ sipUser: sipUserOf(sip) });
    expect(taken.status).toBe(409);
    expect(taken.json.error).toMatch(/Vobiz account tab/);
    // Signed out, the identity is no longer mapped to anyone: it is just not a
    // username SIP direct accepts.
    await api("/logout", { method: "POST", token });
    const after = await loginSip({ sipUser: sipUserOf(sip) });
    expect(after.status).toBe(400);
    expect(after.json.error).toMatch(/letters and digits only/);
  });

  it("signs out with nothing to do in Vobiz", async () => {
    const { json } = await loginSip();
    await api("/logout", { method: "POST", token: json.token });
    expect((await api("/calls", { method: "POST", token: json.token, body: { to: CUSTOMER } })).json.code).toBe("signed-out");
    expect(apiCalls).toHaveLength(0);
  });

  it("does not let one sign-in sign another out", async () => {
    const a = await loginSip();
    await loginSip();
    expect((await api("/calls", { method: "POST", token: a.json.token, body: { to: CUSTOMER } })).status).toBe(200);
    for (let i = 0; i < 4; i += 1) await loginSip();
    expect((await loginSip()).status).toBe(429);
  });

  it("dials with <Dial callerId><Number>, needing no account credentials", async () => {
    const { json } = await loginSip();
    const asked = await api("/calls", { method: "POST", token: json.token, body: { to: CUSTOMER, record: true } });
    const r = await hook("/answer", { CallUUID: "sip-leg", From: "sip:play123456789@registrar.vobiz.ai", To: "910000000077", "X-VH-Call-Ref": asked.json.ref });
    expect(r.text).toMatch(/<Dial callerId="\+910000000003"/);
    expect(r.text).toMatch(/<Number>910000000077<\/Number>/);
    expect(r.text).toMatch(/startOnDialAnswer="true"/);
    // The whole call, not Vobiz's default first minute.
    expect(r.text.match(/<Record [^>]*\/>/g)).toEqual([expect.stringContaining('maxLength="14400"')]);
    expect(apiCalls).toHaveLength(0);

    const ref = asked.json.ref;
    await hook("/dial-event", { DialAction: "answer" }, { query: `ref=${ref}` });
    let state = await api(`/call-state?ref=${ref}`, { token: json.token });
    expect(state.json.call.outcome).toBe("answered");
    await hook("/dial-event", { DialAction: "hangup", DialHangupCause: "NORMAL_CLEARING" }, { query: `ref=${ref}` });
    state = await api(`/call-state?ref=${ref}`, { token: json.token });
    expect(state.json.call.endedAt).toBeGreaterThan(0);
  });

  it("learns the end of a call from the Dial action too", async () => {
    const { json } = await loginSip();
    const asked = await api("/calls", { method: "POST", token: json.token, body: { to: CUSTOMER } });
    await hook("/answer", { CallUUID: "sip-leg-2", From: "sip:play123456789@registrar.vobiz.ai", To: "910000000077", "X-VH-Call-Ref": asked.json.ref });
    await hook("/dial-status", { DialStatus: "busy", DialHangupCause: "USER_BUSY" }, { query: `ref=${asked.json.ref}` });
    expect((await api(`/call-state?ref=${asked.json.ref}`, { token: json.token })).json.call.outcome).toBe("busy");
    await hook("/answer", { Event: "Hangup", CallUUID: "sip-leg-2" });
  });

  it("ignores Dial events for calls it does not know", async () => {
    expect((await hook("/dial-event", { DialAction: "answer" }, { query: "ref=nope" })).status).toBe(200);
    expect((await hook("/dial-status", {}, { query: "ref=nope" })).status).toBe(200);
  });
});

/** A caller dials the account's number. */
async function callIn({ from = CUSTOMER, callUuid = "caller-leg-1", to = "+910000000001", parent = A, token = tokenOf(A) } = {}) {
  return hook("/inbound-answer", { CallUUID: callUuid, From: from.replace("+", ""), To: to.replace("+", ""), ParentAuthID: parent }, { token });
}

/** Vobiz's <Dial> action and callbackUrl for an inbound call, signed as account A's. */
const dialStatus = (ref, fields, opts = {}) => hook("/dial-status", { CallUUID: "caller-leg-1", ...fields }, { token: tokenOf(A), query: `call=${ref}`, ...opts });
const dialEvent = (ref, fields, opts = {}) => hook("/dial-event", { DialALegUUID: "caller-leg-1", ...fields }, { token: tokenOf(A), query: `call=${ref}`, ...opts });
/** The caller hangs up. */
const hangUp = (callUuid = "caller-leg-1") => hook("/inbound-answer", { Event: "Hangup", CallUUID: callUuid }, { token: tokenOf(A) });
/** A panel's questions about a call that rang it. */
const outcome = (token, ref, extra = {}, wait) => api(`/inbound-call/outcome${wait === undefined ? "" : `?wait=${wait}`}`, { method: "POST", token, body: { ref, ...extra } });
const answered = (token, ref, extra = {}) => api("/inbound-call/answered", { method: "POST", token, body: { ref, ...extra } });
const legOf = s => `sip:${sipUserOf(s.sip)}@registrar.vobiz.ai`;

describe("inbound calls", () => {
  afterEach(() => vi.useRealTimers());

  /** Two agents of account A, one of B. */
  async function agents() {
    const one = await login("fs1-abc123");
    const two = await login("fs2-abc123", A, { displayName: "Arjun K" });
    const other = await login("fs3-abc123", B);
    return { one, two, other };
  }

  it("ring every signed-in panel of the account that owns the number at once, and no other", async () => {
    const { one, two, other } = await agents();
    const r = await callIn();
    const ref = refOf(r.text);
    expect(ref).toMatch(/^[a-f0-9]{32}$/);
    expect(usersOf(r.text).sort()).toEqual([sipUserOf(one.sip), sipUserOf(two.sip)].sort());
    expect(r.text).not.toContain(sipUserOf(other.sip));
    // From the number dialled — without it Vobiz refuses the legs — with the
    // caller's number as the name, the end of the Dial handed to /dial-status,
    // and its events to /dial-event.
    expect(r.text).toMatch(new RegExp(
      `<Dial callerId="\\+910000000001" callerName="\\+910000000077" timeout="30" timeLimit="14400"\\s+` +
      `action="https://calling\\.test/dial-status\\?call=${ref}" method="POST" redirect="true"\\s+` +
      `callbackUrl="https://calling\\.test/dial-event\\?call=${ref}" callbackMethod="POST">`,
    ));
    // Nothing after the Dial: Vobiz runs that after a call that was taken, too.
    expect(r.text).toMatch(/<\/Dial>\s*<\/Response>$/);
    expect(r.text).not.toMatch(/<Conference|<Record|<Speak/);
    await sleep(20);
    expect(restCalls("POST", "/Call/")).toHaveLength(0);
  });

  it("fall back to the dialled number without ParentAuthID", async () => {
    const { one } = await agents();
    expect(usersOf((await callIn({ parent: "" })).text)).toContain(sipUserOf(one.sip));
  });

  it("stop ringing a panel once its session is over", async () => {
    const first = await login("fs1-abc123");
    const second = await login("fs1-abc123");
    const meera = await login("fs2-abc123");
    let users = usersOf((await callIn({ callUuid: "c-1" })).text);
    expect(users).not.toContain(sipUserOf(first.sip));
    expect(users).toContain(sipUserOf(second.sip));
    await api("/logout", { method: "POST", token: second.token });
    users = usersOf((await callIn({ callUuid: "c-2" })).text);
    expect(users).toEqual([sipUserOf(meera.sip)]);
  });

  it("pass a caller's national number on as Vobiz sent it, for the panel to add its country", async () => {
    // Vobiz reports a caller in the number's own country without 91 or +. A
    // bare + in front would be a different number, matching no contact, so the
    // call could not be logged. A number with its country code keeps the +.
    const { one } = await agents();
    for (const [from, expected] of [
      ["9876543210", "9876543210"], ["09876543210", "09876543210"],
      ["919876543210", "+919876543210"], ["+919876543210", "+919876543210"],
    ]) {
      const r = await hook("/inbound-answer", { CallUUID: `national-${from}`, From: from, To: "910000000001", ParentAuthID: A }, { token: tokenOf(A) });
      expect(r.text).toContain(`callerName="${expected}"`);
      const call = await api(`/inbound-call?ref=${refOf(r.text)}`, { token: one.token });
      expect(call.json.from).toBe(expected);
    }
  });

  it("ring the panels for a withheld number too: nobody has to call it back", async () => {
    const { one } = await agents();
    const r = await callIn({ from: "" });
    expect(usersOf(r.text)).toContain(sipUserOf(one.sip));
    expect(r.text).not.toMatch(/callerName/);
  });

  it("tell a panel it rang which call that is, and nobody else", async () => {
    const { one, two, other } = await agents();
    const ref = refOf((await callIn()).text);
    const r = await api(`/inbound-call?ref=${ref}`, { token: one.token });
    expect(r.json).toEqual({ ref, callUuid: "caller-leg-1", from: CUSTOMER, to: "+910000000001", startedAt: expect.any(Number), state: "ringing" });
    // With no reference: the newest call ringing that panel.
    expect((await api("/inbound-call", { token: two.token })).json.ref).toBe(ref);
    expect((await api(`/inbound-call?ref=${ref}`, { token: other.token })).status).toBe(404);
    expect((await api("/inbound-call", { token: other.token })).status).toBe(404);
    expect((await api("/inbound-call?ref=nope", { token: one.token })).status).toBe(404);
    expect((await outcome(other.token, ref)).status).toBe(404);
    expect((await answered(other.token, ref)).status).toBe(404);
    expect((await api("/inbound-call")).status).toBe(401);
  });

  it("are never offered to a SIP-direct panel", async () => {
    await agents();
    const { json } = await api("/login-sip", { method: "POST", body: { agentId: "fs9-abc123", sipUser: "play123", callerId: "+910000000001" } });
    const r = await callIn();
    const ref = refOf(r.text);
    expect(r.text).not.toContain("play123");
    expect((await api("/inbound-call", { token: json.token })).status).toBe(404);
    expect((await api(`/inbound-call?ref=${ref}`, { token: json.token })).status).toBe(404);
    expect((await outcome(json.token, ref)).status).toBe(404);
    expect((await answered(json.token, ref)).status).toBe(404);
  });

  it("go to the first panel to answer, which the others learn", async () => {
    const { one, two } = await agents();
    const ref = refOf((await callIn()).text);
    expect((await outcome(two.token, ref)).json).toEqual({ state: "ringing" });
    expect((await answered(one.token, ref)).json).toEqual({ ok: true, byYou: true, callUuid: "caller-leg-1", from: CUSTOMER, recording: false });
    expect((await outcome(two.token, ref)).json).toEqual({ state: "answered", byYou: false });
    expect((await outcome(one.token, ref)).json).toEqual({ state: "answered", byYou: true });
    // A later word from another panel does not take the call over.
    expect((await answered(two.token, ref)).json.byYou).toBe(false);
    // The Dial ending once the call is over: the caller is hung up, nothing more.
    expect((await dialStatus(ref, { DialStatus: "completed", CallStatus: "in-progress" })).text).toMatch(/<Response><Hangup\/><\/Response>/);
    await hangUp();
    expect((await outcome(two.token, ref)).json.state).toBe("answered");
    expect(restCalls("POST", "/Record/")).toHaveLength(0);
    // An answered call is the answering panel's to log, never the queue's.
    await sleep(20);
    expect((await login("fs4-abc123")).json.missed).toEqual([]);
  });

  it("learn who answered from Vobiz's DialAnswer, and trust its connected when answers collide", async () => {
    const { one, two } = await agents();
    const ref = refOf((await callIn()).text);
    await dialEvent(ref, { Event: "DialAnswer", DialAction: "answer", DialBLegTo: legOf(two) });
    expect(logs.join("\n")).toMatch(new RegExp(`inbound ${ref} answered by ${sipUserOf(two.sip)}`));
    expect((await outcome(two.token, ref)).json).toEqual({ state: "answered", byYou: true });
    // Both panels answered at once: Vobiz reports an answer for each, and
    // connects one, which it names.
    await dialEvent(ref, { Event: "DialAnswer", DialAction: "answer", DialBLegTo: legOf(one) });
    expect((await outcome(one.token, ref)).json.byYou).toBe(false);
    await dialEvent(ref, { DialAction: "connected", DialBLegTo: legOf(one) });
    expect((await outcome(one.token, ref)).json).toEqual({ state: "answered", byYou: true });
    expect((await outcome(two.token, ref)).json.byYou).toBe(false);
  });

  it("logs an answer once however many times Vobiz posts the same DialAnswer", async () => {
    // Vobiz posted one answer's DialAnswer twice within a second (2026-12-03).
    const { one } = await agents();
    const ref = refOf((await callIn()).text);
    await dialEvent(ref, { Event: "DialAnswer", DialAction: "answer", DialBLegTo: legOf(one) });
    await dialEvent(ref, { Event: "DialAnswer", DialAction: "answer", DialBLegTo: legOf(one) });
    expect(logs.join("\n").match(new RegExp(`inbound ${ref} answered by `, "g"))).toHaveLength(1);
    expect((await outcome(one.token, ref)).json).toEqual({ state: "answered", byYou: true });
  });

  it("ignore Dial events for calls they never rang, events that are not an answer, and identities they did not ring", async () => {
    const { one } = await agents();
    expect((await hook("/dial-event", { Event: "DialAnswer" }, { token: tokenOf(A), query: `call=${"0".repeat(32)}` })).status).toBe(200);
    const ref = refOf((await callIn()).text);
    await dialEvent(ref, { Event: "DialHangup", DialAction: "hangup", DialBLegTo: legOf(one) });
    expect((await outcome(one.token, ref)).json).toEqual({ state: "ringing" });
    // Answered by an identity this call did not ring: answered, by nobody here.
    await dialEvent(ref, { Event: "DialAnswer", DialBLegTo: "sip:d365-000000000000-aaaaaa_MA_TESTONE01@registrar.vobiz.ai" });
    expect((await outcome(one.token, ref)).json).toEqual({ state: "answered", byYou: false });
    expect(logs.join("\n")).toMatch(new RegExp(`inbound ${ref} answered by a panel`));
  });

  it("find the call a Dial callback is about by the caller's CallUUID when its URL has no reference", async () => {
    const { one } = await agents();
    const ref = refOf((await callIn()).text);
    await hook("/dial-event", { Event: "DialAnswer", DialALegUUID: "caller-leg-1", DialBLegTo: legOf(one) }, { token: tokenOf(A) });
    expect((await outcome(one.token, ref)).json).toEqual({ state: "answered", byYou: true });
  });

  it("record the caller's call over the REST API when the answering agent asked, for as long as the call lasts", async () => {
    const { one } = await agents();
    const ref = refOf((await callIn()).text);
    const r = await answered(one.token, ref, { record: true });
    expect(r.json).toMatchObject({ ok: true, byYou: true, recording: true });
    const [rec] = restCalls("POST", "/Record/");
    expect(rec.path).toBe(`/api/v1/Account/${A}/Call/caller-leg-1/Record/`);
    // time_limit sent: Vobiz's own default stops a recording at 60 seconds.
    expect(rec.body).toEqual({ time_limit: 14400, file_format: "mp3", callback_url: `${PUBLIC}/recording?call=${ref}` });
    expect([rec.authId, rec.authToken]).toEqual([A, tokenOf(A)]);
    expect(logs.join("\n")).toMatch(new RegExp(`recording inbound ${ref}, as ${sipUserOf(one.sip)} asked`));
    // Said again — a retry — it is not started twice.
    expect((await answered(one.token, ref, { record: true })).json.recording).toBe(true);
    expect(restCalls("POST", "/Record/")).toHaveLength(1);
  });

  it("record only for the agent who took the call, and only when asked", async () => {
    const { one, two } = await agents();
    const ref = refOf((await callIn()).text);
    expect((await answered(one.token, ref)).json.recording).toBe(false);
    expect((await answered(two.token, ref, { record: true })).json.recording).toBe(false);
    expect(restCalls("POST", "/Record/")).toHaveLength(0);
  });

  it("let the call go on unrecorded, and say so in the log, when Vobiz will not record it", async () => {
    fake.fail = { "POST /Call/caller-leg-1/Record/": 500 };
    const { one } = await agents();
    const ref = refOf((await callIn()).text);
    expect((await answered(one.token, ref, { record: true })).json).toMatchObject({ ok: true, byYou: true, recording: false });
    expect(logs.join("\n")).toMatch(new RegExp(`starting the recording of inbound ${ref} returned 500: the call goes on unrecorded`));
  });

  it("note the agent's recording when its file is ready, as no voicemail", async () => {
    const { one } = await agents();
    const ref = refOf((await callIn()).text);
    await answered(one.token, ref, { record: true });
    await hook("/recording", { record_url: "https://media.vobiz.ai/r/9.mp3", recording_duration: "61" }, { token: tokenOf(A), query: `call=${ref}` });
    await hook("/recording", { RecordUrl: "https://media.vobiz.ai/r/9.mp3" }, { token: tokenOf(A), query: `call=${ref}` });
    expect(logs.join("\n").match(/the agent's recording is saved/g)).toHaveLength(1);
    expect(logs.join("\n")).toMatch(new RegExp(`inbound ${ref}: the agent's recording is saved \\(61s\\)`));
    await hangUp();
    await sleep(20);
    expect((await login("fs4-abc123")).json.missed).toEqual([]);
  });

  it("go to voicemail once every panel declines, and are logged once, by the first panel to ask, with who declined", async () => {
    const { one, two } = await agents();
    const ref = refOf((await callIn()).text);
    // Each panel declines (486) and asks how the call ended.
    expect((await outcome(one.token, ref, { declined: true })).json).toEqual({ state: "ringing" });
    expect((await outcome(two.token, ref, { declined: true })).json).toEqual({ state: "ringing" });
    // Vobiz ends the Dial: every leg refused, the caller still unanswered.
    const vm = await dialStatus(ref, { DialStatus: "busy", CallStatus: "ringing" });
    expect(vm.text).toMatch(/leave a message after the beep/);
    expect(vm.text).toContain(`/recording?call=${ref}`);
    // The first panel to ask is the one to log it, once the caller has gone.
    expect((await outcome(two.token, ref)).json).toEqual({ state: "missed", log: true, settled: false, reason: "declined" });
    expect((await outcome(one.token, ref)).json).toEqual({ state: "missed", log: false, reason: "declined" });
    // The caller leaves a message, then hangs up.
    await hook("/record-event", { RecordUrl: "https://media.vobiz.ai/r/1.mp3" }, { token: tokenOf(A), query: `call=${ref}` });
    await hook("/recording", { RecordUrl: "https://media.vobiz.ai/r/1.mp3", RecordingDuration: "23" }, { token: tokenOf(A), query: `call=${ref}` });
    await hangUp();
    await sleep(20);
    const settled = (await outcome(two.token, ref)).json;
    expect(settled).toEqual({
      state: "missed", log: true, settled: true, reason: "declined",
      call: {
        id: ref, callUuid: "caller-leg-1", from: CUSTOMER, to: "+910000000001", at: expect.any(Number), endedAt: expect.any(Number),
        reason: "declined", declinedBy: "Arjun K", voicemailSeconds: 23,
      },
    });
    // Asked again, after a lost answer: the same. And it is never queued too.
    expect((await outcome(two.token, ref)).json).toEqual(settled);
    expect((await outcome(one.token, ref)).json.log).toBe(false);
    expect((await login("fs4-abc123")).json.missed).toEqual([]);
  });

  it("hold a panel's question until there is news: the ring ends, then its missed call settles", async () => {
    const { one } = await agents();
    const ref = refOf((await callIn()).text);
    const asked = Date.now();
    const pending = outcome(one.token, ref, {}, 5);
    await sleep(300);
    await dialStatus(ref, { DialStatus: "no-answer", CallStatus: "ringing" });
    // Still held: this panel is the one to log it, and the caller is on the line.
    await sleep(300);
    await hangUp();
    expect((await pending).json).toMatchObject({ state: "missed", log: true, settled: true, reason: "no-answer", call: { id: ref } });
    expect(Date.now() - asked).toBeLessThan(2500);
  });

  it("answer a held question at once when another panel answers", async () => {
    const { one, two } = await agents();
    const ref = refOf((await callIn()).text);
    const asked = Date.now();
    const pending = outcome(two.token, ref, {}, 5);
    await sleep(300);
    await answered(one.token, ref);
    expect((await pending).json).toEqual({ state: "answered", byYou: false });
    expect(Date.now() - asked).toBeLessThan(2000);
  });

  it("answer a held question still ringing when the wait runs out", async () => {
    const { one } = await agents();
    const ref = refOf((await callIn()).text);
    const asked = Date.now();
    expect((await outcome(one.token, ref, {}, 1)).json).toEqual({ state: "ringing" });
    expect(Date.now() - asked).toBeGreaterThanOrEqual(900);
  });

  it("hold no question longer than twelve seconds, under Freshworks' 15-second request timeout", async () => {
    const { one } = await agents();
    const ref = refOf((await callIn()).text);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const pending = outcome(one.token, ref, {}, 99);
    await sleep(100);
    vi.setSystemTime(Date.now() + 12_100);
    expect((await pending).json).toEqual({ state: "ringing" });
  });

  it("answer at once beyond four held questions from one panel", async () => {
    const { one } = await agents();
    const ref = refOf((await callIn()).text);
    const held = [1, 2, 3, 4].map(() => outcome(one.token, ref, {}, 2));
    await sleep(100);
    const asked = Date.now();
    expect((await outcome(one.token, ref, {}, 2)).json).toEqual({ state: "ringing" });
    expect(Date.now() - asked).toBeLessThan(1000);
    await Promise.all(held);
    // Four can be held again once those have been answered.
    const again = Date.now();
    await outcome(one.token, ref, {}, 1);
    expect(Date.now() - again).toBeGreaterThanOrEqual(900);
  });

  it("name how a call nobody took ended, and give a caller still waiting voicemail", async () => {
    const { one } = await agents();
    const cases = [
      ["no-answer", "ringing", "no-answer"],
      ["timeout", "ringing", "no-answer"],
      // Every leg refused, and no panel said it declined: they were all on other calls.
      ["busy", "ringing", "busy"],
      // A panel's 486 ends the Dial "completed" with the caller still unanswered: seen live.
      ["completed", "ringing", "busy"],
      ["failed", "ringing", "unreachable"],
      ["", "ringing", "no-answer"],
      ["cancel", "cancel", "caller-hung-up"],
    ];
    for (const [i, [DialStatus, CallStatus, reason]] of cases.entries()) {
      const uuid = `leg-${i}`;
      const ref = refOf((await callIn({ callUuid: uuid })).text);
      const xml = (await dialStatus(ref, { CallUUID: uuid, DialStatus, CallStatus })).text;
      // A caller who hung up is gone: nothing to offer.
      expect(xml).toMatch(DialStatus === "cancel" ? /<Response><Hangup\/><\/Response>/ : /leave a message after the beep/);
      expect((await outcome(one.token, ref)).json.reason).toBe(reason);
    }
    // The same refusal from a panel that said it declined: declined, by that agent.
    const ref = refOf((await callIn({ callUuid: "leg-declined" })).text);
    await outcome(one.token, ref, { declined: true });
    await dialStatus(ref, { CallUUID: "leg-declined", DialStatus: "completed", CallStatus: "ringing" });
    expect((await outcome(one.token, ref)).json.reason).toBe("declined");
  });

  it("take Vobiz's own result over a panel's word: a caller Vobiz says is unanswered gets voicemail", async () => {
    const { one, two } = await agents();
    const ref = refOf((await callIn()).text);
    // A panel says it answered, but the Dial then rings out.
    await answered(one.token, ref);
    expect((await outcome(two.token, ref)).json.state).toBe("answered");
    const xml = (await dialStatus(ref, { DialStatus: "no-answer", CallStatus: "ringing" })).text;
    expect(xml).toMatch(/leave a message after the beep/);
    expect((await outcome(two.token, ref)).json).toMatchObject({ state: "missed", log: true, reason: "no-answer" });
    // And no later word of an answer turns it back.
    await answered(one.token, ref);
    await dialEvent(ref, { Event: "DialAnswer", DialBLegTo: legOf(one) });
    expect((await outcome(one.token, ref)).json).toMatchObject({ state: "missed", log: false });
  });

  it("keep the first reason: a caller who hung up while it rang stays so, whatever Vobiz says next", async () => {
    const { one } = await agents();
    const ref = refOf((await callIn()).text);
    await hangUp();
    await dialStatus(ref, { DialStatus: "no-answer", CallStatus: "ringing" });
    expect((await outcome(one.token, ref)).json).toMatchObject({ state: "missed", log: true, settled: true, reason: "caller-hung-up" });
  });

  it("stop waiting for Vobiz once the ring time has long passed", async () => {
    const { one } = await agents();
    const ref = refOf((await callIn()).text);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 46_000 });
    expect((await outcome(one.token, ref)).json).toMatchObject({ state: "missed", log: true, settled: false, reason: "no-answer" });
  });

  it("queue a missed call no panel collected, for a panel's next renewal or sign-in", async () => {
    await start({ missedClaimMs: 50 });
    const { one } = await agents();
    const ref = refOf((await callIn()).text);
    await dialStatus(ref, { DialStatus: "no-answer", CallStatus: "ringing" });
    await hangUp();
    await sleep(150);
    expect(logs.join("\n")).toMatch(/missed call from \+9100\*+0077 \(no-answer\) queued for MA_TESTONE01/);
    // Handed out once: with this renewal, and with no other answer.
    const renewal = await api("/sip-token", { method: "POST", token: one.token, body: {} });
    expect(renewal.json.missed).toEqual([expect.objectContaining({ id: ref, callUuid: "caller-leg-1", from: CUSTOMER, reason: "no-answer", ageSec: expect.any(Number) })]);
    expect((await api("/sip-token", { method: "POST", token: one.token, body: {} })).json.missed).toEqual([]);
    expect((await login("fs4-abc123")).json.missed).toEqual([]);
    // A panel that asks now is not told to log it as well.
    expect((await outcome(one.token, ref)).json).toEqual({ state: "missed", log: false, reason: "no-answer" });
  });

  it("keep a missed call missed once it has been handed out, whatever word of an answer comes late", async () => {
    await start({ missedClaimMs: 10 });
    const { one } = await agents();
    const ref = refOf((await callIn()).text);
    await dialStatus(ref, { DialStatus: "no-answer", CallStatus: "ringing" });
    await hangUp();
    await sleep(60);
    await dialEvent(ref, { Event: "DialAnswer", DialBLegTo: legOf(one) });
    expect((await answered(one.token, ref)).json.byYou).toBe(false);
    expect((await outcome(one.token, ref)).json).toEqual({ state: "missed", log: false, reason: "no-answer" });
  });

  it("queue it too when the panel picked to log it never comes back for it", async () => {
    await start({ missedClaimMs: 50 });
    const { one } = await agents();
    const ref = refOf((await callIn()).text);
    await dialStatus(ref, { DialStatus: "no-answer", CallStatus: "ringing" });
    expect((await outcome(one.token, ref)).json.log).toBe(true);
    await hangUp();
    await sleep(150);
    expect((await login("fs4-abc123")).json.missed).toEqual([expect.objectContaining({ id: ref })]);
    expect((await outcome(one.token, ref)).json.log).toBe(false);
  });

  it("settle a missed call whose caller's hangup never came, and still hand it out", async () => {
    await start({ missedClaimMs: 10 });
    const { one } = await agents();
    const ref = refOf((await callIn()).text);
    await dialStatus(ref, { DialStatus: "no-answer", CallStatus: "ringing" });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 16 * 60_000 });
    await api("/health", { origin: null });
    await sleep(60);
    expect((await api("/sip-token", { method: "POST", token: one.token, body: {} })).json.missed).toEqual([expect.objectContaining({ id: ref })]);
  });

  it("go to voicemail with nobody signed in, and are handed to the next panel to sign in", async () => {
    fake.accounts[A].numbers[0].application_id = null;
    const one = await login("fs1-abc123");
    await api("/setup-inbound", { method: "POST", token: one.token, body: {} });
    await api("/logout", { method: "POST", token: one.token });
    await sleep(20);

    // Nobody from the account is signed in, so its token is gone and nothing can be verified.
    const r = await callIn({ callUuid: "offline-1", token: null });
    expect(r.text).toMatch(/leave a message after the beep/);
    expect(r.text).not.toMatch(/<Dial/);
    // Fetched again: the same answer.
    expect((await callIn({ callUuid: "offline-1", token: null })).text).toMatch(/leave a message after the beep/);
    await hook("/inbound-answer", { Event: "Hangup", CallUUID: "offline-1" });
    await sleep(20);

    const back = await login("fs1-abc123");
    expect(back.json.missed).toEqual([expect.objectContaining({ callUuid: "offline-1", from: CUSTOMER, reason: "no-panel", voicemailSeconds: null })]);
    expect((await login("fs2-abc123")).json.missed).toEqual([]);
  });

  it("hand a backlog out ten at a time, with sign-in and with each renewal", async () => {
    fake.accounts[A].numbers[0].application_id = null;
    const one = await login("fs1-abc123");
    await api("/setup-inbound", { method: "POST", token: one.token, body: {} });
    await api("/logout", { method: "POST", token: one.token });
    await sleep(20);
    for (let i = 0; i < 12; i += 1) {
      await callIn({ callUuid: `backlog-${i}`, token: null });
      await hook("/inbound-answer", { Event: "Hangup", CallUUID: `backlog-${i}` });
    }
    await sleep(20);
    const back = await login("fs1-abc123");
    expect(back.json.missed).toHaveLength(10);
    expect(back.json.missed[0].callUuid).toBe("backlog-0");
    const renewal = await api("/sip-token", { method: "POST", token: back.token, body: {} });
    expect(renewal.json.missed.map(m => m.callUuid)).toEqual(["backlog-10", "backlog-11"]);
  });

  it("offer voicemail when Vobiz does not say which number was dialled, which no panel could be rung from", async () => {
    await agents();
    const r = await hook("/inbound-answer", { CallUUID: "no-to-1", From: "910000000077", To: "", ParentAuthID: A }, { token: tokenOf(A) });
    expect(r.text).toMatch(/leave a message after the beep/);
    expect(logs.join("\n")).toMatch(/did not say which number was dialled/);
  });

  it("offer voicemail to a caller still waiting on a call the backend no longer knows", async () => {
    const unknown = "e".repeat(32);
    const r = await hook("/dial-status", { DialStatus: "no-answer", CallStatus: "ringing" }, { query: `call=${unknown}` });
    expect(r.text).toMatch(/leave a message after the beep/);
    expect(r.text).not.toContain(unknown);
    expect((await hook("/dial-status", { DialStatus: "completed", CallStatus: "in-progress" }, { query: `call=${unknown}` })).text).toMatch(/<Response><Hangup\/><\/Response>/);
    expect((await hook("/dial-status", { DialStatus: "cancel", CallStatus: "cancel" }, { query: `call=${unknown}` })).text).toMatch(/<Response><Hangup\/><\/Response>/);
  });

  it("keep one record when Vobiz fetches the answer URL twice, ringing an agent who signed in between", async () => {
    await login("fs1-abc123");
    const first = await callIn();
    const two = await login("fs2-abc123");
    const second = await callIn();
    expect(refOf(second.text)).toBe(refOf(first.text));
    expect(usersOf(second.text)).toContain(sipUserOf(two.sip));
    expect((await api(`/inbound-call?ref=${refOf(first.text)}`, { token: two.token })).status).toBe(200);
  });

  it("keep the account's token while a caller is on the line, to check the call's callbacks", async () => {
    const one = await login("fs1-abc123");
    await callIn();
    await api("/logout", { method: "POST", token: one.token });
    await api("/health", { origin: null });
    expect(logs.join("\n")).not.toMatch(/Auth Token dropped/);
    await hangUp();
    await api("/health", { origin: null });
    expect(logs.join("\n")).toMatch(/Auth Token dropped from memory/);
  });

  it("check the Dial callbacks' signatures against the account the call rang", async () => {
    await start({ webhookSignature: "require" });
    const { one } = await agents();
    const ref = refOf((await callIn()).text);
    const event = { Event: "DialAnswer", DialAction: "answer", DialALegUUID: "caller-leg-1", DialBLegTo: legOf(one) };
    // Unsigned, and signed as another account: refused.
    await hook("/dial-event", event, { query: `call=${ref}` });
    await hook("/dial-event", event, { query: `call=${ref}`, token: tokenOf(B) });
    expect((await outcome(one.token, ref)).json).toEqual({ state: "ringing" });
    expect((await hook("/dial-status", { DialStatus: "no-answer", CallStatus: "ringing" }, { query: `call=${ref}`, token: tokenOf(B) })).text).toMatch(/<Response><Hangup\/><\/Response>/);
    expect((await outcome(one.token, ref)).json).toEqual({ state: "ringing" });
    expect((await hook("/recording", { RecordUrl: "https://media.vobiz.ai/r/x.mp3" }, { query: `call=${ref}`, token: tokenOf(B) })).status).toBe(200);
    // Signed as the call's account: accepted.
    await hook("/dial-event", event, { query: `call=${ref}`, token: tokenOf(A) });
    expect((await outcome(one.token, ref)).json).toEqual({ state: "answered", byYou: true });
    expect((await api("/health", { origin: null })).json.webhookSignatures.refused).toBe(4);
  });

  it("reach the inbound handler from the endpoint application too", async () => {
    const { one } = await agents();
    const r = await hook("/answer", { CallUUID: "pstn-1", From: "910000000077", To: "910000000001", ParentAuthID: A }, { token: tokenOf(A) });
    expect(usersOf(r.text)).toContain(sipUserOf(one.sip));
    const end = await hook("/answer", { Event: "Hangup", CallUUID: "pstn-1" }, { token: tokenOf(A) });
    expect(end.text).toMatch(/<Response><\/Response>/);
  });

  it("are refused politely for a number no account here owns", async () => {
    const r = await callIn({ to: "+910000000099", parent: "", token: null });
    expect(r.text).toMatch(/cannot take calls right now/);
  });
});

describe("webhook signatures", () => {
  it("refuse a wrong signature", async () => {
    await login();
    const r = await hook("/inbound-answer", { CallUUID: "c", From: "910000000077", To: "910000000001", ParentAuthID: A }, { token: "not-the-token" });
    expect(r.text).toMatch(/<Hangup\/>/);
    expect((await api("/health", { origin: null })).json.webhookSignatures.refused).toBe(1);
  });

  it("accept the parent-account variant", async () => {
    await login();
    const headers = signature("/inbound-answer", tokenOf(A), { ma: true });
    const r = await hook("/inbound-answer", { CallUUID: "c", From: "910000000077", To: "910000000001", ParentAuthID: A }, { headers });
    expect(r.text).not.toMatch(/cannot take calls/);
    expect(r.text).toMatch(/<Dial /);
  });

  it("accept V2", async () => {
    await login();
    const headers = signature("/inbound-answer", tokenOf(A), { v2: true });
    const r = await hook("/inbound-answer", { CallUUID: "c", From: "910000000077", To: "910000000001", ParentAuthID: A }, { headers });
    expect(r.text).toMatch(/<Dial /);
  });

  it("refuse a signature replayed onto different parameters, but not Vobiz retrying", async () => {
    await login();
    const headers = signature("/inbound-answer", tokenOf(A), { nonce: "12345678901234567890" });
    const fields = { CallUUID: "c", From: "910000000077", To: "910000000001", ParentAuthID: A };
    expect((await hook("/inbound-answer", fields, { headers })).text).toMatch(/<Dial /);
    expect((await hook("/inbound-answer", fields, { headers })).text).toMatch(/<Dial /);
    const tampered = await hook("/inbound-answer", { ...fields, From: "910000000098" }, { headers });
    expect(tampered.text).toMatch(/<Hangup\/>/);
  });

  it("in auto mode, refuse unsigned callbacks once Vobiz has signed one for that account", async () => {
    await login();
    const fields = { CallUUID: "c", From: "910000000077", To: "910000000001", ParentAuthID: A };
    expect((await hook("/inbound-answer", fields)).text).toMatch(/<Dial /);
    expect((await hook("/inbound-answer", fields, { token: tokenOf(A) })).text).toMatch(/<Dial /);
    expect((await hook("/inbound-answer", { ...fields, CallUUID: "d" })).text).toMatch(/<Hangup\/>/);
  });

  it("in require mode, refuse every unsigned callback of a known account", async () => {
    await start({ webhookSignature: "require" });
    await login();
    const r = await hook("/inbound-answer", { CallUUID: "c", From: "910000000077", To: "910000000001", ParentAuthID: A });
    expect(r.text).toMatch(/<Hangup\/>/);
  });

  it("in off mode, check nothing", async () => {
    await start({ webhookSignature: "off" });
    await login();
    const r = await hook("/inbound-answer", { CallUUID: "c", From: "910000000077", To: "910000000001", ParentAuthID: A }, { token: "wrong" });
    expect(r.text).toMatch(/<Dial /);
  });

  it("cannot be checked for an account nobody is signed in to, so those answers have no side effects", async () => {
    const r = await hook("/inbound-answer", { CallUUID: "c", From: "910000000077", To: "910000000001", ParentAuthID: A }, { token: tokenOf(A) });
    expect(r.text).toMatch(/cannot take calls/);
    expect(apiCalls).toHaveLength(0);
    expect((await api("/health", { origin: null })).json.webhookSignatures.unverifiable).toBe(1);
  });
});

describe("hold audio and odd requests", () => {
  it("serves the agent's hold audio by GET or POST, which waitSound uses", async () => {
    for (const method of ["GET", "POST"]) {
      expect((await hook("/outbound-wait", {}, { method })).text).toMatch(/<Wait length="3"\/>/);
    }
  });

  it("answers callbacks for rooms and calls it does not know with nothing", async () => {
    expect((await hook("/conf-event", { ConferenceAction: "enter" }, { query: "room=nope" })).text).toMatch(/<Response><\/Response>/);
    expect((await hook("/outbound-hangup", {}, { query: "room=nope" })).text).toMatch(/<Response><\/Response>/);
    expect((await hook("/outbound-join", {}, { query: "room=nope" })).text).toMatch(/<Hangup\/>/);
    expect((await hook("/recording", {}, { query: "call=nope" })).text).toMatch(/<Response><\/Response>/);
    expect((await hook("/inbound-answer", { Event: "Hangup", CallUUID: "nope" })).text).toMatch(/<Response><\/Response>/);
    expect((await hook("/dial-event", { Event: "DialAnswer" })).text).toMatch(/<Response><\/Response>/);
    expect((await hook("/dial-status", { DialStatus: "no-answer" })).text).toMatch(/<Response><\/Response>/);
    // The inbound conference's hold audio went with the conference.
    expect((await hook("/conf-wait", {}, { method: "POST" })).text).toMatch(/not found/);
  });

  it("refuses an oversized body", async () => {
    const r = await fetch(`${base}/answer`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "a=".padEnd(70 * 1024, "x") }).catch(() => ({ status: 413 }));
    expect([413, 500]).toContain(r.status);
  });

  it("masks phone numbers in its log unless told otherwise", async () => {
    await login("fs1-abc123");
    await callIn();
    await hangUp();
    const text = logs.join("\n");
    expect(text).not.toContain("910000000077");
    expect(text).toMatch(/\+9100\*+0077/);
  });

  it("strict E.164", () => {
    expect(backend.cleanPhone("+91 98765 43210")).toBe("+919876543210");
    expect(backend.cleanPhone("919876543210")).toBe("+919876543210");
    expect(backend.cleanPhone("12")).toBe("");
    expect(backend.cleanPhone("+0123456789")).toBe("");
  });
});

describe("configuration", () => {
  it("reads and bounds every setting from the environment", () => {
    const cfg = backend.config({
      PORT: "9000", HOST: "0.0.0.0", PUBLIC_BASE_URL: "https://x.example.com//", ALLOWED_ORIGINS: "http://localhost:10001, https://*.example.org",
      VOBIZ_WEBHOOK_SIGNATURE: "REQUIRE", DIAL_ALLOW_PREFIXES: "+91, 1, x", INBOUND_RING_SECONDS: "999", OUTBOUND_RING_SECONDS: "2",
      SESSION_IDLE_MINUTES: "abc", TRUST_PROXY: "yes", LOG_FULL_NUMBERS: "true",
    });
    expect(cfg).toMatchObject({
      port: 9000, host: "0.0.0.0", publicBaseUrl: "https://x.example.com", webhookSignature: "require",
      allowedOrigins: ["http://localhost:10001", "https://*.example.org"], dialAllowPrefixes: ["+91", "+1"],
      inboundRingSeconds: 120, outboundRingSeconds: 10, sessionIdleMs: 120 * 60_000, trustProxy: true, logFullNumbers: true,
    });
    expect(backend.config({ VOBIZ_WEBHOOK_SIGNATURE: "maybe" }).webhookSignature).toBe("auto");
    expect(backend.config({}).host).toBe("127.0.0.1");
  });

  it("keeps JWT_TTL_SECONDS within what Vobiz accepts, 180 s to 24 h, in whole seconds", () => {
    const ttl = value => backend.config(value === undefined ? {} : { JWT_TTL_SECONDS: value }).jwtTtlSeconds;
    expect(ttl(undefined)).toBe(900);
    expect(ttl("")).toBe(900);
    expect(ttl("soon")).toBe(900);
    expect(ttl("1800")).toBe(1800);
    expect(ttl("1800.9")).toBe(1800);
    expect(ttl("60")).toBe(180);
    expect(ttl("-5")).toBe(180);
    expect(ttl("100000")).toBe(86400);
  });
});

describe("when Vobiz fails during sign-in", () => {
  const cases = [
    ["listing applications", { "GET /Application/": 500 }, /could not be set up: listing \/Application\/ returned 500/],
    ["creating the application", { "POST /Application/": 500 }, /creating the VobizDynamics365 application/],
    ["minting the access token", { "POST /JWT/Token/": 500 }, /could not be set up: Vobiz returned 500 minting an access token$/],
    ["refusing to mint the access token", { "POST /JWT/Token/": 403 }, /Vobiz returned 403 minting an access token$/],
  ];
  for (const [what, fail, message] of cases) {
    it(`says so when ${what} fails`, async () => {
      fake.fail = fail;
      const r = await login();
      expect(r.status).toBe(502);
      expect(r.json.error).toMatch(message);
      expect(r.json.token).toBeUndefined();
      expect(r.json.sip).toBeUndefined();
      // And signs nobody in.
      expect(logs.join("\n")).not.toMatch(/signed in to/);
    });
  }

  it("refuses a token Vobiz answers with that is not a JWT, rather than hand it to the panel", async () => {
    fake.badToken = true;
    const r = await login();
    expect(r.status).toBe(502);
    expect(r.json.error).toMatch(/Vobiz returned 200 minting an access token, without a usable token/);
    expect(r.text).not.toContain("not a jwt");
  });

  it("never puts a token or the Auth Token in an answer or the log", async () => {
    const r = await login();
    fake.fail = { "POST /JWT/Token/": 500 };
    const failed = await api("/sip-token", { method: "POST", token: r.token, body: { renew: true } });
    expect(failed.status).toBe(502);
    expect(failed.text).not.toContain(r.sip.accessToken);
    expect(failed.text).not.toContain(tokenOf(A));
    const text = logs.join("\n");
    expect(text).not.toContain("fakesig");
    expect(text).not.toContain(r.sip.accessToken.split(".")[1]);
    expect(text).not.toContain(tokenOf(A));
  });

  it("reads every page of a large number list, and keeps what it has if a later page fails", async () => {
    const many = Array.from({ length: 150 }, (_, i) => ({ e164: `9100000${String(1000 + i)}`, status: "active", voice_enabled: true }));
    fake.accounts[A].numbers = many;
    expect((await login()).json.numbers).toHaveLength(150);
    fake.fail = { "GET /numbers?page>1": 500 };
    expect((await login()).json.numbers).toHaveLength(100);
  });

  it("logs, but carries on, when a room cannot be ended", async () => {
    fake.deleteStatus = 500;
    const { token, sip } = await login();
    const { answer } = await placeCall(token, sipUserOf(sip));
    await hook("/outbound-hangup", { HangupCause: "USER_BUSY" }, { token: tokenOf(A), query: `room=${xmlRoom(answer.text)}` });
    // Ending the room is not awaited by the webhook's answer.
    await sleep(40);
    expect(logs.join("\n")).toMatch(/ending room ob\w+ returned 500/);
  });

  it("lets an answered call go on unrecorded when Vobiz named no CallUUID to record", async () => {
    const { one } = await twoAgentsFor(A);
    const ref = refOf((await callIn({ callUuid: "" })).text);
    expect((await answered(one.token, ref, { record: true })).json).toMatchObject({ ok: true, byYou: true, callUuid: null, recording: false });
    expect(restCalls("POST", "/Record/")).toHaveLength(0);
  });
});

describe("expiry", () => {
  afterEach(() => vi.useRealTimers());

  it("forgets call references, sessions and the account token once nobody comes back for them", async () => {
    const { token, sip } = await login();
    const asked = await api("/calls", { method: "POST", token, body: { to: CUSTOMER } });
    await placeCall(token, sipUserOf(sip), CUSTOMER, { callUuid: "leg-old" });
    await callIn();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 13 * 3600_000);
    expect((await api("/inbound-call", { token })).json.code).toBe("expired");
    const late = await hook("/answer", { CallUUID: "leg-new", From: `sip:${sipUserOf(sip)}@registrar.vobiz.ai`, To: "910000000077", "X-VH-Call-Ref": asked.json.ref });
    expect(late.text).toMatch(/not started from the Vobiz panel/);
    expect(logs.join("\n")).toMatch(/Auth Token dropped from memory/);
  });

  it("tells an expired session why, then forgets it", async () => {
    await start({ sessionIdleMs: 50 });
    const { token } = await login();
    await sleep(80);
    expect((await api("/inbound-call", { token })).json.code).toBe("expired");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 2 * 3600_000);
    expect((await api("/inbound-call", { token })).json.code).toBe("signed-out");
  });

  it("forgets an inbound call two hours after it ended", async () => {
    const one = await login("fs1-abc123");
    const ref = refOf((await callIn()).text);
    await answered(one.token, ref);
    await hangUp();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 3600_000 + 60_000 });
    expect((await api(`/inbound-call?ref=${ref}`, { token: (await login("fs1-abc123")).token })).status).toBe(404);
  });

  it("drops missed calls nobody signed in to collect within a day", async () => {
    fake.accounts[A].numbers[0].application_id = null;
    const one = await login("fs1-abc123");
    await api("/setup-inbound", { method: "POST", token: one.token, body: {} });
    await api("/logout", { method: "POST", token: one.token });
    await sleep(20);
    await callIn({ callUuid: "old-1", token: null });
    await hook("/inbound-answer", { Event: "Hangup", CallUUID: "old-1" });
    await sleep(20);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 25 * 3600_000);
    expect((await login("fs1-abc123")).json.missed).toHaveLength(0);
  });
});

describe("requests from behind a proxy", () => {
  it("are rate limited by the client's address when TRUST_PROXY is set", async () => {
    await start({ trustProxy: true });
    // A different Auth ID each time, so the per-account limit is not what trips.
    const attempt = (ip, n) => api("/login", { method: "POST", headers: { "X-Forwarded-For": `${ip}, 10.0.0.1` }, body: { agentId: "fs1-abc123", authId: `MA_NOBODY${n}`, authToken: "x" } });
    let last;
    for (let i = 0; i < 21; i += 1) last = await attempt("203.0.113.7", i);
    expect(last.status).toBe(429);
    expect((await attempt("203.0.113.8", 99)).status).toBe(401);
  });
});

describe("webhooks in other shapes", () => {
  it("accept GET with the fields in the query string, as answer_method=GET sends them", async () => {
    const { token, sip } = await login();
    const { answer } = await placeCall(token, sipUserOf(sip));
    const r = await hook("/outbound-join", { CallUUID: "dest-leg" }, { method: "GET", token: tokenOf(A), query: `room=${xmlRoom(answer.text)}` });
    expect(r.text).toMatch(/<Conference startConferenceOnEnter="true"/);
  });

  it("accept a JSON body", async () => {
    await twoAgentsFor(A);
    const res = await fetch(`${base}/inbound-answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...signature("/inbound-answer", tokenOf(A)) },
      body: JSON.stringify({ CallUUID: "json-1", From: "910000000077", To: "910000000001", ParentAuthID: A }),
    });
    expect(await res.text()).toMatch(/<Dial callerId="\+910000000001"/);
    const bad = await fetch(`${base}/inbound-answer`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{oops" });
    expect(await bad.text()).toMatch(/cannot take calls/);
  });

  it("refuse /answer when the signature is wrong", async () => {
    const { token, sip } = await login();
    const asked = await api("/calls", { method: "POST", token, body: { to: CUSTOMER } });
    const r = await hook("/answer", { CallUUID: "x9", From: `sip:${sipUserOf(sip)}@registrar.vobiz.ai`, To: "910000000077", "X-VH-Call-Ref": asked.json.ref }, { token: "wrong" });
    expect(r.text).toMatch(/<Response><Hangup\/><\/Response>/);
    await sleep(20);
    expect(restCalls("POST", "/Call/")).toHaveLength(0);
  });
});

describe("late and odd events", () => {
  it("add a voicemail that is saved after the missed call was queued", async () => {
    await start({ voicemailWaitMs: 0, missedClaimMs: 10 });
    const { one } = await twoAgentsFor(A);
    const ref = refOf((await callIn()).text);
    await dialStatus(ref, { DialStatus: "no-answer", CallStatus: "ringing" });
    await hook("/record-event", { RecordUrl: "https://media.vobiz.ai/r/2.mp3" }, { token: tokenOf(A), query: `call=${ref}` });
    await hangUp();
    await sleep(60);
    await hook("/recording", { RecordUrl: "https://media.vobiz.ai/r/2.mp3", RecordingDuration: "31" }, { token: tokenOf(A), query: `call=${ref}` });
    const missed = (await api("/sip-token", { method: "POST", token: one.token, body: {} })).json.missed;
    expect(missed[0].voicemailSeconds).toBe(31);
  });

  it("wait for a voicemail still being saved before handing the missed call out", async () => {
    await start({ voicemailWaitMs: 5000 });
    const { one } = await twoAgentsFor(A);
    const ref = refOf((await callIn()).text);
    await dialStatus(ref, { DialStatus: "no-answer", CallStatus: "ringing" });
    await hook("/record-event", { RecordUrl: "https://media.vobiz.ai/r/4.mp3" }, { token: tokenOf(A), query: `call=${ref}` });
    await hangUp();
    expect((await outcome(one.token, ref)).json).toMatchObject({ log: true, settled: false });
    await hook("/recording", { RecordUrl: "https://media.vobiz.ai/r/4.mp3", RecordingDuration: "12" }, { token: tokenOf(A), query: `call=${ref}` });
    expect((await outcome(one.token, ref)).json.call.voicemailSeconds).toBe(12);
  });

  it("do not count a voicemail of a second or less", async () => {
    const { one } = await twoAgentsFor(A);
    const ref = refOf((await callIn()).text);
    await dialStatus(ref, { DialStatus: "no-answer", CallStatus: "ringing" });
    await hook("/record-event", { RecordUrl: "https://media.vobiz.ai/r/3.mp3" }, { token: tokenOf(A), query: `call=${ref}` });
    await hook("/recording", { RecordUrl: "https://media.vobiz.ai/r/3.mp3", RecordingDuration: "1" }, { token: tokenOf(A), query: `call=${ref}` });
    await hangUp();
    await sleep(20);
    expect((await outcome(one.token, ref)).json.call.voicemailSeconds).toBeNull();
  });

  it("keep an answered outbound call answered when the other leg hangs up", async () => {
    const { token, sip } = await login();
    const { ref, answer } = await placeCall(token, sipUserOf(sip));
    const room = xmlRoom(answer.text);
    await hook("/outbound-join", {}, { token: tokenOf(A), query: `room=${room}` });
    await hook("/outbound-hangup", { HangupCause: "NORMAL_CLEARING" }, { token: tokenOf(A), query: `room=${room}` });
    expect((await api(`/call-state?ref=${ref}`, { token })).json.call.outcome).toBe("answered");
  });

  it("refuse a call whose reference died with a restart", async () => {
    const { token, sip } = await login();
    const asked = await api("/calls", { method: "POST", token, body: { to: CUSTOMER } });
    backend.resetState();
    await start();
    const r = await hook("/answer", { CallUUID: "x10", From: `sip:${sipUserOf(sip)}@registrar.vobiz.ai`, To: "910000000077", "X-VH-Call-Ref": asked.json.ref });
    expect(r.text).toMatch(/not started from the Vobiz panel/);
  });

  it("refuse inbound questions from a SIP-direct panel, which no inbound call rings", async () => {
    const { json } = await api("/login-sip", { method: "POST", body: { agentId: "fs9-abc123", sipUser: "play123", callerId: "+910000000003" } });
    expect((await api("/inbound-call", { token: json.token })).status).toBe(404);
    expect((await api("/inbound-call/outcome", { method: "POST", token: json.token, body: {} })).status).toBe(404);
    expect((await api("/inbound-call/answered", { method: "POST", token: json.token, body: {} })).status).toBe(404);
    // The routes are POST only, and the old polling routes are gone.
    expect((await api("/inbound-call/outcome", { token: json.token })).status).toBe(405);
    expect((await api("/inbound-pending", { token: json.token })).status).toBe(404);
  });

  it("refuse to place a call without a number to call from", async () => {
    fake.accounts[A].numbers = [];
    const { token } = await login();
    expect((await api("/calls", { method: "POST", token, body: { to: CUSTOMER } })).status).toBe(400);
    expect((await api("/setup-inbound", { method: "POST", token, body: {} })).status).toBe(400);
  });

  it("report a failure to attach the number, or to find the application", async () => {
    const { token } = await login();
    await api("/select-number", { method: "POST", token, body: { number: "+910000000002" } });
    fake.fail = { "POST /numbers/*": 500 };
    expect((await api("/setup-inbound", { method: "POST", token, body: {} })).status).toBe(502);
    fake.fail = { "GET /Application/": 500 };
    expect((await api("/setup-inbound", { method: "POST", token, body: {} })).status).toBe(502);
  });

  it("name an application it cannot find by its id alone", async () => {
    fake.accounts[A].numbers[0].application_id = "43919358318799999";
    const { token } = await login();
    const r = await api("/setup-inbound", { method: "POST", token, body: {} });
    expect(r.status).toBe(409);
    expect(r.json.currentApplication).toEqual({ id: "43919358318799999", name: null });
    expect(r.json.error).toMatch(/application "43919358318799999"/);
  });

  it("handle a SIP-direct call's own hangup events", async () => {
    const { json } = await api("/login-sip", { method: "POST", body: { agentId: "fs9-abc123", sipUser: "play777", callerId: "+910000000003" } });
    const asked = await api("/calls", { method: "POST", token: json.token, body: { to: CUSTOMER } });
    await hook("/answer", { CallUUID: "sip-leg-9", From: "sip:play777@registrar.vobiz.ai", To: "910000000077", "X-VH-Call-Ref": asked.json.ref });
    await hook("/dial-event", { Event: "DialHangup", HangupCause: "USER_BUSY" }, { query: `ref=${asked.json.ref}` });
    expect((await api(`/call-state?ref=${asked.json.ref}`, { token: json.token })).json.call.outcome).toBe("busy");
    await hook("/answer", { Event: "Hangup", CallUUID: "sip-leg-9" });
  });
});

/** Two agents of `authId` signed in: both their panels ring for the account's callers. */
async function twoAgentsFor(authId) {
  const one = await login("fs1-abc123", authId);
  const two = await login("fs2-abc123", authId);
  return { one, two };
}

describe("starting the backend", () => {
  const { spawn } = require("node:child_process");
  const entry = path.join(path.dirname(require.resolve("../backend/server.js")), "server.js");

  function run(env, untilText) {
    return new Promise(resolve => {
      const child = spawn(process.execPath, [entry], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      const done = code => { clearTimeout(timer); resolve({ code, out }); };
      const timer = setTimeout(() => { child.kill(); }, 8000);
      for (const s of [child.stdout, child.stderr]) {
        s.on("data", d => {
          out += d;
          if (untilText && out.includes(untilText)) child.kill();
        });
      }
      child.on("exit", done);
    });
  }

  it("refuses to start without a public https address", async () => {
    const r = await run({ PUBLIC_BASE_URL: "" });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/PUBLIC_BASE_URL must be the public https:\/\/ address/);
  });

  it("starts, and says how it is configured", async () => {
    const probe = http.createServer();
    const port = await new Promise(r => probe.listen(0, "127.0.0.1", () => r(probe.address().port)));
    await new Promise(r => probe.close(r));
    const r = await run({ PUBLIC_BASE_URL: "https://calling.example.com", PORT: String(port), DIAL_ALLOW_PREFIXES: "+91" }, "frame-ancestors:");
    expect(r.out).toMatch(new RegExp(`listening on 127\\.0\\.0\\.1:${port}, public at https://calling\\.example\\.com`));
    expect(r.out).toMatch(/dial prefixes: \+91/);
    expect(r.out).toMatch(/panel origin: https:\/\/calling\.example\.com/);
    expect(r.out).toMatch(/frame-ancestors: 'self' https:\/\/\*\.dynamics\.com/);
  });
});

describe("panel page loads are visible in the log", () => {
  it("logs the framing origin when the page is served", async () => {
    const res = await api("/", { headers: { Referer: "https://vobiztest.crm8.dynamics.com/main.aspx?appid=x" } });
    expect(res.status).toBe(200);
    expect(logs.join("\n")).toMatch(/panel page index\.html served to a frame from https:\/\/vobiztest\.crm8\.dynamics\.com/);
  });
});

describe("panel start-up reports", () => {
  it("writes a report from the panel's own origin to the log", async () => {
    const r = await api("/panel-report", { method: "POST", body: { stage: "home-session-error", detail: "Session template not found\nsecond line" } });
    expect(r.status).toBe(204);
    expect(logs.join("\n")).toMatch(/panel home-session-error: Session template not found second line/);
  });
  it("refuses a report from another origin", async () => {
    const r = await api("/panel-report", { method: "POST", origin: "https://evil.example", body: { stage: "start", detail: "x" } });
    expect(r.status).toBe(403);
  });
  it("refuses a stage that is not a short slug, and needs no sign-in", async () => {
    const r = await api("/panel-report", { method: "POST", body: { stage: "Not A Slug!", detail: "x" } });
    expect(r.status).toBe(400);
  });
});
