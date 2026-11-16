#!/usr/bin/env bash
# Start the CoverPilot demo locally: Python voice agent (.venv) + Next.js app.
# Usage: ./run-local.sh            (Ctrl+C stops both)
# Keys and TURN settings are read from omni_browse/.env.local by both processes.
set -euo pipefail
cd "$(dirname "$0")"

APP_PORT="${PORT:-3004}"
AGENT_PORT="${AGENT_PORT:-7860}"
PY=voice-agent-py/.venv/bin/python

if [ ! -x "$PY" ]; then
  echo "No .venv in voice-agent-py. Create it once with:  cd voice-agent-py && uv sync" >&2
  exit 1
fi
if [ ! -d omni_browse/node_modules ]; then
  echo "No node_modules in omni_browse. Run once:  cd omni_browse && pnpm install" >&2
  exit 1
fi

# A shell profile's own GOOGLE_APPLICATION_CREDENTIALS (for some other project) silently wins over
# omni_browse/.env.local's: bot.py loads that file with override=False, so whatever the shell already
# has set stays set. Caught live (16 Nov 2026): Vertex auth failed with a permission error because the
# live session was authenticating as an unrelated project's service account the whole time. If the one
# already in the environment isn't this project's, drop it so .env.local's own value is the one that
# actually gets used; an explicit `GOOGLE_APPLICATION_CREDENTIALS=... ./run-local.sh` for this project
# is left alone.
if [ -n "${GOOGLE_APPLICATION_CREDENTIALS:-}" ] && [ -f "$GOOGLE_APPLICATION_CREDENTIALS" ]; then
  sa_project="$("$PY" -c "import json,sys; print(json.load(open(sys.argv[1])).get('project_id',''))" "$GOOGLE_APPLICATION_CREDENTIALS" 2>/dev/null || true)"
  want_project="$(grep -m1 '^GOOGLE_CLOUD_PROJECT=' omni_browse/.env.local 2>/dev/null | cut -d= -f2-)"
  if [ -n "$want_project" ] && [ "$sa_project" != "$want_project" ]; then
    echo "Ignoring GOOGLE_APPLICATION_CREDENTIALS from your shell (project '$sa_project', this project needs '$want_project'); using omni_browse/.env.local instead." >&2
    unset GOOGLE_APPLICATION_CREDENTIALS
  fi
fi

cleanup() { kill 0 2>/dev/null || true; }
trap cleanup EXIT INT TERM

( cd voice-agent-py && exec "$PWD/.venv/bin/python" bot.py -t webrtc --host 0.0.0.0 --port "$AGENT_PORT" \
    --allowed-origins "http://localhost:$APP_PORT" "http://127.0.0.1:$APP_PORT" ) &

# The browser labels its captions from NEXT_PUBLIC_MODEL_PROVIDER (read when the web server starts); follow MODEL_PROVIDER
# unless it is set explicitly, so a Vertex run never shows Meta model names.
export NEXT_PUBLIC_MODEL_PROVIDER="${NEXT_PUBLIC_MODEL_PROVIDER:-${MODEL_PROVIDER:-}}"

( cd omni_browse && PORT="$APP_PORT" VOICE_AGENT_URL="http://127.0.0.1:$AGENT_PORT" exec node server.mjs ) &

echo "CoverPilot: app http://localhost:$APP_PORT   voice agent http://localhost:$AGENT_PORT"
wait
