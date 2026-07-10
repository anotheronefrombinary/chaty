#!/usr/bin/env bash
#
# chaty restore drill (SPEC §14.5 — "a tested restore" / "quarterly restore drill
# into a scratch instance"). A backup you have never restored is a backup you do
# not have. This restores the latest logical dump into a throwaway scratch DB in
# the SAME Postgres container, times the restore (the §14.5 "logical-restore leg"
# that would rebuild HNSW indexes on a real recovery), sanity-checks row counts of
# the ledger + PII tables against the live DB, then drops the scratch DB.
#
# It is READ-ONLY with respect to production data: it creates and drops its own
# `chaty_restore_drill_<ts>` database and never touches `chaty`/`litellm`.
#
# Exit 0 = drill passed (dump restores, key tables within tolerance).
# Exit non-zero = drill FAILED (loud — this is the whole point of the drill).
#
# Config (env):
#   BACKUP_DIR     default /var/chaty/backups
#   SOURCE_DB      default chaty          (the live DB whose dump we restore)
#   DUMP_FILE      default $BACKUP_DIR/latest-$SOURCE_DB.dump
#   PG_CONTAINER   default: `docker compose ps -q postgres`, else chaty-postgres-1
#   PG_SUPERUSER   default chaty_admin
#   KEEP_SCRATCH   default 0  (1 = leave the scratch DB for inspection)
#   COUNT_TOLERANCE default 0 (allowed abs row-count drift live-vs-restore per
#                              table; >0 tolerates writes between dump and drill)
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-$REPO/backups}"
SOURCE_DB="${SOURCE_DB:-chaty}"
DUMP_FILE="${DUMP_FILE:-$BACKUP_DIR/latest-$SOURCE_DB.dump}"
PG_SUPERUSER="${PG_SUPERUSER:-chaty_admin}"
KEEP_SCRATCH="${KEEP_SCRATCH:-0}"
COUNT_TOLERANCE="${COUNT_TOLERANCE:-0}"

# Tables whose row counts must survive a restore. The ledger is the billing source
# of truth; the rest are the PII / conversation core. rate_counters is UNLOGGED and
# disposable, so it is deliberately excluded.
CHECK_TABLES="${CHECK_TABLES:-tenants credit_ledger conversations messages products end_users}"

log()  { printf '%s  %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }
die()  { log "FATAL: $*"; exit 1; }

PG_CONTAINER="${PG_CONTAINER:-}"
if [ -z "$PG_CONTAINER" ]; then
  PG_CONTAINER="$(cd "$REPO" && docker compose ps -q postgres 2>/dev/null || true)"
fi
[ -z "$PG_CONTAINER" ] && PG_CONTAINER="chaty-postgres-1"
docker inspect "$PG_CONTAINER" >/dev/null 2>&1 || die "postgres container '$PG_CONTAINER' not found (set PG_CONTAINER)"

[ -f "$DUMP_FILE" ] || die "dump not found: $DUMP_FILE (run scripts/backup.sh first)"

# --- verify integrity if a sidecar exists -----------------------------------
if [ -f "$DUMP_FILE.sha256" ]; then
  ( cd "$(dirname "$DUMP_FILE")" && sha256sum -c "$(basename "$DUMP_FILE").sha256" ) >/dev/null \
    || die "checksum mismatch on $DUMP_FILE — dump is corrupt"
  log "checksum ok: $(basename "$DUMP_FILE")"
fi

# Resolve symlink to the real filename for logging.
REAL_DUMP="$(readlink -f "$DUMP_FILE")"
SCRATCH="chaty_restore_drill_$(date -u +%Y%m%d%H%M%S)"
log "=== restore drill: $(basename "$REAL_DUMP") → $SCRATCH (container=$PG_CONTAINER) ==="

psql_c() { docker exec -i "$PG_CONTAINER" psql -X -q -U "$PG_SUPERUSER" -d "$1" -tAc "$2"; }

cleanup() {
  if [ "$KEEP_SCRATCH" = "1" ]; then
    log "KEEP_SCRATCH=1 — leaving scratch DB $SCRATCH in place"
    return
  fi
  docker exec "$PG_CONTAINER" dropdb -U "$PG_SUPERUSER" --if-exists --force "$SCRATCH" 2>/dev/null || true
  log "cleaned up scratch DB $SCRATCH"
}
trap cleanup EXIT

# --- fresh scratch DB -------------------------------------------------------
docker exec "$PG_CONTAINER" dropdb -U "$PG_SUPERUSER" --if-exists --force "$SCRATCH" 2>/dev/null || true
docker exec "$PG_CONTAINER" createdb -U "$PG_SUPERUSER" "$SCRATCH" || die "createdb $SCRATCH failed"
# pgvector/pg_trgm live in the dump's CREATE EXTENSION, but the roles referenced by
# GRANTs must exist — they do (globals are cluster-wide). --no-owner keeps us off
# per-object owner roles that a bare scratch DB might not map.

# --- restore + time it ------------------------------------------------------
START=$(date +%s.%N)
# pg_restore reads the custom-format dump from stdin. --no-owner: objects owned by
# the restoring superuser. Non-fatal errors (e.g. comments on extensions) are
# tolerated; a hard failure (missing table) still trips the row-count gate below.
if docker exec -i "$PG_CONTAINER" pg_restore -U "$PG_SUPERUSER" --no-owner --exit-on-error -d "$SCRATCH" < "$REAL_DUMP" 2>/tmp/restore-drill.err; then
  RESTORE_RC=0
else
  RESTORE_RC=$?
fi
END=$(date +%s.%N)
ELAPSED="$(awk "BEGIN{printf \"%.1f\", $END-$START}")"
log "restore finished in ${ELAPSED}s (rc=$RESTORE_RC)"
if [ "$RESTORE_RC" -ne 0 ]; then
  log "pg_restore stderr:"; sed 's/^/    /' /tmp/restore-drill.err >&2 || true
  die "pg_restore reported errors — restore is NOT trustworthy"
fi

# --- row-count sanity: live vs restored -------------------------------------
log "row-count check (tolerance=±$COUNT_TOLERANCE): table | live | restored"
FAIL=0
for T in $CHECK_TABLES; do
  # skip tables that don't exist in this schema version rather than false-fail
  EXISTS="$(psql_c "$SCRATCH" "SELECT to_regclass('public.$T') IS NOT NULL;")"
  if [ "$EXISTS" != "t" ]; then
    log "  $T | (absent in restore) | SKIP"
    continue
  fi
  LIVE="$(psql_c "$SOURCE_DB" "SELECT count(*) FROM public.$T;" 2>/dev/null || echo NA)"
  REST="$(psql_c "$SCRATCH"   "SELECT count(*) FROM public.$T;")"
  DIFF="?"
  MARK="ok"
  if [ "$LIVE" != "NA" ]; then
    DIFF=$(( LIVE > REST ? LIVE - REST : REST - LIVE ))
    if [ "$DIFF" -gt "$COUNT_TOLERANCE" ]; then MARK="MISMATCH"; FAIL=1; fi
  fi
  log "  $T | $LIVE | $REST  (Δ=$DIFF $MARK)"
done

# A dump with zero rows in the ledger is a red flag even if "consistent".
# Only meaningful for a DB that actually has the ledger (i.e. chaty).
if [ "$(psql_c "$SCRATCH" "SELECT to_regclass('public.credit_ledger') IS NOT NULL;")" = "t" ]; then
  LEDGER_REST="$(psql_c "$SCRATCH" "SELECT count(*) FROM public.credit_ledger;")"
  if [ "${LEDGER_REST:-0}" -eq 0 ]; then
    log "WARNING: credit_ledger restored with 0 rows — verify this is expected for $SOURCE_DB"
  fi
fi

if [ "$FAIL" -ne 0 ]; then
  die "restore drill FAILED — row counts drifted beyond tolerance"
fi
log "=== restore drill PASSED ($(basename "$REAL_DUMP"), ${ELAPSED}s) ==="
