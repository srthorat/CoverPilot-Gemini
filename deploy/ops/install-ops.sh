#!/usr/bin/env bash
# Installs the CoverPilot ops scripts on the Docker host. Run as root from the directory that holds them:
#
#   sudo ./install-ops.sh
#
# Safe to run again: it overwrites the three programs and the cron file with the same content, and creates
# /etc/coverpilot-ops.env (0600) only if it does not exist, so your settings are never replaced. It does not touch
# Docker, the containers, the volumes, Caddy or the app.
#
#   /usr/local/sbin/coverpilot-backup         nightly at 02:30 (cron)
#   /usr/local/sbin/coverpilot-restore        manual; the default is a safe drill
#   /usr/local/sbin/coverpilot-uptime-check   every 2 minutes (cron)
set -euo pipefail

[ "$(id -u)" = 0 ] || { echo "run as root (sudo ./install-ops.sh)" >&2; exit 1; }
here="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="${COVERPILOT_DIR:-/home/ubuntu/coverpilot}"

for f in backup.sh restore.sh uptime-check.sh; do
  [ -f "$here/$f" ] || { echo "missing $here/$f" >&2; exit 1; }
  bash -n "$here/$f"
done
command -v python3 >/dev/null || { echo "python3 is required (SQLite online backup)" >&2; exit 1; }
for tool in tar gzip sha256sum flock curl logger; do
  command -v "$tool" >/dev/null || { echo "missing tool: $tool" >&2; exit 1; }
done

install -m 0755 -o root -g root "$here/backup.sh" /usr/local/sbin/coverpilot-backup
install -m 0755 -o root -g root "$here/restore.sh" /usr/local/sbin/coverpilot-restore
install -m 0755 -o root -g root "$here/uptime-check.sh" /usr/local/sbin/coverpilot-uptime-check
install -d -m 0700 -o root -g root /var/backups/coverpilot /var/lib/coverpilot-ops

if [ ! -f /etc/coverpilot-ops.env ]; then
  host="$(sed -n 's/^PUBLIC_HOST=//p' "$APP_DIR/.env" 2>/dev/null | head -1 || true)"
  umask 077
  cat > /etc/coverpilot-ops.env <<EOF
# Settings for the coverpilot ops scripts. Plain KEY=VALUE, no quotes needed. Mode 0600, root only.
PUBLIC_HOST=${host}
# Where nightly backups go on this host.
BACKUP_DIR=/var/backups/coverpilot
# Off-host copy of each backup. Unset = backups stay on this host only. Either:
#   BACKUP_REMOTE=user@backuphost:/srv/backups/coverpilot/     (rsync over ssh, key-based, BatchMode)
#   BACKUP_REMOTE=s3://your-bucket/coverpilot/                 (needs the aws CLI and its credentials)
BACKUP_REMOTE=
# Slack-compatible incoming-webhook URL for uptime and backup-failure alerts. Unset = no alerts are sent.
ALERT_WEBHOOK=
KEEP_DAILY=14
KEEP_WEEKLY=8
FAIL_THRESHOLD=2
EOF
  chmod 0600 /etc/coverpilot-ops.env
  echo "created /etc/coverpilot-ops.env (PUBLIC_HOST=${host:-<unset, fill it in>}); BACKUP_REMOTE and ALERT_WEBHOOK are empty"
else
  echo "kept the existing /etc/coverpilot-ops.env"
fi

cat > /etc/cron.d/coverpilot-ops <<'EOF'
# Installed by deploy/ops/install-ops.sh. Both scripts log to syslog (tags coverpilot-backup, coverpilot-uptime).
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
30 2 * * * root /usr/local/sbin/coverpilot-backup >/dev/null 2>&1
*/2 * * * * root /usr/local/sbin/coverpilot-uptime-check >/dev/null 2>&1
EOF
chmod 0644 /etc/cron.d/coverpilot-ops

echo "installed: coverpilot-backup, coverpilot-restore, coverpilot-uptime-check; cron: /etc/cron.d/coverpilot-ops"
