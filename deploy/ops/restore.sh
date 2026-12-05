#!/usr/bin/env bash
# Restore a CoverPilot backup (audit OPS-9). The default is a SAFE DRILL: the archive is checked and unpacked into a
# throwaway directory and proven (checksum, SQLite integrity_check, row counts against the manifest). Nothing live
# is touched.
#
#   coverpilot-restore <archive> [--target DIR]
#   coverpilot-restore latest
#   coverpilot-restore <archive> --into-live --yes-overwrite-live [--with-caddy] [--force-running]
#
# <archive> is a file name inside BACKUP_DIR, a path, or "latest".
#
# --into-live copies the archive's files over the real volume. It needs BOTH --into-live and --yes-overwrite-live,
# refuses while a container is using the volume unless --force-running is given (stop the app first: a running app
# holds memory.sqlite), and first saves what is there now as BACKUP_DIR/pre-restore-<time>.tar.gz. Files in the
# volume that are not in the archive are left alone; nothing is deleted. --with-caddy also restores certificates.
set -euo pipefail
umask 077

ENV_FILE="${COVERPILOT_OPS_ENV:-/etc/coverpilot-ops.env}"
# shellcheck disable=SC1090
if [ -f "$ENV_FILE" ]; then set -a; . "$ENV_FILE"; set +a; fi
BACKUP_DIR="${BACKUP_DIR:-/var/backups/coverpilot}"
DATA_VOLUME="${DATA_VOLUME:-coverpilot_coverpilot-data}"
CADDY_VOLUME="${CADDY_VOLUME:-coverpilot_caddy-data}"

die() { echo "restore: $*" >&2; exit 1; }
log() { echo "$(date -u +%FT%TZ) $*"; logger -t coverpilot-restore -- "$*" 2>/dev/null || true; }

archive="" target="" into_live=0 confirmed=0 with_caddy=0 force_running=0
while [ $# -gt 0 ]; do
  case "$1" in
    --target) target="${2:?--target needs a directory}"; shift ;;
    --into-live) into_live=1 ;;
    --yes-overwrite-live) confirmed=1 ;;
    --with-caddy) with_caddy=1 ;;
    --force-running) force_running=1 ;;
    -h|--help) sed -n '2,17p' "$0"; exit 0 ;;
    -*) die "unknown option: $1" ;;
    *) [ -z "$archive" ] || die "one archive only"; archive="$1" ;;
  esac
  shift
done
[ -n "$archive" ] || die "usage: coverpilot-restore <archive|latest> [--target DIR] [--into-live --yes-overwrite-live]"

if [ "$archive" = "latest" ]; then
  archive="$(ls -1 "$BACKUP_DIR"/coverpilot-*.tar.gz 2>/dev/null | sort | tail -1)"
  [ -n "$archive" ] || die "no archives in $BACKUP_DIR"
elif [[ "$archive" != */* ]]; then
  archive="$BACKUP_DIR/$archive"
fi
[ -f "$archive" ] || die "archive not found: $archive"
[ -f "$archive.sha256" ] || die "no checksum file next to the archive ($archive.sha256); refusing to restore unverified data"

if [ "$into_live" = 1 ] && [ "$confirmed" != 1 ]; then
  die "--into-live overwrites live data; add --yes-overwrite-live to confirm"
fi

echo "checking $archive"
(cd "$(dirname "$archive")" && sha256sum -c "$(basename "$archive").sha256") || die "CHECKSUM MISMATCH: the archive is damaged or was altered; not restoring"

drill_dir_made=0
if [ -z "$target" ]; then
  target="$(mktemp -d /var/tmp/coverpilot-restore.XXXXXX)"
  drill_dir_made=1
else
  mkdir -p "$target"
fi
tar -xzpf "$archive" -C "$target"
echo "unpacked into $target"

python3 - "$target" <<'PY'
import os, sqlite3, sys

root = sys.argv[1]
expected = {}
with open(os.path.join(root, "MANIFEST.txt")) as handle:
    for line in handle:
        parts = line.split()
        if len(parts) == 4 and parts[0] == "sqlite":
            expected[(parts[1], parts[2])] = int(parts[3])

actual, files = {}, set()
data = os.path.join(root, "coverpilot-data")
for dirpath, _, names in os.walk(data):
    for name in names:
        if name.endswith(".sqlite"):
            path = os.path.join(dirpath, name)
            rel = os.path.relpath(path, data)
            files.add(rel)
            conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
            verdict = conn.execute("pragma integrity_check").fetchone()[0]
            if verdict != "ok":
                sys.exit(f"RESTORE CHECK FAILED: {rel} integrity_check: {verdict}")
            for (table,) in conn.execute("select name from sqlite_master where type='table'"):
                actual[(rel, table)] = conn.execute(f'select count(*) from "{table}"').fetchone()[0]
            conn.close()

if actual != expected:
    sys.exit(f"RESTORE CHECK FAILED: row counts differ from the manifest\n  manifest: {expected}\n  restored: {actual}")
for (rel, table), count in sorted(actual.items()):
    print(f"  {rel} {table}: {count} rows (matches manifest)")
print(f"RESTORE CHECK OK: {len(files)} sqlite file(s), {len(actual)} table(s), integrity ok, row counts match")
PY

if [ "$into_live" != 1 ]; then
  if [ "$drill_dir_made" = 1 ]; then
    echo "drill only: nothing live was touched. Remove the throwaway copy with: rm -rf $target"
  fi
  exit 0
fi

# ---- live restore ----
if [ -n "${DATA_DIR:-}" ]; then data_dir=$DATA_DIR; else data_dir="$(docker volume inspect -f '{{.Mountpoint}}' "$DATA_VOLUME")"; fi
if [ -n "${CADDY_DIR:-}" ]; then caddy_dir=$CADDY_DIR; else caddy_dir="$(docker volume inspect -f '{{.Mountpoint}}' "$CADDY_VOLUME")"; fi

if [ -z "${DATA_DIR:-}" ] && [ "$force_running" != 1 ]; then
  users="$(docker ps -q --filter "volume=$DATA_VOLUME" | wc -l | tr -d ' ')"
  [ "$users" = 0 ] || die "$users running container(s) use $DATA_VOLUME; stop the app first (cd ~/coverpilot && docker compose stop coverpilot) or pass --force-running"
fi

safety="$BACKUP_DIR/pre-restore-$(date -u +%Y%m%d-%H%M%S).tar.gz"
tar -C "$data_dir" -czpf "$safety" .
log "saved the current data volume to $safety"
tar -C "$target/coverpilot-data" -cf - . | tar -C "$data_dir" -xpf -
log "restored coverpilot-data from $(basename "$archive")"
if [ "$with_caddy" = 1 ]; then
  tar -C "$target/caddy-data" -cf - . | tar -C "$caddy_dir" -xpf -
  log "restored caddy-data from $(basename "$archive")"
fi
echo "live restore done. Start the app again: cd ~/coverpilot && docker compose start coverpilot"
