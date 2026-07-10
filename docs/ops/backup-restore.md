# Backups, restore, and PITR — runbook

SPEC §14.5. Audit's **top-priority** reliability gap: *"single local `pgdata`
volume, no WAL archiving; the billing ledger + all PII are un-backed-up."*

This closes the logical-backup + tested-restore half **now**, and **stages** WAL
archiving for point-in-time recovery (PITR) behind a scheduled restart that the
integrator applies.

---

## What exists after week 6

| Piece | State | Where |
|---|---|---|
| Nightly logical backup (`pg_dump -Fc` of `chaty` + `litellm` + globals) | **DONE** | `scripts/backup.sh` |
| Rotation (keep N days, default 14) + sha256 sidecars + `latest-*` symlinks | **DONE** | `scripts/backup.sh` |
| systemd timer (03:30 UTC daily, `Persistent=true`) | **DONE (install pending)** | `infra/systemd/chaty-backup.{service,timer}` |
| Tested restore drill (restore latest dump into scratch DB, row-count gate) | **DONE + RUN** | `scripts/restore-drill.sh` |
| WAL archiving for PITR | **STAGED** (needs a scheduled restart) | `docker-compose.yml` (commented) |
| Off-host / off-site replication | **TODO — founder input required** | see below |

RPO today: **≤ 24 h** (last nightly dump). With WAL archiving enabled, RPO drops to
**seconds** (last archived segment). The billing ledger is the source of truth, so
PITR is the real target — §14.5 calls daily-snapshots-only "unacceptable."

---

## Nightly logical backup

```bash
/var/chaty/scripts/backup.sh            # safe to run by hand anytime
```

- Dumps every DB in `BACKUP_DBS` (default `chaty litellm`) via `docker exec pg_dump`
  in the compose Postgres container, so the dumper always matches the server (18.4).
- Custom format (`-Fc`): compressed, selective/parallel restore.
- Writes to `BACKUP_DIR` (default `/var/chaty/backups`), one file per DB per run,
  plus `globals-*.sql` (roles/grants) and a `.sha256` per artifact.
- Refreshes `latest-chaty.dump` / `latest-litellm.dump` symlinks.
- Prunes artifacts older than `BACKUP_KEEP_DAYS` (default 14).
- Serialised with `flock`; logs to `$BACKUP_DIR/backup.log` and stderr.

Tunables are env vars (`BACKUP_DIR`, `BACKUP_DBS`, `BACKUP_KEEP_DAYS`,
`PG_CONTAINER`, `PG_SUPERUSER`).

### Install the timer

```bash
cp /var/chaty/infra/systemd/chaty-backup.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now chaty-backup.timer
systemctl list-timers chaty-backup.timer      # confirm next run
systemctl start chaty-backup.service          # optional: run one now
journalctl -u chaty-backup.service --no-pager # inspect a run
```

---

## Restore drill (do this quarterly — §14.5)

> A backup you have never restored is a backup you do not have.

```bash
/var/chaty/scripts/restore-drill.sh                       # drills latest chaty dump
SOURCE_DB=litellm CHECK_TABLES="" /var/chaty/scripts/restore-drill.sh   # litellm
```

It restores the latest dump into a throwaway `chaty_restore_drill_<ts>` DB **in the
same container**, verifies the sha256, times the restore (the §14.5 logical-restore
leg — this is where an HNSW index rebuild would show up on a real recovery),
compares row counts of the ledger + PII tables against the live DB, then drops the
scratch DB. Exit 0 = pass; non-zero = loud failure. It never touches `chaty`/`litellm`.

**Verified 2026-07-10:** `chaty` dump restored in 0.6 s, all key tables Δ=0
(tenants 2, credit_ledger 13, conversations 11, messages 23, products 4,
end_users 11); `litellm` dump restored in 4.3 s, no errors. *(Restore time will
grow with the `chunks` HNSW index once real knowledge is ingested — re-time then.)*

### Real recovery (production is gone)

```bash
# 1. bring up a clean Postgres (compose), 2. load globals, 3. restore per-DB:
cat backups/globals-<ts>.sql | docker exec -i <pg> psql -U chaty_admin -d postgres
docker exec -i <pg> createdb -U chaty_admin chaty
docker exec -i <pg> pg_restore -U chaty_admin --no-owner -d chaty < backups/latest-chaty.dump
docker exec -i <pg> createdb -U chaty_admin litellm
docker exec -i <pg> pg_restore -U chaty_admin --no-owner -d litellm < backups/latest-litellm.dump
```
Then run `pnpm db:migrate` if the dump predates the current schema head, and
re-provision app roles' passwords from `.env` if the globals dump is not used.

---

## PITR / WAL archiving — STAGED (needs a scheduled restart)

`archive_mode` is a postmaster setting: **turning it on requires a Postgres
restart.** This agent does not restart the live DB. The config is staged as a
commented block in `docker-compose.yml`. To enable during a maintenance window:

1. Uncomment the `./backups/wal-archive:/wal-archive` volume mount on `postgres`.
2. Uncomment the `command:` block (sets `archive_mode=on`, a fail-safe
   `archive_command` that refuses to overwrite an existing segment, `wal_level=replica`
   — already the default — and `archive_timeout=300`).
3. `docker compose up -d postgres` (this **recreates/restarts** the container).
4. Take a fresh base backup so the archive has a restore anchor:
   ```bash
   docker exec <pg> psql -U chaty_admin -c "SELECT pg_backup_start('anchor');"
   # copy the data dir (or use pg_basebackup to a second location), then:
   docker exec <pg> psql -U chaty_admin -c "SELECT pg_backup_stop();"
   ```
5. Add WAL-archive pruning to the retention story (old segments before the oldest
   base backup you keep are dead weight).

To recover to a point in time: restore a base backup, drop a `recovery.signal`,
set `restore_command` to read `/wal-archive`, and `recovery_target_time`.

---

## OFF-HOST replication — REQUIRED, NOT YET DONE (founder input needed)

**Everything above still lives on the same physical host as the database.** Disk
failure, host loss, or ransomware takes the DB *and* its backups *and* the WAL
archive together. That is not disaster recovery.

The real requirement — and it needs the founder to provide a target + credentials:

- **Pick a target**: another host (rsync/SSH), or object storage (S3/R2/B2 —
  Cloudflare R2 is already in the account per project memory).
- **Ship both** the nightly dumps *and* (once enabled) the `wal-archive/` segments
  off-box on a schedule (a second systemd timer running `rsync`/`rclone`).
- **Encrypt in transit and at rest** (these dumps are the full PII + ledger).
- **Test the off-host restore** — pulling back from the remote is the drill that
  actually matters.

Until this lands, the honest DR posture is: **survives DB corruption / bad
migration / accidental delete; does NOT survive loss of this host.** Flagged to the
integrator/founder.
