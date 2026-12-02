#!/usr/bin/env bash
# Nightly backup of CoverPilot's two Docker volumes (audit OPS-9).
#
#   coverpilot-backup               make a backup now, then apply retention
#   coverpilot-backup --prune-only  only apply retention to BACKUP_DIR
#
# - coverpilot_coverpilot-data: memory.sqlite is copied with SQLite's online backup API (consistent while the app
#   runs, and it never writes to the live file); the append-only .jsonl files and the vault are copied as files.
#   A .jsonl being appended to at that instant can end on a partial line; every reader skips a bad line.
# - coverpilot_caddy-data: certificates and ACME state. The access logs are left out (large, rotated, not state).
# - Output: BACKUP_DIR/coverpilot-YYYYMMDD-HHMMSS.tar.gz plus a .sha256 sidecar; MANIFEST.txt inside lists the row
#   count of every table so a restore can prove it matches.
# - Retention: the newest archive of each of the last KEEP_DAILY days (14) plus the newest of each of the last
#   KEEP_WEEKLY ISO weeks (8).
# - Off-host copy runs ONLY when BACKUP_REMOTE is set in /etc/coverpilot-ops.env: an rsync/ssh destination
#   (user@host:/path/) or s3://bucket/prefix/ (needs the aws CLI). Nothing is invented; unset means local only.
# - Exits nonzero on any failure and posts to ALERT_WEBHOOK if one is set.
#
# Settings come from /etc/coverpilot-ops.env (override the path with COVERPILOT_OPS_ENV). DATA_DIR and CADDY_DIR
# point at plain directories instead of the Docker volumes (used by the tests and by restore drills).
set -euo pipefail
umask 077

ENV_FILE="${COVERPILOT_OPS_ENV:-/etc/coverpilot-ops.env}"
# shellcheck disable=SC1090
if [ -f "$ENV_FILE" ]; then set -a; . "$ENV_FILE"; set +a; fi
BACKUP_DIR="${BACKUP_DIR:-/var/backups/coverpilot}"
DATA_VOLUME="${DATA_VOLUME:-coverpilot_coverpilot-data}"
CADDY_VOLUME="${CADDY_VOLUME:-coverpilot_caddy-data}"
KEEP_DAILY="${KEEP_DAILY:-14}"
KEEP_WEEKLY="${KEEP_WEEKLY:-8}"
MIN_FREE_MB="${MIN_FREE_MB:-1024}"
STAGE=""

log() { logger -t coverpilot-backup -- "$*" 2>/dev/null || true; echo "$(date -u +%FT%TZ) $*"; }

alert() {
  [ -n "${ALERT_WEBHOOK:-}" ] || return 0
  curl -fsS -m 10 -H 'Content-Type: application/json' -d "{\"text\":\"$1\"}" "$ALERT_WEBHOOK" >/dev/null 2>&1 || true
}

on_exit() {
  rc=$?
  [ -n "$STAGE" ] && rm -rf "$STAGE"
  if [ "$rc" -ne 0 ]; then
    log "FAILED (exit $rc)"
    alert "coverpilot backup FAILED on $(hostname) (exit $rc). See syslog tag coverpilot-backup."
  fi
}
trap on_exit EXIT

prune() {
  python3 - "$BACKUP_DIR" "$KEEP_DAILY" "$KEEP_WEEKLY" <<'PY'
import datetime, os, re, sys

directory, keep_daily, keep_weekly = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
pattern = re.compile(r"^coverpilot-(\d{8})-(\d{6})\.tar\.gz$")
found = []
for name in os.listdir(directory):
    m = pattern.match(name)
    if m:
        found.append((m.group(1) + m.group(2), name, datetime.datetime.strptime(m.group(1), "%Y%m%d").date()))
found.sort(reverse=True)  # newest first, by the timestamp in the name

keep, days, weeks = set(), [], []
for _, name, day in found:
    if day not in days:
        days.append(day)
        if len(days) <= keep_daily:
            keep.add(name)
    week = day.isocalendar()[:2]
    if week not in weeks:
        weeks.append(week)
        if len(weeks) <= keep_weekly:
            keep.add(name)

removed = 0
for _, name, _ in found:
    if name not in keep:
        for suffix in ("", ".sha256"):
            try:
                os.remove(os.path.join(directory, name + suffix))
            except FileNotFoundError:
                pass
        removed += 1
print(f"retention: kept {len(keep)} archive(s), removed {removed}")
PY
}

copy_tree() { # <src> <dst> [tar --exclude args...]; preserves owner and mode, tolerates "file changed as we read it"
  local src=$1 dst=$2 rc=0
  shift 2
  mkdir -p "$dst"
  tar --warning=no-file-changed -C "$src" "$@" -cf - . | tar -C "$dst" -xpf - || rc=$?
  [ "$rc" -le 1 ] || return "$rc"
}

snapshot_sqlite() { # <data dir in the volume> <staged copy dir>: online backup of every sqlite file, plus manifest lines
  python3 - "$1" "$2" <<'PY'
import os, sqlite3, sys

src_root, dst_root = sys.argv[1], sys.argv[2]
for dirpath, _, files in os.walk(src_root):
    for name in files:
        if not name.endswith(".sqlite"):
            continue
        src_path = os.path.join(dirpath, name)
        rel = os.path.relpath(src_path, src_root)
        dst_path = os.path.join(dst_root, rel)
        os.makedirs(os.path.dirname(dst_path), exist_ok=True)
        try:
            src = sqlite3.connect(f"file:{src_path}?mode=ro", uri=True, timeout=30)
            src.execute("select count(*) from sqlite_master").fetchone()
        except sqlite3.OperationalError:
            src = sqlite3.connect(src_path, timeout=30)  # a WAL database with no -shm yet cannot be opened read-only
        dst = sqlite3.connect(dst_path)
        src.backup(dst)
        src.close()
        check = dst.execute("pragma integrity_check").fetchone()[0]
        if check != "ok":
            sys.exit(f"integrity_check failed on the backup of {rel}: {check}")
        for (table,) in dst.execute("select name from sqlite_master where type='table'").fetchall():
            count = dst.execute(f'select count(*) from "{table}"').fetchone()[0]
            print(f"sqlite {rel} {table} {count}")
        dst.close()
        os.chmod(dst_path, os.stat(src_path).st_mode & 0o777)
        st = os.stat(src_path)
        try:
            os.chown(dst_path, st.st_uid, st.st_gid)
        except PermissionError:
            pass
PY
}

main() {
  mkdir -p "$BACKUP_DIR"
  chmod 700 "$BACKUP_DIR"
  if [ "${1:-}" = "--prune-only" ]; then prune; return 0; fi

  exec 9>"$BACKUP_DIR/.lock"
  flock -n 9 || { log "another backup is running; nothing to do"; return 0; }

  if [ -n "${DATA_DIR:-}" ]; then data_dir=$DATA_DIR; else data_dir="$(docker volume inspect -f '{{.Mountpoint}}' "$DATA_VOLUME")"; fi
  if [ -n "${CADDY_DIR:-}" ]; then caddy_dir=$CADDY_DIR; else caddy_dir="$(docker volume inspect -f '{{.Mountpoint}}' "$CADDY_VOLUME")"; fi
  [ -d "$data_dir" ] || { log "data directory not found: $data_dir"; return 1; }
  [ -d "$caddy_dir" ] || { log "caddy directory not found: $caddy_dir"; return 1; }

  free_mb=$(df -Pm "$BACKUP_DIR" | awk 'NR==2{print $4}')
  [ "$free_mb" -ge "$MIN_FREE_MB" ] || { log "only ${free_mb} MB free in $BACKUP_DIR (need ${MIN_FREE_MB}); not backing up"; return 1; }

  ts="$(date -u +%Y%m%d-%H%M%S)"
  name="coverpilot-$ts.tar.gz"
  STAGE="$(mktemp -d "$BACKUP_DIR/.stage.XXXXXX")"

  log "backing up $data_dir and $caddy_dir"
  copy_tree "$data_dir" "$STAGE/coverpilot-data" --exclude='*.sqlite' --exclude='*.sqlite-wal' --exclude='*.sqlite-shm' --exclude='*.sqlite-journal'
  snapshot_sqlite "$data_dir" "$STAGE/coverpilot-data" > "$STAGE/MANIFEST.txt"
  copy_tree "$caddy_dir" "$STAGE/caddy-data" --exclude='access*.log' --exclude='*.log'
  { echo "created $(date -u +%FT%TZ)"; echo "host $(hostname)"; } >> "$STAGE/MANIFEST.txt"

  tar -C "$STAGE" -czpf "$BACKUP_DIR/.$name.partial" .
  mv "$BACKUP_DIR/.$name.partial" "$BACKUP_DIR/$name"
  (cd "$BACKUP_DIR" && sha256sum "$name" > "$name.sha256" && sha256sum -c "$name.sha256" >/dev/null)
  tar -tzf "$BACKUP_DIR/$name" >/dev/null
  size="$(du -h "$BACKUP_DIR/$name" | cut -f1)"
  tables="$(grep -c '^sqlite ' "$STAGE/MANIFEST.txt" || true)"
  log "wrote $BACKUP_DIR/$name ($size, $tables sqlite table(s) recorded, checksum verified)"

  if [ -n "${BACKUP_REMOTE:-}" ]; then
    case "$BACKUP_REMOTE" in
      s3://*)
        command -v aws >/dev/null 2>&1 || { log "BACKUP_REMOTE is an s3:// destination but the aws CLI is not installed"; return 1; }
        aws s3 cp "$BACKUP_DIR/$name" "${BACKUP_REMOTE%/}/" >/dev/null
        aws s3 cp "$BACKUP_DIR/$name.sha256" "${BACKUP_REMOTE%/}/" >/dev/null ;;
      *)
        rsync -a -e "ssh -o BatchMode=yes -o ConnectTimeout=20" "$BACKUP_DIR/$name" "$BACKUP_DIR/$name.sha256" "$BACKUP_REMOTE" ;;
    esac
    log "copied $name to $BACKUP_REMOTE"
  else
    log "BACKUP_REMOTE is not set: this backup exists on this host only (see deploy/ops/README.md)"
  fi

  prune
}

main "$@"
