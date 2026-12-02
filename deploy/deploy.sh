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
# - The image platform is taken from the host (uname -m). Set PLATFORM=linux/arm64 or linux/amd64 only to assert it:
#   a mismatch with the host aborts instead of shipping an image the host cannot run.
# - Extra ssh/scp options (for example -i key.pem) go in SSH_OPTS; extra docker build flags
#   (for example --build-arg NEXT_PUBLIC_ALLOW_OWN_FILES=true) go in BUILD_ARGS.
# - For MODEL_PROVIDER=vertex, set GCP_SA_KEY=/path/to/service-account.json: it is uploaded to
#   secrets/gcp-sa.json on the host and GOOGLE_APPLICATION_CREDENTIALS in the sent env file is rewritten
#   to the in-container path (/app/secrets/gcp-sa.json) regardless of what it says locally. Without
#   GCP_SA_KEY a harmless placeholder file is written instead, so the bind mount always has a target.
#
# Safety rails (added 2 Dec 2026 after three bad deploys in two days):
# - PUBLIC_HOST already on the host is kept when a different one is derived from the arguments (a bare IP given for a
#   host that serves a real domain broke its TLS on 1 Dec). FORCE_PUBLIC_HOST=1 overrides.
# - Free disk is checked first (MIN_FREE_GB, default 6); dangling images are pruned once, then it aborts if still low.
# - The image on the host must have the same layers as the local build after the load, or the deploy aborts before restarting.
# - NEXT_PUBLIC_* flags are read back from the built image (/build-flags.json) and must equal the --build-arg values.
# - The previous image stays on the host as coverpilot:previous; a failed health gate rolls back to it.
set -euo pipefail

TARGET="${1:?usage: deploy.sh <ssh-target> <public-ip-or-hostname> [env-file]}"
HOST_ARG="${2:?usage: deploy.sh <ssh-target> <public-ip-or-hostname> [env-file]}"
ENV_FILE="${3:-omni_browse/.env.local}"
REMOTE_DIR="${REMOTE_DIR:-coverpilot}"
SSH_OPTS="${SSH_OPTS:-}"
GCP_SA_KEY="${GCP_SA_KEY:-}"
MIN_FREE_GB="${MIN_FREE_GB:-6}"
FORCE_PUBLIC_HOST="${FORCE_PUBLIC_HOST:-0}"
if [ -n "$GCP_SA_KEY" ] && [ ! -f "$GCP_SA_KEY" ]; then echo "GCP_SA_KEY not found: $GCP_SA_KEY" >&2; exit 1; fi

cd "$(dirname "$0")/.."
[ -f "$ENV_FILE" ] || { echo "env file not found: $ENV_FILE" >&2; exit 1; }

# shellcheck disable=SC2086
ssh_() { ssh $SSH_OPTS "$TARGET" "$@"; }

echo "==> checking the host"
ssh_ 'docker compose version >/dev/null 2>&1' || {
  echo "Docker with the compose plugin is not installed on $TARGET." >&2
  echo "Install it first, for example on Ubuntu:  curl -fsSL https://get.docker.com | sudo sh && sudo usermod -aG docker \$USER  (then log out and in)" >&2
  exit 1
}

# Platform comes from the host, not a default that happens to be wrong for it.
case "$(ssh_ uname -m)" in
  aarch64|arm64) HOST_PLATFORM="linux/arm64" ;;
  x86_64|amd64) HOST_PLATFORM="linux/amd64" ;;
  *) echo "unsupported host architecture: $(ssh_ uname -m)" >&2; exit 1 ;;
esac
PLATFORM="${PLATFORM:-$HOST_PLATFORM}"
if [ "$PLATFORM" != "$HOST_PLATFORM" ]; then
  echo "PLATFORM=$PLATFORM does not match the host ($HOST_PLATFORM); it could not run the image. Aborting." >&2
  exit 1
fi
TAG="coverpilot:${PLATFORM#linux/}"

# Keep whatever the host already serves unless told otherwise.
if [[ "$HOST_ARG" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then DERIVED_HOST="${HOST_ARG}.sslip.io"; else DERIVED_HOST="$HOST_ARG"; fi
EXISTING_HOST="$(ssh_ "sed -n 's/^PUBLIC_HOST=//p' $REMOTE_DIR/.env 2>/dev/null | head -1" || true)"
if [ -n "$EXISTING_HOST" ] && [ "$EXISTING_HOST" != "$DERIVED_HOST" ] && [ "$FORCE_PUBLIC_HOST" != "1" ]; then
  echo "==> keeping the host's PUBLIC_HOST=$EXISTING_HOST (arguments imply $DERIVED_HOST; set FORCE_PUBLIC_HOST=1 to change it)"
  PUBLIC_HOST="$EXISTING_HOST"
else
  PUBLIC_HOST="$DERIVED_HOST"
fi

# A deploy restarts the app, which ends every live voice session. Refuse while someone is mid-session unless forced.
# An unreachable or unparsable capacity answer (a first deploy, a host that is down) does not block.
active_sessions() { curl -fsS --max-time 8 "https://$PUBLIC_HOST/voice-agent/api/capacity" 2>/dev/null | sed -n 's/.*"active": *\([0-9][0-9]*\).*/\1/p' || true; }
live="$(active_sessions)"
if [ -n "$live" ] && [ "$live" -gt 0 ] && [ "${FORCE_DEPLOY:-0}" != "1" ]; then
  echo "$live live voice session(s) on https://$PUBLIC_HOST; a deploy would cut them off. Retry later, or set FORCE_DEPLOY=1." >&2
  exit 1
fi

free_gb() { ssh_ "df -BG --output=avail / | tail -1 | tr -dc 0-9"; }
echo "==> checking free disk on the host (need ${MIN_FREE_GB} GB)"
if [ "$(free_gb)" -lt "$MIN_FREE_GB" ]; then
  echo "    low (${MIN_FREE_GB} GB needed, $(free_gb) GB free): pruning dangling images"
  ssh_ "docker image prune -f >/dev/null"
  if [ "$(free_gb)" -lt "$MIN_FREE_GB" ]; then
    echo "Only $(free_gb) GB free on $TARGET after pruning; not enough to unpack the image. Free space and retry." >&2
    exit 1
  fi
fi

echo "==> building $TAG"
# shellcheck disable=SC2086
docker build --platform "$PLATFORM" -t "$TAG" ${BUILD_ARGS:-} .

echo "==> checking the build flags reached the build"
BUILT_FLAGS="$(docker run --rm --entrypoint cat "$TAG" /app/omni_browse/public/build-flags.json)"
check_flag() { # <ARG name> <json key>
  local want got
  want="$(printf '%s' "${BUILD_ARGS:-}" | grep -o "$1=[^ ]*" | head -1 | cut -d= -f2- || true)"
  [ -z "$want" ] && return 0 # not passed: the Dockerfile default stands
  got="$(printf '%s' "$BUILT_FLAGS" | sed -n "s/.*\"$2\":\"\([^\"]*\)\".*/\1/p")"
  if [ "$got" != "$want" ]; then
    echo "Build flag mismatch: $1 was passed as '$want' but the image was built with '$got'. Is the ARG declared in the Dockerfile?" >&2
    exit 1
  fi
}
check_flag NEXT_PUBLIC_VOICE_TRANSPORT voiceTransport
check_flag NEXT_PUBLIC_MODEL_PROVIDER modelProvider
check_flag NEXT_PUBLIC_ALLOW_OWN_FILES allowOwnFiles
echo "    $BUILT_FLAGS"

echo "==> keeping the running image as coverpilot:previous for rollback"
# From the running container, not the $TAG name: a load that was not followed by a restart (an aborted deploy) moves
# the name to an image nothing is running, and tagging that would overwrite the real rollback target.
ssh_ "cd $REMOTE_DIR 2>/dev/null && cid=\$(docker compose ps -q coverpilot) && [ -n \"\$cid\" ] && docker tag \$(docker inspect -f '{{.Image}}' \"\$cid\") coverpilot:previous || true"

echo "==> sending the image (this is a few hundred MB compressed)"
docker save "$TAG" | gzip | ssh_ "gunzip | docker load"

# Compare the layer digests, not `.Id`: Docker Desktop (containerd store) and a classic engine report different ids for
# identical content, which made an id comparison abort a correct load on 2 Dec 2026.
LOCAL_LAYERS="$(docker image inspect -f '{{json .RootFS.Layers}}' "$TAG")"
REMOTE_LAYERS="$(ssh_ "docker image inspect -f '{{json .RootFS.Layers}}' $TAG 2>/dev/null" || true)"
if [ "$LOCAL_LAYERS" != "$REMOTE_LAYERS" ]; then
  echo "The image on the host does not have the layers of the one just built: the load failed or was partial. Nothing else was changed on the host." >&2
  exit 1
fi
GIT_REV="$(git rev-parse --short HEAD 2>/dev/null || echo nogit)$(git diff --quiet HEAD 2>/dev/null || echo -dirty)"
ssh_ "docker tag $TAG coverpilot:$GIT_REV" || true
echo "    host image tagged coverpilot:$GIT_REV"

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

# The Caddy container is not recreated by a deploy, so a changed Caddyfile (headers, log scrubbing) would sit unused
# until someone reloaded it. Validate first: a rejected file leaves the running config in place and fails the deploy.
echo "==> validating and reloading the Caddyfile"
ssh_ "cd $REMOTE_DIR && docker compose exec -T caddy caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1 && docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile" || {
  echo "Caddy rejected the new Caddyfile, or could not reload it; it keeps running the previous config. The app image was updated." >&2
  exit 1
}

rollback() {
  echo "==> health gate FAILED: $1" >&2
  if ssh_ "docker image inspect coverpilot:previous >/dev/null 2>&1"; then
    echo "==> rolling back to coverpilot:previous" >&2
    ssh_ "printf 'PUBLIC_HOST=%s\nCOVERPILOT_IMAGE=%s\n' '$PUBLIC_HOST' 'coverpilot:previous' > $REMOTE_DIR/.env && cd $REMOTE_DIR && docker compose up -d" >&2 || true
  else
    echo "No coverpilot:previous image on the host to roll back to." >&2
  fi
  exit 1
}

echo "==> waiting for the app to report healthy (up to 120 s)"
healthy=""
for _ in $(seq 1 24); do
  status="$(ssh_ "cd $REMOTE_DIR && docker inspect -f '{{.State.Health.Status}}' \$(docker compose ps -q coverpilot)" 2>/dev/null || true)"
  if [ "$status" = "healthy" ]; then healthy=1; break; fi
  sleep 5
done
[ -n "$healthy" ] || rollback "the container did not become healthy in 120 s"

echo "==> checking the public site"
live_ok=""
for _ in $(seq 1 12); do
  if curl -fsS --max-time 8 "https://$PUBLIC_HOST/voice-agent/api/capacity" >/dev/null 2>&1; then live_ok=1; break; fi
  sleep 5 # Caddy may still be getting a certificate on a first deploy
done
[ -n "$live_ok" ] || rollback "https://$PUBLIC_HOST/voice-agent/api/capacity did not answer"
LIVE_FLAGS="$(curl -fsS --max-time 8 "https://$PUBLIC_HOST/build-flags.json" || true)"
[ "$(printf '%s' "$LIVE_FLAGS" | tr -d '[:space:]')" = "$(printf '%s' "$BUILT_FLAGS" | tr -d '[:space:]')" ] || rollback "the live /build-flags.json ('$LIVE_FLAGS') is not what was built"

# Only after the new version is proven healthy: drop per-commit image tags that are neither the running image nor the
# rollback image, then any dangling layers. Without this each deploy leaves another ~3 GB behind on a 29 GB host.
ssh_ "cur=\$(docker image inspect -f '{{.Id}}' $TAG); prev=\$(docker image inspect -f '{{.Id}}' coverpilot:previous 2>/dev/null || true); for t in \$(docker images --format '{{.Repository}}:{{.Tag}}' | grep -E '^coverpilot:[0-9a-f]{7}(-dirty)?\$' || true); do id=\$(docker image inspect -f '{{.Id}}' \$t); [ \"\$id\" = \"\$cur\" ] || [ \"\$id\" = \"\$prev\" ] || docker rmi \$t >/dev/null; done; docker image prune -f >/dev/null" || echo "(image cleanup skipped)" >&2

echo
echo "Deployed. Open https://$PUBLIC_HOST (presenter view: https://$PUBLIC_HOST/presenter)"
echo "Live build flags: $LIVE_FLAGS"
echo "Rollback image on the host: coverpilot:previous. Logs: ssh $TARGET 'cd $REMOTE_DIR && docker compose logs -f'"
