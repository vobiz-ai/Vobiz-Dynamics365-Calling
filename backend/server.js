"use strict";

// Vobiz Calling for Dynamics 365: the backend.
// Stage 1 (this file): serves the panel pages with the security headers Dynamics needs, plus /health.
// Later stages add sign-in, /answer, call status and recording routes, following the Vobiz CRM rulebook.
// No npm dependencies on purpose: nothing to install on the server, nothing to audit.

const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = Number(process.env.PORT || 8111);
const BIND_HOST = process.env.BIND_HOST || "127.0.0.1";
const PUBLIC_BASE_URL = String(process.env.PUBLIC_BASE_URL || "http://localhost:" + PORT).replace(/\/+$/, "");
const FRAME_ANCESTORS = process.env.FRAME_ANCESTORS || "'self' https://*.dynamics.com";
const VERSION = require("../package.json").version;
const PANEL_DIR = path.resolve(__dirname, "..", "panel");

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function securityHeaders(res, isHtml) {
  // Only Dynamics pages (and the panel itself) may frame these pages. Never add X-Frame-Options: it
  // cannot express an allow-list and would block Dynamics.
  res.setHeader("Content-Security-Policy", "frame-ancestors " + FRAME_ANCESTORS);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Cache-Control", isHtml ? "no-store" : "public, max-age=300");
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  securityHeaders(res, false);
  res.setHeader("Cache-Control", "no-store");
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}

function sendPanelFile(res, relative) {
  // Resolve inside the panel folder only; anything that escapes it is a 404.
  const file = path.resolve(PANEL_DIR, relative);
  if (!file.startsWith(PANEL_DIR + path.sep) && file !== PANEL_DIR) return sendJson(res, 404, { error: "not_found" });
  const ext = path.extname(file).toLowerCase();
  const type = TYPES[ext];
  if (!type) return sendJson(res, 404, { error: "not_found" });
  fs.readFile(file, (err, data) => {
    if (err) return sendJson(res, 404, { error: "not_found" });
    securityHeaders(res, ext === ".html");
    res.writeHead(200, { "Content-Type": type, "Content-Length": data.length });
    res.end(data);
  });
}

function handle(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") return sendJson(res, 405, { error: "method_not_allowed" });
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname;

  if (p === "/health") return sendJson(res, 200, { ok: true, app: "vobiz-dynamics365-calling", version: VERSION });
  if (p === "/" || p === "/index.html") return sendPanelFile(res, "index.html");
  if (p.startsWith("/static/")) return sendPanelFile(res, p.slice("/static/".length));
  return sendJson(res, 404, { error: "not_found" });
}

const server = http.createServer(handle);
server.listen(PORT, BIND_HOST, () => {
  console.log(`vobiz-dynamics365-calling ${VERSION} listening on ${BIND_HOST}:${PORT}, public ${PUBLIC_BASE_URL}`);
});

module.exports = { server, handle };
