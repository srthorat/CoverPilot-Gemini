// Server side of session transcripts: masked conversation lines (who said what), kept so the admin leads
// page can show what actually happened in a session, in the customer's own words, not just the anonymous
// step/event telemetry (telemetry-store.ts). This is a deliberate departure from this project's usual
// zero-knowledge posture (vault-store.ts stores ciphertext the server can't read; telemetry-store.ts never
// holds personal data) — reading it needs the same ADMIN_KEY as /admin/leads, it is never joined with the
// vault, and every line is masked for identity numbers (mask-text.ts's patterns) before it reaches here —
// the client already masks before sending; this is the same check done again, in case a future caller
// forgets to.

import fs from 'node:fs';
import path from 'node:path';

export interface TranscriptLine {
  ts: number;
  sessionId: string;
  sender: 'user' | 'agent';
  role?: 'cobrowse' | 'guardian';
  text: string;
}

const MAX_LINES = 20_000;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TEXT_CHARS = 500;
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;

// Kept identical to mask-text.ts (client) and cases.py (Python) by hand; see those files for why each
// pattern is ordered the way it is (longer, more specific shapes first).
const MASK_RULES: Array<[RegExp, string]> = [
  [/(?<!\d)(?:\d{4}[ -]){3}\d{4}(?!\d)/g, '[account or card masked]'],
  [/(?<!\d)[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}(?!\d)/g, '[aadhaar masked]'],
  [/\b[A-Za-z]{5}\d{4}[A-Za-z]\b/g, '[PAN masked]'],
  [/(?<![\d-])(?:(?:\+91|0091|91|0)[ -]?)?[6-9]\d{4}[ -]?\d{5}(?!\d)/g, '[mobile masked]'],
  [/(?<!\d)\d{9,18}(?!\d)/g, '[account or card masked]'],
  [/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email masked]'],
];

function maskServerSide(text: string): string {
  let out = text;
  for (const [re, label] of MASK_RULES) out = out.replace(re, label);
  return out;
}

let lines: TranscriptLine[] = [];
let loaded = false;

function dataDir(): string {
  if (process.env.TRANSCRIPT_DIR) return process.env.TRANSCRIPT_DIR;
  return fs.existsSync('/app/voice-agent-py/data') ? '/app/voice-agent-py/data/transcripts' : path.resolve('./data/transcripts');
}

function filePath(): string {
  return path.join(dataDir(), 'lines.jsonl');
}

function loadFromDisk(): void {
  if (loaded) return;
  loaded = true;
  try {
    const text = fs.readFileSync(filePath(), 'utf8');
    for (const line of text.split('\n').filter(Boolean).slice(-MAX_LINES)) {
      try {
        lines.push(JSON.parse(line));
      } catch {
        // skip a corrupt line
      }
    }
  } catch {
    // no file yet
  }
}

function appendToDisk(l: TranscriptLine): void {
  try {
    const dir = dataDir();
    fs.mkdirSync(dir, { recursive: true });
    const p = filePath();
    const stat = fs.existsSync(p) ? fs.statSync(p) : null;
    if (stat && stat.size > MAX_FILE_BYTES) fs.writeFileSync(p, ''); // a demo needs recent history, not forever
    fs.appendFileSync(p, `${JSON.stringify(l)}\n`);
  } catch (err) {
    console.error('[transcript] disk write failed:', (err as Error)?.message || err);
  }
}

/** Validates, masks and records one conversation turn. Returns false (and records nothing) if the shape
 * is wrong or the text is empty once trimmed. */
export function recordTurn(input: { sessionId?: unknown; sender?: unknown; role?: unknown; text?: unknown }): boolean {
  loadFromDisk();
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId : '';
  if (!SESSION_ID.test(sessionId)) return false;
  const sender = input.sender === 'user' || input.sender === 'agent' ? input.sender : '';
  if (!sender) return false;
  const rawText = typeof input.text === 'string' ? input.text.trim() : '';
  if (!rawText) return false;
  const role = input.role === 'guardian' || input.role === 'cobrowse' ? input.role : undefined;
  const text = maskServerSide(rawText).slice(0, MAX_TEXT_CHARS);

  const line: TranscriptLine = { ts: Date.now(), sessionId, sender, role, text };
  lines.push(line);
  if (lines.length > MAX_LINES) lines = lines.slice(-MAX_LINES);
  appendToDisk(line);
  return true;
}

/** One session's lines, oldest first. */
export function getTranscript(sessionId: string): TranscriptLine[] {
  loadFromDisk();
  return lines.filter((l) => l.sessionId === sessionId).sort((a, b) => a.ts - b.ts);
}

/** Test-only: clears the in-memory buffer so each test starts clean (disk is untouched). */
export function resetTranscriptForTests(): void {
  lines = [];
  loaded = true;
}
