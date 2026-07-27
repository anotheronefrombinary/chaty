# Design — Meta/WhatsApp production, SP1: Per‑tenant Connect (Embedded Signup)

- **Date:** 2026-07-27
- **Status:** Approved (design, self‑reviewed) → pending implementation plan
- **Program:** "Meta/WhatsApp production (the works)" — Move 1 of the beat‑Widgera roadmap. This is **sub‑project 1 of 5** (SP1 Connect · SP2 Go‑Live compliance callbacks · SP3 handoff · SP4 robustness+media · SP5 WhatsApp proactive/templates). Each SP is its own spec→plan→build.
- **Audit basis:** the 2026‑07‑27 production‑readiness audit of the dormant Meta/WhatsApp code (`ConcurrentsDashboard/`‑adjacent workflow; consolidated at `/tmp/.../mw-audit.md`). Adapters/webhooks/parsers/dispatch are **built & solid**; the biggest missing piece is a real per‑tenant connect flow.

## 1. Problem
Meta (Messenger + Instagram) and WhatsApp channel code is built but **dormant**. The admin "connect" is a credential‑paste placeholder: there is **no OAuth/Embedded‑Signup**, no `subscribed_apps` call (**so Messenger/IG webhooks would never arrive**), no token‑expiry/refresh model, no real `pending→active` status transition, and a `maxChannels` plan‑limit that counts `disabled`/`failed` rows forever (a live lockout bug). Without SP1, no merchant tenant can actually connect an asset.

## 2. Goals / Non‑goals
**Goals (SP1 only):** a production per‑tenant connect flow via Meta **Embedded Signup** that acquires long‑lived per‑endpoint tokens, subscribes the app to each Page/WABA, persists one encrypted `channel_connections` row per messaging endpoint with correct status/expiry, refreshes tokens that actually expire, flags revoked tokens as `needs_reauth`, exposes Connect/Reconnect/Disconnect in the admin, and fixes the `maxChannels` count.
**Non‑goals (later SPs):** the Data‑Deletion/deauthorize callbacks (SP2), human handoff (SP3), send robustness/media/dropped‑types (SP4), WhatsApp 24h‑window/templates/opt‑out/proactive (SP5). The inbound webhook→dispatch path already works once a connection exists — SP1 does **not** touch it.

## 3. Decisions (locked; self‑reviewed 2026‑07‑27)
- **Embedded Signup** is the connect mechanism (Meta‑recommended): Facebook **Login for Business** for Messenger/IG; **WhatsApp Embedded Signup** for WhatsApp. Client JS SDK returns a short‑lived `code` (+ WhatsApp WABA/phone ids); **the code is exchanged server‑side with the app secret** — the secret never reaches the browser.
- **One row per messaging endpoint, not per asset.** A connected Page → up to **two** rows: `messenger` (externalRef = page_id) and `instagram` (externalRef = ig business account id), **both sharing the Page access token**. WhatsApp → one `whatsapp` row (externalRef = phone_number_id).
- **`subscribed_apps` is mandatory** at connect (Page for Messenger/IG; WABA for WhatsApp) or no webhooks arrive. Disconnect **unsubscribes** (`DELETE /{id}/subscribed_apps`) before flipping status.
- **Token lifecycle is per‑platform.** `expires_at` is **nullable**: FB long‑lived user token ~60 days (refreshable); Page tokens derived from it are effectively non‑expiring while the user token lives; WhatsApp system‑user/Embedded‑Signup tokens typically non‑expiring. The refresh job acts **only** on rows with a near `expires_at`.
- **Status lifecycle:** `pending` (mid‑signup) → `active` (subscribed + validated) → `needs_reauth` (Graph error 190 / invalid token) / `disabled` (disconnected) / `failed` (setup error). `active`+`pending`+`needs_reauth` count toward `maxChannels`; `disabled`+`failed` do not.
- **Dev‑mode reality:** under Standard Access the code only completes for the app's **own** assets (the founder's test Page/IG/number); serving other merchants needs Advanced Access (App Review, founder track). The code is identical either way.
- Reuse the existing **AES‑256‑GCM `encryptCredential`** for token storage. All writes via `withTenant` (RLS).

## 4. Architecture
```
admin panel (Meta JS SDK: Login-for-Business / WA Embedded Signup)
   → returns { code, (WA) waba_id, phone_number_id }
   → POST /api/admin/channels/meta/connect  (authed, tenant-scoped)
        → completeMetaConnect(tenantId, platformGroup, code, assets)   [@chaty/core]
            → exchange code → long-lived token (app secret, server-side)
            → FB: list granted Pages → per Page: page token, resolve linked IG,
                   POST /{page-id}/subscribed_apps                    → rows: messenger(+instagram)
            → WA: register phone (POST /{phone-number-id}/register, PIN),
                   POST /{waba-id}/subscribed_apps                    → row: whatsapp
            → returns [{platform, externalRef, token, expiresAt?, metadata}]
        → withTenant: upsert channel_connections rows (encrypted creds, status=active)
   → webhooks now arrive → resolveChannelConnection routes to the right tenant/row (unchanged)

worker: pg-boss `channel_token_refresh` (daily) → refresh rows with near expires_at
Graph 190 on any send/validate → mark row needs_reauth (surfaced in admin)
```

## 5. Schema (migration, forward‑only)
`ALTER TABLE channel_connections`:
- `ADD COLUMN expires_at timestamptz` (nullable — non‑expiring tokens leave it null).
- `ADD COLUMN metadata jsonb NOT NULL DEFAULT '{}'` (asset display name, waba_id, linked ig id, `subscribed_at`, page name).
- `status` stays `text`; the app now writes `pending|active|needs_reauth|disabled|failed` (no DB enum change; document the vocabulary). Backfill: existing rows keep `active`.
- No new tenant table → `channel_connections` already has ENABLE+FORCE RLS + `tenantIsolation()`; migration adds columns only.

## 6. Components (each small, one responsibility, testable)
| File | Kind | Responsibility |
|---|---|---|
| `packages/db/drizzle/00NN_channel_connection_lifecycle.sql` + `schema.ts` | migration | `expires_at` + `metadata` columns |
| `packages/core/src/channels/meta-connect.ts` | new core | Embedded‑Signup completion for Messenger/IG: code→token, list Pages, per‑Page token, resolve IG, `subscribed_apps`. Injectable `MetaGraphClient` (test seam). Pure result — no DB. |
| `packages/core/src/channels/whatsapp/signup.ts` | new core | WhatsApp signup completion: code→token, register phone, subscribe WABA. Injectable client. |
| `packages/core/src/channels/connections.ts` (extend) | core | `upsertChannelConnection` / `disconnectChannel` (encrypt, `withTenant`, status), `activeConnectionCount` (active/pending/needs_reauth), `markNeedsReauth`. |
| `packages/core/src/channels/token-refresh.ts` | new core | refresh rows with near `expires_at`; injectable client. |
| `apps/worker/src/jobs/channel-token-refresh.ts` + queue reg | worker | daily pg‑boss job → `refreshDueTokens`. |
| `apps/web/src/app/api/admin/channels/meta/connect/route.ts` | new web | authed, tenant‑scoped; zod‑validate `{code, platformGroup, assets}`; call core completion; persist; map errors→status; enforce `maxChannels` on active count. |
| `apps/web/src/app/api/admin/channels/[id]/route.ts` (DELETE) | web | disconnect → unsubscribe + revoke + `disabled`. |
| `apps/web/src/components/integrations/channels-panel.tsx` + `channels-api.ts` | web UI | load Meta SDK, launch Embedded Signup per platform, status chips (`pending/active/needs_reauth`), Reconnect, Disconnect. |
| `maxChannels` limit call site | fix | count only non‑`disabled`/`failed`. |

## 7. Security
- App **secret** only server‑side (env `META_APP_SECRET`); code exchange server‑side; browser gets only app id + config ids (public).
- Tokens **encrypted at rest** (`encryptCredential`); never logged (reuse the secret‑free logger).
- Connect route is authed (`requireTenant`) + tenant‑scoped; the `code` is single‑use/short‑lived; redirect domain allowlisted in the Meta app.
- Isolation: connections written via `withTenant`; inbound routing (`resolveChannelConnection`) unchanged (already tenant‑correct by asset id).

## 8. Founder inputs (env; from the Meta app — **Dev mode is enough to build/test**)
`META_APP_ID`, `META_APP_SECRET`, `META_LOGIN_CONFIG_ID` (Login‑for‑Business config; scopes `pages_messaging`, `pages_show_list`, `instagram_manage_messages`, `business_management`), `META_WHATSAPP_CONFIG_ID` (WA Embedded Signup), `META_GRAPH_VERSION`, and the existing webhook verify token. I'll request these when the build reaches the route/UI.

## 9. Testing
- **Unit (core, mocked `MetaGraphClient`):** code→token exchange; `subscribed_apps` is called for every Page/WABA; multi‑Page fan‑out; IG resolution → second row; WhatsApp phone register + WABA subscribe; token‑refresh acts only on near‑expiry rows; `markNeedsReauth` on Graph 190; `activeConnectionCount` excludes disabled/failed; encrypt round‑trip.
- **Web (route):** auth required; tenant‑scoped write; `maxChannels` enforced on active count (regression for the lockout bug — disabled rows don't block); partial‑subscribe → per‑row status.
- **Worker:** the refresh job wiring.
- All against `chaty_test` with the standard env prefix. The client‑side SDK popup is validated manually in Dev mode against the founder's Meta app (not unit‑testable).

## 10. Meta API verification points (verify against current Meta Graph docs at build — Meta changes these)
Exact request/response shapes to confirm at build time (Graph `META_GRAPH_VERSION`), grounded in `docs/ops/meta-review.md`: the Embedded‑Signup `code` exchange endpoint + response; `GET /me/accounts` (granted Pages + page tokens); `GET /{page-id}?fields=instagram_business_account`; `POST /{page-id}/subscribed_apps` (+ subscribed fields); WhatsApp `POST /{phone-number-id}/register`; `POST /{waba-id}/subscribed_apps`; long‑lived token exchange + which tokens carry an `expires_in`.

## 11. Risks / open
- Meta Graph shapes drift — mitigated by isolating all Graph calls behind the injectable client + verifying at build.
- Advanced Access gates real‑merchant completion — a founder/ops dependency, not a code blocker; SP1 is fully buildable + unit‑testable + dev‑mode‑demoable without it.
- WhatsApp token non‑expiry assumption — verify; `expires_at` nullable makes either case safe.
