#!/bin/bash
# Runs once on first cluster init. Creates the three-role security model (SPEC §3)
# and the test database. Idempotence not needed: initdb runs this exactly once.
set -euo pipefail

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-EOSQL
  -- chaty_app: what request handlers + per-tenant jobs use. RLS applies (no bypass).
  CREATE ROLE chaty_app LOGIN PASSWORD '${CHATY_APP_DB_PASSWORD}';
  -- chaty_ops: BYPASSRLS for genuinely cross-tenant jobs ONLY (reconciliation, rollups,
  -- platform analytics). Never request handlers. SPEC §3 item 3.
  CREATE ROLE chaty_ops LOGIN PASSWORD '${CHATY_OPS_DB_PASSWORD}' BYPASSRLS;

  GRANT CONNECT ON DATABASE chaty TO chaty_app, chaty_ops;
  GRANT USAGE ON SCHEMA public TO chaty_app, chaty_ops;
  -- Table grants are issued by migrations (ALTER DEFAULT PRIVILEGES below covers new tables).
  ALTER DEFAULT PRIVILEGES FOR ROLE chaty_admin IN SCHEMA public
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO chaty_app, chaty_ops;
  ALTER DEFAULT PRIVILEGES FOR ROLE chaty_admin IN SCHEMA public
    GRANT USAGE, SELECT ON SEQUENCES TO chaty_app, chaty_ops;

  CREATE EXTENSION IF NOT EXISTS vector;
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
EOSQL

createdb --username "$POSTGRES_USER" chaty_test
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname chaty_test <<-EOSQL
  GRANT CONNECT ON DATABASE chaty_test TO chaty_app, chaty_ops;
  GRANT USAGE ON SCHEMA public TO chaty_app, chaty_ops;
  ALTER DEFAULT PRIVILEGES FOR ROLE chaty_admin IN SCHEMA public
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO chaty_app, chaty_ops;
  ALTER DEFAULT PRIVILEGES FOR ROLE chaty_admin IN SCHEMA public
    GRANT USAGE, SELECT ON SEQUENCES TO chaty_app, chaty_ops;
  CREATE EXTENSION IF NOT EXISTS vector;
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
EOSQL

# litellm: the proxy's own DB (per-tenant virtual keys + spend logs, SPEC §5.4).
# LiteLLM owns this schema itself — it runs its Prisma migrations against
# DATABASE_URL on boot, but it will NOT create the database, so we must. Owned by
# chaty_admin (the role LiteLLM connects as). Recreating this on a fresh cluster
# init is a DR requirement: without it LiteLLM 500s on /key/generate and every
# tenant loses virtual-key issuance + the budget ratchet.
createdb --username "$POSTGRES_USER" --owner "$POSTGRES_USER" litellm
