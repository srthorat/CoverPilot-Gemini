// Privacy shield regression check for the lending segment. shield.spec.ts is the full OCR-accuracy sweep over the
// synthetic ID-card manifest (insurance entry point); the masking and OCR code it exercises is shared, unmodified
// by the lending feature (same Aadhaar/PAN/salary-slip upload widgets, same shield routes, reused as-is per the
// lending design). Re-running that whole manifest under the lending entry point would spend live model calls on
// code paths already proven industry-agnostic. This file instead checks the one thing that IS lending-specific:
// that the upload screen and the three bundled samples still redact cleanly when reached via "Apply for a loan"
// instead of "Start a new policy".
//
//   BASE_URL=http://localhost:3000 npx playwright test e2e/shield-lending.spec.ts
//
// Spends live model calls: one independent read per sample (3 samples).
import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import { GoogleGenAI } from '@google/genai';
import { leakedRun } from './shield-helpers';

function envValue(key: string): string {
  const text = fs.readFileSync(require('node:path').resolve(__dirname, '../.env.local'), 'utf8');
  const m = new RegExp(`^${key}=(?:"([^"]*)"|'([^']*)'|(\\S*))`, 'm').exec(text);
  return m ? m[1] ?? m[2] ?? m[3] ?? '' : '';
}

const PARTIAL = ' If a value is only partly readable, give the characters you can read and write ? for each one you cannot.';
let vertexClient: InstanceType<typeof GoogleGenAI> | null = null;
async function readIdsVertex(dataUrl: string, type: 'pan' | 'aadhaar' | 'salary-slip'): Promise<string[]> {
  const system =
    type === 'salary-slip'
      ? 'You are an income-proof OCR engine. Read the salary slip image and return ONLY a JSON object with these keys: documentType ("salary-slip"), fullName (employee name), employerName, payPeriod, monthlyGross (gross monthly earnings, digits only), annualIncome, bankAccountNumber (digits only or null), uan (digits only or null), idNumber (PAN if printed, else null). Return null for anything not clearly readable; never guess.' + PARTIAL + ' Do not add commentary.'
      : 'You are a KYC document OCR engine. Read the identity document image and return ONLY a JSON object with these keys: documentType ("pan" or "aadhaar"), fullName, dob (DD/MM/YYYY), gender ("Male"/"Female"/null), idNumber (the PAN or Aadhaar number exactly as printed, digits/letters only), fatherName, address, pincode (6 digits or null). Parts of the image may be pixelated or blacked out for privacy: return null for any field you cannot read clearly and never guess or reconstruct redacted characters.' + PARTIAL + ' Do not add commentary.';
  const project = envValue('GOOGLE_CLOUD_PROJECT');
  if (!project) throw new Error('GOOGLE_CLOUD_PROJECT is not set in .env.local');
  if (!vertexClient) vertexClient = new GoogleGenAI({ vertexai: true, project, location: envValue('GOOGLE_CLOUD_LOCATION') || 'global' });
  const m = /^data:([a-z0-9.+/-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(dataUrl);
  if (!m) throw new Error('reader: not a data URL');
  const res = await vertexClient.models.generateContent({
    model: envValue('VERTEX_MODEL_FLASH') || 'gemini-3.5-flash-lite',
    contents: [{ role: 'user', parts: [{ text: `Extract the fields from this ${type === 'salary-slip' ? 'salary slip' : 'identity document'}.` }, { inlineData: { mimeType: m[1], data: m[2] } }] }],
    config: { systemInstruction: system, temperature: 0, responseMimeType: 'application/json', thinkingConfig: { thinkingBudget: 0 } },
  });
  const content = res.text ?? '';
  const j = /\{[\s\S]*\}/.exec(content);
  try {
    const o = JSON.parse(j ? j[0] : '{}');
    return [o.idNumber, o.uan, o.bankAccountNumber].filter((v) => v !== null && v !== undefined).map(String);
  } catch {
    return [];
  }
}

async function openUploadViaLoan(page: Page) {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.goto('/');
  await page.click('#industry-tile-lending');
  await page.getByRole('button', { name: /Apply for a loan/ }).click();
  await expect(page.getByLabel('Document type')).toBeVisible({ timeout: 30_000 });
}

const SAMPLES: Array<{ button: string; type: 'pan' | 'aadhaar' | 'salary-slip'; ids: string[] }> = [
  { button: 'Masked Aadhaar', type: 'aadhaar', ids: ['432187659012'] },
  { button: 'Sample PAN Card', type: 'pan', ids: ['ABCPS1234K'] },
  { button: 'Salary Slip', type: 'salary-slip', ids: ['100987654321', 'ABCPS1234K', '002301548790'] },
];

for (const sample of SAMPLES) {
  test(`shield-lending: ${sample.button} redacts cleanly entering through "Apply for a loan"`, async ({ page }) => {
    test.setTimeout(240_000);
    await openUploadViaLoan(page);
    await page.getByRole('button', { name: sample.button, exact: true }).click();
    const header = page.getByRole('button', { name: /Privacy shield/ });
    await expect(header).toContainText(/Done|Warning|Failed/, { timeout: 200_000 });
    const status = ((await header.textContent()) || '').replace(/\s+/g, ' ').trim();
    expect(status, 'the sample scan must complete').toMatch(/Done/);
    const src = (await page.getByAltText('Redacted document sent to OCR').getAttribute('src')) || '';
    const strings = await readIdsVertex(src, sample.type);
    const runs = sample.ids.map((id) => leakedRun(id, strings));
    const verdict = sample.ids.some((id, i) => runs[i] >= id.length) ? 'LEAK (full)' : Math.max(...runs) >= 5 ? 'LEAK (partial)' : 'clean';
    console.log('SHIELD-LND', JSON.stringify({ card: sample.button, status, verdict, run: Math.max(...runs) }));
    expect(verdict).toBe('clean');
  });
}
