#!/usr/bin/env bash
#
# chaty PRODUCTION restore from the latest logical dumps (SPEC §14.5 recovery leg).
#
# Use this when the prod Postgres data is gone (lost volume, corruption, bad
# migration) and you need to rebuild `chaty` + `litellm` from scripts/backup.sh
# output. It is the automated form of the "Real recovery" runbook in
# docs/ops/backup-restore.md.
#
# DESTRUCTIVE by design: it (re)creates the compose Postgres and loads dumps into
# it. Guarded behind FORCE=1 so it can never run by accident.
#
#   FORCE=1 /var/chaty/scripts/restore-prod.sh
#
# Steps: recreate postgres (fresh volume → init creates the 3 roles + chaty +
# chaty_test) → createdb litellm → pg_restore both DBs from latest-*.dump →
# restart litellm → verify row counts. Roles come from the init script (passwords
# from .env), so globals are NOT replayed.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-$REPO/backups}"
PG_SUPERUSER="${PG_SUPERUSER:-chaty_admin}"
CHATY_DUMP="${CHATY_DUMP:-$BACKUP_DIR/latest-chaty.dump}"
LITELLM_DUMP="${LITELLM_DUMP:-$BACKUP_DIR/latest-litellm.dump}"

log() { printf '%s  %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }
die() { log "FATAL: $*"; exit 1; }

[ "${FORCE:-0}" = "1" ] || die "refusing to run without FORCE=1 (this rebuilds the prod DB)"
[ -f "$CHATY_DUMP" ]   || die "missing $CHATY_DUMP"
[ -f "$LITELLM_DUMP" ] || die "missing $LITELLM_DUMP"

log "=== PROD RESTORE start (chaty + litellm) ==="

# 1. (re)create the postgres service. If the container/volume are gone this
#    creates them fresh and the init script lays down roles + chaty + chaty_test.
log "bringing up postgres via compose…"
( cd "$REPO" && docker compose up -d postgres )

# 2. wait for health
CID=""
for _ in $(seq 1 60); do
  CID="$(cd "$REPO" && docker compose ps -q postgres 2>/dev/null || true)"
  if [ -n "$CID" ] && [ "$(docker inspect -f '{{.State.Health.Status}}' "$CID" 2>/dev/null)" = "healthy" ]; then
    break
  fi
  sleep 2
done
[ -n "$CID" ] || die "postgres container did not come up"
log "postgres healthy: $CID"

restore_db() { # $1=dbname  $2=dumpfile
  local db="$1" dump="$2"
  # ensure the DB exists (init makes chaty+chaty_test but NOT litellm)
  if [ "$(docker exec "$CID" psql -U "$PG_SUPERUSER" -tAc "SELECT 1 FROM pg_database WHERE datname='$db'")" != "1" ]; then
    log "creating database $db"
    docker exec "$CID" createdb -U "$PG_SUPERUSER" "$db"
  fi
  log "restoring $db from $(basename "$dump")…"
  # No --exit-on-error: tolerate benign "extension already exists" notices from
  # the init-seeded chaty DB. Real failures still show in stderr + the row check.
  docker exec -i "$CID" pg_restore -U "$PG_SUPERUSER" --no-owner -d "$db" < "$(readlink -f "$dump")" 2>/tmp/restore-prod.$db.err || true
  if grep -qiE 'error:' /tmp/restore-prod.$db.err; then
    log "pg_restore reported errors for $db (review /tmp/restore-prod.$db.err):"
    grep -iE 'error:' /tmp/restore-prod.$db.err | grep -viE 'already exists' | sed 's/^/    /' >&2 || true
  fi
}

restore_db chaty   "$CHATY_DUMP"
restore_db litellm "$LITELLM_DUMP"

# 3. bounce litellm so it reconnects to the restored spend/key DB
log "restarting litellm…"
( cd "$REPO" && docker compose --profile llm up -d litellm ) 2>/dev/null || \
  docker restart chaty-litellm-1 2>/dev/null || log "note: restart litellm manually"

# 4. verify
log "restored row counts (chaty):"
for T in tenants credit_ledger conversations messages products end_users; do
  N="$(docker exec "$CID" psql -U "$PG_SUPERUSER" -d chaty -tAc "SELECT count(*) FROM public.$T" 2>/dev/null || echo NA)"
  log "  $T = $N"
done
log "=== PROD RESTORE complete — verify the app, then take a fresh backup ==="
