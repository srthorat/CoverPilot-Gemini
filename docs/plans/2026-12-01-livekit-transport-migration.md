# LiveKit Transport Migration (Stage 1)

**Goal:** Replace `SmallWebRTCTransport` (raw aiortc + self-managed Cloudflare TURN) with pipecat's
`LiveKitTransport`, so ICE/TURN/NAT traversal is handled entirely by LiveKit Cloud's managed network
instead of our own code. Stage 2 (later, separate plan): swap LiveKit for Vonage once its per-session
token-minting is worked out — kept out of scope here so this migration isn't blocked on that.

**Why:** Two live incidents in two days (stale TURN credential, then a type bug in the credential
refresher I wrote) both came from one root cause: CoverPilot hand-rolls TURN credential lifecycle
management, which none of the project's sibling repos do. `livekit-realtime-voice-agent` already proves
this works in production for this team, with LiveKit Cloud's regional edge network handling ICE/TURN
automatically — no credential minting/refresh code of our own to get wrong again.

**Not changing:** VAD (Silero), smart-turn, barge-in (`broadcast_interruption`), the Gemini Live
service, memory/KB/Guardian business logic, `SessionCap`/`MAX_SESSIONS` capacity limiting. All of this
lives in the pipecat pipeline, operates on transport-agnostic audio frames, and ported untouched in the
reference repo (`livekit-realtime-voice-agent`) from the same `SmallWebRTCTransport` starting point.

## Reference implementation

`srthorat/livekit-realtime-voice-agent` (cloned read-only for reference at
`<scratchpad>/livekit-ref/livekit-realtime-voice-agent` during planning) already runs this exact pattern
in production: self-managed per-room bot tasks (`_room_tasks: dict[str, asyncio.Task]`), not LiveKit's
hosted Agents dispatcher. Port that pattern, not the hosted-dispatch model — it keeps CoverPilot's
existing single-FastAPI-process architecture (one process, many concurrent sessions, same capacity
check) instead of introducing a second deployable (a LiveKit Agents worker).

Pipecat ships the minting helpers we need out of the box — no custom JWT code required:

```python
from pipecat.runner.livekit import generate_session_tokens, livekit_credentials

url, api_key, api_secret = livekit_credentials()  # reads LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET
agent_token, user_token = generate_session_tokens(room_name, session_id, api_key, api_secret)
```

`generate_session_tokens` already suffixes participant identity with the session id, so concurrent
sessions never collide on room/identity — exactly the multi-tenant case CoverPilot needs (every browser
tab is an independent session today via `/api/offer`).

`LiveKitTransport(url, token, room_name, params=LiveKitParams(...))` is the direct replacement for
today's `TransportParams`-based `create_transport(...)` call in `_bot()`.

## Global Constraints

- Keep the single-FastAPI-process architecture; no separate LiveKit Agents worker deployable.
- `SessionCap`/`MAX_SESSIONS` capacity limiting must keep working unchanged.
- No changes to VAD, smart-turn, barge-in, or any pipeline processor — transport swap only.
- Must pass the same local-boot + targeted regression testing discipline used for the TURN-refresh fix
  (1 Dec 2026 incident) before touching the production server: reproduce-the-failure-first, then prove
  the fix against the real library classes, not just a syntax check.
- Needed from the user before Task 1: `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` from a
  LiveKit Cloud project, and a check of that project's free/paid tier concurrent-room and minute quota
  against expected demo traffic.

---

## Task 1: Backend — session creation endpoint (replaces `/api/offer`)

**Files:**
- Modify: `voice-agent-py/bot.py` — add a new HTTP route alongside the existing capacity route.

**What it does:** On each new voice session request (today triggered by the frontend's `connect()`
call), instead of pipecat's SmallWebRTC offer/answer handshake:

1. Generate a fresh `room_name` (e.g. `f"coverpilot-{uuid4().hex[:12]}"`).
2. Call `generate_session_tokens(room_name, session_id, api_key, api_secret)` for `(agent_token,
   user_token)`.
3. Kick off an asyncio task (tracked in a module-level `_room_tasks: dict[str, asyncio.Task]`, mirroring
   the reference repo) that builds a `LiveKitTransport(url, agent_token, room_name, params=...)` and
   runs the existing `run_bot(...)` pipeline against it — same pipeline construction as today's `_bot()`,
   just a different transport object.
4. Return `{url, token: user_token, room_name}` to the frontend as JSON.
5. On room end (bot disconnect callback), pop and clean up the task from `_room_tasks`, same cleanup
   discipline `SESSION_CAP.finished()` / `schedule_release()` already follow today.

**Testing:** Unit-test token generation and room-task bookkeeping in isolation (mint a token, assert it
decodes with the right room/identity claims; start a fake task, confirm `_room_tasks` cleans up on
completion) before wiring to the real transport.

## Task 2: Backend — swap transport in the pipeline construction

**Files:**
- Modify: `voice-agent-py/bot.py` — the `transport_params`/`create_transport` call in `_bot()` (or its
  Task-1 replacement) becomes a direct `LiveKitTransport(...)` construction.

**What it does:** Replace the `"webrtc": lambda: TransportParams(audio_in_enabled=True, ...)` dict entry
and `create_transport(runner_args, transport_params)` call with:

```python
transport = LiveKitTransport(
    url=url,
    token=agent_token,
    room_name=room_name,
    params=LiveKitParams(
        audio_in_enabled=True,
        audio_out_enabled=True,
        audio_in_sample_rate=AUDIO_IN_RATE,
        audio_out_sample_rate=AUDIO_OUT_RATE,
    ),
)
```

Everything after transport construction in `run_bot(...)` — pipeline assembly, VAD, smart-turn, Gemini
Live service, Guardian/memory processors — stays as-is; it only consumes `transport.input()` /
`transport.output()`, which `LiveKitTransport` provides the same as `SmallWebRTCTransport` did.

**Testing:** Reuse the local-boot pattern from the TURN-refresh fix: boot `bot.py` locally against a real
LiveKit Cloud project, create one real room+token pair, confirm the pipeline starts without error and
the capacity endpoint still reports correctly. Do this BEFORE any production deploy, matching the
testing discipline this plan commits to above.

## Task 3: Frontend — swap the connection client

**Files:**
- Modify: `omni_browse/src/lib/voice-client.ts` — replace the `@pipecat-ai/small-webrtc-transport`-based
  `PipecatClient`/`SmallWebRTCTransport` construction and the `/voice-agent/api/offer` POST flow.
- Modify: `omni_browse/package.json` — add `livekit-client` (and pipecat's LiveKit client integration
  package, if one exists for the JS side — check `@pipecat-ai/*` packages for a LiveKit transport
  counterpart before hand-rolling the client-side room join).
- Modify: `omni_browse/next.config.ts` — the `/voice-agent/:path*` proxy rewrite may no longer be needed
  for the WebRTC path itself (LiveKit's SDK connects directly to `LIVEKIT_URL`, not through our own
  server as a media relay) — only the new session-creation endpoint from Task 1 needs proxying.

**What it does:** On `start()`, call the Task-1 endpoint to get `{url, token, room_name}`, then connect
with LiveKit's client SDK instead of building an SDP offer. Barge-in (`interrupt()`), data-channel
messages (`speak`, `set_mode`, etc.), and the audio-stall-watch mitigation (`startAudioStallWatch`) need
re-pointing at whatever LiveKit's client SDK exposes for the remote audio track and data messages —
check LiveKit's JS SDK docs for the equivalent of `ontrack`/data-channel events before porting this file
wholesale.

**Testing:** Manual local session against a real LiveKit Cloud room (mic, barge-in, both greetings,
reconnection after a deliberate network drop) before any deploy — this is exactly the class of bug
(client-side playback behavior) that pure server-log reading can't catch; use `chrome://webrtc-internals`
or LiveKit Cloud's own session dashboard to confirm clean connection/audio stats.

## Task 4: Deploy config

**Files:**
- Modify: `deploy/.env.deploy.local` (local secrets, not committed) — add `LIVEKIT_URL`,
  `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`; remove `CLOUDFLARE_TURN_KEY_ID` / `CLOUDFLARE_TURN_API_TOKEN` /
  `TURN_URLS` / `TURN_USERNAME` / `TURN_CREDENTIAL` once LiveKit is confirmed working (keep them during
  the transition in case of rollback).
- Remove: `voice-agent-py/bot.py`'s `_mint_ice_servers`, `_patch_webrtc_request_handler`,
  `_start_ice_servers_refresh`, and `_webrtc_handler_box` — this entire subsystem (the thing that broke
  twice) is deleted once LiveKit is live, not left dormant.

**Testing:** Full local boot (same pattern as the TURN-refresh fix verification) + the existing deploy
verification checklist (container health, homepage 200, capacity endpoint, badge wording) before this
touches `coverpilot.veloxpro.in`.

## Rollout

Deploy behind the existing deploy.sh flow once Tasks 1-4 pass local testing. Rollback is simple: the
current `SmallWebRTCTransport` code stays in git history (and the TURN-refresh fix stays deployed) until
LiveKit is confirmed stable in production across at least one full session cycle, including a deliberate
reconnect test — don't delete the SmallWebRTC path from the codebase until that confirmation.
