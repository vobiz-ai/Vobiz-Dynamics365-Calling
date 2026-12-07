# Vobiz Calling for Microsoft Dynamics 365

A Vobiz phone panel inside Dynamics 365 (Sales Hub, Customer Service Hub and, later, Copilot Service
workspace): click-to-call, incoming-call screen pop and automatic call logging, through Microsoft's
Channel Integration Framework (CIF). Vobiz hosts the panel at one address for every customer; the
customer installs a small Dataverse solution that points Dynamics at it.

**Status: Stage 3, the softphone in both slots (CIF 1.0: Sales Hub, Customer Service Hub; CIF 2.0:
Copilot Service workspace).** The panel at `/` signs an agent in to Vobiz, registers over SIP, dials on
click-to-call or from its own dial box, rings on incoming calls, pops the matching record, and logs every
call to Dynamics as a Phone Call activity through CIF, under the agent's own identity. In Copilot Service
workspace it also raises Dynamics' own incoming-call toast and opens a session (a tab) per call.
`/slot-check` is the Stage-1 diagnostic page and stays available.

## Run it

```
cp .env.example backend/.env   # deployment settings only; never Vobiz credentials
npm start                      # http://127.0.0.1:8111/ (PUBLIC_BASE_URL must be the public https address)
npm install && npm test        # vitest: 180 tests against a fake Vobiz API; production has no dependencies
```

The backend reads its settings from the environment (or `backend/.env` when present). On the Vobiz
server they come from the systemd settings file. Behind Caddy the app sits under `/dynamics/`, and Caddy
strips that prefix (`handle_path`), so the panel reaches its backend and files with relative paths.

Routes: the panel (`GET /`, `/slot-check`, `/static/<file>`), its API (`/login`, `/login-sip`, `/logout`,
`/sip-token`, `/select-number`, `/setup-inbound`, `/calls`, `/call-state`, `/inbound-call`,
`/inbound-call/answered`, `/inbound-call/outcome`, and `/panel-report`, the panel's start-up report, written to the log), Vobiz's webhooks (`/answer`, `/inbound-answer`,
`/outbound-join`, `/outbound-hangup`, `/conf-event`, `/dial-event`, `/dial-status`, `/record-event`,
`/recording`, `/outbound-wait`) and `GET /health`.

## How it works

- **Backend:** Vobiz Calling for Freshsales' calling backend with the Freshworks parts replaced. The
  browser is the A leg; the backend hands out one SIP identity and a short-lived access token per
  sign-in, keeps the account's Auth Token in memory only, carries out only calls a signed-in panel asked
  for, rings every signed-in panel on an inbound call, and hands missed calls to one panel to log.
- **Panel:** the same softphone, with Dynamics in place of Freshsales. `panel/cif-host.js` finds the org
  that frames the page and loads Microsoft's CIF library from it. `getEnvironment` names the agent
  (`d365-<org>-<user>`); `onclicktoact` dials and carries the record the number was clicked on;
  `searchAndOpenRecords` looks a caller up across contacts, accounts and leads; `openForm` pops the
  record; `createRecord`/`updateRecord` write the completed Phone Call activity. Admin settings travel in
  the provider record's Custom Parameters as JSON: `defaultCountryCode`, `createContacts`, `registrarUrl`.

## Dynamics side

**Copilot Service workspace (CIF 2.0).** The panel is told apart from the 1.0 slot by the library it is
given (`createSession` and `notifyEvent` exist). The multisession app keeps a provider's panel hidden until
the provider asks for it, so at start-up the panel docks itself (`setMode(1)`, Microsoft's guidance for an
org with one channel provider, repeated when a session closes) and, only if that left it hidden (an org
with several providers has no panel on its Home tab), opens an idle session from the template
`vobiz_phone_session` (anchored on the contact list) where the agent signs in and dials. Microsoft's
library takes plain objects for `createSession` and `notifyEvent` (its reference and sample pass
objects; a JSON string is rejected). Dynamics shows a provider's panel on Home and in the sessions that provider
created, and hides it (mode 2, re-applied within a second of any dock request) while a session the agent
opened by hand has focus. So a call keeps the current tab only when the focused session is the panel's own
and anchored on the caller (`getFocusedSession` answers only for the provider's sessions); every other
call, click-to-call from a hand-opened record included, opens the panel's own session, the one place the
call controls can be seen. A record opened by hand therefore gets a second tab. After a browser reload with
such a tab restored, Dynamics hides the panel and does not show it again on Home; the panel docks itself
again a few times and, failing that, opens the phone session (`vobiz_phone_session`). The panel also
watches whether Dynamics is drawing its frame (a hidden iframe has no size) and asks to be docked again
when `getMode` says docked while nothing is drawn; every change goes to the log as `watch`/`redock`. An incoming call raises the toast template `vobiz_incoming_call` (Accept answers,
Decline declines), and a call opens a session from `vobiz_call_session` (anchored on the caller's record)
or `vobiz_call_session_unknown` (anchored on search) with the slugs `{callerName}`, `{number}`,
`{entityName}`, `{entityId}`, `{recordTitle}`. The admin creates these in Copilot Service admin center →
Support experience → Workspaces: the notification template (with a field `Number` = `{number}`), the
application tab templates `vobiz_record_tab` (Entity record; `entityName` = `{entityName}`, `entityId` =
`{entityId}`), `vobiz_search_tab` (Search; `searchText` = `{number}`) and `vobiz_contacts_tab` (Entity
list; `entityName` = `contact`), the session templates (Generic, Docked, anchored on those tabs), the
Third party voice channel provider (same Channel URL, outbound Yes, API version 2) and an experience
profile that lists the provider and the agents. Microsoft's stated prerequisites for this slot are a
Customer Service Enterprise licence per user and the Customer Service Representative role.

**Shipped as a solution.** Those records ship as the managed Dataverse solution `VobizCallingforDynamics365`
(publisher `vobiz`, prefix `vobiz`, 27 objects: the provider, the toast template and its `Number` field, the
three session templates, the three application tab templates with their parameters, and the experience
profile `Vobiz agents` with no users). An admin imports the managed zip (Solutions → Import), adds the agents
to the profile, and every agent signs out of Dynamics and back in; a refresh is not enough. The unmanaged
export of the same version is checked in under `solution/` so the templates can be diffed and the zips
rebuilt. To change a record: import the unmanaged zip in a dev org, edit, export both managed and unmanaged,
and replace `solution/`. The profile's app extensions make the import depend on Microsoft's Copilot Service
workspace solutions, which the Copilot Service workspace app brings with it.

**Sales Hub and Customer Service Hub (CIF 1.0).** Provider record (Channel Integration Framework app → New): Channel URL
`https://integrations.vobiz.ai/dynamics/`, Enable Outbound Communication Yes, API Version 1.0, the apps
it should show in (Sales Hub, Customer Service Hub), the roles that may see it. The page finds the org
from the framing page's origin (or `?base=https://<org>.crm8.dynamics.com`) and loads
`webresources/Widget/msdyn_ciLibrary.js` from it. Only `https://*.dynamics.com` origins are accepted,
because that origin decides which host the page loads a script from. Agents need a licence, a role that
can read `msdyn_ciprovider`, and the right to create Phone Call activities.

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
