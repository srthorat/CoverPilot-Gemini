import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { devanagariShare } from '../src/lib/script-check';
import { classifyReply, type Lang } from './language-helpers';

// Language reliability for the lending segment: the insurance-only language.spec.ts asks product questions about
// a policy; this asks the same kind of question about a loan (EMI, foreclosure, co-applicant, credit bureau),
// through the same co-browse and Integrity Guardian agents and the same industry-agnostic reply-language
// mechanism. Results go to LANG_RESULTS (default <tmp>/language-lending-results.json). Run on its own:
//   LANG_TAG=after npx playwright test e2e/language-lending.spec.ts   (Chromium)
//   LANG_COUNT=20 questions per language and agent by default (set a smaller number for a quick run).

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const COUNT = Number(process.env.LANG_COUNT || 20);
const TAG = process.env.LANG_TAG || 'run';
const OUT = process.env.LANG_RESULTS || path.join(os.tmpdir(), `language-lending-results-${TAG}.json`);

// 20 varied loan questions per language: EMI, foreclosure, co-applicant, credit bureau, processing fee, documents,
// eligibility, and the same short chit-chat the insurance set ends with.
const LENDING_LANG_QUESTIONS: Record<Lang, string[]> = {
  hi: [
    'EMI की देय तारीख के बाद कितने दिनों की ग्रेस पीरियड मिलती है?',
    'फोरक्लोज़र या प्रीपेमेंट चार्ज कितना लगता है?',
    'की फैक्ट्स स्टेटमेंट (KFS) में क्या-क्या दिखाया जाता है?',
    'सह-आवेदक कौन बन सकता है?',
    'इस लोन का ब्याज दर फिक्स्ड है या फ्लोटिंग?',
    'अगर EMI मिस हो जाए तो क्रेडिट स्कोर पर क्या असर पड़ता है?',
    'इस लोन की अधिकतम सीमा कितनी है?',
    'प्रोसेसिंग फीस कितनी लगती है?',
    'मुझे कितना लोन अमाउंट लेना चाहिए?',
    'लोन डिफॉल्ट हो जाए तो क्या होता है?',
    'लोन के लिए कौन से डॉक्यूमेंट चाहिए?',
    'मेरी सालाना आमदनी का लोन पर क्या असर पड़ेगा?',
    'क्या मैं बाद में लोन प्रीपे कर सकता हूँ?',
    'EMI पर टैक्स में छूट मिलती है क्या?',
    'इस फॉर्म में आधार नंबर क्यों माँगा जा रहा है?',
    'अगर मैं EMI भरना भूल जाऊँ तो क्या होगा?',
    'मेरी क्रेडिट हिस्ट्री के हिसाब से ब्याज दर कैसे तय होती है?',
    'लोन के लिए कोलैटरल चाहिए क्या?',
    'धन्यवाद, आप क्या कर सकते हैं?',
    'मुझे अगला सवाल बताइए।',
  ],
  mr: [
    'EMI च्या देय तारखेनंतर किती दिवसांचा ग्रेस पीरियड मिळतो?',
    'फोरक्लोजर किंवा प्रीपेमेंट चार्ज किती लागतो?',
    'की फॅक्ट्स स्टेटमेंट (KFS) मध्ये काय काय दाखवले जाते?',
    'सह-अर्जदार कोण होऊ शकतो?',
    'या कर्जाचा व्याजदर फिक्स्ड आहे की फ्लोटिंग?',
    'EMI चुकल्यास क्रेडिट स्कोअरवर काय परिणाम होतो?',
    'या कर्जाची कमाल मर्यादा किती आहे?',
    'प्रोसेसिंग फी किती लागते?',
    'मी किती कर्ज रक्कम घ्यावी?',
    'कर्ज डिफॉल्ट झाले तर काय होते?',
    'कर्जासाठी कोणती कागदपत्रे लागतात?',
    'माझ्या वार्षिक उत्पन्नाचा कर्जावर काय परिणाम होतो?',
    'मी नंतर कर्ज प्रीपे करू शकतो का?',
    'EMI वर कर सवलत मिळते का?',
    'या फॉर्ममध्ये आधार क्रमांक का विचारला जात आहे?',
    'मी EMI भरायला विसरलो तर काय होईल?',
    'माझ्या क्रेडिट हिस्ट्रीनुसार व्याजदर कसा ठरतो?',
    'कर्जासाठी तारण (कोलॅटरल) लागते का?',
    'धन्यवाद, तुम्ही काय करू शकता?',
    'मला पुढचा प्रश्न सांगा.',
  ],
};

let page: Page;

const agentLines = async () => [...(await page.evaluate(() => document.body.innerText)).matchAll(/^(?:OmniCB|Integrity Guardian): (.+)$/gm)].map((m) => m[1]);

async function closeDrawer() {
  const close = page.getByRole('button', { name: 'Close Drawer' });
  for (let i = 0; i < 3 && (await close.isVisible().catch(() => false)); i++) {
    await close.click().catch(() => {});
    await page.waitForTimeout(400);
  }
}

/** Ask once; return every new agent line (acknowledgement first, final answer last) once the text has settled. */
async function ask(text: string): Promise<{ lines: string[]; ms: number }> {
  await closeDrawer();
  const before = (await agentLines()).length;
  const t0 = Date.now();
  await page.getByTestId('ask-input').fill(text);
  await page.getByTestId('ask-button').click();
  let lines: string[] = [];
  let firstAt = 0;
  let last = '';
  let stable = 0;
  let listening = 0;
  let stateSeen = false;
  for (let i = 0; i < 100; i++) {
    await page.waitForTimeout(1000);
    lines = (await agentLines()).slice(before);
    if (lines.length && !firstAt) firstAt = Date.now() - t0;
    const joined = lines.join('\n');
    if (joined === last) stable++;
    else {
      last = joined;
      stable = 0;
    }
    const state = (await page.evaluate(() => document.body.innerText)).match(/Agent (LISTENING|THINKING|SPEAKING)/)?.[1];
    if (state) stateSeen = true;
    listening = state === 'LISTENING' ? listening + 1 : 0;
    if (firstAt && ((stateSeen && listening >= 6 && stable >= 6) || (!stateSeen && stable >= 8))) break;
  }
  return { lines, ms: firstAt };
}

interface Row {
  scenario: 'screen';
  agent: 'cobrowse' | 'guardian';
  lang: Lang;
  question: string;
  ack: string | null;
  reply: string;
  replyMs: number;
  replyOk: boolean;
  replyWhy: string;
  devShare: number;
  ackOk: boolean | null;
}

const CHUNK = 5;

async function runChunk(browser: import('@playwright/test').Browser, agent: 'cobrowse' | 'guardian', lang: Lang, questions: string[]) {
  page = await browser.newPage();
  try {
    await page.goto(BASE);
    await page.evaluate(() => localStorage.clear());
    await page.goto(BASE);
    await page.click('#industry-tile-lending');
    await page.getByRole('button', { name: /Apply for a loan/ }).click();
    await page.getByRole('button', { name: lang === 'hi' ? 'हिंदी' : 'मराठी' }).first().click(); // the session starts in this language
    await page.getByRole('button', { name: /Accept and start co-browsing/ }).click();
    await expect(page.getByText(/^(OmniCB|Integrity Guardian): /)).toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(4000);
    if (agent === 'guardian') await page.getByRole('tab', { name: /Integrity Guardian: review/ }).click();
    await page.waitForTimeout(6000);
    await page.getByRole('button', { name: lang === 'hi' ? 'हिंदी' : 'मराठी' }).first().click();
    await page.waitForTimeout(5000);
    for (const q of questions) {
      const { lines, ms } = await ask(q);
      const reply = lines.length ? lines[lines.length - 1] : '';
      const ack = lines.length > 1 ? lines[0] : null;
      const r = classifyReply(reply, lang);
      const a = ack ? classifyReply(ack, lang) : null;
      const row: Row = { scenario: 'screen', agent, lang, question: q, ack, reply, replyMs: ms, replyOk: r.ok, replyWhy: r.why, devShare: Math.round(devanagariShare(reply) * 100) / 100, ackOk: a ? a.ok : null };
      const prior: Row[] = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : [];
      fs.writeFileSync(OUT, JSON.stringify([...prior, row], null, 1));
      console.log(`LANGROW-LND ${TAG} ${agent} ${lang} ${row.replyOk ? 'ok' : 'MISS ' + row.replyWhy} share=${row.devShare} ms=${ms} Q: ${q} -> ${reply.slice(0, 90)}`);
    }
  } finally {
    await page.close().catch(() => {});
  }
}

for (const agent of ['cobrowse', 'guardian'] as const) {
  for (const lang of ['hi', 'mr'] as const) {
    for (let start = 0; start < COUNT; start += CHUNK) {
      test(`LANG-LND ${agent} ${lang} ${start + 1}-${Math.min(COUNT, start + CHUNK)}: loan replies are in the screen language`, async ({ browser }) => {
        test.setTimeout(900_000);
        await runChunk(browser, agent, lang, LENDING_LANG_QUESTIONS[lang].slice(start, Math.min(COUNT, start + CHUNK)));
      });
    }
  }
}
