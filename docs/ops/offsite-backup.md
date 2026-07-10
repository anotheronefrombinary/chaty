# Off-host encrypted backups (restic → S3-compatible)

The on-host nightly dumps (`scripts/backup.sh` → `backups/`) do **not** survive host loss.
This is the disaster-recovery layer: encrypted, deduplicated snapshots pushed to an
off-host S3-compatible object store with `restic`. **Client-side encryption** — the
remote never sees plaintext DB data.

Status: **mechanism built and proven** (full backup→S3→restore→verify cycle passes
against a MinIO S3 server). It is **dormant until credentials land** — `backup-offsite.sh`
no-ops cleanly while `RESTIC_REPOSITORY` is unset.

## Pick a target — free to start

| Provider | Free tier | Egress | Notes |
|---|---|---|---|
| **Cloudflare R2** ✅ recommended | **10 GB storage free** | **$0 egress, ever** | You already run chaty.ge on Cloudflare. S3-compatible. Best fit. |
| Backblaze B2 | 10 GB free | 3× daily storage free | S3-compatible, solid alternative. |
| Storj / Filebase / iDrive e2 | small free tiers | varies | all S3-compatible → work unchanged. |

chaty's dumps are ~1 MB compressed, so **10 GB free holds years of history**. No paid
account needed to start. The scripts are provider-agnostic — only the env changes.

## Setup with Cloudflare R2 (~3 min, free)

1. Cloudflare dashboard → **R2** → *Create bucket* → name it e.g. `chaty-backups`.
2. R2 → *Manage R2 API Tokens* → *Create API token* → **Object Read & Write**, scoped to
   that bucket → copy the **Access Key ID** and **Secret Access Key**, and note your
   **Account ID** (shown in the R2 overview / the S3 endpoint).
3. Put these in `/var/chaty/.env` (already git-ignored):
   ```
   RESTIC_REPOSITORY=s3:https://<ACCOUNT_ID>.r2.cloudflarestorage.com/chaty-backups
   RESTIC_PASSWORD=<a long random passphrase — generate with: openssl rand -hex 32>
   AWS_ACCESS_KEY_ID=<R2 Access Key ID>
   AWS_SECRET_ACCESS_KEY=<R2 Secret Access Key>
   ```
   ⚠️ **Store `RESTIC_PASSWORD` somewhere OFF this host too** (a password manager). Without
   it the backups are unrecoverable — that is the whole point of client-side encryption.
4. Enable the daily timer:
   ```
   cp infra/systemd/chaty-backup-offsite.{service,timer} /etc/systemd/system/
   systemctl daemon-reload && systemctl enable --now chaty-backup-offsite.timer
   ```
5. Prove it once, by hand:
   ```
   set -a && . /var/chaty/.env && set +a
   scripts/backup-offsite.sh          # first run inits the repo + pushes a snapshot
   scripts/restore-offsite-drill.sh   # pulls FROM R2 → scratch DB → verifies → drops it
   ```

Backblaze B2 is identical with `RESTIC_REPOSITORY=s3:https://s3.<region>.backblazeb2.com/<bucket>`
and a B2 application key as the AWS_* pair.

## What runs
- `scripts/backup-offsite.sh` (daily, 04:15) — refreshes local dumps, then
  `restic backup` + `restic forget --keep-daily 7 --keep-weekly 4 --keep-monthly 6 --prune`
  + a 10% integrity check.
- `scripts/restore-offsite-drill.sh` — run it **monthly by hand** (or add a timer). A backup
  you have never restored is not a backup.

## Recovery, for real
```
set -a && . /var/chaty/.env && set +a
restic snapshots                       # find the snapshot you want
restic restore <id> --target /tmp/rec  # pull the dumps down
# then pg_restore the chosen dump into a fresh DB (see restore-offsite-drill.sh),
# and re-provision tenant LiteLLM keys: pnpm --filter @chaty/core exec tsx scripts/golive.mts
```

## Still open
- **WAL archiving / PITR** (sub-24h RPO) is staged in `docker-compose.yml`; enabling needs a
  brief DB restart. Logical dumps give ~24h RPO until then — fine pre-launch.
