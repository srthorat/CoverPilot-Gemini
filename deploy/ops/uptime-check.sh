#!/usr/bin/env bash
# External-style uptime check for CoverPilot (audit OPS-7), run from cron every 2 minutes.
#
# Checks, each with an 8 s limit (a slow answer is a failure, not a pass):
#   1. https://$PUBLIC_HOST/                            the app answers 200
#   2. https://$PUBLIC_HOST/voice-agent/api/capacity    the voice agent answers 200 with JSON
#   3. https://$PUBLIC_HOST/build-flags.json            200, and names a voice transport
#
# Alerting does not spam: after FAIL_THRESHOLD consecutive failing runs (default 2, so a single blip is ignored) it
# sends ONE "down" message; while it stays down it sends nothing more; when it passes again it sends ONE "recovered"
# message. State lives in /var/lib/coverpilot-ops/. Messages go to ALERT_WEBHOOK (Slack-compatible {"text": ...}) if
# that is set in /etc/coverpilot-ops.env; with it unset, nothing is sent anywhere, but every run is logged to
# syslog (tag coverpilot-uptime) so the history is there.
#
# Exit status: 0 when everything passes, 1 otherwise. CHECK_BASE_URL overrides https://$PUBLIC_HOST (tests).
set -uo pipefail
umask 077

ENV_FILE="${COVERPILOT_OPS_ENV:-/etc/coverpilot-ops.env}"
# shellcheck disable=SC1090
if [ -f "$ENV_FILE" ]; then set -a; . "$ENV_FILE"; set +a; fi
STATE_DIR="${STATE_DIR:-/var/lib/coverpilot-ops}"
FAIL_THRESHOLD="${FAIL_THRESHOLD:-2}"
TIMEOUT="${CHECK_TIMEOUT:-8}"
if [ -n "${CHECK_BASE_URL:-}" ]; then base="${CHECK_BASE_URL%/}"
elif [ -n "${PUBLIC_HOST:-}" ]; then base="https://$PUBLIC_HOST"
else echo "uptime-check: set PUBLIC_HOST in $ENV_FILE" >&2; exit 2; fi
mkdir -p "$STATE_DIR"
state_file="$STATE_DIR/uptime.state"

log() { logger -t coverpilot-uptime -- "$*" 2>/dev/null || true; }

send() {
  [ -n "${ALERT_WEBHOOK:-}" ] || return 0
  local msg=$1
  msg=${msg//\\/\\\\}; msg=${msg//\"/\\\"}; msg=${msg//$'\n'/ } # keep the JSON valid whatever curl printed
  curl -fsS -m 10 -H 'Content-Type: application/json' -d "{\"text\":\"$msg\"}" "$ALERT_WEBHOOK" >/dev/null 2>&1 \
    || log "could not post to ALERT_WEBHOOK"
}

failures=""
probe() { # <path> <what> [body must contain]
  local out code secs body
  body="$(mktemp)"
  out="$(curl -sS -m "$TIMEOUT" -o "$body" -w '%{http_code} %{time_total}' "$base$1" 2>&1)" || { failures="$failures; $2: $out"; rm -f "$body"; return; }
  code="${out%% *}"; secs="${out##* }"
  if [ "$code" != "200" ]; then failures="$failures; $2: HTTP $code in ${secs}s"
  elif [ -n "${3:-}" ] && ! grep -q "$3" "$body"; then failures="$failures; $2: 200 but the body lacks $3"
  fi
  rm -f "$body"
}

probe "/" "app"
probe "/voice-agent/api/capacity" "voice agent" '"limit"'
probe "/build-flags.json" "build flags" 'voiceTransport'

fail_count=0 alerted=0
# shellcheck disable=SC1090
[ -f "$state_file" ] && . "$state_file"

if [ -z "$failures" ]; then
  log "ok ($base)"
  if [ "$alerted" = 1 ]; then
    send "coverpilot RECOVERED: $base is answering again."
    log "recovered; alert sent"
  fi
  printf 'fail_count=0\nalerted=0\n' > "$state_file"
  exit 0
fi

fail_count=$((fail_count + 1))
log "FAIL $fail_count/$FAIL_THRESHOLD ($base)${failures}"
if [ "$fail_count" -ge "$FAIL_THRESHOLD" ] && [ "$alerted" != 1 ]; then
  send "coverpilot DOWN: $base${failures}"
  alerted=1
  log "down; alert sent"
fi
printf 'fail_count=%s\nalerted=%s\n' "$fail_count" "$alerted" > "$state_file"
exit 1
