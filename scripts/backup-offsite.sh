#!/usr/bin/env bash
#
# chaty OFF-HOST backup (SPEC §14.5; audit TOP-priority DR gap "backups are
# on-host only — do not survive host loss").
#
# Pushes the local logical dumps (produced by backup.sh) to an S3-compatible
# object store via restic — ENCRYPTED and deduplicated client-side, so the remote
# never sees plaintext DB data. Works with Cloudflare R2 / Backblaze B2 / AWS S3 /
# Wasabi / MinIO — any S3 API.
#
# GATED on credentials (like the OpenAI/Stripe keys): if RESTIC_REPOSITORY is
# unset this is a clean NO-OP (exit 0), so the systemd timer is harmless until the
# founder provides an off-host target. See docs/ops/backup-restore.md.
#
# Required env (put in /var/chaty/.env, loaded by the systemd unit):
#   RESTIC_REPOSITORY   e.g. s3:https://<accountid>.r2.cloudflarestorage.com/chaty-backups
#   RESTIC_PASSWORD     the repo encryption passphrase (KEEP IT SAFE + OFF-HOST —
#                       without it the backups are unrecoverable)
#   AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY   the S3 credentials (R2 token, etc.)
# Optional:
#   RESTIC_KEEP_DAILY=7 RESTIC_KEEP_WEEKLY=4 RESTIC_KEEP_MONTHLY=6
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-$REPO/backups}"
LOG="$BACKUP_DIR/backup.log"
mkdir -p "$BACKUP_DIR"
log() { printf '%s  offsite: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "$LOG" >&2; }

if [ -z "${RESTIC_REPOSITORY:-}" ]; then
  log "RESTIC_REPOSITORY unset — off-host backup not configured; skipping (no-op)."
  exit 0
fi
: "${RESTIC_PASSWORD:?RESTIC_PASSWORD required when RESTIC_REPOSITORY is set}"

# 1. Refresh the local logical dumps first (reuses the tested local backup).
log "running local backup.sh to refresh dumps…"
"$REPO/scripts/backup.sh" >/dev/null

# 2. Initialise the remote repo once (idempotent — ignore 'already initialized').
if ! restic cat config >/dev/null 2>&1; then
  log "initialising restic repo at $RESTIC_REPOSITORY"
  restic init
fi

# 3. Snapshot the dumps (restic dedups + encrypts client-side).
log "backing up $BACKUP_DIR → restic repo…"
restic backup "$BACKUP_DIR" \
  --tag chaty --host chaty-prod \
  --exclude "$BACKUP_DIR/.backup.lock" --exclude "$LOG"

# 4. Retention: keep a sensible ladder, prune the rest.
restic forget \
  --keep-daily "${RESTIC_KEEP_DAILY:-7}" \
  --keep-weekly "${RESTIC_KEEP_WEEKLY:-4}" \
  --keep-monthly "${RESTIC_KEEP_MONTHLY:-6}" \
  --prune >/dev/null

# 5. Integrity check (subset each run; full check is cheap at this size).
restic check --read-data-subset=10% >/dev/null || log "WARN: restic check reported an issue"
log "off-host snapshot complete: $(restic snapshots --latest 1 --json 2>/dev/null | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d[0]["short_id"] if d else "?")' 2>/dev/null || echo ok)"
