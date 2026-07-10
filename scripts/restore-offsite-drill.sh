#!/usr/bin/env bash
#
# chaty OFF-HOST restore drill (SPEC §14.5 "a tested restore"). Proves the full
# disaster path: pull the latest snapshot FROM the remote object store, restore a
# dump into a scratch DB, verify row counts, drop the scratch DB. A backup you
# have never restored is not a backup.
#
# GATED like backup-offsite.sh (RESTIC_REPOSITORY). Run by hand or a monthly timer.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
log() { printf '%s  restore-drill: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }

[ -z "${RESTIC_REPOSITORY:-}" ] && { log "RESTIC_REPOSITORY unset — nothing to drill."; exit 0; }
: "${RESTIC_PASSWORD:?}"
DB="${DRILL_DB:-chaty}"                       # which dumped DB to verify
SCRATCH="offsite_drill_$(date -u +%s)"
PG_CONTAINER="${PG_CONTAINER:-chaty-postgres-1}"
PG_SUPERUSER="${PG_SUPERUSER:-chaty_admin}"
PGPW="$(grep -E '^POSTGRES_PASSWORD=' "$REPO/.env" | cut -d= -f2-)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"; docker exec -e PGPASSWORD="$PGPW" "$PG_CONTAINER" dropdb -U "$PG_SUPERUSER" --if-exists "$SCRATCH" >/dev/null 2>&1 || true' EXIT

log "restoring latest snapshot from $RESTIC_REPOSITORY …"
restic restore latest --target "$WORK" >/dev/null
# Pick the newest REAL timestamped dump (never the latest-*.dump symlink, which
# restores dangling) — the timestamp name sorts chronologically.
DUMP="$(find "$WORK" -type f -name "${DB}-*.dump" | sort | tail -1)"
[ -z "$DUMP" ] && { log "FATAL: no real ${DB}-*.dump in the restored snapshot"; exit 1; }
SZ="$(stat -c%s "$DUMP")"
log "restored dump: $DUMP (${SZ} bytes)"
[ "$SZ" -lt 100 ] && { log "FATAL: restored dump is implausibly small (${SZ}B)"; exit 1; }

# Restore into a scratch DB inside the pg container.
docker exec -e PGPASSWORD="$PGPW" "$PG_CONTAINER" createdb -U "$PG_SUPERUSER" "$SCRATCH"
docker cp "$DUMP" "$PG_CONTAINER:/tmp/drill.dump"
docker exec -e PGPASSWORD="$PGPW" "$PG_CONTAINER" pg_restore -U "$PG_SUPERUSER" -d "$SCRATCH" --no-owner /tmp/drill.dump >/dev/null 2>&1 || true
docker exec "$PG_CONTAINER" rm -f /tmp/drill.dump

ROWS="$(docker exec -e PGPASSWORD="$PGPW" "$PG_CONTAINER" psql -U "$PG_SUPERUSER" -d "$SCRATCH" -tAc \
  "select 'tenants='||(select count(*) from tenants)||' ledger='||(select count(*) from credit_ledger)" 2>/dev/null || echo 'verify-failed')"
log "scratch DB restored & queried: ${ROWS:-verify-failed}"
case "${ROWS:-}" in
  tenants=*) log "OFF-HOST RESTORE DRILL PASSED (scratch DB dropped on exit)." ;;
  *) log "FATAL: restored DB did not answer the sanity query"; exit 1 ;;
esac
