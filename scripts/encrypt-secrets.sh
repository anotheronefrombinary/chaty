#!/usr/bin/env bash
#
# chaty secret-bundle encryptor — the piece `scripts/backup.sh` deliberately
# leaves out.
#
# backup.sh dumps the DATA. This dumps the KEYS needed to bring a restored DB
# back to life: without CREDENTIAL_MASTER_KEY every encrypted channel/store
# credential in the restored database is permanently undecryptable, and without
# ANON_TOKEN_SECRET / BETTER_AUTH_SECRET every live session and anon token is
# invalidated. A data backup without this bundle is only half a restore.
#
# What it does:
#   * tars the env files listed in $SECRET_FILES (default: .env,
#     .env.bak.pre-nodeenv-fix, apps/web/.env)
#   * encrypts the tar with gpg symmetric AES-256. The passphrase is read from
#     the tty into a shell variable and handed to gpg on a file descriptor, so
#     it never appears in the process table, shell history, or a CI log.
#   * writes $OUT (default secrets/env-backup.tar.gz.gpg), which is SAFE to
#     commit: the plaintext tar is never written to disk, only piped.
#   * verifies the round-trip before exiting 0.
#
# The passphrase is NOT recoverable. Store it in a password manager BEFORE you
# rely on this bundle; a bundle whose passphrase is lost is indistinguishable
# from no backup at all.
#
# Restore with: scripts/decrypt-secrets.sh
#
# Config (all overridable via env):
#   SECRET_FILES  space-separated paths, relative to repo root
#   OUT           output path for the encrypted bundle
#   PASSPHRASE    non-interactive passphrase (for automation; prompts if unset)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

SECRET_FILES="${SECRET_FILES:-.env .env.bak.pre-nodeenv-fix apps/web/.env}"
OUT="${OUT:-secrets/env-backup.tar.gz.gpg}"

command -v gpg >/dev/null || { echo "FATAL: gpg not installed" >&2; exit 1; }

present=()
for f in $SECRET_FILES; do
  if [ -f "$f" ]; then present+=("$f"); else echo "skip (absent): $f" >&2; fi
done
[ ${#present[@]} -gt 0 ] || { echo "FATAL: none of \$SECRET_FILES exist" >&2; exit 1; }

# --- passphrase ------------------------------------------------------------
if [ -n "${PASSPHRASE:-}" ]; then
  pass="$PASSPHRASE"
else
  [ -t 0 ] || { echo "FATAL: no tty and \$PASSPHRASE unset" >&2; exit 1; }
  read -rsp "Passphrase (store it in a password manager NOW): " pass; echo
  read -rsp "Confirm passphrase: " pass2; echo
  [ "$pass" = "$pass2" ] || { echo "FATAL: passphrases do not match" >&2; exit 1; }
  unset pass2
fi
[ -n "$pass" ] || { echo "FATAL: empty passphrase refused" >&2; exit 1; }

# --- encrypt ---------------------------------------------------------------
echo "bundling: ${present[*]}"
mkdir -p "$(dirname "$OUT")"

tmp="$(mktemp "${OUT}.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

# fd 3 carries the passphrase; stdin stays free for the tar stream, so no
# plaintext tarball ever lands on disk.
tar czf - "${present[@]}" \
  | gpg --symmetric --cipher-algo AES256 --batch --yes \
        --pinentry-mode loopback --passphrase-fd 3 \
        --output "$tmp" 3<<<"$pass"

mv "$tmp" "$OUT"
trap - EXIT
echo "wrote $OUT ($(du -h "$OUT" | cut -f1))"

# --- verify ----------------------------------------------------------------
# A backup that has never been read back is a hypothesis, not a backup.
echo "verifying round-trip..."
listing="$(gpg --decrypt --quiet --batch --pinentry-mode loopback \
             --passphrase-fd 3 "$OUT" 3<<<"$pass" 2>/dev/null | tar tzf -)" || {
  echo "FATAL: bundle did NOT round-trip. Do not rely on it." >&2; exit 1; }

echo "OK — bundle decrypts. Contents:"
printf '  %s\n' $listing
