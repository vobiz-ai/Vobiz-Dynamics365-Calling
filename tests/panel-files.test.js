// @vitest-environment node
/**
 * The panel's files, as the backend serves them: the pages, their scripts and
 * styles, the framing header Dynamics needs, and that nothing outside panel/
 * can be fetched.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import fs from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const backend = require("../backend/server.js");

let server, base;

beforeAll(async () => {
  backend.setLoggers(() => {}, () => {});
  server = backend.createServer(backend.config({ PUBLIC_BASE_URL: "https://calling.test/dynamics", PORT: "0" }));
  base = await new Promise(r => server.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${server.address().port}`)));
});
afterAll(() => new Promise(r => server.close(r)));

const get = (p, method = "GET") => new Promise((resolve, reject) => {
  const req = http.request(base + p, { method }, res => {
    let body = "";
    res.on("data", c => { body += c; });
    res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
  });
  req.on("error", reject);
  req.end();
});

describe("the panel's files", () => {
  it("serves the softphone page at / with the Dynamics framing header and no X-Frame-Options", async () => {
    for (const p of ["/", "/index.html"]) {
      const r = await get(p);
      expect(r.status, p).toBe(200);
      expect(r.headers["content-type"]).toMatch(/^text\/html/);
      expect(r.body).toMatch(/Calling for Dynamics 365/);
      expect(r.body).toMatch(/static\/app\.js/);
      expect(r.headers["content-security-policy"]).toBe("frame-ancestors 'self' https://*.dynamics.com");
      expect(r.headers["x-frame-options"]).toBeUndefined();
      expect(r.headers["x-content-type-options"]).toBe("nosniff");
      expect(r.headers["cache-control"]).toBe("no-store");
    }
  });

  it("serves the slot-check page at /slot-check", async () => {
    const r = await get("/slot-check");
    expect(r.status).toBe(200);
    expect(r.body).toMatch(/Vobiz slot check/);
    expect(r.headers["content-security-policy"]).toMatch(/frame-ancestors/);
  });

  it("serves the scripts and styles under /static/ with their types, briefly cacheable", async () => {
    for (const [name, type, mark] of [
      ["app.js", /^text\/javascript/, /Vobiz Calling for Microsoft Dynamics 365/],
      ["cif-host.js", /^text\/javascript/, /VobizCifHost/],
      ["slot-check.js", /^text\/javascript/, /onclicktoact/],
      ["jssip.min.js", /^text\/javascript/, /version:"3\.10\.1"/],
      ["style.css", /^text\/css/, /status-badge/],
    ]) {
      const r = await get("/static/" + name);
      expect(r.status, name).toBe(200);
      expect(r.headers["content-type"], name).toMatch(type);
      expect(r.body, name).toMatch(mark);
      expect(r.headers["cache-control"], name).toBe("public, max-age=300");
    }
  });

  it("lets FRAME_ANCESTORS be set", async () => {
    const srv = backend.createServer(backend.config({ PUBLIC_BASE_URL: "https://calling.test", FRAME_ANCESTORS: "'self' https://*.dynamics.com https://*.crm.dynamics.cn" }));
    const b = await new Promise(r => srv.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${srv.address().port}`)));
    const r = await new Promise(resolve => http.get(b + "/", res => { res.resume(); resolve(res); }));
    expect(r.headers["content-security-policy"]).toBe("frame-ancestors 'self' https://*.dynamics.com https://*.crm.dynamics.cn");
    await new Promise(r => srv.close(r));
  });

  it("answers 404 for anything outside panel/, and for the HEAD of nothing", async () => {
    for (const p of ["/static/../package.json", "/static/..%2Fpackage.json", "/static/nope.js", "/static/", "/backend/server.js", "/package.json", "/static/../../.env"]) {
      expect((await get(p)).status, p).toBe(404);
    }
    expect((await get("/", "HEAD")).status).toBe(200);
  });
});

describe("Copilot Service workspace (CIF 2.0) template contract", () => {
  const app = fs.readFileSync(new URL("../panel/app.js", import.meta.url), "utf8");
  it.each([
    "vobiz_incoming_call",
    "vobiz_call_session",
    "vobiz_call_session_unknown",
    "vobiz_phone_session",
  ])("the panel refers to the template %s by the name the install guide gives", name => {
    expect(app).toContain(`"${name}"`);
  });
  it("docks the panel at start-up and opens its idle session only when docking left it hidden", () => {
    expect(app).toMatch(/if \(cifV2\) \{\s*cif\.addHandler\("onSessionClosed", onSessionClosed\);[\s\S]{0,300}?showPanelV2\(\)\.then\(startPanelWatch\);/);
    expect(app).toMatch(/await cif\.setMode\(1\)/);
    expect(app).toMatch(/if \(docked && \(mode === "1" \|\| mode === "0"\)\) return;\s*await openHomeSession\(\);/);
  });
  it("hands Microsoft's library objects, not JSON strings, for sessions and toasts (its reference and sample pass objects)", () => {
    expect(app.match(/cif\.createSession\(input\)/g)).toHaveLength(2);
    expect(app).toMatch(/cif\.notifyEvent\(input\)/);
    expect(app).not.toMatch(/cif\.(createSession|notifyEvent)\(JSON\.stringify/);
  });
  it("starts exactly once", () => {
    expect(app.match(/^init\(\);$/gm)).toHaveLength(1);
  });
  it("keeps the tab only for a call into its own focused session; every other call opens its own session", () => {
    // Dynamics hides a provider's panel (mode 2) while a hand-opened session has focus and re-hides it within a
    // second of any dock request (2026-12-02), so the call controls are visible only in the panel's own sessions.
    expect(app).not.toMatch(/call\.clicked|clicked: Boolean/);
    expect(app).toMatch(/async function focusedOwnRecord\(\) \{[\s\S]{0,200}?await cif\.getFocusedSession\(\)/);
    expect(app).toMatch(/function popForCall\(call\) \{[\s\S]{0,400}?focusedOwnRecord\(\)\.then\(shown => \{/);
    expect(app).toMatch(/if \(isCallers\(shown, call\.contact\)\) \{[\s\S]{0,300}?report\("call-pop", `kept the open/);
    expect(app).toMatch(/if \(call\.sessionId\) ourSessions\.set\(call\.sessionId, anchor\);/);
    expect(app).toMatch(/if \(id\) ourSessions\.delete\(id\);/);
    expect(app).not.toMatch(/shownRecord|recordOnScreen|pageFields/);
  });
  it("marks the caller's open session instead of opening a second one, and re-learns its sessions after a reload", () => {
    // Tester's choice 2026-12-03. CIF 2.0's requestFocusSession only shows an indicator on a provider's session,
    // so the agent is asked to switch, never switched; getAllSessions + getSession rebuild the map after a reload.
    expect(app).toMatch(/const existing = ownSessionFor\(call\.contact\);\s*if \(!existing\) return openSessionFor\(call, seen\);/);
    expect(app).toMatch(/report\("call-pop", `marked the caller's open \$\{call\.contact\.type\} session;/);
    expect(app).toMatch(/if \(typeof cif\.requestFocusSession !== "function"\) return Promise\.resolve\(false\);/);
    expect(app).toMatch(/ourSessions\.delete\(existing\);\s*return openSessionFor\(call, seen\);/);
    expect(app).toMatch(/for \(const \[id, anchor\] of ourSessions\) if \(id !== homeSessionId && isCallers\(anchor, contact\)\) found = id;/);
    expect(app).toMatch(/async function restoreOwnSessions\(\) \{[\s\S]{0,200}?await cif\.getAllSessions\(\)/);
    expect(app).toMatch(/restoreOwnSessions\(\);\s*showPanelV2\(\)\.then\(startPanelWatch\);/);
    // The log tells an empty answer from an unexpected one: the raw shape of getAllSessions and of the first getSession.
    expect(app).toMatch(/const answer = shapeOf\(ids\);/);
    expect(app).toMatch(/restored \$\{restored\} of \$\{ids\.length\} listed; answer \$\{answer\}; context keys:/);
    expect(app).toMatch(/if \(!lastSessionShape\) lastSessionShape = shapeOf\(s\);/);
  });
  it("watches whether its frame is drawn and re-docks once when Dynamics says docked but draws nothing", () => {
    expect(app).toMatch(/cif\.addHandler\("onmodechanged", onModeChanged\);\s*cif\.addHandler\("onsizechanged", onSizeChanged\);/);
    expect(app).toMatch(/setInterval\(watchPanel, 2000\);/);
    expect(app).toMatch(/return window\.innerWidth > 0 && window\.innerHeight > 0;/);
    // Only when getMode says 1 and no manual toggle happened in the last 5 s; never twice at once.
    expect(app).toMatch(/if \(drawn \|\| mode !== "1" \|\| redockPending \|\| Date\.now\(\) - lastModeEventAt < 5000\) return;/);
    expect(app).toMatch(/report\("redock", /);
    expect(app).toMatch(/if \(Date\.now\(\) - watchStartedAt < 5000\) return;/);
    // Dynamics raises "docked" (1) itself at start-up; only another value counts as the agent's own toggle.
    expect(app).toMatch(/if \(value !== "1"\) lastModeEventAt = Date\.now\(\);/);
    expect(app).toMatch(/if \(value !== lastSizeEvent\) \{\s*lastSizeEvent = value;\s*report\("size-event", value\);/);
    expect(app).toMatch(/report\("env-keys", Object\.keys\(dynamics \|\| \{\}\)\.sort\(\)\.join\(","\)/);
  });
  it("heals Dynamics' restore quirk: a hide right after start is docked again, then the phone session opens", () => {
    expect(app).toMatch(/considerHeal\(mode\);/);
    expect(app).toMatch(/if \(healState !== "idle" \|\| mode !== "2"\) return;\s*if \(Date\.now\(\) - watchStartedAt > HEAL_WINDOW_MS\) return;/);
    expect(app).toMatch(/const HEAL_DELAYS_MS = \[3000, 7000, 15000\];/);
    expect(app).toMatch(/report\("heal", `try \$\{healTries\}: setMode\(1\)/);
    expect(app).toMatch(/report\("heal", "Dynamics keeps the panel hidden; opening the phone session"\);\s*await openHomeSession\(\);/);
  });
  it("does not log Dynamics' rejection of a toast this panel took down itself as an error", () => {
    // Answering from the panel's banner cancels the Dynamics toast; Dynamics then rejects the pending
    // notifyEvent with "Notification cancelled on request" (seen 2026-12-03). Expected, so not reported.
    expect(app).toMatch(/\}\)\.catch\(err => \{[\s\S]{0,400}?if \(call\.toast\.done\) return;\s*console\.warn\("\[Vobiz\] Dynamics could not show the incoming-call toast:"/);
  });
  it("spells out an error that has no readable message, so the log never says {}", () => {
    expect(app).toMatch(/function describeObject\(o\)/);
    expect(app).toMatch(/err instanceof Map \? Object\.fromEntries\(err\) : err/);
  });
});
