-- SP1 Meta/WhatsApp connect design §5 — channel_connections lifecycle columns.
-- expires_at: nullable per-endpoint token expiry. FB long-lived user tokens
-- expire (~60d, refreshable); derived Page tokens and WhatsApp Embedded-Signup
-- tokens are typically non-expiring and leave this NULL. The refresh job
-- (packages/core/src/channels/token-refresh.ts) only acts on rows where
-- expires_at is non-null and near.
-- metadata: asset display name, waba_id, linked ig business account id,
-- subscribed_at, page name — schemaless per platform, jsonb NOT NULL default
-- '{}' so every existing row (and every future insert) has a well-formed value.
-- status stays `text` (no DB enum): the app now writes
-- active | pending_review | needs_reauth | disabled | failed (pending_review
-- is the pre-existing legacy-manual-paste marker, kept as-is — SP1 never
-- writes a bare 'pending'); existing rows keep their current 'active' value
-- untouched — no backfill needed.
-- No RLS changes: channel_connections already has ENABLE+FORCE ROW LEVEL
-- SECURITY (0000/0001) — this migration only adds columns.
ALTER TABLE "channel_connections" ADD COLUMN "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "channel_connections" ADD COLUMN "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL;
