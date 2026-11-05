// What to say when the customer switches language mid-session.
//
// The web app keeps a "current guidance" key (the last form field whose spoken guidance played). On a language
// change it used to replay that guidance in the new language, whatever step the customer was on, so a customer on
// step 2 who switched to Hindi heard "enter your full name as per Aadhaar" again. The agent itself was fine (it reads
// the screen state on every turn); the stale replay was the thing that sounded like it had lost the step.
//
// Two rules now:
//  1. The first thing spoken after a switch names the step the customer is on, in the new language.
//  2. Field guidance is replayed only if it belongs to the current step and was spoken recently.

export type Lang = 'en' | 'hi' | 'mr';

/** Which application step each guidance item belongs to (its spotlight element exists only on that step). */
export const GUIDANCE_STEP: Record<string, number> = {
  'field-full-name': 1,
  'field-dob': 1,
  'field-gender': 1,
  'field-annual-income': 1,
  'field-smoking': 1,
  'field-city': 1,
  'card-critical-illness': 2,
  'card-waiver-premium': 2,
  'field-section-45': 4,
};

export const STEP_NAMES: Record<Lang, string[]> = {
  en: ['applicant profile', 'cover and riders', 'nomination and MWPA trust', 'medical and underwriting disclosures', 'policy schedule and terms'],
  hi: ['आवेदक की जानकारी', 'कवर और राइडर', 'नामांकन और MWPA ट्रस्ट', 'स्वास्थ्य और अंडरराइटिंग घोषणाएँ', 'पॉलिसी शेड्यूल और शर्तें'],
  mr: ['अर्जदाराची माहिती', 'कव्हर आणि रायडर', 'नामांकन आणि MWPA ट्रस्ट', 'आरोग्य आणि अंडररायटिंग घोषणा', 'पॉलिसी शेड्यूल आणि अटी'],
};

const SWITCH_LINE: Record<Lang, (step: number, name: string) => string> = {
  en: (step, name) => `Okay, switching to English. We are on step ${step}, ${name}. Tell me when you are ready to continue.`,
  hi: (step, name) => `ठीक है, अब हम हिंदी में बात करेंगे। हम चरण ${step} पर हैं: ${name}। आगे बढ़ने के लिए तैयार हों तो बताइए।`,
  mr: (step, name) => `ठीक आहे, आता आपण मराठीत बोलू. आपण पायरी ${step} वर आहोत: ${name}. पुढे जायला तयार असाल तर सांगा.`,
};

/** The line spoken right after a language switch: the new language, and the step the customer is on. */
export function languageSwitchLine(lang: Lang, activeStep: number): string {
  const step = Math.min(5, Math.max(1, Math.floor(Number(activeStep) || 1)));
  return SWITCH_LINE[lang](step, STEP_NAMES[lang][step - 1]);
}

/**
 * The guidance key to replay after a language switch, or null.
 * Replayed only when the item belongs to the step on screen and was last spoken within maxAgeMs; otherwise the
 * customer hears the step line alone and the next guidance plays when they touch a field.
 */
export function guidanceToReplay(activeKey: string, activeStep: number, lastSpokenAt: number, now: number, maxAgeMs = 60_000): string | null {
  const step = GUIDANCE_STEP[activeKey];
  if (!step || step !== activeStep) return null;
  if (!lastSpokenAt || now - lastSpokenAt > maxAgeMs) return null;
  return activeKey;
}
