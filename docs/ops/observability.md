# LLM observability — decision & follow-up

SPEC §14.5 ("Langfuse self-hosted … every generation tagged with
`tenant_id`/`conversation_id`") and §17.2 ("compose: web, worker, LiteLLM,
Langfuse + managed Postgres"). Audit LOW: *"No LLM observability — Langfuse absent
from compose; only the in-request `debug` payload exists."*

## Decision (2026-07-10): DEFER Langfuse to a separate host; ship structured logging now

**Honest call: do not co-locate Langfuse on the app box.** Verified current
footprint (langfuse.com/self-hosting, 2026-07):

- **Langfuse v3 (current)** self-host is **six containers** — `langfuse-web`,
  `langfuse-worker`, **ClickHouse**, **Redis/Valkey**, **MinIO** (S3-compatible
  blob store), and its **own Postgres** — with a recommended floor of **~4 vCPU /
  8 GB RAM / ~100 GB disk of its own** (ClickHouse alone wants 8 GiB). Blob storage
  and Redis are mandatory, not optional, in v3.
- **Langfuse v2 (Postgres-only)** is lightweight but is **EOL / unmaintained** — not
  worth adopting new for a product that will run for years.

This single host already runs **postgres + litellm + web + worker** on a 97 GB
disk. Bolting the v3 stack onto it would roughly double the resident footprint and
put a heavy analytics DB in the blast radius of the production app + billing DB.
That is the wrong trade for week 6. So:

- **Now:** structured generation logging via LiteLLM's Postgres spend logs + the
  §14.2 in-request debug payload (below).
- **Follow-up:** Langfuse v3 on a **dedicated observability host**, wired via the
  already-staged LiteLLM `success_callback` env. Reference compose footprint is in
  `docker-compose.yml` (commented, marked "DO NOT uncomment on this host").

## What we HAVE for "why was the AI weird" today

1. **LiteLLM spend logs (Postgres, `litellm` DB).** Every proxied generation writes
   a `LiteLLM_SpendLogs` row: model, prompt/completion tokens, `spend`, request id,
   timestamps, and any request `metadata`. This is durable, queryable structured
   logging of every call and its cost — the §14.7 margin reconciliation already
   reads it. Query example:
   ```sql
   SELECT startTime, model, total_tokens, spend, request_id
   FROM "LiteLLM_SpendLogs" ORDER BY startTime DESC LIMIT 50;
   ```
2. **In-request debug payload (§14.2 playground).** Rewritten query, retrieved
   chunks with scores, tool calls, token counts, cost — surfaced in the admin
   playground's "why this answer" pane. This is the per-turn trace for debugging.
3. **App logs** for the streamText loop + guard decisions (no prompt/response
   bodies — `set_verbose: false`, §14.6).

Gap vs Langfuse: no cross-turn trace timeline UI, no sampling review workflow
(§17.3 weekly failure review leans on this), no one-click "report bad answer →
trace" artifact (§17.2). Those wait for the Langfuse host.

## Wiring Langfuse when the host exists (contract for the health + agent teams)

The compose env is **already staged** (commented) on the `litellm` service:
`LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_HOST`. To turn it on:

1. **Health agent** (owns `infra/litellm/config.yaml`): add
   ```yaml
   litellm_settings:
     success_callback: ["langfuse"]
   ```
   and set the three env vars (uncomment in `docker-compose.yml`).
2. **Agent team** (owns `packages/agent`): pass metadata on each model call so the
   trace is tagged per §14.5. LiteLLM's Langfuse integration reads these keys from
   the request `metadata`:
   ```jsonc
   metadata: {
     "trace_id":        conversationId,        // groups a conversation
     "generation_name": "chat|rewrite|guard",  // which call in the loop
     "trace_user_id":   endUserAnonId,
     "tags":            ["tenant:" + tenantId, "conversation:" + conversationId]
   }
   ```
   Tenant/conversation tagging is what makes §14.6 erasure ("deletes the
   conversation-tagged Langfuse traces") and the §15.4 "link out to Langfuse
   traces" possible.
3. **This ops layer**: add the Langfuse host to backups + the off-host plan, and
   add trace-deletion to the GDPR erasure path (§14.6).

Until all three land, LiteLLM spend logs + the debug payload are the system of
record for "what did the model do."
