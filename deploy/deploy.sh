#!/usr/bin/env bash
# Deploy CoverPilot to a Docker host over SSH: no registry needed.
#
#   deploy/deploy.sh <ssh-target> <public-ip-or-hostname> [path/to/.env.local]
#
#   deploy/deploy.sh ubuntu@203.0.113.10 203.0.113.10     # a bare IP (203.0.113.0/24 is the documentation range)
#   deploy/deploy.sh my-ec2-alias app.example.com
#
# - A bare IP is served as <ip>.sslip.io so Caddy can get a real certificate without a domain.
# - The host needs Docker with the compose plugin and ports 80 and 443 open (plus SSH).
# - The image is built for linux/amd64 (most EC2 types). For Graviton (arm64) set PLATFORM=linux/arm64.
# - Extra ssh/scp options (for example -i key.pem) go in SSH_OPTS; extra docker build flags
#   (for example --build-arg NEXT_PUBLIC_ALLOW_OWN_FILES=true) go in BUILD_ARGS.
# - For MODEL_PROVIDER=vertex, set GCP_SA_KEY=/path/to/service-account.json: it is uploaded to
#   secrets/gcp-sa.json on the host and GOOGLE_APPLICATION_CREDENTIALS in the sent env file is rewritten
#   to the in-container path (/app/secrets/gcp-sa.json) regardless of what it says locally. Without
#   GCP_SA_KEY a harmless placeholder file is written instead, so the bind mount always has a target.
set -euo pipefail

TARGET="${1:?usage: deploy.sh <ssh-target> <public-ip-or-hostname> [env-file]}"
HOST_ARG="${2:?usage: deploy.sh <ssh-target> <public-ip-or-hostname> [env-file]}"
ENV_FILE="${3:-omni_browse/.env.local}"
PLATFORM="${PLATFORM:-linux/amd64}"
TAG="coverpilot:${PLATFORM#linux/}"
REMOTE_DIR="${REMOTE_DIR:-coverpilot}"
SSH_OPTS="${SSH_OPTS:-}"
GCP_SA_KEY="${GCP_SA_KEY:-}"
if [ -n "$GCP_SA_KEY" ] && [ ! -f "$GCP_SA_KEY" ]; then echo "GCP_SA_KEY not found: $GCP_SA_KEY" >&2; exit 1; fi

cd "$(dirname "$0")/.."
[ -f "$ENV_FILE" ] || { echo "env file not found: $ENV_FILE" >&2; exit 1; }

if [[ "$HOST_ARG" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then PUBLIC_HOST="${HOST_ARG}.sslip.io"; else PUBLIC_HOST="$HOST_ARG"; fi

# shellcheck disable=SC2086
ssh_() { ssh $SSH_OPTS "$TARGET" "$@"; }

echo "==> checking the host"
ssh_ 'docker compose version >/dev/null 2>&1' || {
  echo "Docker with the compose plugin is not installed on $TARGET." >&2
  echo "Install it first, for example on Ubuntu:  curl -fsSL https://get.docker.com | sudo sh && sudo usermod -aG docker \$USER  (then log out and in)" >&2
  exit 1
}

echo "==> building $TAG"
# shellcheck disable=SC2086
docker build --platform "$PLATFORM" -t "$TAG" ${BUILD_ARGS:-} .

echo "==> sending the image (this is a few hundred MB compressed)"
docker save "$TAG" | gzip | ssh_ "gunzip | docker load"

echo "==> sending the stack and keys"
# The directory is owner-only on the host; the files themselves must stay readable because the container runs as uid 10001.
ssh_ "mkdir -p $REMOTE_DIR/secrets && chmod 700 $REMOTE_DIR/secrets"
# shellcheck disable=SC2086
scp $SSH_OPTS deploy/docker-compose.yml deploy/Caddyfile "$TARGET:$REMOTE_DIR/"

TMP_ENV="$(mktemp)"
trap 'rm -f "$TMP_ENV"' EXIT
# The env file's own GOOGLE_APPLICATION_CREDENTIALS, if any, points at a local path (e.g. on this Mac);
# the only valid in-container value is where gcp-sa.json is bind-mounted below.
sed "s#^GOOGLE_APPLICATION_CREDENTIALS=.*#GOOGLE_APPLICATION_CREDENTIALS=/app/secrets/gcp-sa.json#" "$ENV_FILE" > "$TMP_ENV"
# shellcheck disable=SC2086
scp $SSH_OPTS "$TMP_ENV" "$TARGET:$REMOTE_DIR/secrets/.env.local"

if [ -n "$GCP_SA_KEY" ]; then
  # shellcheck disable=SC2086
  scp $SSH_OPTS "$GCP_SA_KEY" "$TARGET:$REMOTE_DIR/secrets/gcp-sa.json"
else
  ssh_ "[ -f $REMOTE_DIR/secrets/gcp-sa.json ] || echo '{}' > $REMOTE_DIR/secrets/gcp-sa.json"
fi
ssh_ "chmod 644 $REMOTE_DIR/secrets/.env.local $REMOTE_DIR/secrets/gcp-sa.json && printf 'PUBLIC_HOST=%s\nCOVERPILOT_IMAGE=%s\n' '$PUBLIC_HOST' '$TAG' > $REMOTE_DIR/.env"

echo "==> starting"
ssh_ "cd $REMOTE_DIR && docker compose up -d"

echo
echo "Deployed. Open https://$PUBLIC_HOST (presenter view: https://$PUBLIC_HOST/presenter)"
echo "The first request can take a few seconds while Caddy gets the certificate."
echo "Logs: ssh $TARGET 'cd $REMOTE_DIR && docker compose logs -f'"
