# Ops scripts: backups and uptime alerting

Closes audit OPS-9 (no backups) and the alerting half of OPS-7 (nothing tells a human the site is down). Four scripts, installed on the Docker host. They never touch Docker containers, the app, Caddy or its config.

| Script | Installed as | When it runs |
|---|---|---|
| `backup.sh` | `/usr/local/sbin/coverpilot-backup` | 02:30 nightly (cron) |
| `restore.sh` | `/usr/local/sbin/coverpilot-restore` | by hand; the default is a safe drill |
| `uptime-check.sh` | `/usr/local/sbin/coverpilot-uptime-check` | every 2 minutes (cron) |
| `install-ops.sh` | not installed | once, as root: `sudo ./install-ops.sh` |

Install or update: copy this folder to the host and run `sudo ./install-ops.sh`. It is safe to repeat and never overwrites `/etc/coverpilot-ops.env`.

## What a backup contains

`/var/backups/coverpilot/coverpilot-YYYYMMDD-HHMMSS.tar.gz` plus a `.sha256` file.

- `coverpilot-data` volume: `memory.sqlite` through SQLite's online backup (consistent while the app runs, never writes to the live file), and the `.jsonl` files, `leads/`, `transcripts/`, `telemetry/` and the encrypted `vault/` as files, with owner and mode kept. A `.jsonl` being appended at that instant can end on a partial line; the readers skip a bad line.
- `caddy-data` volume: certificates and ACME state. Access logs are excluded.
- `MANIFEST.txt`: the row count of every SQLite table, which a restore checks against.

Retention: the newest archive of each of the last 14 days, plus the newest of each of the last 8 ISO weeks. `coverpilot-backup --prune-only` applies it on its own.

## Settings: `/etc/coverpilot-ops.env` (mode 0600, root)

| Key | Meaning |
|---|---|
| `PUBLIC_HOST` | host the uptime check calls (filled from the app's `.env` at install) |
| `BACKUP_REMOTE` | **empty by default.** `user@host:/path/` (rsync over ssh, key-based) or `s3://bucket/prefix/` (needs the `aws` CLI). Set it to get an off-host copy. |
| `ALERT_WEBHOOK` | **empty by default.** A Slack-compatible incoming-webhook URL. Unset means nothing is sent anywhere. |
| `KEEP_DAILY`, `KEEP_WEEKLY`, `FAIL_THRESHOLD` | 14, 8, 2 |

## Important limits

- **Until `BACKUP_REMOTE` is set, backups live on the same disk as the data.** They protect against a bad deploy, a corrupted file or an accidental delete, not against losing the host or its disk.
- The uptime check runs on the same host. It catches a broken app, proxy, certificate or build, but it cannot report that the whole host is down. For that, add one external monitor (any uptime service) pointed at `https://<host>/voice-agent/api/capacity`.

## Restore drill (do this after setting up, and now and then)

```
sudo coverpilot-restore latest
```

Verifies the checksum, unpacks into a throwaway directory under `/var/tmp`, runs `integrity_check` on every SQLite file and compares every table's row count with the manifest. Prints `RESTORE CHECK OK` or exits nonzero. It touches nothing live. Remove the copy afterwards with the command it prints.

## Restoring for real

```
cd ~/coverpilot && docker compose stop coverpilot
sudo coverpilot-restore <archive> --into-live --yes-overwrite-live [--with-caddy]
docker compose start coverpilot
```

Both flags are required. It refuses while a container is using the volume (unless `--force-running`), saves the current contents first as `pre-restore-<time>.tar.gz`, and does not delete files that are not in the archive.

## Uptime alerts

Every run checks the homepage, `/voice-agent/api/capacity` (must contain `"limit"`) and `/build-flags.json` (must name a voice transport), each within 8 seconds. After `FAIL_THRESHOLD` failures in a row it sends one DOWN message, then nothing more while it stays down, then one RECOVERED message. Every run is logged to syslog: `journalctl -t coverpilot-uptime` or `grep coverpilot-uptime /var/log/syslog`. Backups log under `coverpilot-backup` and post to the webhook on failure.

## Tested

Run inside Ubuntu 24.04 against dummy volumes: backup with a writer holding an open transaction, archive contents and owners, checksum, drill with row counts, corrupted-archive refusal, the live-restore guards, retention over 160 faked archives, and the alert state machine (blip tolerated, one DOWN, no spam, one RECOVERED, wrong-body counts as failing, no webhook set).
