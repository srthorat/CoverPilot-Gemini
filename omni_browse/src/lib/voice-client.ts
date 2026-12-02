// Browser side of the CoverPilot voice agent.
//
// Audio travels over WebRTC (Pipecat SmallWebRTC transport): the microphone goes
// to the Python agent in voice-agent-py, which runs Meta Muse Voice Transcribe,
// Silero VAD + Smart Turn end-of-turn detection, Muse Spark, Muse Wonder and
// Google TTS, and the bot's voice comes back as a remote audio track. Browser
// echo cancellation plus server-side VAD give real barge-in. Everything else
// (form state, screenshots, typed questions, voice/language changes) is small
// JSON on the WebRTC data channel using the RTVI message protocol.

import { PipecatClient, type BotReadyData, type TranscriptData, type Participant, type RTVIMessage } from '@pipecat-ai/client-js';
import { isHarmlessAudioNote } from './agent-error';
import { SmallWebRTCTransport } from '@pipecat-ai/small-webrtc-transport';
import { LiveKitTransport } from '@pipecat-ai/livekit-transport';
import { agentIsBusy, isBusyError, VOICE_BUSY_MESSAGE } from './voice-busy';

// Stage-1 transport migration (docs/plans/2026-12-01-livekit-transport-migration.md): the LiveKit
// path runs alongside the existing SmallWebRTC one, selected by this flag, so either side can be
// rolled back to instantly without a code change. Defaults to the proven SmallWebRTC path.
const USE_LIVEKIT = process.env.NEXT_PUBLIC_VOICE_TRANSPORT === 'livekit';

/** Backend route that mints a fresh LiveKit room + tokens for one session (replaces /api/offer
 * for the LiveKit path). Proxied the same way as VOICE_AGENT_OFFER_URL. */
export const LIVEKIT_CONNECT_URL = process.env.NEXT_PUBLIC_LIVEKIT_CONNECT_URL || '/voice-agent/api/livekit/connect';

// SmallWebRTCTransport's default media manager is DailyMediaManager (wrapping @daily-co/daily-js), not
// WavMediaManager -- a prior version of this comment assumed the latter and called the getUserMedia
// request unconstrained; corrected 26 Nov 2026. Daily's own mic capture happens inside its dynamically
// loaded call-machine bundle (not inspectable from this repo), so this patches the one thing guaranteed
// to sit upstream of whatever Daily does: the global navigator.mediaDevices.getUserMedia every media
// manager must eventually call. Leaving echo cancellation to the browser's bare `audio: true` default
// was reported live (16 Nov 2026) as not reliable enough: the bot's own voice from the speakers got
// picked back up and misread as the customer talking, cutting replies off mid-word. Headphones remain
// the only complete fix (no acoustic path to cancel in the first place); this narrows how bad it gets
// on speakers.
let micConstraintsPatched = false;
function patchMicConstraintsForEchoCancellation() {
  if (micConstraintsPatched || typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return;
  micConstraintsPatched = true;
  const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = (constraints?: MediaStreamConstraints) => {
    if (!constraints?.audio) return original(constraints);
    const requested = constraints.audio === true ? {} : { ...(constraints.audio as MediaTrackConstraints) };
    return original({
      ...constraints,
      // Ours last and winning: DailyMediaManager (SmallWebRTCTransport's actual default, not the
      // WavMediaManager this comment used to assume) may pass its own explicit audio constraints:
      // a caller-supplied echoCancellation must never silently beat the one this patch exists to force.
      audio: { ...requested, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  };
}

export type AgentState = 'listening' | 'thinking' | 'speaking';

export type AgentEvent =
  | { type: 'hello'; lang: string; sttModel: string; llmModel: string; reasoningEffort: string; ttsVoice?: string; about?: Record<string, any> }
  | { type: 'ready'; sttModel: string; lang: string }
  | { type: 'state'; state: AgentState }
  | { type: 'level'; rms: number; gated: boolean }
  | { type: 'user_transcript'; text: string; final: boolean; turnId: number | null }
  | { type: 'user_turn'; text: string; turnId: number; source: 'voice' | 'text'; asrTurnMs: number | null; kbChunks?: KbChunk[]; seq?: number }
  | { type: 'user_turn_script'; seq: number; text: string }
  | { type: 'agent_start'; turnId: number }
  | { type: 'agent_text'; delta: string }
  | { type: 'agent_ack'; text: string; ms?: number }
  | { type: 'agent_sentence'; index: number; text: string; local?: boolean }
  | { type: 'agent_audio_meta'; index: number; text: string; ttsMs: number; cached: boolean; voice: string | null; local?: boolean }
  | { type: 'agent_local_done'; index: number }
  | { type: 'action'; targetElementId: string | null; actionTitle: string; fieldAction: Record<string, any> | null; fieldActions?: Record<string, any>[] }
  | { type: 'agent_done'; text: string; telemetry: AgentTelemetry }
  | { type: 'agent_prefetch'; reason: string; step: number | null; ms: number; questions: string[] }
  | {
      type: 'action_verification';
      id: string;
      status: 'pending' | 'approve' | 'amend' | 'reject' | 'ask' | 'error';
      model: string;
      actionTitle: string;
      reason?: string;
      clause?: string | null;
      amendedAction?: Record<string, any> | null;
      ms?: number;
      usage?: { promptTokens?: number | null; completionTokens?: number | null };
    }
  | { type: 'policy_doc_ready'; ok: boolean; name?: string; pages?: number; passages?: number; error?: string }
  | { type: 'agent_role'; role: 'cobrowse' | 'guardian'; name?: string }
  | { type: 'usage'; model?: string | null; promptTokens?: number | null; completionTokens?: number | null }
  | { type: 'memory'; facts: string[]; summary: string; updated_at?: number | null }
  | { type: 'memory_updated'; added: number; facts: string[]; summary?: string | null }
  | { type: 'interrupt' }
  | { type: 'case_created'; case: CaseRecord }
  | { type: 'error'; message: string }
  | { type: 'closed'; code: number; reason: string };

export type AgentAction = Extract<AgentEvent, { type: 'action' }>;

export interface CaseRecord {
  caseId: string;
  createdAt: string;
  reason: 'medical' | 'override' | 'other';
  reasonLabel: string;
  language: string;
  question: string;
  advisorReply: string;
  screen: Record<string, any>;
  knowledge: Array<{ label: string | null; score: number | null }>;
  underwriterNote: string | null;
  summaryError: string | null;
  status: 'open';
}

export interface KbChunk {
  label: string;
  score: number;
  terms?: string[];
  doc?: boolean; // from the customer's uploaded policy rather than the built-in knowledge base
  excerpt?: string;
}

export interface AgentTelemetry {
  sttModel?: string;
  llmModel?: string;
  reasoningEffort?: string;
  asrTurnMs?: number | null;
  servedFrom?: string;
  matchedQuestion?: string;
  ackMs?: number | null;
  screenshotAttached?: boolean;
  ttftMs?: number | null;
  totalMs?: number;
  usage?: any;
  error?: string;
}

export type VoicePersona = 'veena' | 'rishi' | 'nova' | 'aura';

export type EnglishAccent = 'in' | 'us';

export interface VoiceAgentClientOptions {
  lang: 'en' | 'hi' | 'mr';
  /** Google Cloud TTS persona (server maps it to a Chirp 3 HD voice in the session language). */
  voice: VoicePersona;
  /** Indian or American English; ignored for Hindi/Marathi. */
  accent: EnglishAccent;
  /** Spoken-output engine for this session: Google Cloud TTS (default) or Meta MMS (experimental, local server). */
  ttsProvider?: 'google' | 'meta-mms';
  /** The last few turns of this conversation, so a session started after an idle pause or a drop keeps its context. */
  priorTurns?: Array<{ role: 'user' | 'agent'; text: string }>;
  /** Stable id for cross-session memory; omit for a session with no memory. */
  customerId?: string | null;
  /** Let the agent speak its welcome as soon as it is ready (default true). */
  autoWelcome?: boolean;
  /** Which vertical this session is in: insurance (default) or lending/personal-loan. */
  industry?: 'insurance' | 'lending';
  /** Start with the mic track muted (no audio sent upstream) until setMicMuted(false) is called.
   * For a connect flow that plays a non-WebRTC host greeting / chime into an already-open mic --
   * audio Chrome's AEC3 has no reference signal for, confirmed live (16, 25 Nov 2026) as a real
   * source of the bot's own opening lines getting misheard as a customer interruption. */
  startMicMuted?: boolean;
  onEvent: (event: AgentEvent) => void;
  /** Bot audio actually playing or not. */
  onSpeaking?: (speaking: boolean) => void;
}

/** The Pipecat runner's offer endpoint, proxied by next.config (`/voice-agent/*` -> VOICE_AGENT_URL). */
export const VOICE_AGENT_OFFER_URL = process.env.NEXT_PUBLIC_VOICE_AGENT_OFFER_URL || '/voice-agent/api/offer';

// SCTP data-channel messages are capped at 64 KB by the Python peer; screenshots are split.
const SCREENSHOT_CHUNK_CHARS = 12_000;

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }];

/** STUN + TURN from the server (`/api/ice-servers`); public STUN alone if that fails. */
async function fetchIceServers(): Promise<RTCIceServer[]> {
  try {
    const res = await fetch('/api/ice-servers', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (Array.isArray(data?.iceServers) && data.iceServers.length) return data.iceServers as RTCIceServer[];
  } catch (e) {
    console.warn('ICE server lookup failed, using public STUN only', e);
  }
  return DEFAULT_ICE_SERVERS;
}

/* ------------------------------------------------------------------------ */

export class VoiceAgentClient {
  private opts: VoiceAgentClientOptions;
  private client: PipecatClient | null = null;
  private audioEl: HTMLAudioElement | null = null;
  private stopped = false;
  private ready = false;
  private turnCounter = 0;
  private speaking = false;
  private connecting = false;
  private micMuted = false;
  private botAudioTrack: MediaStreamTrack | null = null;
  private audioStallTimer: ReturnType<typeof setInterval> | null = null;
  private lastAudioCurrentTime = -1;
  private audioStallStrikes = 0;
  lang: 'en' | 'hi' | 'mr';

  constructor(opts: VoiceAgentClientOptions) {
    this.opts = opts;
    this.lang = opts.lang;
    this.micMuted = !!opts.startMicMuted;
  }

  get isOpen(): boolean {
    return !!this.client && this.client.connected && this.ready;
  }

  /** Mute (no audio sent upstream) or unmute the mic track. Safe to call before the underlying
   * PipecatClient exists yet (e.g. while still connecting): start()'s build() reads the current
   * micMuted value at the moment it constructs the client, so a call that lands first still takes
   * effect once connected. */
  setMicMuted(muted: boolean): void {
    this.micMuted = muted;
    this.client?.enableMic(!muted);
  }

  setVoice(persona: VoicePersona, accent: EnglishAccent = this.opts.accent) {
    this.opts.voice = persona;
    this.opts.accent = accent;
    this.send('set_voice', { persona, accent });
  }

  async start(): Promise<void> {
    this.stopped = false;
    patchMicConstraintsForEchoCancellation();
    // Say so before asking for the microphone or opening a connection when the agent is full.
    if (await agentIsBusy(VOICE_AGENT_OFFER_URL)) throw new Error(VOICE_BUSY_MESSAGE);
    // LiveKit Cloud handles ICE/TURN itself -- no need to fetch our own ICE server list for that path.
    const iceServers = USE_LIVEKIT ? [] : await fetchIceServers();
    const emit = (ev: AgentEvent) => {
      if (!this.stopped) this.opts.onEvent(ev);
    };
    const setSpeaking = (on: boolean) => {
      if (this.speaking === on) return;
      this.speaking = on;
      if (on) this.startAudioStallWatch();
      else this.stopAudioStallWatch();
      this.opts.onSpeaking?.(on);
      emit({ type: 'state', state: on ? 'speaking' : 'listening' });
    };

    const build = () => new PipecatClient({
      transport: USE_LIVEKIT ? new LiveKitTransport() : new SmallWebRTCTransport({ iceServers, waitForICEGathering: false }),
      enableMic: !this.micMuted,
      enableCam: false,
      callbacks: {
        onBotReady: (data: BotReadyData) => {
          const about = (data.about || {}) as Record<string, any>;
          this.ready = true;
          emit({
            type: 'hello',
            lang: this.lang,
            sttModel: String(about.sttModel || ''),
            llmModel: String(about.llmModel || ''),
            reasoningEffort: String(about.reasoningEffort || ''),
            ttsVoice: about.ttsVoice ? String(about.ttsVoice) : undefined,
            about,
          });
          emit({ type: 'ready', sttModel: String(about.sttModel || ''), lang: this.lang });
        },
        onTrackStarted: (track: MediaStreamTrack, participant?: Participant) => {
          if (track.kind !== 'audio' || participant?.local) return;
          this.attachBotAudio(track);
        },
        onUserTranscript: (data: TranscriptData) => {
          emit({ type: 'user_transcript', text: data.text, final: data.final, turnId: null });
        },
        onUserStartedSpeaking: () => {
          emit({ type: 'level', rms: 0.2, gated: false });
        },
        onUserStoppedSpeaking: () => {
          emit({ type: 'state', state: 'thinking' });
        },
        onLocalAudioLevel: (level: number) => {
          emit({ type: 'level', rms: level / 4, gated: false });
        },
        onBotStartedSpeaking: () => setSpeaking(true),
        onBotStoppedSpeaking: () => setSpeaking(false),
        onServerMessage: (data: any) => {
          if (!data || typeof data.type !== 'string') return;
          switch (data.type) {
            case 'user_turn':
              this.turnCounter += 1;
              emit({ type: 'user_turn', text: String(data.text || ''), turnId: this.turnCounter, source: data.source === 'text' ? 'text' : 'voice', asrTurnMs: null, kbChunks: Array.isArray(data.kbChunks) ? data.kbChunks : undefined, seq: typeof data.seq === 'number' ? data.seq : undefined });
              emit({ type: 'state', state: 'thinking' });
              break;
            case 'user_turn_script':
              emit({ type: 'user_turn_script', seq: Number(data.seq) || 0, text: String(data.text || '') });
              break;
            case 'agent_start':
              emit({ type: 'agent_start', turnId: this.turnCounter });
              break;
            case 'agent_text':
              emit({ type: 'agent_text', delta: String(data.delta || '') });
              break;
            case 'agent_done':
              emit({ type: 'agent_done', text: String(data.text || ''), telemetry: data.telemetry || {} });
              break;
            case 'agent_ack':
              emit({ type: 'agent_ack', text: String(data.text || ''), ms: data.ms });
              break;
            case 'action':
            case 'action_verification':
            case 'usage':
            case 'agent_role':
            case 'policy_doc_ready':
            case 'memory':
            case 'memory_updated':
            case 'interrupt':
            case 'case_created':
              emit(data as AgentEvent);
              break;
            default:
              break;
          }
        },
        onError: (msg: RTVIMessage) => {
          const d = msg?.data as any;
          let text: string;
          if (typeof d === 'string') text = d;
          else if (d && typeof (d.message ?? d.error) === 'string') text = d.message ?? d.error;
          else {
            try {
              text = JSON.stringify(d).slice(0, 300);
            } catch {
              text = 'Voice agent error';
            }
          }
          if (isHarmlessAudioNote(text)) return; // spoken fine; Pipecat only reports an empty tail context
          emit({ type: 'error', message: text });
        },
        onDisconnected: () => {
          this.ready = false;
          setSpeaking(false);
          if (!this.stopped && !this.connecting) emit({ type: 'closed', code: 1006, reason: 'disconnected' });
        },
      },
    });
    // The first connection after the agent starts cold can fail ICE once (seen in logs); a fresh peer
    // connection almost always succeeds, so try twice before reporting an error.
    const MAX_ATTEMPTS = 2;
    const CONNECT_TIMEOUT_MS = 20_000;
    const MIC_TIMEOUT_MS = 45_000;
    for (let attempt = 1; ; attempt++) {
      const client = build();
      this.client = client;
      this.connecting = true;
      try {
        // The microphone prompt can sit unanswered (Safari asks every time); do not wait for it forever.
        let micTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            client.initDevices(),
            new Promise<never>((_, reject) => {
              micTimer = setTimeout(() => reject(new Error('The browser did not give microphone access in time. Choose Allow in its prompt, then start again.')), MIC_TIMEOUT_MS);
            }),
          ]);
        } finally {
          clearTimeout(micTimer);
        }
        // Direct SmallWebRTC offer (no /start step): the body is {sdp, type, requestData},
        // and the runner hands requestData to the bot as its session body.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('The voice connection timed out')), CONNECT_TIMEOUT_MS);
        });
        // Same session body either way; only how it reaches the agent differs (SmallWebRTC's
        // offer/answer handshake carries it as requestData, LiveKit's room+token are minted by
        // our own /api/livekit/connect route first).
        const sessionBody = {
          lang: this.lang,
          persona: this.opts.voice,
          accent: this.opts.accent,
          ttsProvider: this.opts.ttsProvider === 'meta-mms' ? 'meta-mms' : 'google',
          customerId: this.opts.customerId || null,
          priorTurns: this.opts.priorTurns || [],
          autoWelcome: this.opts.autoWelcome !== false,
          industry: this.opts.industry === 'lending' ? 'lending' : 'insurance',
        };
        try {
          if (USE_LIVEKIT) {
            const res = await fetch(LIVEKIT_CONNECT_URL, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(sessionBody),
            });
            if (!res.ok) throw new Error(`LiveKit session request failed: HTTP ${res.status}`);
            const { url, token } = (await res.json()) as { url: string; token: string };
            await Promise.race([client.connect({ url, token }), timeout]);
          } else {
            await Promise.race([
              client.connect({ webrtcRequestParams: { endpoint: VOICE_AGENT_OFFER_URL, requestData: sessionBody } }),
              timeout,
            ]);
          }
        } finally {
          clearTimeout(timer);
        }
        this.connecting = false;
        return;
      } catch (err) {
        this.connecting = false;
        this.ready = false;
        this.client = null;
        try {
          await client.disconnect();
        } catch {
          /* already closed */
        }
        const mic = (err as { name?: string })?.name;
        // The agent refuses new sessions with HTTP 503 when it is at its limit (voice-agent-py/coverpilot/capacity.py).
        // Trying again straight away cannot help, so say so plainly instead.
        const busy = isBusyError(err) || (await agentIsBusy(VOICE_AGENT_OFFER_URL));
        const fatal = this.stopped || attempt >= MAX_ATTEMPTS || busy || mic === 'NotAllowedError' || mic === 'PermissionDeniedError';
        if (fatal) {
          this.stop();
          throw busy ? new Error(VOICE_BUSY_MESSAGE) : err;
        }
        console.warn('Voice connection failed, retrying once', err);
      }
    }
  }

  private attachBotAudio(track: MediaStreamTrack) {
    if (!this.audioEl) {
      const el = document.createElement('audio');
      el.autoplay = true;
      el.setAttribute('playsinline', 'true');
      el.style.display = 'none';
      document.body.appendChild(el);
      this.audioEl = el;
      // Diagnostic-only, no behavior change: narrows a future stall report (reproduced 1-2 Dec 2026
      // on the LiveKit transport, same symptom as the pre-existing 26 Nov one) down to "RTP kept
      // arriving but the element stopped rendering" vs. "the element never got more audio" before
      // guessing at a fix for either case.
      el.addEventListener('playing', () => console.info('[voice-client] audio playing'));
      el.addEventListener('waiting', () => console.warn('[voice-client] audio waiting'));
      el.addEventListener('stalled', () => console.warn('[voice-client] audio element stalled event'));
      el.addEventListener('pause', () => console.warn('[voice-client] audio paused', { currentTime: el.currentTime, ended: el.ended }));
      el.addEventListener('ended', () => console.warn('[voice-client] audio ended'));
      el.addEventListener('error', () => console.error('[voice-client] audio element error', el.error));
    }
    this.botAudioTrack = track;
    track.onmute = () => console.warn('[voice-client] remote bot audio track muted', { id: track.id });
    track.onunmute = () => console.info('[voice-client] remote bot audio track unmuted', { id: track.id });
    track.onended = () => console.error('[voice-client] remote bot audio track ended', { id: track.id });
    console.info('[voice-client] attaching bot audio track', { id: track.id, readyState: track.readyState, muted: track.muted, enabled: track.enabled });
    this.audioEl.srcObject = new MediaStream([track]);
    void this.audioEl.play().then(
      () => console.info('[voice-client] initial audio play() succeeded'),
      (error) => console.error('[voice-client] initial audio play() failed', error),
    );
  }

  // A live WebRTC remote audio track can silently stall -- stop delivering sound with no error, no
  // 'ended'/'mute' event, nothing -- while the sender has no idea anything went wrong (reported live,
  // 26 Nov 2026: the backend's own TTSStoppedFrame/token accounting showed a clean, full-length reply,
  // but playback audibly stopped seconds in). Root-caused as far as static analysis can go: the track
  // was attached exactly once (not replaced mid-session) and nothing in this app explicitly pauses it
  // outside intentional stop()/interrupt() paths. Rather than guess further, detect and recover: while
  // the backend says the bot is speaking, poll whether the <audio> element's playback position is
  // actually advancing; if it visibly stalls, force a fresh bind of the same track, which is the known
  // mitigation for this class of WebRTC playback stall.
  private startAudioStallWatch() {
    this.stopAudioStallWatch();
    this.lastAudioCurrentTime = this.audioEl?.currentTime ?? -1;
    this.audioStallStrikes = 0;
    this.audioStallTimer = setInterval(() => {
      const el = this.audioEl;
      const track = this.botAudioTrack;
      if (!el || !track) return;
      const diagnostics = {
        currentTime: el.currentTime,
        paused: el.paused,
        ended: el.ended,
        readyState: el.readyState,
        networkState: el.networkState,
        trackReadyState: track.readyState,
        trackMuted: track.muted,
        trackEnabled: track.enabled,
      };
      const progressing = el.currentTime > this.lastAudioCurrentTime;
      // console.debug, not .log -- hidden by default in most consoles, so this per-second timeline
      // stays available for a real investigation (filter the console on "playback health") without
      // being noisy during normal use.
      console.debug('[voice-client] playback health', { ...diagnostics, progressing, strikes: this.audioStallStrikes });
      if (progressing) {
        this.lastAudioCurrentTime = el.currentTime;
        this.audioStallStrikes = 0;
        return;
      }
      if (track.readyState !== 'live') return; // nothing to recover once the track itself has ended
      this.audioStallStrikes += 1;
      // Two consecutive stalled checks (~2s of no playback progress while the bot should be speaking)
      // before acting, so normal brief pauses in generation never trigger a needless rebind.
      if (this.audioStallStrikes < 2) return;
      this.audioStallStrikes = 0;
      console.warn('[voice-client] bot audio stalled while speaking; rebinding the remote track', diagnostics);
      el.srcObject = new MediaStream([track]);
      void el.play().catch((error) => console.error('[voice-client] rebind play() failed', error));
    }, 1000);
  }

  private stopAudioStallWatch() {
    if (this.audioStallTimer !== null) {
      clearInterval(this.audioStallTimer);
      this.audioStallTimer = null;
    }
  }

  private send(type: string, data?: Record<string, unknown>) {
    if (this.client && this.client.connected) {
      try {
        this.client.sendClientMessage(type, data ?? {});
      } catch (e) {
        console.warn('voice agent message failed', type, e);
      }
    }
  }

  /** Typed question through the same Spark turn pipeline as speech. */
  sendText(text: string) {
    this.send('text', { text });
  }

  sendScreenState(state: unknown) {
    this.send('screen_state', { state });
  }

  /** JPEG data URL of the customer's viewport; attached to the next Spark turn for visual grounding. */
  sendScreenshot(dataUrl: string) {
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const total = Math.ceil(dataUrl.length / SCREENSHOT_CHUNK_CHARS);
    for (let i = 0; i < total; i++) {
      this.send('screenshot_chunk', { id, index: i, total, data: dataUrl.slice(i * SCREENSHOT_CHUNK_CHARS, (i + 1) * SCREENSHOT_CHUNK_CHARS) });
    }
  }

  // Hands the agent the text of the customer's policy (already extracted and masked in the browser).
  // Characters can take 3 bytes in a data-channel message, so pieces are kept small.
  sendPolicyDoc(name: string, pages: Array<{ page: number; text: string }>) {
    const raw = JSON.stringify({ name, pages });
    const size = 15_000;
    const total = Math.ceil(raw.length / size);
    if (total > 40) throw new Error('The document is too long to share with the assistant.');
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    for (let i = 0; i < total; i++) this.send('policy_doc_chunk', { id, index: i, total, data: raw.slice(i * size, (i + 1) * size) });
  }

  clearPolicyDoc() {
    this.send('policy_doc_clear', {});
  }

  // Tells the agent its own async review (runGuardian in InsuranceApp.tsx) just finished, so it can
  // proactively announce the result instead of the customer having to ask whether it ran at all.
  sendGuardianReviewReady(issues: number, sections: number) {
    this.send('guardian_review_ready', { issues, sections });
  }

  // Which agent answers: the co-browsing agent builds the application, Integrity Guardian reviews a policy.
  setMode(mode: 'cobrowse' | 'guardian') {
    this.send('set_mode', { mode });
  }

  setLanguage(lang: 'en' | 'hi' | 'mr') {
    this.lang = lang;
    this.send('set_language', { lang });
  }

  setCustomer(customerId: string | null) {
    this.opts.customerId = customerId;
    this.send('set_customer', { customerId: customerId || '' });
  }

  forgetMe() {
    this.send('forget_me');
  }

  /**
   * Speak a client-originated line (welcome, field guidance) through the agent's
   * TTS, so the pipeline knows the bot is talking and barge-in applies to it too.
   */
  speakLocal(text: string, lang: 'en' | 'hi' | 'mr', opts: { greeting?: boolean; natural?: boolean } = {}) {
    // greeting: a welcome line; the agent drops it when the customer has already asked something in this session.
    // natural: a scripted announcement (e.g. a role-switch introduction) phrased in the model's own words rather
    // than recited verbatim, same as a greeting, but WITHOUT the drop-if-already-asked behaviour -- by definition
    // the customer has already been talking when a role switch happens mid-session.
    const extra = opts.greeting ? { greeting: true } : opts.natural ? { natural: true } : {};
    this.send('speak', { text, lang, ...extra });
  }

  /** User pressed stop while the agent was talking. */
  interrupt() {
    this.send('interrupt');
  }

  stop() {
    this.stopped = true;
    this.ready = false;
    this.stopAudioStallWatch();
    const client = this.client;
    this.client = null;
    if (client) void client.disconnect().catch(() => {});
    if (this.audioEl) {
      try {
        this.audioEl.pause();
        this.audioEl.srcObject = null;
        this.audioEl.remove();
      } catch {
        /* ignore */
      }
      this.audioEl = null;
    }
    if (this.speaking) {
      this.speaking = false;
      this.opts.onSpeaking?.(false);
    }
  }
}

/* ------------------------------------------------------------------------ */

/** Splits text into complete sentences, returning the unfinished tail. */
export function takeSentences(buffer: string): { sentences: string[]; rest: string } {
  const sentences: string[] = [];
  let rest = buffer;
  for (;;) {
    const m = rest.match(/^([\s\S]*?[.!?।]+)\s+/);
    if (!m) break;
    const sentence = m[1].trim();
    if (sentence.length > 1) sentences.push(sentence);
    rest = rest.slice(m[0].length);
  }
  return { sentences, rest };
}
