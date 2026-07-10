# /var/chaty/backups

Local backup landing zone. **Contents are the billing ledger + all tenant PII — never commit, never expose.**

Layout:

| Path | What | Written by |
|---|---|---|
| `chaty-<UTC-timestamp>.dump` | `pg_dump -Fc` of the `chaty` app DB (ledger, conversations, PII) | `scripts/backup.sh` |
| `litellm-<UTC-timestamp>.dump` | `pg_dump -Fc` of the `litellm` spend/key DB | `scripts/backup.sh` |
| `globals-<UTC-timestamp>.sql` | `pg_dumpall --globals-only` (roles, grants — no DB data) | `scripts/backup.sh` |
| `*.dump.sha256` / `*.sql.sha256` | integrity sidecar for each artifact | `scripts/backup.sh` |
| `backup.log` | append-only run log | `scripts/backup.sh` |
| `latest-chaty.dump` → symlink | newest `chaty` dump (used by the restore drill) | `scripts/backup.sh` |
| `latest-litellm.dump` → symlink | newest `litellm` dump | `scripts/backup.sh` |
| `wal-archive/` | **staged** WAL archive target for PITR (empty until `archive_mode=on`) | Postgres `archive_command` |

Rotation: dumps older than `BACKUP_KEEP_DAYS` (default 14) are pruned each run.

**These local files are NOT disaster recovery.** They sit on the same host as the
database. Off-host replication (rsync / object storage to another machine) is the
real DR requirement and is not yet configured — see `docs/ops/backup-restore.md`.
