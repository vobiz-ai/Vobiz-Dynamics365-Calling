# Vobiz Calling for Microsoft Dynamics 365

A Vobiz phone panel inside Dynamics 365 (Sales Hub, Customer Service Hub and, later, Copilot Service
workspace): click-to-call, incoming-call screen pop and automatic call logging, through Microsoft's
Channel Integration Framework (CIF). Vobiz hosts the panel at one address for every customer; the
customer installs a small Dataverse solution that points Dynamics at it.

**Status: Stage 1, the slot check.** The page at `/` proves, from inside a customer's Dynamics, that a
Vobiz-hosted page can be framed, can load CIF from the org, receives click-to-call, and can use the
microphone (or a pop-up window if the frame cannot). Nothing dials yet.

## Run it

```
cp .env.example .env     # deployment settings only; never Vobiz credentials
npm start                # http://127.0.0.1:8111/
npm test                 # node --test, no packages needed
```

Routes: `GET /health`, `GET /` (the panel), `GET /static/<file>`. Behind Caddy the app sits under
`/dynamics/`, and Caddy strips that prefix (`handle_path`), so the panel references its files with
relative paths.

## Dynamics side (test org)

CIF 1.0 provider record: Channel URL `https://integrations.vobiz.ai/dynamics/`, Enable Outbound
Communication Yes, API Version 1.0, app Sales Hub. The page finds the org from the framing page's
origin (or `?base=https://<org>.crm8.dynamics.com`) and loads `webresources/Widget/msdyn_ciLibrary.js`
from it. Only `https://*.dynamics.com` origins are accepted, because that origin decides which host the
page loads a script from.

## Security headers

- `Content-Security-Policy: frame-ancestors 'self' https://*.dynamics.com` so only Dynamics pages can
  frame the panel. No `X-Frame-Options` (it cannot express an allow-list).
- `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, HTML is
  `no-store`.
- A full CSP (script-src, connect-src) comes once the real panel's needs are known.

## Rules this repo follows

The Vobiz CRM integration rulebook: the browser is the A leg for outbound; the Auth Token stays in
server memory; a short-lived session token guards every route; webhooks are signature-checked; recording
links are signed and expire; no credentials, numbers or ids in tracked files; one backend instance;
HTTPS everywhere.
