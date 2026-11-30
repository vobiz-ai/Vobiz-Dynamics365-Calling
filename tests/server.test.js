"use strict";

// Checks the Stage-1 backend: health, the panel pages, the framing header, and that nothing outside
// the panel folder can be fetched. Runs with `node --test tests/` and needs no packages.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

process.env.PORT = "0"; // the OS picks a free port
process.env.BIND_HOST = "127.0.0.1";
const { server } = require("../backend/server.js");

function get(pathname, method) {
  return new Promise((resolve, reject) => {
    const { port } = server.address();
    const req = http.request({ host: "127.0.0.1", port, path: pathname, method: method || "GET" }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test.before(async () => { if (!server.address()) await new Promise((r) => server.once("listening", r)); });
test.after(() => server.close());

test("GET /health answers ok with the version", async () => {
  const r = await get("/health");
  assert.equal(r.status, 200);
  const j = JSON.parse(r.body);
  assert.equal(j.ok, true);
  assert.equal(j.app, "vobiz-dynamics365-calling");
  assert.match(j.version, /^\d+\.\d+\.\d+$/);
  assert.equal(r.headers["cache-control"], "no-store");
});

test("GET / serves the panel page with the Dynamics framing header and no X-Frame-Options", async () => {
  const r = await get("/");
  assert.equal(r.status, 200);
  assert.match(r.headers["content-type"], /^text\/html/);
  assert.match(r.body, /Vobiz slot check/);
  assert.equal(r.headers["content-security-policy"], "frame-ancestors 'self' https://*.dynamics.com");
  assert.equal(r.headers["x-frame-options"], undefined);
  assert.equal(r.headers["x-content-type-options"], "nosniff");
  assert.equal(r.headers["cache-control"], "no-store");
});

test("GET /static/<file> serves the panel scripts with the right type", async () => {
  for (const name of ["cif-host.js", "slot-check.js"]) {
    const r = await get("/static/" + name);
    assert.equal(r.status, 200, name);
    assert.match(r.headers["content-type"], /^text\/javascript/);
    assert.match(r.body, /use strict/);
  }
});

test("paths outside the panel folder and unknown files are 404", async () => {
  for (const p of ["/static/../package.json", "/static/..%2Fpackage.json", "/static/nope.js", "/backend/server.js", "/package.json", "/static/"]) {
    const r = await get(p);
    assert.equal(r.status, 404, p);
  }
});

test("only GET and HEAD are accepted", async () => {
  const r = await get("/health", "POST");
  assert.equal(r.status, 405);
});
