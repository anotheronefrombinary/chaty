#!/usr/bin/env bash
#
# chaty nightly logical backup (SPEC §14.5 — "Postgres automated backups with a
# tested restore"; audit TOP-priority LOW "no backups/PITR").
#
# What it does, per run:
#   * pg_dump -Fc (custom, compressed) of every DB in $BACKUP_DBS (default:
#     chaty litellm) via `docker exec` on the compose Postgres container, so the
#     dumping pg_dump always matches the server version.
#   * pg_dumpall --globals-only  → role/grant definitions (no table data).
#   * a .sha256 sidecar per artifact.
#   * refreshes latest-<db>.dump symlinks (consumed by restore-drill.sh).
#   * prunes artifacts older than $BACKUP_KEEP_DAYS.
#
# It is idempotent, safe to run by hand or from the systemd timer
# (infra/systemd/chaty-backup.{service,timer}), and self-serialises with flock so
# two runs never overlap. Everything logs to $BACKUP_DIR/backup.log AND stdout.
#
# THIS IS NOT DISASTER RECOVERY on its own: the dumps land on the same host as the
# DB. Off-host replication (rsync/object storage to another machine) is required
# and NOT configured here — see docs/ops/backup-restore.md. WAL archiving for PITR
# is staged (commented) in docker-compose.yml; logical dumps give a ~24h RPO until
# it is enabled.
#
# Config (all overridable via env):
#   BACKUP_DIR        default /var/chaty/backups
#   BACKUP_DBS        default "chaty litellm"
#   BACKUP_KEEP_DAYS  default 14
#   PG_CONTAINER      default: `docker compose ps -q postgres`, else chaty-postgres-1
#   PG_SUPERUSER      default chaty_admin
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-$REPO/backups}"
BACKUP_DBS="${BACKUP_DBS:-chaty litellm}"
BACKUP_KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
PG_SUPERUSER="${PG_SUPERUSER:-chaty_admin}"

mkdir -p "$BACKUP_DIR"
LOG="$BACKUP_DIR/backup.log"

log() { printf '%s  %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "$LOG" >&2; }
die() { log "FATAL: $*"; exit 1; }

# --- serialise: never let two backups run at once ---------------------------
exec 9>"$BACKUP_DIR/.backup.lock"
if ! flock -n 9; then
  log "another backup run holds the lock — exiting"
  exit 0
fi

# --- resolve the Postgres container -----------------------------------------
PG_CONTAINER="${PG_CONTAINER:-}"
if [ -z "$PG_CONTAINER" ]; then
  PG_CONTAINER="$(cd "$REPO" && docker compose ps -q postgres 2>/dev/null || true)"
fi
[ -z "$PG_CONTAINER" ] && PG_CONTAINER="chaty-postgres-1"
docker inspect "$PG_CONTAINER" >/dev/null 2>&1 || die "postgres container '$PG_CONTAINER' not found (set PG_CONTAINER)"

TS="$(date -u +%Y%m%dT%H%M%SZ)"
log "=== backup start ts=$TS container=$PG_CONTAINER dbs='$BACKUP_DBS' keep=${BACKUP_KEEP_DAYS}d ==="

sidecar() { # $1 = artifact path — write a sha256 sidecar next to it
  ( cd "$(dirname "$1")" && sha256sum "$(basename "$1")" > "$1.sha256" )
}

# --- globals (roles/grants; no table data) ----------------------------------
GLOBALS="$BACKUP_DIR/globals-$TS.sql"
if docker exec "$PG_CONTAINER" pg_dumpall -U "$PG_SUPERUSER" --globals-only > "$GLOBALS" 2>>"$LOG"; then
  sidecar "$GLOBALS"
  log "globals dumped: $(basename "$GLOBALS") ($(wc -c <"$GLOBALS") bytes)"
else
  rm -f "$GLOBALS"
  die "pg_dumpall --globals-only failed"
fi

# --- per-DB custom-format dumps ---------------------------------------------
FAILED=0
for DB in $BACKUP_DBS; do
  OUT="$BACKUP_DIR/${DB}-${TS}.dump"
  TMP="$OUT.partial"
  log "dumping $DB → $(basename "$OUT")"
  # -Fc custom format: compressed, selective pg_restore, parallelisable.
  # Stream binary to a .partial first; only publish + symlink on success so a
  # crashed dump can never masquerade as a good backup.
  if docker exec "$PG_CONTAINER" pg_dump -U "$PG_SUPERUSER" -Fc --no-owner -d "$DB" > "$TMP" 2>>"$LOG"; then
    mv "$TMP" "$OUT"
    sidecar "$OUT"
    ln -sfn "$(basename "$OUT")" "$BACKUP_DIR/latest-${DB}.dump"
    log "  ok: $DB ($(wc -c <"$OUT") bytes)"
  else
    rm -f "$TMP"
    log "  ERROR: pg_dump of $DB failed"
    FAILED=1
  fi
done

# --- rotation ---------------------------------------------------------------
PRUNED="$(find "$BACKUP_DIR" -maxdepth 1 -type f \
  \( -name '*.dump' -o -name '*.dump.sha256' -o -name 'globals-*.sql' -o -name 'globals-*.sql.sha256' \) \
  -mtime +"$BACKUP_KEEP_DAYS" -print -delete | wc -l)"
log "rotation: pruned $PRUNED artifact(s) older than ${BACKUP_KEEP_DAYS}d"

if [ "$FAILED" -ne 0 ]; then
  die "one or more dumps failed — see log above"
fi
log "=== backup ok ts=$TS ==="
