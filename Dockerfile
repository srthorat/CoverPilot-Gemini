# syntax=docker/dockerfile:1.7
#
# CoverPilot in one image: the Next.js app (omni_browse) and the Python Pipecat voice agent
# (voice-agent-py). Next listens on :3000 and proxies /voice-agent/* to the agent on
# 127.0.0.1:7860 inside the container, so only :3000 is published.
#
#   docker build -t coverpilot .
#   docker run --rm -p 3000:3000 \
#     -v "$PWD/omni_browse/.env.local:/app/omni_browse/.env.local:ro" \
#     -v coverpilot-data:/app/voice-agent-py/data \
#     coverpilot
#
# Keys are never baked into the image. Pass them at run time, either by mounting the env file as
# above (quotes are handled) or as plain environment variables (-e META_MODEL_API_KEY=...,
# GOOGLE_TTS_API_KEY, TURN_URLS, TURN_USERNAME, TURN_CREDENTIAL).
#
# WebRTC media is UDP. Behind NAT or a cloud firewall set TURN_URLS/TURN_USERNAME/TURN_CREDENTIAL
# so audio relays through TURN, or run with --network host on Linux.

FROM node:22-bookworm-slim AS web-build
ENV CI=true
RUN corepack enable && corepack prepare pnpm@10.27.0 --activate
WORKDIR /app/omni_browse
COPY omni_browse/package.json omni_browse/pnpm-lock.yaml omni_browse/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY omni_browse/ ./
# The demo reads the bundled sample documents only; build with --build-arg NEXT_PUBLIC_ALLOW_OWN_FILES=true to show the own-file controls.
ARG NEXT_PUBLIC_ALLOW_OWN_FILES=false
ENV NEXT_PUBLIC_ALLOW_OWN_FILES=$NEXT_PUBLIC_ALLOW_OWN_FILES
# .env* is excluded from the build context (keys are never baked into the image), so NEXT_PUBLIC_MODEL_PROVIDER
# must be passed here too, matching the MODEL_PROVIDER the run-time env file sets: a Vertex deploy without this
# build arg silently builds Meta-wording UI, since it reads the compiled-in default instead of the live setting.
ARG NEXT_PUBLIC_MODEL_PROVIDER=meta
ENV NEXT_PUBLIC_MODEL_PROVIDER=$NEXT_PUBLIC_MODEL_PROVIDER
# Browser voice transport: "webrtc" (SmallWebRTC, default) or "livekit". Same build-time rule as above, and it was
# missing here on 1-2 Dec 2026, so a build passing --build-arg NEXT_PUBLIC_VOICE_TRANSPORT=livekit silently shipped
# a bundle with the flag false. deploy.sh now checks the built bundle for this value and aborts on a mismatch.
ARG NEXT_PUBLIC_VOICE_TRANSPORT=webrtc
ENV NEXT_PUBLIC_VOICE_TRANSPORT=$NEXT_PUBLIC_VOICE_TRANSPORT
# Records the flag values the build below actually sees, served as /build-flags.json. deploy.sh reads it from the
# built image (and again from the live site) and aborts if a build arg did not reach the build. Non-secret.
RUN printf '{"voiceTransport":"%s","modelProvider":"%s","allowOwnFiles":"%s"}\n' \
    "$NEXT_PUBLIC_VOICE_TRANSPORT" "$NEXT_PUBLIC_MODEL_PROVIDER" "$NEXT_PUBLIC_ALLOW_OWN_FILES" > public/build-flags.json
RUN pnpm build && pnpm prune --prod


FROM python:3.12-slim-bookworm AS runtime
# Node runtime for server.mjs (the app's dependencies come from the build stage).
COPY --from=web-build /usr/local/bin/node /usr/local/bin/node
COPY --from=ghcr.io/astral-sh/uv:0.11.32 /uv /usr/local/bin/uv

RUN useradd --create-home --uid 10001 app
ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never \
    UV_HTTP_TIMEOUT=180 \
    PYTHONUNBUFFERED=1 \
    LOGURU_DIAGNOSE=False \
    NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=localhost \
    AGENT_PORT=7860 \
    VOICE_AGENT_URL=http://127.0.0.1:7860

WORKDIR /app/voice-agent-py
COPY voice-agent-py/pyproject.toml voice-agent-py/uv.lock ./
# The wheel cache survives between builds, so a pyproject.toml edit does not re-download every package.
RUN --mount=type=cache,target=/root/.cache/uv uv sync --frozen --no-dev --no-install-project
COPY --chown=app:app voice-agent-py/ ./
RUN mkdir -p data && chown -R app:app /app/voice-agent-py

COPY --chown=app:app --from=web-build /app/omni_browse /app/omni_browse
COPY --chown=app:app docker/ /app/docker/
RUN chmod +x /app/docker/entrypoint.sh

USER app
VOLUME ["/app/voice-agent-py/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD ["python", "/app/docker/healthcheck.py"]

ENTRYPOINT ["/app/docker/entrypoint.sh"]
