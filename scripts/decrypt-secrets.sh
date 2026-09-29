#!/usr/bin/env bash
#
# chaty secret-bundle restorer — counterpart to scripts/encrypt-secrets.sh.
#
# Decrypts secrets/env-backup.tar.gz.gpg. By DEFAULT it only LISTS the contents
# and extracts nothing: on a running host the live .env is the source of truth,
# and silently overwriting it with a stale bundle would swap the prod DB
# password and LiteLLM keys out from under a running chaty-web/chaty-worker.
#
# Pass --extract to actually write files. Existing files are moved aside to
# <file>.pre-restore.<timestamp> rather than clobbered.
#
# Typical disaster recovery, on a fresh box:
#   git clone <repo> /var/chaty && cd /var/chaty
#   scripts/decrypt-secrets.sh --extract
#   scripts/restore-prod.sh            # then the data
#
# Config:
#   IN          bundle path (default secrets/env-backup.tar.gz.gpg)
#   DEST        extraction root (default repo root)
#   PASSPHRASE  non-interactive passphrase (prompts if unset)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

IN="${IN:-secrets/env-backup.tar.gz.gpg}"
DEST="${DEST:-$ROOT}"
EXTRACT=0
[ "${1:-}" = "--extract" ] && EXTRACT=1

command -v gpg >/dev/null || { echo "FATAL: gpg not installed" >&2; exit 1; }
[ -f "$IN" ] || { echo "FATAL: no bundle at $IN" >&2; exit 1; }

if [ -n "${PASSPHRASE:-}" ]; then
  pass="$PASSPHRASE"
else
  [ -t 0 ] || { echo "FATAL: no tty and \$PASSPHRASE unset" >&2; exit 1; }
  read -rsp "Passphrase: " pass; echo
fi

plain() { gpg --decrypt --quiet --batch --pinentry-mode loopback \
              --passphrase-fd 3 "$IN" 3<<<"$pass" 2>/dev/null; }

listing="$(plain | tar tzf -)" || { echo "FATAL: wrong passphrase or corrupt bundle" >&2; exit 1; }

if [ "$EXTRACT" -eq 0 ]; then
  echo "$IN contains:"
  printf '  %s\n' $listing
  echo
  echo "Nothing written. Re-run with --extract to restore these files."
  exit 0
fi

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
for f in $listing; do
  if [ -f "$DEST/$f" ]; then
    mv "$DEST/$f" "$DEST/$f.pre-restore.$stamp"
    echo "moved aside: $f -> $f.pre-restore.$stamp"
  fi
done

plain | tar xzf - -C "$DEST"
printf 'restored: %s\n' $listing

# The env files carry live credentials; keep them owner-only regardless of the
# umask that happened to be in effect at extraction time.
for f in $listing; do [ -f "$DEST/$f" ] && chmod 600 "$DEST/$f"; done
echo "done (mode 600). Restart chaty-web / chaty-worker to pick up changes."
