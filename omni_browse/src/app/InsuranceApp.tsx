'use client';

import { blurCopy } from '@/lib/kyc-blur';
import { track } from '@/lib/telemetry-client';
import { markLeadStatus, reportLead } from '@/lib/leads-client';
import { sendTranscriptLine } from '@/lib/transcript-client';
import { ALLOW_OWN_FILES, MODEL_PROVIDER_PUBLIC } from '@/lib/flags';
import { PROVIDER_ERROR_LINE, modelLabel, roleLabel, runtimeStrip, wording } from '@/lib/model-labels';
import { decryptDraft, encryptDraft, generateResumeKey, normalizeResumeKey, storedAuth, storeAuth, VaultKeyError } from '@/lib/vault';
import { extractPolicyPages, type PolicyPage } from '@/lib/pdf-text';
import { GuardianView, type GuardianReviewState } from '@/components/GuardianView';
import { runChecks, countIssues } from '@/lib/guardian-checks';
import { runLoanChecks, countLoanIssues } from '@/lib/guardian-checks-lending';
import { buildDraftSummaryPdf, type DraftSummary } from '@/lib/draft-pdf';
import { parseNomineeDob } from '@/lib/nominee-dob';
import type { DocumentFacts, GuardianResponse, LoanApplicationFacts, LoanDocumentFacts, ProposalFacts } from '@/lib/guardian-types';
import type { ModelUsage } from '@/components/PresenterPanel';
import { currentId, deleteDraft, loadDraft, newDraftId, normalizeCode, readIndex, saveDraft, setCurrent, type DraftMeta } from '@/lib/proposal-draft';
import { openIds, sealIds, type IdNumbers } from '@/lib/id-seal';
import { agentErrorLabel } from '@/lib/agent-error';
import { ID_PDF_MESSAGES, rasterizeIdPdf } from '@/lib/id-raster';
import { assessShield, cardCrop, leakMessage, pixelBlock, RETAKE_HINT, ShieldRefusal, snapBoxToInk } from '@/lib/shield-safeguards';
import { CLIENT_REVIEW_TIMEOUT_MS, reviewFailureMessage } from '@/lib/guardian-timing';

const IDLE_DISCONNECT_MS = 180_000; // the live voice session ends after 3 minutes without speech, a click or a key press
import React, { useState, useEffect, useRef, useCallback } from 'react';
import { guidanceToReplay, languageSwitchLine } from '@/lib/guidance-replay';
import { VoiceAgentClient, type AgentEvent, type AgentAction, type VoicePersona, type EnglishAccent, type CaseRecord } from '@/lib/voice-client';
import { decideReconnect, RECONNECT_BACKOFF_MS } from '@/lib/voice-reconnect';
import { MaskedIdField, maskAadhaar, maskPan, maskMobile } from '@/components/MaskedIdField';
import { PresenterPanel, describeFieldAction, type SessionStats, type TurnRecord, type TurnMarks } from '@/components/PresenterPanel';
import { toJpeg } from 'html-to-image';

// A PII region found by Meta SAM 3.1 (see /api/sam)
type KycRegion = {
  concept: string;
  box: { left: number; top: number; right: number; bottom: number };
  confidence: number | null;
  masks: Array<{ path: string; left: number; top: number }>;
  members: number;
};

// The privacy shield hides the ID number from the model, so after a sample scan the masked display
// uses the bundled sample card's known number. It is shown on this device only and never sent.
const SAMPLE_IDS = { aadhaar: '432187659012', pan: 'ABCPS1234K' } as const;

// Multilingual Guidance Knowledge Base (English, Hindi, Marathi)
// What each model does in the Vertex AI build (the Meta list is inline where it is rendered).
const VERTEX_MODEL_CARDS = [
  { name: 'Gemini 3.8 Live', tag: 'Vertex AI', does: 'Hears the customer, speaks the reply, handles interruptions, transcribes both sides and calls the typed form actions as tools, in English, Hindi or Marathi.', role: 'Both agents\' voice: the OmniCB co-browse agent and the Integrity Guardian, with different instructions and voices.' },
  { name: 'Gemini 3.5 Flash-Lite', tag: 'Vertex AI', does: 'Reads redacted documents, finds the photo, signature, QR code and ID-number boxes on blurred copies, and extracts a policy or a letter into typed facts with page numbers.', role: 'Document reading after the private parts are hidden; the privacy shield\'s locator.' },
  { name: 'Gemini 3.6 Flash', tag: 'Vertex AI, a different model from the agent', does: 'Reviews the whole masked policy document and checks each action the agent took: approve, amend, reject, or ask. Rejected actions are reverted.', role: 'The independent side: the Integrity Guardian review, the action judge, and the audit certificate narrative.' },
  { name: 'Gemini 3.1 Flash Image', tag: 'Vertex AI', does: 'Generates the personalised policy summary card.', role: 'Policy card at the end of the application.' },
];

// Lending demo paused (26 Nov 2026, before a live demo): loan amount tiers still literally reuse the
// insurance cover-tier premium rates (790/1050/1380 rupees/month -- see baseRates below and the comment
// on industry-tile-lending's onClick) as a stand-in EMI figure, which is wrong math shown to a loan
// customer, confirmed live when a customer correctly called it out as not transparent/not viable. Flip
// back to true once loan EMI has its own real pricing model; nothing else needs to change to re-enable it.
const LENDING_DEMO_ENABLED = false;

// Aadhaar e-KYC (OTP) card paused (26 Nov 2026, before a live demo): a customer correctly noticed it stayed
// "pending" while the agent kept saying step 1 was complete -- it genuinely is optional (never in
// missingOnThisStep, the model has no tool for it, see TARGET_ELEMENT_IDS in prompt.py), which reads as
// confusing/low-value rather than a bug worth explaining live. The document-scan path above it already
// demonstrates the privacy-shield story. Flip back to true to bring it back; nothing else needs to change.
const AADHAAR_EKYC_DEMO_ENABLED = false;

const GUIDANCE_CONTENT: Record<
  string,
  {
    title: { en: string; hi: string; mr: string };
    advice: { en: string; hi: string; mr: string };
    // Set only on the fields shared with lending (step 1 identity fields) or on a DOM element lending
    // repurposes under the same id (card-waiver-premium, field-section-45): the insurance text above
    // talks about life-insurance cover, claims or hospital networks, which make no sense read aloud to a
    // loan customer -- confirmed live 26 Nov 2026 via a real lending test session ("your full ₹1.5 Crore
    // cover stays active" spoken for a loan's EMI-protection add-on). guidanceFor() below picks this when
    // industry === 'lending' and falls back to `advice`/`title` otherwise.
    lendingTitle?: { en: string; hi: string; mr: string };
    lendingAdvice?: { en: string; hi: string; mr: string };
    spotlightId: string;
  }
> = {
  'field-full-name': {
    title: {
      en: 'Full Legal Name Guidance',
      hi: 'पूरा कानूनी नाम सहायता',
      mr: 'पूर्ण कायदेशीर नाव मार्गदर्शन',
    },
    advice: {
      en: 'Please enter your full legal name exactly as printed on your Aadhaar or PAN card. This guarantees a smooth, dispute-free claim settlement for your family.',
      hi: 'कृपया अपना पूरा कानूनी नाम दर्ज करें जैसा कि आपके आधार या पैन कार्ड पर लिखा है। इससे आपके परिवार को क्लेम सेटलमेंट के समय कोई परेशानी नहीं होगी।',
      mr: 'कृपया तुमचे पूर्ण कायदेशीर नाव टाका जसे ते तुमच्या आधार किंवा पॅन कार्डवर नोंदवले आहे. यामुळे भविष्यात क्लेम सेटलमेंटच्या वेळी कोणतीही अडचण येणार नाही.',
    },
    lendingAdvice: {
      en: 'Please enter your full legal name exactly as printed on your Aadhaar or PAN card. This keeps your KYC and credit bureau records matched, with no delay on this loan.',
      hi: 'कृपया अपना पूरा कानूनी नाम दर्ज करें जैसा कि आपके आधार या पैन कार्ड पर लिखा है। इससे आपका केवाईसी और क्रेडिट ब्यूरो रिकॉर्ड सही से मेल खाता है और कोई देरी नहीं होती।',
      mr: 'कृपया तुमचे पूर्ण कायदेशीर नाव टाका जसे ते तुमच्या आधार किंवा पॅन कार्डवर नोंदवले आहे. यामुळे तुमचे केवायसी आणि क्रेडिट ब्युरो रेकॉर्ड जुळते आणि कोणताही विलंब होत नाही.',
    },
    spotlightId: 'input-full-name',
  },
  'field-dob': {
    title: {
      en: 'Date of Birth (DD/MM/YYYY) Format',
      hi: 'जन्म तिथि (DD/MM/YYYY) प्रारूप सहायता',
      mr: 'जन्मतारीख (DD/MM/YYYY) फॉरमॅट मदत',
    },
    advice: {
      en: 'Date format can be confusing! Please enter your birth date in DD/MM/YYYY format, for example: 14/05/1994, exactly as shown on your PAN or school certificate.',
      hi: 'तारीख का प्रारूप DD/MM/YYYY (दिन/महीना/साल) में दर्ज करें, जैसे कि 14/05/1994, जैसा आपके पैन कार्ड या स्कूल प्रमाणपत्र पर है।',
      mr: 'जन्मतारीख टाकताना DD/MM/YYYY (दिवस/महिना/वर्ष) या फॉरमॅटमध्ये टाका, उदाहरणार्थ: 14/05/1994, जसे ते तुमच्या पॅन कार्डवर आहे.',
    },
    spotlightId: 'input-dob',
  },
  'field-gender': {
    title: {
      en: 'Gender Selection Guidance',
      hi: 'लिंग चयन सहायता',
      mr: 'लिंग निवड मार्गदर्शन',
    },
    advice: {
      en: 'Select your legal gender as per government records. Female policyholders receive an additional 15% discount on term life insurance rates.',
      hi: 'सरकारी दस्तावेजों के अनुसार अपना लिंग चुनें। महिला पॉलिसीधारकों को टर्म लाइफ इंश्योरेंस दरों पर 15% की अतिरिक्त छूट मिलती है।',
      mr: 'शासकीय कागदपत्रांनुसार तुमचे लिंग निवडा. महिला पॉलिसीधारकांना प्रीमियम दरांमध्ये 15% अतिरिक्त सवलत मिळते.',
    },
    lendingAdvice: {
      en: 'Select your legal gender as per your Aadhaar or PAN record. This is part of your KYC identity details for the loan; it does not affect your interest rate.',
      hi: 'अपने आधार या पैन रिकॉर्ड के अनुसार अपना लिंग चुनें। यह लोन के लिए आपके केवाईसी विवरण का हिस्सा है, इससे आपकी ब्याज दर पर कोई असर नहीं पड़ता।',
      mr: 'तुमच्या आधार किंवा पॅन रेकॉर्डनुसार तुमचे लिंग निवडा. हे कर्जासाठीच्या तुमच्या केवायसी तपशीलांचा भाग आहे, याचा तुमच्या व्याजदरावर परिणाम होत नाही.',
    },
    spotlightId: 'field-gender',
  },
  'field-annual-income': {
    title: {
      en: 'Annual Income Tier Guidance',
      hi: 'वार्षिक आय श्रेणी सहायता',
      mr: 'वार्षिक उत्पन्न श्रेणी मार्गदर्शन',
    },
    advice: {
      en: 'Select your gross annual income before taxes from Form 16 or your latest ITR. Selecting ₹15L - ₹20L qualifies you for up to ₹2.00 Crore cover without physical medical checkups.',
      hi: 'फॉर्म 16 या ITR के अनुसार अपनी कुल वार्षिक आय चुनें। 15 लाख से 20 लाख चुनने पर बिना किसी मेडिकल टेस्ट के 2 करोड़ तक का कवर मिलता है।',
      mr: 'फॉर्म 16 किंवा ITR नुसार तुमचे वार्षिक उत्पन्न निवडा. 15 ते 20 लाख निवडल्यास कोणत्याही मेडिकल टेस्टशिवाय 2 कोटी रुपयांपर्यंतचे कव्हर मिळते.',
    },
    lendingAdvice: {
      en: 'Select your gross annual income before taxes from Form 16 or your latest ITR. This decides how much you can borrow and your EMI affordability under RBI’s lending guidance.',
      hi: 'फॉर्म 16 या अपने नवीनतम ITR के अनुसार अपनी कुल वार्षिक आय चुनें। इससे यह तय होता है कि आपको कितना लोन मिल सकता है और RBI के निर्देशों के अनुसार ईएमआई कितनी वहन करने योग्य है।',
      mr: 'फॉर्म 16 किंवा तुमच्या नवीनतम ITR नुसार तुमचे एकूण वार्षिक उत्पन्न निवडा. यावरून तुम्हाला किती कर्ज मिळू शकते आणि RBI च्या मार्गदर्शनानुसार ईएमआय किती परवडणारा आहे हे ठरते.',
    },
    spotlightId: 'select-annual-income',
  },
  'field-smoking': {
    title: {
      en: 'Smoking / Tobacco Habit Guidance',
      hi: 'धूम्रपान / तंबाकू आदत सहायता',
      mr: 'धूम्रपान / तंबाखू सवय मार्गदर्शन',
    },
    advice: {
      en: 'If you have not consumed cigarettes, beedis, or nicotine products in the last 12 months, choose "Non-Smoker" to unlock an instant 20% health discount for your entire policy tenure.',
      hi: 'यदि आपने पिछले 12 महीनों में सिगरेट, बीड़ी या निकोटीन का सेवन नहीं किया है, तो "Non-Smoker"चुनें और पूरे 30 साल के लिए 20% की सीधी छूट पाएं।',
      mr: 'जर तुम्ही मागील 12 महिन्यांत सिगारेट, विडी किंवा तंबाखूचे सेवन केले नसेल, तर "Non-Smoker"निवडा आणि संपूर्ण पॉलिसीसाठी 20% थेट सूट मिळवा.',
    },
    spotlightId: 'field-smoking',
  },
  'field-city': {
    title: {
      en: 'City & PIN Code Guidance',
      hi: 'शहर और पिन कोड सहायता',
      mr: 'शहर आणि पिन कोड मार्गदर्शन',
    },
    advice: {
      en: 'Enter your residential city and 6-digit PIN code. This enables instant verification with local cashless partner hospital networks.',
      hi: 'अपना शहर और 6 अंकों का पिन कोड दर्ज करें। इससे आपके नजदीकी कैशलेस पार्टनर अस्पतालों की सूची तुरंत सत्यापित हो जाती है।',
      mr: 'तुमचे शहर आणि 6 अंकी पिन कोड टाका. यामुळे तुमच्या परिसरातील कॅशलेस हॉस्पिटल नेटवर्कची माहिती लगेच पडताळली जाते.',
    },
    lendingAdvice: {
      en: 'Enter your residential city and 6-digit PIN code. This confirms your address for KYC verification on this loan application.',
      hi: 'अपना शहर और 6 अंकों का पिन कोड दर्ज करें। इससे इस लोन एप्लीकेशन के लिए आपके केवाईसी वेरिफिकेशन में आपका पता पुष्ट होता है।',
      mr: 'तुमचे शहर आणि 6 अंकी पिन कोड टाका. यामुळे या कर्ज अर्जासाठीच्या केवायसी पडताळणीत तुमचा पत्ता निश्चित होतो.',
    },
    spotlightId: 'field-city',
  },
  'card-critical-illness': {
    title: {
      en: 'Critical Illness Living Benefit Rider',
      hi: 'क्रिटिकल इलनेस राइडर सहायता',
      mr: 'क्रिटिकल इलनेस रायडर मार्गदर्शन',
    },
    advice: {
      en: 'Regular term insurance only pays upon death. The Critical Illness Rider pays ₹25,00,000 cash directly to your bank account upon diagnosis of 36 conditions like heart attack, cancer, or stroke while you recover.',
      hi: 'साधारण टर्म प्लान केवल मृत्यु पर पैसा देता है। क्रिटिकल इलनेस राइडर हार्ट अटैक, कैंसर या स्ट्रोक जैसी 36 बीमारियों के इलाज के लिए ₹25 लाख सीधे बैंक खाते में देता है।',
      mr: 'साधा टर्म इन्शुरन्स केवळ निधनानंतर पैसे देतो. क्रिटिकल इलनेस रायडर हार्ट अटॅक किंवा कॅन्सरसारख्या 36 आजारांच्या उपचारासाठी 25 लाख रुपये थेट बँकेत देतो.',
    },
    spotlightId: 'card-critical-illness',
  },
  'card-waiver-premium': {
    title: {
      en: 'Waiver of Premium (WOP) Rider',
      hi: 'वेवर ऑफ प्रीमियम राइडर सहायता',
      mr: 'वेव्हर ऑफ प्रीमियम रायडर मार्गदर्शन',
    },
    advice: {
      en: 'For just ₹42/month, if an accidental disability occurs, you never have to pay another rupee for the entire 30 years, and your full ₹1.5 Crore cover stays active for your family.',
      hi: 'मात्र ₹42/माह में, यदि कोई विकलांगता होती है, तो अगले 30 वर्षों तक आपको एक रुपया भी नहीं देना होगा और आपकी ₹1.5 करोड़ की पॉलिसी सक्रिय रहेगी।',
      mr: 'फक्त ₹42/महिना दराने, जर अपघाती अपंगत्व आले तर पुढील 30 वर्षे तुम्हाला एक रुपयाही भरावा लागणार नाही आणि कुटुंबाचे ₹1.5 कोटींचे कव्हर सुरू राहील.',
    },
    // Same card, repurposed for lending as "Loan EMI Protection" (see LOAN_TERMS_AND_CONDITIONS_CLAUSES,
    // clause 6): there is no sum assured on a loan, so this must never mention a Crore cover figure.
    lendingAdvice: {
      en: 'For just ₹42 a month, if permanent disability occurs, your remaining EMIs for this loan are waived in full. This is a Lendara demo term, not an RBI rule.',
      hi: 'मात्र ₹42 प्रति माह में, स्थायी विकलांगता की स्थिति में आपके लोन की बाकी सभी ईएमआई पूरी तरह माफ कर दी जाती हैं। यह Lendara का डेमो नियम है, आरबीआई का नियम नहीं।',
      mr: 'फक्त ₹42 प्रति महिना दराने, स्थायी अपंगत्व आल्यास तुमच्या कर्जाच्या उर्वरित सर्व ईएमआय पूर्णपणे माफ केल्या जातात. हा Lendara चा डेमो नियम आहे, आरबीआयचा नियम नाही.',
    },
    spotlightId: 'card-waiver-premium',
  },
  'field-section-45': {
    title: {
      en: 'Section 45 Statutory Claim Guarantee',
      hi: 'धारा 45 वैधानिक क्लेम गारंटी',
      mr: 'कलम 45 वैधानिक क्लेम हमी',
    },
    advice: {
      en: 'Under Section 45 of the Insurance Act, always disclose known health conditions like family cardiac history. Once your policy completes 3 continuous years, the law prohibits insurers from disputing claims.',
      hi: 'बीमा अधिनियम की धारा 45 के तहत, परिवार की स्वास्थ्य जानकारी पूरी ईमानदारी से दें। 3 साल पूरे होने के बाद बीमा कंपनी आपके क्लेम पर कोई सवाल नहीं उठा सकती।',
      mr: 'विमा कायदा कलम 45 नुसार, कुटुंबातील आजारांची माहिती प्रामाणिकपणे द्या. 3 वर्षे पूर्ण झाल्यानंतर विमा कंपनी तुमच्या क्लेमवर कोणताही आक्षेप घेऊ शकत नाही.',
    },
    // Same checkbox, repurposed for lending as the accurate-disclosure declaration (see
    // LOAN_TERMS_AND_CONDITIONS_CLAUSES, clause 5, "tc-application-integrity"): no Section 45, no
    // medical disclosure -- a personal loan has neither, confirmed live 26 Nov 2026 when a customer
    // correctly pushed back on being asked for "Section forty-five" / "medical disclosures" on a loan.
    lendingTitle: {
      en: 'Accurate Disclosure Declaration',
      hi: 'सटीक जानकारी घोषणा',
      mr: 'अचूक माहिती घोषणा',
    },
    lendingAdvice: {
      en: 'Tick this declaration to confirm your income, employment and existing loan details are accurate. Under RBI’s Fair Practices Code, a knowingly false declaration can be treated as grounds to recall the loan.',
      hi: 'यह घोषणा टिक करें कि आपकी आय, नौकरी और मौजूदा लोन की जानकारी सही है। RBI के फेयर प्रैक्टिसेज कोड के तहत, जानबूझकर दी गई गलत जानकारी को लोन वापस मांगने का आधार माना जा सकता है।',
      mr: 'तुमची उत्पन्न, नोकरी आणि सध्याच्या कर्जाची माहिती अचूक असल्याची पुष्टी करण्यासाठी ही घोषणा टिक करा. RBI च्या फेअर प्रॅक्टिसेस कोडनुसार, जाणूनबुजून दिलेली चुकीची माहिती कर्ज परत मागण्याचे कारण ठरू शकते.',
    },
    spotlightId: 'field-section-45',
  },
};

/** Resolves a GUIDANCE_CONTENT entry for the active industry: the lending override when one exists
 * and industry is 'lending', the base (insurance-era) content otherwise. */
const guidanceFor = (key: string, industry: 'insurance' | 'lending') => {
  const item = GUIDANCE_CONTENT[key];
  if (!item) return item;
  if (industry !== 'lending') return item;
  return { ...item, title: item.lendingTitle ?? item.title, advice: item.lendingAdvice ?? item.advice };
};

export function InsuranceApp({ initialPresenter = false }: { initialPresenter?: boolean }) {
  // Current Step in the Insurance Purchase Journey (1 to 4)
  const [activeStep, setActiveStep] = useState<number>(1);

  // Preferred Language: English | Hindi (हिंदी) | Marathi (मराठी)
  const [selectedLanguage, setSelectedLanguage] = useState<'en' | 'hi' | 'mr'>('en');

  // Voice personas, rendered by Google Cloud TTS (Chirp 3 HD, en-IN): veena & nova female, rishi & aura male.
  // The Meta Model API has no text-to-speech model; everything upstream of playback is Meta.
  const [selectedVoicePersona, setSelectedVoicePersona] = useState<VoicePersona>('veena');
  const [englishAccent, setEnglishAccent] = useState<EnglishAccent>('in');

  // Step 1: Blank initial form (NO prefilled data)
  const [profile, setProfile] = useState({
    fullName: '',
    dob: '', // DD/MM/YYYY format
    gender: '',
    annualIncome: '',
    isSmoker: null as boolean | null,
    address: '',
    employerName: '',
    city: '',
    pincode: '',
    // Identity numbers stay in the browser: they are not part of the screen state sent to the agent,
    // are shown masked unless the field has focus, and their fields are left out of form screenshots.
    aadhaarNumber: '',
    panNumber: '',
    mobileNumber: '',
  });
  // Where a value came from, so a sample scan is labelled as such (typing replaces it)
  const [idFromSample, setIdFromSample] = useState<{ aadhaar: boolean; pan: boolean }>({ aadhaar: false, pan: false });

  // Aadhaar e-KYC via OTP: a text-only alternative to scanning a document image. No real UIDAI call is
  // made; the "sent" OTP is shown on screen since there is no SMS to receive in a demo.
  const [aadhaarOtp, setAadhaarOtp] = useState<{ stage: 'idle' | 'sent' | 'verified'; sentCode: string; typed: string; consent: boolean }>({
    stage: 'idle',
    sentCode: '',
    typed: '',
    consent: false,
  });
  // PAN-based CIBIL fetch: a soft inquiry demo, same spirit as the Aadhaar OTP block.
  const [cibilCheck, setCibilCheck] = useState<{ stage: 'idle' | 'checking' | 'done'; score: number | null }>({ stage: 'idle', score: null });

  // Step 2: Plan & Rider Customization
  const [baseSumAssured, setBaseSumAssured] = useState<'1cr' | '1.5cr' | '2cr'>('1.5cr');
  const [selectedRiders, setSelectedRiders] = useState<{
    criticalIllness: boolean;
    accidentalDeath: boolean;
    waiverOfPremium: boolean;
    hospitalCash: boolean;
  }>({
    criticalIllness: false,
    accidentalDeath: false,
    waiverOfPremium: false,
    hospitalCash: false,
  });

  // Step 3: Nomination & Beneficiary Allocation (IRDAI Section 39 & MWPA 1874)
  const [nomination, setNomination] = useState({
    primaryName: '',
    primaryRelation: 'Spouse',
    primaryDob: '',
    primaryShare: 100,
    hasSecondaryNominee: false,
    secondaryName: '',
    secondaryRelation: 'Child',
    secondaryAge: 7,
    secondaryShare: 30,
    // Third and fourth nominees (the secondary nominee above is the second)
    additionalNominees: [] as Array<{ name: string; relation: string; age: number; share: number }>,
    appointeeName: '',
    appointeeRelation: 'Grandparent',
    mwpaTrustEnabled: false,
  });
  // Lending only: a co-applicant/nominee is genuinely optional for a personal loan (unlike insurance,
  // where a nominee is mandatory), so the whole section is hidden until the customer opts in.
  const [wantsCoApplicant, setWantsCoApplicant] = useState(false);

  // Step 2: Complex Benefit Ladders & Living Benefit Tiers
  const [ciTier, setCiTier] = useState<'tier1' | 'tier2' | 'tier3'>('tier2'); // Silver 10L (₹89), Gold 25L (₹149), Platinum 50L (₹269)
  const [atpdOption, setAtpdOption] = useState<'lump' | 'income'>('lump'); // Lump 50L (+₹79) or Income Replacement 1L/mo x 100 mo (+₹129)
  const [lifeStageEscalator, setLifeStageEscalator] = useState<boolean>(false); // +₹49/mo
  const [terminalIllnessCover, setTerminalIllnessCover] = useState<boolean>(true); // Built-in ₹0

  // Statutory Terms & Conditions Interactive Drawer
  const [showTermsDrawer, setShowTermsDrawer] = useState<boolean>(false);
  // The clause the agent is explaining: highlighted and scrolled into view in the terms drawer
  const [highlightedClause, setHighlightedClause] = useState<string | null>(null);
  const [termsSearchQuery, setTermsSearchQuery] = useState<string>('');

  // Real per-turn latency telemetry from the live Meta voice loop
  const voiceTelemetryRef = useRef<{ sparkModel?: string | null }>({});
  const modeRef = useRef<'cobrowse' | 'guardian'>('cobrowse');
  const guardianSectionRef = useRef(0);
  const [voiceTelemetry, setVoiceTelemetry] = useState<{
    asrModel: string | null;
    asrSessionId: string | null;
    asrTurnMs: number | null; // speechEnd -> speechComplete (Meta endpointing + final transcript)
    sparkModel: string | null;
    sparkTtftMs: number | null; // request -> first streamed token
    sparkTotalMs: number | null;
    reasoningEffort: string | null;
    ttsVoice: string | null;
    ttsMs: number | null; // Google TTS latency for the first sentence of the last answer
    lastError: string | null;
  }>({
    asrModel: null,
    asrSessionId: null,
    asrTurnMs: null,
    sparkModel: null,
    sparkTtftMs: null,
    sparkTotalMs: null,
    reasoningEffort: null,
    ttsVoice: null,
    ttsMs: null,
    lastError: null,
  });

  // Step 4: Medical & Underwriting Disclosures
  const [underwriting, setUnderwriting] = useState({
    familyCardiacHistory: false,
    priorHospitalization: false,
    substanceUse: false,
    section45Consent: false,
  });

  // Step 5: Proposal Binding & Receipt
  const [proposalId, setProposalId] = useState<string>('');
  const [policyIssued, setPolicyIssued] = useState<boolean>(false);
  // Checkout: the customer signs the proposal, then pays the first premium. Both are demos and both are
  // customer-only: nothing the agent does can sign or pay.
  const [esign, setEsign] = useState<{
    typedName: string;
    consent: boolean;
    signedAt: string | null;
    hash: string | null;
    fingerprint: string | null;
    error: string | null;
    otpCode: string | null;
    otpInput: string;
    otpError: string | null;
  }>({
    typedName: '',
    consent: false,
    signedAt: null,
    hash: null,
    fingerprint: null,
    error: null,
    otpCode: null,
    otpInput: '',
    otpError: null,
  });
  const [payment, setPayment] = useState<{ mode: 'upi' | 'card' | 'netbanking' | 'autopay'; status: 'idle' | 'processing' | 'paid'; txnId: string | null; paidAt: string | null; amount: number | null }>({
    mode: 'upi',
    status: 'idle',
    txnId: null,
    paidAt: null,
    amount: null,
  });

  // OmniCB Agent Co-Browsing State (Observation Mode + Auto-Play Multilingual Voice Guidance)
  const [activeGuidanceKey, setActiveGuidanceKey] = useState<string>('field-full-name');
  const [spotlightedElementId, setSpotlightedElementId] = useState<string | null>(null);
  const [isSpeaking, setIsSpeaking] = useState<boolean>(false);

  // WebRTC co-browsing session state
  const [isCoBrowsingConnected, setIsCoBrowsingConnected] = useState<boolean>(false);
  const [isConnecting, setIsConnecting] = useState<boolean>(false);
  const [dismissOffer, setDismissOffer] = useState<boolean>(false);

  // Pure Co-Browsing: Screen Share & Screen Control States
  const [isScreenSharing, setIsScreenSharing] = useState<boolean>(false);
  const [isSharingPaused, setIsSharingPaused] = useState<boolean>(false);
  const [privacyShieldActive, setPrivacyShieldActive] = useState<boolean>(true);
  const [screenControlStatus, setScreenControlStatus] = useState<'granted' | 'revoked' | 'requesting'>('revoked');
  const [agentCursor, setAgentCursor] = useState<{
    visible: boolean;
    x: number;
    y: number;
    clicking: boolean;
    label: string;
    actionDesc: string;
  }>({
    visible: false,
    x: 500,
    y: 350,
    clicking: false,
    label: 'OmniCB Agent',
    actionDesc: 'Screen Control Ready',
  });
  const [clickIndicators, setClickIndicators] = useState<Array<{ id: number; x: number; y: number }>>([]);
  
  const GREETING_TEXT: Record<'insurance' | 'lending', Record<'en' | 'hi' | 'mr', string>> = {
    insurance: {
      en: 'Welcome to NexaSure! I am OmniCB Agent. Connecting your secure live voice session now.',
      hi: 'NexaSure में आपका स्वागत है! मैं OmniCB एजेंट हूँ। आपका सुरक्षित लाइव वॉइस सत्र अभी जोड़ रहा हूँ।',
      mr: 'NexaSure मध्ये आपले स्वागत आहे! मी OmniCB एजंट आहे. तुमचे सुरक्षित लाइव्ह व्हॉइस सत्र आता जोडत आहे.',
    },
    lending: {
      en: 'Welcome to Lendara! I am OmniCB Agent. Connecting your secure live voice session now.',
      hi: 'Lendara में आपका स्वागत है! मैं OmniCB एजेंट हूँ। आपका सुरक्षित लाइव वॉइस सत्र अभी जोड़ रहा हूँ।',
      mr: 'Lendara मध्ये आपले स्वागत आहे! मी OmniCB एजंट आहे. तुमचे सुरक्षित लाइव्ह व्हॉइस सत्र आता जोडत आहे.',
    },
  };
  // The Guardian's own lines for the same three moments, used when the live session is opened from "Review a policy" / "Review my loan agreement".
  const GUARDIAN_GREETING_TEXT: Record<'insurance' | 'lending', Record<'en' | 'hi' | 'mr', string>> = {
    insurance: {
      en: 'Welcome to NexaSure. I am Integrity Guardian: an independent review of your proposed policy. Connecting your secure live voice session now.',
      hi: 'NexaSure में आपका स्वागत है। मैं Integrity Guardian हूँ: आपकी प्रस्तावित पॉलिसी की स्वतंत्र समीक्षा। आपका सुरक्षित लाइव वॉइस सत्र अभी जोड़ रहा हूँ।',
      mr: 'NexaSure मध्ये आपले स्वागत आहे. मी Integrity Guardian आहे: तुमच्या प्रस्तावित पॉलिसीचे स्वतंत्र पुनरावलोकन. तुमचे सुरक्षित लाइव्ह व्हॉइस सत्र आता जोडत आहे.',
    },
    lending: {
      en: 'Welcome to Lendara. I am Integrity Guardian: an independent review of your loan agreement. Connecting your secure live voice session now.',
      hi: 'Lendara में आपका स्वागत है। मैं Integrity Guardian हूँ: आपके लोन एग्रीमेंट की स्वतंत्र समीक्षा। आपका सुरक्षित लाइव वॉइस सत्र अभी जोड़ रहा हूँ।',
      mr: 'Lendara मध्ये आपले स्वागत आहे. मी Integrity Guardian आहे: तुमच्या कर्ज कराराचे स्वतंत्र पुनरावलोकन. तुमचे सुरक्षित लाइव्ह व्हॉइस सत्र आता जोडत आहे.',
    },
  };
  const GUARDIAN_WELCOME_TEXT: Record<'insurance' | 'lending', Record<'en' | 'hi' | 'mr', string>> = {
    insurance: {
      en: 'Your secure live session is connected. This is an independent review of your proposed policy. For this demo, you can upload your own policy or load the sample proposed policy to begin — then press Run Integrity Guardian for the full review, or ask me anything and I will answer with the page number.',
      hi: 'आपका सुरक्षित लाइव सत्र जुड़ गया है। यह आपकी प्रस्तावित पॉलिसी की स्वतंत्र समीक्षा है। इस डेमो के लिए, आप अपनी पॉलिसी अपलोड कर सकते हैं या शुरू करने के लिए सैंपल प्रस्तावित पॉलिसी लोड कर सकते हैं — फिर पूरी समीक्षा के लिए Run Integrity Guardian दबाएँ, या कुछ भी पूछें, मैं पृष्ठ संख्या के साथ उत्तर दूँगा।',
      mr: 'तुमचे सुरक्षित लाइव्ह सत्र जोडले गेले आहे. हे तुमच्या प्रस्तावित पॉलिसीचे स्वतंत्र पुनरावलोकन आहे. या डेमोसाठी, तुम्ही तुमची पॉलिसी अपलोड करू शकता किंवा सुरुवात करण्यासाठी सॅम्पल प्रस्तावित पॉलिसी लोड करू शकता — मग पूर्ण पुनरावलोकनासाठी Run Integrity Guardian दाबा, किंवा काहीही विचारा, मी पान क्रमांकासह उत्तर देईन.',
    },
    lending: {
      en: 'Your secure live session is connected. This is an independent review of your loan agreement. For this demo, you can upload your own loan agreement or load the sample proposed loan agreement to begin — then press Run Integrity Guardian for the full review, or ask me anything and I will answer with the page number.',
      hi: 'आपका सुरक्षित लाइव सत्र जुड़ गया है। यह आपके लोन एग्रीमेंट की स्वतंत्र समीक्षा है। इस डेमो के लिए, आप अपना लोन एग्रीमेंट अपलोड कर सकते हैं या शुरू करने के लिए सैंपल प्रस्तावित लोन एग्रीमेंट लोड कर सकते हैं — फिर पूरी समीक्षा के लिए Run Integrity Guardian दबाएँ, या कुछ भी पूछें, मैं पृष्ठ संख्या के साथ उत्तर दूँगा।',
      mr: 'तुमचे सुरक्षित लाइव्ह सत्र जोडले गेले आहे. हे तुमच्या कर्ज कराराचे स्वतंत्र पुनरावलोकन आहे. या डेमोसाठी, तुम्ही तुमचा कर्ज करार अपलोड करू शकता किंवा सुरुवात करण्यासाठी सॅम्पल प्रस्तावित कर्ज करार लोड करू शकता — मग पूर्ण पुनरावलोकनासाठी Run Integrity Guardian दाबा, किंवा काहीही विचारा, मी पान क्रमांकासह उत्तर देईन.',
    },
  };
  // The spoken greeting, one shape for both agents: welcome and name, what I will do, then the rest.
  const BRAND: Record<'insurance' | 'lending', string> = { insurance: 'NexaSure', lending: 'Lendara' };
  const OPENING = (who: 'omnicb' | 'guardian', industry: 'insurance' | 'lending', lang: 'en' | 'hi' | 'mr') => {
    const b = BRAND[industry];
    const name = who === 'omnicb' ? (lang === 'en' ? 'OmniCB Agent' : lang === 'hi' ? 'OmniCB एजेंट' : 'OmniCB एजंट') : 'Integrity Guardian';
    return lang === 'hi' ? `${b} में आपका स्वागत है! मैं ${name} हूँ।` : lang === 'mr' ? `${b} मध्ये आपले स्वागत आहे! मी ${name} आहे.` : `Welcome to ${b}! I am ${name}.`;
  };
  const WHAT_I_DO: Record<'omnicb' | 'guardian', Record<'insurance' | 'lending', Record<'en' | 'hi' | 'mr', string>>> = {
    omnicb: {
      insurance: {
        en: "I'll guide you through your application and fill it in with you, step by step.",
        hi: 'मैं आपके आवेदन में आपका मार्गदर्शन करूँगा और कदम-दर-कदम आपके साथ इसे भरूँगा।',
        mr: 'मी तुमच्या अर्जामध्ये तुम्हाला मार्गदर्शन करेन आणि टप्प्याटप्प्याने तुमच्यासोबत तो भरेन.',
      },
      lending: {
        en: "I'll guide you through your loan application and fill it in with you, step by step.",
        hi: 'मैं आपके लोन आवेदन में आपका मार्गदर्शन करूँगा और कदम-दर-कदम आपके साथ इसे भरूँगा।',
        mr: 'मी तुमच्या कर्ज अर्जामध्ये तुम्हाला मार्गदर्शन करेन आणि टप्प्याटप्प्याने तुमच्यासोबत तो भरेन.',
      },
    },
    guardian: {
      insurance: {
        en: "I'll review your proposed policy independently, check it against your application and the rules, and answer every question with a page number.",
        hi: 'मैं आपकी प्रस्तावित पॉलिसी की स्वतंत्र समीक्षा करूँगा, उसे आपके आवेदन और नियमों से मिलाकर जाँचूँगा, और हर सवाल का उत्तर पृष्ठ संख्या के साथ दूँगा।',
        mr: 'मी तुमच्या प्रस्तावित पॉलिसीचे स्वतंत्र पुनरावलोकन करेन, ती तुमच्या अर्जाशी आणि नियमांशी पडताळून पाहीन आणि प्रत्येक प्रश्नाचे उत्तर पान क्रमांकासह देईन.',
      },
      lending: {
        en: "I'll review your proposed loan agreement independently, check it against your application and the rules, and answer every question with a page number.",
        hi: 'मैं आपके प्रस्तावित लोन एग्रीमेंट की स्वतंत्र समीक्षा करूँगा, उसे आपके आवेदन और नियमों से मिलाकर जाँचूँगा, और हर सवाल का उत्तर पृष्ठ संख्या के साथ दूँगा।',
        mr: 'मी तुमच्या प्रस्तावित कर्ज कराराचे स्वतंत्र पुनरावलोकन करेन, तो तुमच्या अर्जाशी आणि नियमांशी पडताळून पाहीन आणि प्रत्येक प्रश्नाचे उत्तर पान क्रमांकासह देईन.',
      },
    },
  };
  // The Guardian's welcome without its own "this is an independent review" sentence, which WHAT_I_DO now says.
  const guardianRest = (industry: 'insurance' | 'lending', lang: 'en' | 'hi' | 'mr') => {
    const parts = GUARDIAN_WELCOME_TEXT[industry][lang].split(/(?<=[.।])\s+/);
    return [parts[0], ...parts.slice(2)].join(' ');
  };
  // Which agent a transcript line came from decides its label; lines without a role predate the two-agent split and are OmniCB's.
  const agentLabel = (role?: 'cobrowse' | 'guardian') => (role === 'guardian' ? 'Integrity Guardian' : 'OmniCB Agent');
  // Short speaker name put in front of a live transcript line, for whichever agent is speaking right now.
  const agentShort = () => (modeRef.current === 'guardian' ? 'Integrity Guardian' : 'OmniCB');
  const userBubbleText = (source: 'voice' | 'text', text: string) =>
    devRef.current
      ? source === 'voice' ? `[You • ${roleLabel('asr')}]: "${text}"` : `[You]: "${text}"`
      : `${source === 'voice' ? '' : ''} You: "${text}"`;
  // spoken: false marks a line that narrates an automated step (connection status, the client-side
  // redaction/OCR pipeline) rather than something the agent actually said out loud -- distinguished in
  // the transcript so it never reads as a spoken reply that silently didn't play.
  type ChatMessage = { id?: number; seq?: number; sender: 'user' | 'agent'; role?: 'cobrowse' | 'guardian'; text: string; time: string; spoken?: boolean };
  // No seed bubble (removed 26 Nov 2026): it only ever restated the "Accept and start co-browsing" button,
  // which is already visible and self-explanatory on its own. The transcript now starts empty and gets its
  // first line from the real spoken greeting once connected.
  const [chatMessages, rawSetChatMessages] = useState<ChatMessage[]>([]);
  // Every agent line added without a role is stamped with the agent active at that moment, so the transcript labels it right.
  const setChatMessages = useCallback((update: ChatMessage[] | ((prev: ChatMessage[]) => ChatMessage[])) => {
    rawSetChatMessages((prev) => {
      const next = typeof update === 'function' ? update(prev) : update;
      const kept = new Set(prev);
      return next.map((m) => (m.sender === 'agent' && !m.role && !kept.has(m) ? { ...m, role: modeRef.current } : m));
    });
  }, []);
  const [userQuery, setUserQuery] = useState<string>('');

  // Live two-way voice: mic -> Meta Muse Voice Transcribe (realtime WS) -> Muse Spark (streamed) -> Google Cloud TTS (PCM over the socket)
  const [isListeningVoice, setIsListeningVoice] = useState<boolean>(false);
  const [voiceTranscriptLive, setVoiceTranscriptLive] = useState<string>('');
  const [voiceThinking, setVoiceThinking] = useState<boolean>(false);
  const micDecibelBarRef = useRef<HTMLDivElement | null>(null);
  const micDecibelTextRef = useRef<HTMLSpanElement | null>(null);
  const [micPermissionError, setMicPermissionError] = useState<string | null>(null);
  const agentRef = useRef<VoiceAgentClient | null>(null);
  const welcomeRef = useRef<{ text: string; lang: 'en' | 'hi' | 'mr'; greetingDone: boolean; ready: boolean; spoken: boolean }>({ text: '', lang: 'en', greetingDone: false, ready: false, spoken: false });
  const maybeSpeakAgentWelcome = () => {
    const w = welcomeRef.current;
    if (w.spoken || !w.greetingDone || !w.ready || !w.text) return;
    w.spoken = true;
    agentRef.current?.speakLocal(w.text, w.lang, { greeting: true });
  };
  const lastGuidanceRef = useRef<{ key: string; at: number }>({ key: '', at: 0 });
  const [memoryFacts, setMemoryFacts] = useState<string[]>([]);
  // Stable per-browser id so the agent can remember a returning customer (demo only).
  const getCustomerId = () => {
    try {
      // The id is the only proof of whose memory this is, so it is a random 128-bit UUID, never a guessable value.
      // An older short id is replaced (the server refuses anything that is not a UUID or 32+ hex characters).
      let id = localStorage.getItem('coverpilot-customer-id');
      if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
        id = crypto.randomUUID();
        localStorage.setItem('coverpilot-customer-id', id);
      }
      return id;
    } catch {
      return null;
    }
  };
  const localAudioRef = useRef<HTMLAudioElement | null>(null); // pre-session speech via /api/tts
  const voicePersonaRef = useRef<VoicePersona>('veena');
  const accentRef = useRef<EnglishAccent>('in');
  const [ttsProvider, setTtsProvider] = useState<'google' | 'meta-mms'>('google'); // applies to the next voice session
  const ttsProviderRef = useRef<'google' | 'meta-mms'>('google');
  const [sessionTts, setSessionTts] = useState<'google' | 'meta-mms'>('google'); // engine of the live session
  const currentAgentMsgIdRef = useRef<number | null>(null);
  const agentTextRef = useRef<string>('');
  const [agentState, setAgentState] = useState<'listening' | 'thinking' | 'speaking'>('listening');
  const isSpeakingRef = useRef<boolean>(false);
  const isListeningRef = useRef<boolean>(false);
  const isCoBrowsingConnectedRef = useRef<boolean>(false);
  // Bounded reconnect after a voice session ended on its own (see scheduleVoiceReconnect).
  const reconnectAttemptRef = useRef<number>(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const voiceReadyAtRef = useRef<number>(0);
  // Bumped on every connect/disconnect/abort so a cursor action queued in one session can
  // detect, at each await point, that the session it was queued for is no longer live and
  // bail out instead of animating a cursor or applying state after the session has ended.
  const cobrowseEpochRef = useRef<number>(0);
  const lastActivityRef = useRef<number>(0); // set in effects and handlers, never read the clock during prerender
  const [idlePaused, setIdlePaused] = useState(false);
  const chatRef = useRef<Array<{ sender: 'user' | 'agent'; text: string }>>([]);
  // Latest render's handlers, so long-lived agent callbacks never act on stale state.
  const latestRef = useRef<{
    applyAction: (a: AgentAction) => void;
    lang: 'en' | 'hi' | 'mr';
    screenState: () => unknown;
    activeStep: number;
  }>({ applyAction: () => {}, lang: 'en', screenState: () => ({}), activeStep: 1 });
  // A step may only be left once it is valid; this holds what the customer was told when blocked.
  // Customer-picked document: the original stays in this browser (see handleRunSampleKycOcr).
  const [uploadDocType, setUploadDocType] = useState<'pan' | 'aadhaar' | 'salary-slip'>('pan');
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  // Step 2 needs a decision: at least one rider, or an explicit "no riders".
  const [noRiders, setNoRiders] = useState(false);
  // A document never overwrites what the customer typed: a difference is shown and the customer picks.
  type DocDiscrepancy = { field: 'fullName' | 'dob' | 'pincode' | 'city' | 'gender' | 'annualIncome' | 'address' | 'employerName'; label: string; typed: string; fromDocument: string; source: string };
  // Material answers the agent entered (income, smoking status, nominees) wait for the customer's click:
  // Confirm keeps them, Undo restores the previous value. A spoken "yes" never counts, because speech
  // recognition can be wrong. Typing or choosing the value yourself needs no approval.
  type PendingApproval = { key: 'annualIncome' | 'isSmoker' | 'nominee'; label: string; undo: () => void; applied?: string };
  const [pendingApprovals, setPendingApprovals] = useState<PendingApproval[]>([]);
  // What each Meta model has been asked this session: calls, latency and tokens where the API reports them.
  const [modelUsage, setModelUsage] = useState<Record<string, ModelUsage>>({});
  const recordModel = (model: string | undefined, role: string, ms?: number | null, tokens?: { promptTokens?: number | null; completionTokens?: number | null }) => {
    if (!model) return;
    setModelUsage((prev) => {
      const cur = prev[model] ?? { role, calls: 0, totalMs: 0, maxMs: 0, promptTokens: 0, completionTokens: 0 };
      return {
        ...prev,
        [model]: {
          ...cur,
          calls: cur.calls + (ms !== undefined ? 1 : 0),
          totalMs: cur.totalMs + (ms ?? 0),
          maxMs: Math.max(cur.maxMs, ms ?? 0),
          promptTokens: cur.promptTokens + (tokens?.promptTokens ?? 0),
          completionTokens: cur.completionTokens + (tokens?.completionTokens ?? 0),
        },
      };
    });
  };
  // The customer's own policy or CIS: read and masked in this browser; the agent gets only matching passages.
  const [policyDoc, setPolicyDoc] = useState<{ name: string; pages: PolicyPage[]; masked: number; status: 'reading' | 'ready' | 'sent' | 'error'; error?: string } | null>(null);
  // Two capabilities on one agent: build the application (co-browse), then review the proposed policy (Guardian).
  const [mode, setMode] = useState<'cobrowse' | 'guardian'>('cobrowse');
  // On opening the page the customer chooses: a new policy (co-browse) or a review of a policy they already have.
  const [entry, setEntry] = useState<'choose' | 'done'>('choose');
  // Which domain the home screen's copy addresses: insurance (the original demo) or lending (banking use case).
  const [industry, setIndustry] = useState<'insurance' | 'lending'>('insurance');
  // No seed-bubble rebranding effect needed anymore (removed 26 Nov 2026 alongside the seed bubble itself):
  // there is nothing left to rebrand.
  // The home screen is two steps: 1 picks the industry (large explained tiles), 2 picks co-browse vs review.
  const [homeStep, setHomeStep] = useState<1 | 2>(1);
  // Two distinct agents on the server: the one that fills the application and the one that reviews a policy.
  const [agentRole, setAgentRole] = useState<'cobrowse' | 'guardian'>('cobrowse');
  const [agentName, setAgentName] = useState('OmniCB co-browsing agent');
  const introducedModeRef = useRef<'cobrowse' | 'guardian' | null>(null);
  const [guardianReview, setGuardianReview] = useState<GuardianReviewState>({ status: 'idle', checks: [], history: [] });
  // Bumped whenever the document changes or a run is cancelled, so a late answer for an earlier document is dropped.
  const guardianRunRef = useRef(0);
  const guardianAbortRef = useRef<AbortController | null>(null);
  const resetGuardian = () => {
    guardianRunRef.current += 1;
    guardianAbortRef.current?.abort();
    setGuardianReview((r) => ({ status: 'idle', checks: [], history: r.history }));
  };
  const [guardianSection, setGuardianSection] = useState(0);
  const [reviewedSections, setReviewedSections] = useState<number[]>([]);
  const [askedQuestions, setAskedQuestions] = useState<string[]>([]);
  const [docDiscrepancies, setDocDiscrepancies] = useState<DocDiscrepancy[]>([]);
  // Pause and resume: every proposal in progress has its own code, saved in this browser only.
  const [draftId, setDraftId] = useState('');
  const [draftReady, setDraftReady] = useState(false); // autosave waits until the customer has chosen resume or new
  const [pendingResume, setPendingResume] = useState<DraftMeta | null>(null);
  const [showResumePanel, setShowResumePanel] = useState(false);
  const [savedProposals, setSavedProposals] = useState<DraftMeta[]>([]);
  const [resumeCode, setResumeCode] = useState('');
  const [resumeError, setResumeError] = useState('');
  const [pausedNote, setPausedNote] = useState<string | null>(null);
  // Resuming on another device: the proposal code names the draft, the resume key (shown once at Pause) proves it is yours.
  const [pausedKey, setPausedKey] = useState<string | null>(null);
  const [remoteId, setRemoteId] = useState('');
  const [remoteKey, setRemoteKey] = useState('');
  const [remoteError, setRemoteError] = useState('');
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [stepNotice, setStepNotice] = useState<{ step: number; issues: string[] } | null>(null);
  const stepGateRef = useRef<{ issues: Record<number, Array<{ id: string; msg: string }>>; maxReachable: number }>({
    issues: {},
    maxReachable: 1,
  });
  voiceTelemetryRef.current = voiceTelemetry;
  modeRef.current = mode;
  guardianSectionRef.current = guardianSection;
  const profileRef = useRef(profile);
  profileRef.current = profile;
  // Read by the pagehide/visibilitychange listener below: assigning a plain object during render (not in an
  // effect) means the listener's closure always sees the latest values without re-registering every render.
  const leadSnapshotRef = useRef({ draftId: '', name: '', mobile: '', step: 1, industry: 'insurance' as 'insurance' | 'lending', lang: 'en', paid: false });
  leadSnapshotRef.current = {
    draftId,
    name: profile.fullName,
    mobile: profile.mobileNumber,
    step: activeStep,
    industry,
    lang: selectedLanguage,
    paid: payment.status === 'paid',
  };
  // Every session that enters a name or mobile and has not paid should become a lead, not only ones where
  // the customer clicks Pause: this covers a tab closed, a navigation away, or a refresh. pagehide is the
  // reliable "the page is actually going away" signal; the hidden-visibilitychange fallback catches mobile
  // Safari, which does not fire pagehide on every exit.
  useEffect(() => {
    // pagehide and a hidden visibilitychange can both fire for the same tab close (Chrome does this): a
    // plain closure variable, not state, latches so one hide-sequence reports once; it clears when the tab
    // comes back, so the next hide is a fresh event. A plain variable (not a ref) is enough here because
    // this effect runs once and the listeners it registers close over it for their whole lifetime.
    let capturedThisHide = false;
    const captureIfOpen = () => {
      if (capturedThisHide) return;
      const snap = leadSnapshotRef.current;
      if (snap.paid) return;
      if (!snap.name && !/^[6-9]\d{9}$/.test(snap.mobile)) return;
      capturedThisHide = true;
      reportLead({ draftId: snap.draftId || undefined, name: snap.name, mobile: snap.mobile, step: snap.step, industry: snap.industry, lang: snap.lang, reason: 'tab_closed' });
      track('proposal_paused', { step: snap.step, lang: snap.lang, meta: { industry: snap.industry } });
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') captureIfOpen();
      else capturedThisHide = false;
    };
    window.addEventListener('pagehide', captureIfOpen);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', captureIfOpen);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);
  const nominationRef = useRef<any>(null);
  const stampNow = () => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  // Observation Timer & Focused Field Tracking
  const [currentFocusedField, setCurrentFocusedField] = useState<string | null>(null);
  const [idleSeconds, setIdleSeconds] = useState<number>(0);
  const idleTimerRef = useRef<NodeJS.Timeout | null>(null);
  const chatBottomRef = useRef<HTMLDivElement>(null);

  // 5 High-Impact Value Differentiator States
  const [showEvidenceDrawer, setShowEvidenceDrawer] = useState<boolean>(false);
  const [selectedEvidenceClause, setSelectedEvidenceClause] = useState<string>('clause-42');
  const [showAuditCertModal, setShowAuditCertModal] = useState<boolean>(false);
  const [auditCertData, setAuditCertData] = useState<any>(null);
  const [kycSampleCard, setKycSampleCard] = useState<'pan' | 'aadhaar' | null>(null);
  // SAM 3.1 PII shield: regions found, the locally redacted image, and timings
  const [kycRedaction, setKycRedaction] = useState<{
    type: 'pan' | 'aadhaar' | 'salary-slip';
    imageUrl: string;
    width: number;
    height: number;
    regions: KycRegion[];
    redactedDataUrl: string | null;
    samMs: number | null;
    samCached: boolean;
    locateMs: number | null;
    ocrMs: number | null;
    status: string;
  } | null>(null);
  // The shield panel shows the redacted document while it works, then folds itself away once the form
  // is filled. A warning or a failure keeps it open, and the header toggles it by hand.
  const [kycPanelOpen, setKycPanelOpen] = useState<boolean>(true);
  const kycCollapseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (kycCollapseTimer.current) clearTimeout(kycCollapseTimer.current);
    if (kycRedaction?.status === 'Done') {
      kycCollapseTimer.current = setTimeout(() => setKycPanelOpen(false), 6000);
    }
    return () => {
      if (kycCollapseTimer.current) clearTimeout(kycCollapseTimer.current);
    };
  }, [kycRedaction?.status, kycRedaction?.type]);
  // Session-worker telemetry: Muse Wonder verdicts and Spark pre-answered questions
  const [verifications, setVerifications] = useState<
    Array<{ id: string; status: string; actionTitle: string; reason?: string; clause?: string | null; ms?: number; model: string }>
  >([]);
  const [prefetchInfo, setPrefetchInfo] = useState<{ questions: string[]; ms: number; step: number | null } | null>(null);
  // Muse Image policy card, pre-generated on the last step
  const [policyCard, setPolicyCard] = useState<{ status: 'idle' | 'generating' | 'ready' | 'error'; dataUrl: string | null; ms: number | null; error?: string }>({
    status: 'idle',
    dataUrl: null,
    ms: null,
  });
  const policyCardKeyRef = useRef<string>('');
  const formBodyRef = useRef<HTMLDivElement | null>(null);
  // Customer-facing by default; model names, timings and internals only when this is on.
  const [showDevPanel, setShowDevPanel] = useState<boolean>(false);
  const [turns, setTurns] = useState<TurnRecord[]>([]);
  const [sessionStats, setSessionStats] = useState<SessionStats>({ interrupts: 0, approve: 0, amend: 0, reject: 0, error: 0 });
  const speechEndRef = useRef<number | null>(null);
  const [cases, setCases] = useState<CaseRecord[]>([]);
  // /presenter is the documented route (the server passes initialPresenter). ?presenter is accepted too, but it is
  // read after mount, not in the initializer: the server always renders with initialPresenter, so the first client
  // paint must match that too, or React logs a hydration mismatch and discards the server HTML.
  const [presenterMode, setPresenterMode] = useState<boolean>(initialPresenter);
  useEffect(() => {
    if (!initialPresenter && new URLSearchParams(window.location.search).has('presenter')) setPresenterMode(true);
  }, [initialPresenter]);
  // A rep can send ?resume=NXP-XXXXXXXX (built from a lead's own draftId, see /admin/leads) to pre-fill
  // the proposal code on the "Resume on another device" panel and open it directly. The customer still
  // has to type their own resume key themselves -- the key is never put in a link, so it never reaches
  // the server or a rep's hands; this preserves the zero-knowledge guarantee vault.ts's header describes.
  // Read after mount, same reasoning as the ?presenter effect above (avoids a hydration mismatch).
  useEffect(() => {
    const code = normalizeCode(new URLSearchParams(window.location.search).get('resume') || '');
    if (!/^NXP-[A-HJKMNP-Z2-9]{8}$/.test(code)) return;
    setRemoteId(code);
    setShowResumePanel(true);
    window.history.replaceState({}, '', window.location.pathname);
  }, []);
  const devRef = useRef<boolean>(false);
  // "What the agent sees": the last frame + state actually sent to Muse Spark.
  const [agentView, setAgentView] = useState<{ frameDataUrl: string | null; sentAt: number | null; step: number | null }>({
    frameDataUrl: null,
    sentAt: null,
    step: null,
  });
  const [showAgentView, setShowAgentView] = useState<boolean>(false);
  const [showAgentFrameModal, setShowAgentFrameModal] = useState<boolean>(false);
  const [showTaxBreakdownWidget, setShowTaxBreakdownWidget] = useState<boolean>(true);
  const [showPremiumDetail, setShowPremiumDetail] = useState<boolean>(false);
  const [showSessionControls, setShowSessionControls] = useState<boolean>(false);
  const [activeWhyAskField, setActiveWhyAskField] = useState<string | null>(null);

  // Web Audio chime to ensure immediate audible feedback on modern browsers
  const playChime = () => {
    try {
      if (typeof window === 'undefined') return;
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      if (ctx.state === 'suspended') ctx.resume();
      
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(587.33, ctx.currentTime); // D5 note
      osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.12); // A5 note
      
      gain.gain.setValueAtTime(0.18, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.28);
      
      osc.connect(gain);
      gain.connect(ctx.destination);
      
      osc.start();
      osc.stop(ctx.currentTime + 0.28);
    } catch (e) {
      console.log('Audio chime error:', e);
    }
  };

  // Sanitize text for ultra-natural spoken prosody (zero asterisks, emojis, or punctuation glitches)
  const cleanSpokenText = (raw: string): string => {
    return raw
      .replace(/[*_#`~]/g, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/₹\s*([0-9,]+)/g, 'Rupees $1')
      .replace(/[✓•]/gu, '')
      .replace(/\s+/g, ' ')
      .trim();
  };

  const setSpeakingState = (speaking: boolean) => {
    setIsSpeaking(speaking);
    isSpeakingRef.current = speaking;
  };

  // Spoken output is Google Cloud TTS everywhere. While the agent session is live, client
  // lines (welcome, field guidance) go through the agent's audio queue so the server knows
  // the bot is talking and mutes the mic; before the session exists they use /api/tts.
  const speakText = (text: string, lang: 'en' | 'hi' | 'mr', onEnd?: () => void, opts?: { natural?: boolean }) => {
    if (typeof window === 'undefined') return;
    const clean = cleanSpokenText(text);
    if (!clean) {
      onEnd?.();
      return;
    }
    const agent = agentRef.current;
    if (agent && agent.isOpen) {
      // Cleanly end whatever the agent is already saying before asking it to say something new (fixed 26 Nov
      // 2026): two speakText calls landing close together (a welcome right after a greeting, a language-switch
      // line right after a welcome, a role-switch intro right after a pending answer) used to just queue up as
      // one ever-growing model turn with nothing to stop it mid-flight -- confirmed live, that merged turn can
      // run past the 40s runaway-reply cap and get truncated mid-word, or the earlier content disappears
      // entirely. interrupt() is the same clean-cancel path already used for a real customer barge-in, so this
      // costs nothing when the agent is already quiet.
      if (isSpeakingRef.current) agent.interrupt();
      agent.speakLocal(clean, lang, opts?.natural ? { natural: true } : {});
      onEnd?.();
      return;
    }
    void (async () => {
      try {
        localAudioRef.current?.pause();
        const res = await fetch('/api/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: clean, lang, persona: voicePersonaRef.current, accent: accentRef.current }),
        });
        if (!res.ok) {
          const j = await res.json().catch(() => ({}));
          throw new Error(j.error || `HTTP ${res.status}`);
        }
        const url = URL.createObjectURL(await res.blob());
        const audio = new Audio(url);
        localAudioRef.current = audio;
        audio.onplay = () => setSpeakingState(true);
        audio.onended = () => {
          setSpeakingState(false);
          URL.revokeObjectURL(url);
          onEnd?.();
        };
        audio.onerror = () => {
          setSpeakingState(false);
          onEnd?.();
        };
        await audio.play();
      } catch (e: any) {
        setChatMessages((prev) => [...prev, { sender: 'agent', text: `Google TTS failed (no fallback): ${e?.message || e}`, time: stampNow() }]);
        onEnd?.();
      }
    })();
  };

  const cancelAgentSpeech = () => {
    localAudioRef.current?.pause();
    agentRef.current?.interrupt();
  };

  // Dynamic Real-time Screen Reader for Meta Multimodal Models (Zero Hardcoded logic)
  const getLiveScreenSnapshot = () => {
    const unfilled: string[] = [];
    if (!profile.fullName) unfilled.push('field-full-name');
    if (!profile.dob) unfilled.push('field-dob');
    if (!profile.gender) unfilled.push('field-gender');
    if (!profile.annualIncome) unfilled.push('field-annual-income');
    if (industry !== 'lending' && profile.isSmoker === null) unfilled.push('field-smoking');
    if (!profile.city) unfilled.push('field-city');
    if (!profile.pincode) unfilled.push('field-city');

    return {
      activeStep,
      proposalCode: draftId,
      mode,
      guardian:
        mode === 'guardian' && guardianReview.response
          ? {
              sections: guardianReview.response.review.sections.map((s, i) => `${i + 1}. ${s.title}`),
              currentSection: guardianSection + 1,
              possibleIssues: guardianReview.checks.filter((f) => f.kind !== 'ok').map((f) => `${f.text}${f.page ? ` (page ${f.page})` : ''}`).slice(0, 10),
              suggestedQuestions: Array.from(new Set(guardianReview.response.review.sections.flatMap((s) => s.suggestedQuestions))).slice(0, 10),
              reviewedSections: reviewedSections.length,
            }
          : mode === 'guardian'
          ? { note: 'No review has been run yet.' }
          : undefined,
      documentDiscrepancies: docDiscrepancies,
      pendingApprovals: pendingApprovals.map((a) => ({ item: a.label, value: approvalSummary(a.key) })),
      stepGate: {
        furthestStepAllowed: stepGateRef.current.maxReachable,
        missingOnThisStep: (stepGateRef.current.issues[activeStep] || []).map((i) => i.msg),
      },
      focusedFieldId: currentFocusedField,
      checkout: { eSigned: esignValid, paid: paymentValid },
      termsDrawerOpen: showTermsDrawer,
      termsHighlightedClause: highlightedClause ? ACTIVE_TERMS_CLAUSES.find((c) => c.id === highlightedClause)?.clauseNumber ?? null : null,
      baseSumAssured,
      selectedRiders,
      noRiders: noRiders && !Object.values(selectedRiders).some(Boolean) && !lifeStageEscalator,
      ciTier,
      atpdOption,
      lifeStageEscalator,
      terminalIllnessCover,
      nominationValues: nomination,
      underwriting,
      formValues: {
        fullName: profile.fullName,
        dob: profile.dob,
        gender: profile.gender,
        annualIncome: profile.annualIncome,
        isSmoker: profile.isSmoker ?? undefined,
        city: profile.city,
        pincode: profile.pincode,
        section45Consent: underwriting.section45Consent,
      },
      unfilledRequiredFields: unfilled,
    };
  };

  // Clicks, key presses and touches count as activity; so does the customer speaking (see handleAgentEvent).
  useEffect(() => {
    const mark = () => {
      lastActivityRef.current = Date.now();
    };
    const events = ['pointerdown', 'keydown', 'touchstart'] as const;
    events.forEach((e) => window.addEventListener(e, mark, { passive: true }));
    return () => events.forEach((e) => window.removeEventListener(e, mark));
  }, []);

  // End the live voice session after 3 minutes with no speech and no click, so it does not run on unattended.
  // The conversation stays on screen and is handed to the next session when the customer clicks Resume session.
  useEffect(() => {
    if (!isCoBrowsingConnected) return;
    lastActivityRef.current = Date.now();
    const timer = setInterval(() => {
      let limit = IDLE_DISCONNECT_MS;
      try {
        const o = Number(window.localStorage.getItem('nexasure.idleMs')); // lets the test suite shorten the wait
        if (o >= 5000 && o < limit) limit = o;
      } catch {
        /* storage unavailable */
      }
      if (Date.now() - lastActivityRef.current >= limit && isCoBrowsingConnectedRef.current) disconnectCoBrowsingSession('idle');
    }, 5000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCoBrowsingConnected]);

  // The microphone or the agent did not start: take back the "connected" state set optimistically above, so the page
  // does not claim a live session it does not have. The customer can click Accept again.
  const abortConnect = (message: string) => {
    cobrowseEpochRef.current += 1;
    setIsCoBrowsingConnected(false);
    isCoBrowsingConnectedRef.current = false;
    setIsScreenSharing(false);
    setScreenControlStatus('revoked');
    welcomeRef.current = { ...welcomeRef.current, spoken: true };
    setChatMessages((prev) => [
      ...prev,
      {
        sender: 'agent',
        text: `Voice agent did not start: ${message} Click "Accept and start co-browsing" to try again.`,
        time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      },
    ]);
  };

  // Establish the live WebRTC session with the voice agent
  const connectCoBrowsingSession = async () => {
    cobrowseEpochRef.current += 1;
    const resuming = idlePaused;
    setIdlePaused(false);
    lastActivityRef.current = Date.now();
    setIsConnecting(true);
    playChime();
    track('voice_session_started', { step: activeStep, lang: selectedLanguage, meta: { resuming, mode: modeRef.current } });
    try {
      setIsCoBrowsingConnected(true);
      isCoBrowsingConnectedRef.current = true;
      setIsScreenSharing(true);
      setIsSharingPaused(false);
      setScreenControlStatus('granted');

      // Same lines the Python agent speaks on connect (voice-agent-py/bot.py WELCOME). Opened from "Review a policy",
      // the session belongs to the Guardian, so it introduces itself instead of the co-browsing agent.
      const guardianSession = modeRef.current === 'guardian';
      // Vertex has no separate TTS: this short resume line is a real model generation, and asked to riff on
      // "carry on where we stopped" it elaborates into the full connect-time welcome instead of saying it as given,
      // running past the LiveTurnGuard cutoff live on 16 Nov 2026 (twice: a 40s cut, then again past the tightened
      // 12s one). The memory summary already lands as a text-only chat bubble just below, so skip the spoken line
      // on Vertex and let the customer's first real turn start the conversation.
      const welcomeBody = guardianSession && !resuming
        ? GUARDIAN_WELCOME_TEXT[industry][selectedLanguage]
        : resuming
        ? MODEL_PROVIDER_PUBLIC === 'vertex'
          ? ''
          : selectedLanguage === 'hi'
          ? 'वापसी पर स्वागत है। हमारी अब तक की बातचीत मेरे पास है। जहाँ रुके थे, वहीं से आगे बढ़ते हैं।'
          : selectedLanguage === 'mr'
          ? 'पुन्हा स्वागत! आतापर्यंतचे आपले संभाषण माझ्याकडे आहे. जिथे थांबलो होतो तिथून पुढे जाऊया.'
          : 'Welcome back. I have our conversation so far, so we can carry on where we stopped.'
        : industry === 'lending'
        ? (selectedLanguage === 'hi'
          ? 'नमस्ते! सुरक्षित लाइव सत्र जुड़ गया है। मैं आपका लोन आवेदन फॉर्म देख रहा हूँ। इस डेमो के लिए, आप अपना दस्तावेज़ अपलोड कर सकते हैं या सैंपल दस्तावेज़ से फॉर्म अपने आप भरवा सकते हैं — या सीधे अपना पूरा नाम बताएं।'
          : selectedLanguage === 'mr'
          ? 'नमस्कार! सुरक्षित लाइव्ह सत्र सुरू झाले आहे. मी तुमचा कर्ज अर्ज पाहत आहे. या डेमोसाठी, तुम्ही तुमचे स्वतःचे कागदपत्र अपलोड करू शकता किंवा सॅम्पल कागदपत्रावरून फॉर्म आपोआप भरून घेऊ शकता — किंवा थेट तुमचे पूर्ण नाव सांगा.'
          : 'Welcome! Your secure live session is connected. I can see your loan application form. For this demo, you can upload your own document or use a sample one to fill it in automatically — or just tell me your full legal name to begin.')
        : selectedLanguage === 'hi'
        ? 'नमस्ते! सुरक्षित लाइव सत्र जुड़ गया है। मैं आपका फॉर्म देख रहा हूँ। इस डेमो के लिए, आप अपना दस्तावेज़ अपलोड कर सकते हैं या सैंपल दस्तावेज़ से फॉर्म अपने आप भरवा सकते हैं — या सीधे अपना पूरा नाम बताएं।'
        : selectedLanguage === 'mr'
        ? 'नमस्कार! सुरक्षित लाइव्ह सत्र सुरू झाले आहे. मी तुमचा अर्ज पाहत आहे. या डेमोसाठी, तुम्ही तुमचे स्वतःचे कागदपत्र अपलोड करू शकता किंवा सॅम्पल कागदपत्रावरून फॉर्म आपोआप भरून घेऊ शकता — किंवा थेट तुमचे पूर्ण नाव सांगा.'
        : 'Welcome! Your secure live session is connected. I can see your proposal form. For this demo, you can upload your own document or use a sample one to fill it in automatically — or just tell me your full legal name to begin.';

      // Two greetings, in order: the host line plays at once through /api/tts (the click is the
      // user gesture), and the agent's own welcome follows once it has ended and the WebRTC
      // session is ready. The agent is told not to greet on its own (autoWelcome: false).
      // The host line's opening ("Welcome to NexaSure! I am OmniCB Agent.") leads the one spoken greeting for the
      // co-browse agent; the body's own "Welcome!" is dropped so it is not said twice. The Guardian's welcome
      // already introduces itself, and a resume line stays as it is.
      // Welcome and name, then what the agent will do, then the rest. A resume line stays as it is.
      const welcomeMsg = resuming
        ? welcomeBody
        : guardianSession
        ? `${OPENING('guardian', industry, selectedLanguage)} ${WHAT_I_DO.guardian[industry][selectedLanguage]} ${guardianRest(industry, selectedLanguage)}`
        : `${OPENING('omnicb', industry, selectedLanguage)} ${WHAT_I_DO.omnicb[industry][selectedLanguage]} ${welcomeBody.replace(/^(Welcome!|नमस्ते!|नमस्कार!)\s*/, '')}`;
      welcomeRef.current = { text: welcomeMsg, lang: selectedLanguage, greetingDone: false, ready: false, spoken: false };
      // Host chime (the local /api/tts "recording") temporarily disabled, 2 Dec 2026, to stop the
      // double announcement while debugging the separate audio-stall issue on the LiveKit path --
      // go straight to the agent's own live welcome instead of playing both. Re-enable by restoring
      // the speakText(...) call below (see git history) once that investigation is done.
      //
      // Mic muted-start/delayed-unmute logic also removed, 2 Dec 2026: tried both an immediate
      // unmute and a 2s delayed one, same cutoff symptom either way -- mic-mute timing was not the
      // cause, so simplified back to a plain enabled-from-the-start mic rather than keep guessing at
      // a delay value. See voice-client.ts's audio diagnostics (startAudioStallWatch) for the actual
      // investigation into the cutoff.
      // One greeting only: the host line's words ("Welcome to NexaSure! I am OmniCB Agent.") are the opening of the
      // agent's own spoken welcome (welcomeMsg above), so there is no separate recording and no second audio.
      welcomeRef.current.greetingDone = true;
      maybeSpeakAgentWelcome();
      const startError = await startVoiceListening(selectedLanguage);
      if (startError) {
        abortConnect(startError);
        return;
      }
      // No separate "Live session connected" status bubble here (removed 26 Nov 2026): it only ever filled
      // the brief gap before the agent's own spoken welcome arrived, and once it stopped restating that
      // welcome's full content (see welcomeMsg below), it added nothing the UI's own connecting-state
      // change doesn't already show. Applies to both industries -- this function is shared, not branched here.
    } catch (e) {
      console.error('Failed to start the live session:', e);
      abortConnect(`${e instanceof Error ? e.message : String(e)}.`);
    } finally {
      setIsConnecting(false);
    }
  };

  chatRef.current = chatMessages;

  // Last few turns of the conversation (only once the customer has said something), handed to a new voice session
  // so a resume after an idle pause or a dropped connection keeps its context.
  const recentTurns = () => {
    const turns = chatRef.current
      .filter((m) => m.text && !/^(Live session|Welcome to NexaSure|Welcome to Lendara|Voice agent)/.test(m.text) && !PROVIDER_ERROR_LINE.test(m.text))
      .slice(-12)
      .map((m) => ({ role: m.sender, text: m.text.slice(0, 400) }));
    return turns.some((t) => t.role === 'user') ? turns : [];
  };

  // Disconnect the WebRTC session
  const disconnectCoBrowsingSession = (reason?: 'idle') => {
    cobrowseEpochRef.current += 1;
    // Ending the session on purpose (or giving up on it) cancels any reconnect that was waiting its turn.
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = null;
    reconnectAttemptRef.current = 0;
    voiceReadyAtRef.current = 0;
    track('voice_session_ended', { step: activeStep, lang: selectedLanguage, meta: { reason: reason || 'manual' } });
    setIsCoBrowsingConnected(false);
    setIsScreenSharing(false);
    setScreenControlStatus('revoked');
    setAgentCursor((prev) => ({ ...prev, visible: false }));
    isCoBrowsingConnectedRef.current = false;
    localAudioRef.current?.pause();
    stopVoiceListening();
    setIdlePaused(reason === 'idle');
    playChime();
    setChatMessages((prev) => [
      ...prev,
      {
        sender: 'agent',
        text: reason === 'idle' ? 'Session paused after 3 minutes of inactivity. Nothing is shared with the agent. Click Resume session to continue where you left off.' : 'Live session ended. Nothing further is shared with the agent.',
        time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      },
    ]);
  };

  // Test sound function to unlock audio on first user click
  const testAndUnmuteAudio = () => {
    playChime();
    const testMsg =
      modeRef.current === 'guardian'
        ? selectedLanguage === 'hi'
          ? industry === 'lending'
            ? 'ऑडियो चालू है। मैं Integrity Guardian हूँ, आपके लोन एग्रीमेंट की समीक्षा के लिए तैयार हूँ।'
            : 'ऑडियो चालू है। मैं Integrity Guardian हूँ, आपकी पॉलिसी की समीक्षा के लिए तैयार हूँ।'
          : selectedLanguage === 'mr'
          ? industry === 'lending'
            ? 'ऑडिओ सुरू झाला आहे. मी Integrity Guardian आहे, तुमच्या कर्ज कराराच्या पुनरावलोकनासाठी सज्ज आहे.'
            : 'ऑडिओ सुरू झाला आहे. मी Integrity Guardian आहे, तुमच्या पॉलिसीच्या पुनरावलोकनासाठी सज्ज आहे.'
          : `Voice guidance is now active and unmuted. I am Integrity Guardian, ready to review your ${industry === 'lending' ? 'loan agreement' : 'policy'}.`
        : selectedLanguage === 'hi'
        ? "ऑडियो चालू है। मैं आपका OmniCB एजेंट हूँ, आपकी सहायता के लिए तैयार हूँ।"
        : selectedLanguage === 'mr'
        ? "ऑडिओ सुरू झाला आहे. मी तुमचा OmniCB एजंट आहे, मदतीसाठी सज्ज आहे."
        : "Voice guidance is now active and unmuted. I am OmniCB Agent, ready to assist you.";
    speakText(testMsg, selectedLanguage);
  };

  // Auto-scroll chat
  useEffect(() => {
    // Pin only the transcript list to the newest message. Instant, not smooth: a smooth scroll falls
    // behind while an answer streams in. scrollIntoView would also scroll the page and hide the form.
    const el = chatBottomRef.current;
    if (!el) return;
    const frame = requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight;
    });
    return () => cancelAnimationFrame(frame);
  }, [chatMessages]);

  // Admin-visible "what exactly happened" transcript (see transcript-client.ts): built off the already-
  // existing chatMessages array, so it never touches the many places that append to it. A reply streams in
  // by rewriting an array slot with more text each token; a slot is not safe to treat as "earlier, so
  // already final" just because a later one now exists -- a barge-in can add a new message while an
  // earlier one is still mid-stream. So every slot, by its index, is debounced independently: each time
  // its text changes, the pending send for that index is rescheduled, and it is only actually sent once
  // its text has held still for a beat (whole reply, not a fragment) -- and only once per distinct text,
  // so a slot that happens to re-render with the same text already sent is a no-op, not a duplicate line.
  // A spoken:false line narrates an automated step (connection status, redaction) rather than something
  // actually said, so it's excluded. Length resetting to 0 means a fresh session (new tab, or a full
  // reconnect that rebuilds the transcript from scratch), so every index's bookkeeping resets too.
  const transcriptSeenTextRef = useRef<Map<number, string>>(new Map());
  const transcriptSentTextRef = useRef<Map<number, string>>(new Map());
  const transcriptTimersRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());
  useEffect(() => {
    if (chatMessages.length === 0) {
      transcriptSeenTextRef.current.clear();
      transcriptSentTextRef.current.clear();
      for (const t of transcriptTimersRef.current.values()) clearTimeout(t);
      transcriptTimersRef.current.clear();
      return;
    }
    chatMessages.forEach((m, i) => {
      if (transcriptSeenTextRef.current.get(i) === m.text) return; // unchanged since last scheduled
      transcriptSeenTextRef.current.set(i, m.text);
      const existing = transcriptTimersRef.current.get(i);
      if (existing) clearTimeout(existing);
      const timer = setTimeout(() => {
        transcriptTimersRef.current.delete(i);
        if (m.spoken === false || transcriptSentTextRef.current.get(i) === m.text) return;
        transcriptSentTextRef.current.set(i, m.text);
        sendTranscriptLine({ sender: m.sender, role: m.role, text: m.text });
      }, 1200);
      transcriptTimersRef.current.set(i, timer);
    });
  }, [chatMessages]);
  // Only on unmount: the per-change effect above manages each index's timer across renders itself, so it
  // must not clear every timer on every run -- that would cancel sends for slots that didn't just change.
  useEffect(() => {
    return () => {
      for (const t of transcriptTimersRef.current.values()) clearTimeout(t);
    };
  }, []);

  // Main Guidance Trigger: Spotlights field, speaks voice guidance directly without any popups
  const triggerFieldGuidance = (fieldKey: string, langOverride?: 'en' | 'hi' | 'mr', opts?: { speak?: boolean }) => {
    if (!isCoBrowsingConnected) return;
    const lang = langOverride || selectedLanguage;
    const item = guidanceFor(fieldKey, industry);
    if (!item) return;
    // Click + focus (and OCR auto-fill) can fire this several times for one field; speak it once.
    const now = Date.now();
    if (lastGuidanceRef.current.key === `${fieldKey}:${lang}` && now - lastGuidanceRef.current.at < 10000) return;
    lastGuidanceRef.current = { key: `${fieldKey}:${lang}`, at: now };

    setActiveGuidanceKey(fieldKey);
    setSpotlightedElementId(item.spotlightId);
    setIdleSeconds(0);

    // No separate manually-pushed chat bubble here (removed 26 Nov 2026, same bug and same fix as
    // handleLanguageChange below): speakText() asks the live model to say the guidance word for word, and the
    // model's own reply already lands in the transcript through the normal reply-handling path. This ran on
    // every field click/focus across the whole app, so the duplicate it produced was not limited to the
    // language-switch replay path -- confirmed live 26 Nov 2026 via language-switch.spec.ts's LS-02.
    // opts.speak === false: handleLanguageChange already folded this guidance's text into its own, single
    // speakText call (see below) -- speaking it again here a few milliseconds later cut the first one off
    // mid-word live (26 Nov 2026: two independent speakText calls fired back to back, and the live model/
    // pipeline treats the second as superseding the first rather than queuing it).
    if (opts?.speak !== false) speakText(item.advice[lang], lang);

    // Keep spotlight active for 7 seconds so user sees which field is active
    setTimeout(() => {
      setSpotlightedElementId(null);
    }, 7000);
  };

  // Language changed mid-session: the agent switches its ASR bias, voice and prompt language; the first thing the
  // customer hears names the step they are on, in the new language. Field guidance is replayed only if it belongs to
  // this step and was spoken moments ago (a stale step-1 item used to be replayed on any step).
  const handleLanguageChange = (newLang: 'en' | 'hi' | 'mr') => {
    setSelectedLanguage(newLang);
    track('language_switched', { step: activeStep, lang: newLang });
    if (!isCoBrowsingConnected) return;
    agentRef.current?.setLanguage(newLang);
    const line = languageSwitchLine(newLang, activeStep);
    const key = guidanceToReplay(activeGuidanceKey, activeStep, lastGuidanceRef.current.at, Date.now());
    // One speakText call, not two (fixed 26 Nov 2026): the step-name line and the replayed field guidance used to
    // fire as two independent speakText calls a few milliseconds apart, and the live model/pipeline cut the first
    // off mid-word rather than queuing it (confirmed live: "ठीक है..." truncated to "ठीक ह", and separately the
    // step-name line disappearing entirely in favour of the guidance replay) -- the same symptom this session
    // already root-caused and fixed once for mic echo, but here caused by the app itself sending two overlapping
    // speak instructions, not an echo. Folding the guidance text into this single call removes the collision
    // outright; triggerFieldGuidance still runs (spotlight, activeGuidanceKey, 10s re-trigger guard) with its own
    // speech suppressed via opts.speak: false.
    const guidanceItem = key ? guidanceFor(key, industry) : null;
    const combined = guidanceItem ? `${line} ${guidanceItem.advice[newLang]}` : line;
    // No separate manually-pushed chat bubble here (removed 26 Nov 2026): speakText() asks the live model to say
    // this line word for word (say_note, not convey_note), and the model's own reply already lands in the
    // transcript through the normal reply-handling path -- pushing the same text here too produced two
    // back-to-back bubbles with identical content (one tagged "[HI]"/"[MR]", one "OmniCB: ..."), confirmed live
    // 26 Nov 2026, the same duplicate-echo pattern already fixed once for the connect-time greeting.
    speakText(combined, newLang);
    if (key) triggerFieldGuidance(key, newLang, { speak: false });
  };

  // User Interaction Trigger: Guidance is dispatched on-demand when user clicks, changes language, or speaks

  // When user clicks / focuses on ANY field -> auto-play guidance for that field!
  const handleFieldClickOrFocus = (fieldKey: string) => {
    setCurrentFocusedField(fieldKey);
    if (isCoBrowsingConnected) {
      triggerFieldGuidance(fieldKey);
    }
  };

  // The annual income field is a range dropdown (its value is a code like '15L-20L'); the labels match the <option>s.
  const INCOME_RANGE_LABELS: Record<string, string> = {
    '5L-10L': '₹5,00,000 - ₹10,00,000',
    '10L-15L': '₹10,00,000 - ₹15,00,000',
    '15L-20L': '₹15,00,000 - ₹20,00,000',
    '20L-35L': '₹20,00,000 - ₹35,00,000',
    '35L+': 'Above ₹35,00,000',
  };
  const incomeRangeLabel = (code: string): string => INCOME_RANGE_LABELS[code] || code;
  // Critical-illness cover for the chosen tier, same figures as the rider card and the draft summary.
  const ciCoverLabel = ciTier === 'tier1' ? '₹10,00,000' : ciTier === 'tier3' ? '₹50,00,000' : '₹25,00,000';

  // Map an exact figure (OCR or spoken) onto the income range dropdown.
  const incomeRangeFor = (raw: string): string => {
    const known = ['5L-10L', '10L-15L', '15L-20L', '20L-35L', '35L+'];
    if (known.includes(raw)) return raw;
    const n = Number(String(raw).replace(/[^0-9.]/g, ''));
    if (!n) return '';
    const amt = n < 1000 ? n * 100000 : n; // "18" or "18.5" spoken as lakhs
    if (amt < 1000000) return '5L-10L';
    if (amt < 1500000) return '10L-15L';
    if (amt < 2000000) return '15L-20L';
    if (amt < 3500000) return '20L-35L';
    return '35L+';
  };

  // Relation words from speech ("son", "daughter") map to the options the form offers.
  const normalizeRelation = (r: unknown): string => {
    const v = String(r ?? '').trim();
    if (/^(son|daughter|kid|child|children)$/i.test(v)) return 'Child';
    if (/^(wife|husband|spouse)$/i.test(v)) return 'Spouse';
    if (/^(father|mother|parent|parents)$/i.test(v)) return 'Parent';
    if (/^(brother|sister|sibling)$/i.test(v)) return 'Sibling';
    return v || 'Child';
  };

  // "clause": 1 to 8, "Clause 3" or a clause id; returns the clause id or null.
  const resolveClauseId = (clause: unknown): string | null => {
    if (clause === undefined || clause === null || clause === '') return null;
    const asText = String(clause);
    const byId = ACTIVE_TERMS_CLAUSES.find((c) => c.id === asText);
    if (byId) return byId.id;
    const n = parseInt(asText.replace(/\D/g, ''), 10);
    return ACTIVE_TERMS_CLAUSES.find((c) => c.clauseNumber === `Clause ${n}`)?.id ?? null;
  };

  // Apply a co-browsing action returned by Muse Spark to the live form.
  const applyAgentAction = (a: AgentAction) => {
    if (a.targetElementId === 'drawer-terms-conditions') setShowTermsDrawer(true);
    const actions: Record<string, any>[] = a.fieldActions?.length ? a.fieldActions : a.fieldAction ? [a.fieldAction] : [];
    const applyOne = (action: Record<string, any>, title: string | undefined) => {
      if (action.type === 'nominate') {
        glideAgentCursorToElement('nomination-section', title || 'Configuring Nominee & Trust Protection', () => {
          if (latestRef.current.activeStep < 3) goToStep(3);
          const before = nominationRef.current;
          if (before) requestApproval('nominee', 'Nominees', () => setNomination(before));
          setNomination((prev) => {
            const next = {
              ...prev,
              primaryName: action.primaryName !== undefined ? action.primaryName : prev.primaryName,
              primaryRelation: action.primaryRelation !== undefined ? normalizeRelation(action.primaryRelation) : prev.primaryRelation,
              primaryDob: action.primaryDob !== undefined ? String(action.primaryDob) : prev.primaryDob,
              primaryShare: action.primaryShare !== undefined ? Number(action.primaryShare) : prev.primaryShare,
              hasSecondaryNominee: action.hasSecondaryNominee !== undefined ? action.hasSecondaryNominee : prev.hasSecondaryNominee,
              secondaryName: action.secondaryName !== undefined ? action.secondaryName : prev.secondaryName,
              secondaryRelation: action.secondaryRelation !== undefined ? normalizeRelation(action.secondaryRelation) : prev.secondaryRelation,
              secondaryAge: action.secondaryAge !== undefined ? Number(action.secondaryAge) : prev.secondaryAge,
              secondaryShare: action.secondaryShare !== undefined ? Number(action.secondaryShare) : prev.secondaryShare,
              appointeeName: action.appointeeName !== undefined ? action.appointeeName : prev.appointeeName,
              appointeeRelation: action.appointeeRelation !== undefined ? action.appointeeRelation : prev.appointeeRelation,
              mwpaTrustEnabled: action.mwpaTrustEnabled !== undefined ? action.mwpaTrustEnabled : prev.mwpaTrustEnabled,
            };
            if (Array.isArray(action.additionalNominees)) {
              let list = action.additionalNominees
                .filter((n: unknown) => n && typeof n === 'object')
                .slice(0, 3)
                .map((n: Record<string, unknown>) => ({
                  name: String(n.name ?? ''),
                  relation: normalizeRelation(n.relation),
                  age: Number(n.age) || 7,
                  share: Number(n.share) || 0,
                }));
              // Additional nominees only exist after a secondary one: promote the first if there is none yet.
              if (!next.hasSecondaryNominee && list.length) {
                const [first, ...rest] = list;
                next.hasSecondaryNominee = true;
                next.secondaryName = first.name;
                next.secondaryRelation = first.relation;
                next.secondaryAge = first.age;
                next.secondaryShare = first.share;
                list = rest;
              }
              next.additionalNominees = list.slice(0, 2);
            }
            return next;
          });
        });
      } else if (action.type === 'ladder') {
        glideAgentCursorToElement('card-benefit-ladders', title || 'Configuring Benefit Ladder', () => {
          if (action.field === 'ciTier') {
            setSelectedRiders((r) => ({ ...r, criticalIllness: true }));
            setCiTier(action.value);
          } else if (action.field === 'atpdOption') {
            setSelectedRiders((r) => ({ ...r, accidentalDeath: true }));
            setAtpdOption(action.value);
          } else if (action.field === 'lifeStageEscalator') {
            setLifeStageEscalator(Boolean(action.value));
          }
        });
      } else if (action.type === 'fill') {
        const value = String(action.value ?? '').trim();
        const targets: Record<string, { el: string; aim?: string; apply: () => void }> = {
          fullName: { el: 'field-full-name', apply: () => setProfile((p) => ({ ...p, fullName: value })) },
          dob: { el: 'field-dob', apply: () => setProfile((p) => ({ ...p, dob: value })) },
          annualIncome: {
            el: 'field-annual-income',
            aim: 'select-annual-income',
            apply: () => {
              const before = profileRef.current.annualIncome;
              const next = incomeRangeFor(value);
              if (next && next !== before) requestApproval('annualIncome', 'Annual income', () => setProfile((p) => ({ ...p, annualIncome: before })));
              setProfile((p) => ({ ...p, annualIncome: next || p.annualIncome }));
            },
          },
          gender: {
            el: 'field-gender',
            aim: /^f/i.test(value) ? 'option-gender-female' : 'option-gender-male',
            apply: () => setProfile((p) => ({ ...p, gender: /^f/i.test(value) ? 'Female' : /^m/i.test(value) ? 'Male' : p.gender })),
          },
          pincode: { el: 'field-city', aim: 'input-pincode', apply: () => setProfile((p) => ({ ...p, pincode: value })) },
          city: { el: 'field-city', aim: 'input-city', apply: () => setProfile((p) => ({ ...p, city: value })) },
        };
        const target = targets[action.field];
        if (target && value) glideAgentCursorToElement(target.el, title || `Entering ${action.field}`, target.apply, target.aim);
      } else if (action.type === 'cover') {
        const v = String(action.value ?? '').toLowerCase().replace(/\s|₹|,/g, '');
        const tier = /^1(cr|crore|0000000)?$/.test(v) || v === '1cr' ? '1cr' : /1\.5|15000000|150/.test(v) ? '1.5cr' : /^2|20000000/.test(v) ? '2cr' : null;
        if (tier) {
          glideAgentCursorToElement(`cover-tier-${tier}`, title || `Selecting ${tier} cover`, () => setBaseSumAssured(tier as any));
        }
      } else if (action.type === 'navigate') {
        const step = Math.min(5, Math.max(1, Number(action.step) || 1));
        if (modeRef.current !== 'cobrowse') setMode('cobrowse');
        glideAgentCursorToElement(`step-tab-${step}`, title || `Opening step ${step}`, () => {
          if (goToStep(step)) formBodyRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
        });
      } else if (action.type === 'ui') {
        if (action.action === 'open_terms') {
          const id = resolveClauseId(action.clause);
          if (id) {
            setTermsSearchQuery('');
            setHighlightedClause(id);
          }
          setShowTermsDrawer(true);
        } else if (action.action === 'close_terms') setShowTermsDrawer(false);
        else if (action.action === 'pause_proposal') window.setTimeout(() => pauseProposal(), 1500);
        else if (action.action === 'open_guardian') setMode('guardian');
        else if (action.action === 'open_cobrowse') setMode('cobrowse');
        else if (action.action === 'guardian_next') openGuardianSection(guardianSectionRef.current + 1, true);
        else if (action.action === 'guardian_prev') openGuardianSection(guardianSectionRef.current - 1, true);
        else if (action.action === 'guardian_section') openGuardianSection(Math.max(0, Number(action.section) - 1), true);
        else if (action.action === 'scan_sample_document') {
          const docType = action.docType === 'aadhaar' ? 'aadhaar' : action.docType === 'salary-slip' ? 'salary-slip' : 'pan';
          if (modeRef.current !== 'cobrowse') setMode('cobrowse');
          const btnId = docType === 'aadhaar' ? 'button-sample-aadhaar' : docType === 'salary-slip' ? 'button-sample-salary-slip' : 'button-sample-pan';
          track('scan_sample_document_voice', { step: activeStep, lang: selectedLanguage, meta: { type: docType } });
          glideAgentCursorToElement(btnId, title || `Scanning the sample ${docType === 'salary-slip' ? 'salary slip' : docType} card`, () => handleRunSampleKycOcr(docType));
        } else if (action.action === 'load_sample_document') {
          // Lets Guardian load a sample document for the customer on request, the same way scan_sample_document
          // does for cobrowse -- added 26 Nov 2026: before this, a customer who asked by voice to review a
          // sample still had to click it themselves, with nothing telling them whether the agent had done
          // anything at all. The review itself then runs automatically (see the policyDoc-ready effect below),
          // and the agent is told when it's ready (see the runGuardian completion effect).
          const which = action.docType === 'issues' ? 'issues' : 'sample';
          if (modeRef.current !== 'guardian') setMode('guardian');
          track('load_sample_document_voice', { step: activeStep, lang: selectedLanguage, meta: { which } });
          glideAgentCursorToElement(which === 'issues' ? 'button-sample-issues' : 'button-sample-clean', title || `Loading the sample ${which === 'issues' ? 'document with issues' : 'document'}`, () => { void loadGuardianDoc(which); });
        }
      } else if (action.type === 'select') {
        const on = Boolean(action.value);
        if (action.field === 'criticalIllness') {
          glideAgentCursorToElement('card-critical-illness', title || 'Selecting Critical Illness Rider', () => {
            setSelectedRiders((r) => ({ ...r, criticalIllness: on }));
          });
        } else if (action.field === 'accidentalDeath') {
          glideAgentCursorToElement('card-accidental-death', title || 'Selecting Accidental Cover Rider', () => {
            setSelectedRiders((r) => ({ ...r, accidentalDeath: on }));
          });
        } else if (action.field === 'waiverOfPremium') {
          glideAgentCursorToElement('card-waiver-premium', title || 'Selecting Premium Waiver Rider', () => {
            setSelectedRiders((r) => ({ ...r, waiverOfPremium: on }));
          });
        } else if (action.field === 'hospitalCash') {
          glideAgentCursorToElement('card-hospital-cash', title || 'Selecting Hospital Daily Cash Rider', () => {
            setSelectedRiders((r) => ({ ...r, hospitalCash: on }));
          });
        } else if (action.field === 'noRiders') {
          glideAgentCursorToElement('card-no-riders', title || 'Choosing base cover only', () => {
            if (on) {
              setSelectedRiders({ criticalIllness: false, accidentalDeath: false, waiverOfPremium: false, hospitalCash: false });
              setLifeStageEscalator(false);
            }
            setNoRiders(on);
          });
        } else if (action.field === 'isSmoker') {
          glideAgentCursorToElement('field-smoking', title || `Setting Smoker Status: ${on ? 'Yes' : 'No'}`, () => {
            const before = profileRef.current.isSmoker;
            if (before !== on) requestApproval('isSmoker', 'Smoking status', () => setProfile((p) => ({ ...p, isSmoker: before })));
            setProfile((p) => ({ ...p, isSmoker: on }));
          }, on ? 'option-smoker-yes' : 'option-smoker-no');
        }
      }
    };
    if (actions.length) {
      actions.forEach((act, idx) => applyOne(act, idx === 0 ? a.actionTitle : `${a.actionTitle} (${idx + 1}/${actions.length})`));
      return;
    }
    if (a.targetElementId) {
      setSpotlightedElementId(a.targetElementId);
      glideAgentCursorToElement(a.targetElementId, a.actionTitle || 'Pointing to Relevant Feature');
      setTimeout(() => setSpotlightedElementId(null), 6000);
    }
  };

  const upsertAgentMessage = (text: string) => {
    const id = currentAgentMsgIdRef.current;
    if (id === null) return;
    setChatMessages((prev) => {
      const i = prev.findIndex((m) => m.id === id);
      if (i < 0) return [...prev, { id, sender: 'agent', role: modeRef.current, text, time: stampNow() }];
      const next = [...prev];
      next[i] = { ...next[i], text };
      return next;
    });
  };

  // Typed questions go through the same server-side pipeline as spoken turns.
  const processUserSpokenQuestion = (query: string) => {
    const text = query.trim();
    if (!text) return;
    const agent = agentRef.current;
    if (!agent || !agent.isOpen) {
      setChatMessages((prev) => [
        ...prev,
        { sender: 'agent', text: 'Voice agent session is not connected. Click "Accept and start co-browsing" first.', time: stampNow() },
      ]);
      return;
    }
    agent.sendText(text);
  };

  // Events from the Python voice agent (voice-agent-py/bot.py) over the WebRTC data channel.
  const patchLastTurn = (patch: (last: TurnRecord) => Partial<TurnRecord>) =>
    setTurns((prev) => {
      if (!prev.length) return prev;
      const last = prev[prev.length - 1];
      return [...prev.slice(0, -1), { ...last, ...patch(last) }];
    });
  const markLastTurn = (key: keyof TurnMarks) =>
    patchLastTurn((last) => (last.marks?.[key] != null ? {} : { marks: { ...last.marks, [key]: Date.now() } }));

  // Gives up on the voice session with a readable message and returns the page to its idle state, where "Accept and
  // start co-browsing" works again. Used when reconnecting cannot help (busy, slow-down, denied mic) or ran out of tries.
  const giveUpVoiceReconnect = (message: string) => {
    setMicPermissionError(message);
    setChatMessages((prev) => [...prev, { sender: 'agent', text: message, time: stampNow(), spoken: false }]);
    disconnectCoBrowsingSession(); // also clears the pending timer and the attempt counter
  };

  // The voice session ended without the customer asking (the bot left the room, or the transport dropped). Retries on
  // the schedule in voice-reconnect.ts (1 s, 2 s, 4 s) and then gives up, rather than reconnecting forever. A busy (503)
  // or slow-down (429) answer is shown as that and is not retried. `failure` is the message of a failed restart
  // attempt, or null for the session that just ended; `notice` is what the customer is told while waiting.
  const scheduleVoiceReconnect = (failure: string | null, notice: string) => {
    if (!isCoBrowsingConnectedRef.current) return; // the customer ended it themselves: never reconnect
    if (reconnectTimerRef.current) return; // one attempt is already waiting
    const decision = decideReconnect(reconnectAttemptRef.current, failure);
    if (decision.action === 'stop') {
      giveUpVoiceReconnect(decision.message);
      return;
    }
    reconnectAttemptRef.current = decision.attempt + 1;
    setMicPermissionError(`${notice} Reconnecting (attempt ${decision.attempt + 1} of ${RECONNECT_BACKOFF_MS.length})…`);
    reconnectTimerRef.current = setTimeout(async () => {
      reconnectTimerRef.current = null;
      if (!isCoBrowsingConnectedRef.current || isListeningRef.current) return;
      const error = await startVoiceListening();
      if (error) scheduleVoiceReconnect(error, notice);
    }, decision.delayMs);
  };

  const handleAgentEvent = (ev: AgentEvent) => {
    if (ev.type === 'user_transcript' || ev.type === 'user_turn' || ev.type === 'interrupt') lastActivityRef.current = Date.now();
    switch (ev.type) {
      case 'hello':
        setVoiceTelemetry((t) => ({
          ...t,
          asrModel: ev.sttModel,
          sparkModel: ev.llmModel,
          reasoningEffort: ev.reasoningEffort,
          ttsVoice: ev.ttsVoice ?? t.ttsVoice,
          lastError: null,
        }));
        break;
      case 'agent_audio_meta':
        if (ev.index <= 0) setVoiceTelemetry((t) => ({ ...t, ttsMs: ev.ttsMs, ttsVoice: ev.voice ?? t.ttsVoice }));
        break;
      case 'agent_local_done':
        break;
      case 'ready':
        setVoiceTelemetry((t) => ({ ...t, asrModel: ev.sttModel, lastError: null }));
        agentRef.current?.sendScreenState(latestRef.current.screenState());
        welcomeRef.current.ready = true;
        voiceReadyAtRef.current = Date.now();
        maybeSpeakAgentWelcome();
        break;
      case 'state':
        setAgentState(ev.state);
        setVoiceThinking(ev.state === 'thinking');
        if (ev.state === 'thinking') speechEndRef.current = Date.now();
        if (ev.state === 'speaking') markLastTurn('firstAudio');
        break;
      case 'level':
        updateMicMeter(ev.rms, ev.gated);
        break;
      case 'user_transcript':
        if (!ev.final && ev.text) setVoiceTranscriptLive(ev.text);
        break;
      case 'user_turn':
        if (ev.kbChunks?.some((c) => c.doc)) {
          const docWord = industry === 'lending' ? 'loan agreement' : 'policy';
          const src = ev.kbChunks.filter((c) => c.doc).map((c) => `${c.label.replace(/^Your (policy|loan agreement) › /, '')}: "${(c.excerpt || '').replace(/\s+/g, ' ').slice(0, 110)}…"`).join('  •  ');
          setChatMessages((prev) => [...prev, { sender: 'agent', role: 'guardian', text: `Looking in your ${docWord}: ${src}`, time: stampNow() }]);
        }
        setVoiceTranscriptLive('');
        setVoiceTelemetry((t) => ({ ...t, asrTurnMs: ev.asrTurnMs }));
        setTurns((prev) => [
          ...prev.slice(-19),
          { turnId: ev.turnId, userText: ev.text, source: ev.source, kbChunks: ev.kbChunks, marks: { speechEnd: speechEndRef.current ?? Date.now() } },
        ]);
        setChatMessages((prev) => [
          ...prev,
          { sender: 'user', seq: ev.seq, text: userBubbleText(ev.source, ev.text), time: stampNow() },
        ]);
        break;
      case 'user_turn_script':
        // The Devanagari form of a romanised voice turn, a moment after the line appeared (see VertexTurnTracker).
        setChatMessages((prev) => prev.map((m) => (m.seq === ev.seq && m.sender === 'user' ? { ...m, text: userBubbleText('voice', ev.text) } : m)));
        break;
      case 'agent_start':
        currentAgentMsgIdRef.current = Date.now() + Math.random();
        agentTextRef.current = '';
        break;
      case 'agent_ack':
        agentTextRef.current = `${ev.text} `;
        upsertAgentMessage(`${devRef.current ? `[${agentShort()} • ${roleLabel('agent')}]` : agentShort()}: ${agentTextRef.current}`);
        patchLastTurn((last) => ({ ackMs: ev.ms ?? null, marks: { ...last.marks, ack: Date.now() } }));
        break;
      case 'agent_text':
        if (!agentTextRef.current) markLastTurn('firstToken');
        agentTextRef.current += ev.delta;
        upsertAgentMessage(`${devRef.current ? `[${agentShort()} • ${roleLabel('agent')}]` : agentShort()}: ${agentTextRef.current}`);
        break;
      case 'action': {
        latestRef.current.applyAction(ev);
        const raw = ev.fieldActions?.length ? ev.fieldActions : ev.fieldAction ? [ev.fieldAction] : [];
        if (raw.length) {
          const prefix = ev.actionTitle?.startsWith('Amended') ? 'amended → ' : ev.actionTitle?.startsWith('Reverted') ? 'reverted → ' : '';
          const list = raw.map((a) => prefix + describeFieldAction(a));
          setTurns((prev) => {
            if (!prev.length) return prev;
            const last = prev[prev.length - 1];
            return [...prev.slice(0, -1), { ...last, actions: [...(last.actions ?? []), ...list] }];
          });
        }
        break;
      }
      case 'agent_prefetch':
        setPrefetchInfo({ questions: ev.questions, ms: ev.ms, step: ev.step });
        break;
      case 'action_verification': {
        setVerifications((prev) => {
          const entry = { id: ev.id, status: ev.status, actionTitle: ev.actionTitle, reason: ev.reason, clause: ev.clause ?? null, ms: ev.ms, model: ev.model };
          const i = prev.findIndex((v) => v.id === ev.id);
          return (i < 0 ? [...prev, entry] : prev.map((v, k) => (k === i ? entry : v))).slice(-6);
        });
        if (ev.status !== 'pending') recordModel(ev.model, 'verifier', ev.ms ?? 0, ev.usage);
        if (ev.status === 'error') {
          // The change stands (nothing is rolled back without a reason) but it was not double-checked.
          setChatMessages((prev) => [...prev, { sender: 'agent', text: `Could not double-check "${ev.actionTitle}" with ${roleLabel('judge')} (${ev.reason || 'request failed'}). The change was not verified, so please check it yourself.`, time: stampNow() }]);
        }
        if (ev.status !== 'pending') {
          patchLastTurn((last) => ({
            wonder: { status: ev.status, actionTitle: ev.actionTitle, reason: ev.reason, ms: ev.ms },
            marks: { ...last.marks, verified: Date.now() },
          }));
          // An "ask" keeps the action and only wants one more detail, so it counts as an approval.
          const bucket = (ev.status === 'ask' ? 'approve' : ev.status) as keyof SessionStats;
          setSessionStats((s) => ({ ...s, [bucket]: s[bucket] + 1 }));
        }
        if (ev.status !== 'pending') {
          if (devRef.current) {
            const verb =
              ev.status === 'approve' ? `${roleLabel('judge')} approved` : ev.status === 'amend' ? `${roleLabel('judge')} amended` : ev.status === 'reject' ? `${roleLabel('judge')} rejected` : ev.status === 'ask' ? `${roleLabel('judge')} asks for more` : `${roleLabel('judge')} could not verify`;
            setChatMessages((prev) => [
              ...prev,
              { sender: 'agent', text: `${verb} "${ev.actionTitle}"${ev.reason ? `: ${ev.reason}` : ''}${ev.ms ? `(${ev.ms} ms)` : ''}`, time: stampNow() },
            ]);
          } else if (ev.status === 'ask') {
            setChatMessages((prev) => [...prev, { sender: 'agent', text: `One more detail needed for "${ev.actionTitle}": ${ev.reason || 'please add the missing information'}`, time: stampNow() }]);
          } else if (ev.status === 'reject' || ev.status === 'amend') {
            // Customers only need to know when a change was flagged, not the verifier's internals.
            setChatMessages((prev) => [...prev, { sender: 'agent', text: `Compliance check on "${ev.actionTitle}": ${ev.reason || 'needs a correction'}`, time: stampNow() }]);
          }
        }
        break;
      }
      case 'agent_role':
        setAgentRole(ev.role);
        setAgentName(ev.name || (ev.role === 'guardian' ? 'Integrity Guardian' : 'OmniCB co-browsing agent'));
        break;
      case 'policy_doc_ready':
        setPolicyDoc((p) => (p ? { ...p, status: ev.ok ? 'sent' : 'error', error: ev.ok ? undefined : ev.error } : p));
        if (ev.ok)
          setChatMessages((prev) => [...prev, { sender: 'agent', text: `Your ${industry === 'lending' ? 'loan agreement' : 'policy'} "${ev.name}" is loaded (${ev.pages} pages). Ask me about it and I will tell you which page the answer is on.`, time: stampNow() }]);
        break;
      case 'usage':
        recordModel(ev.model || voiceTelemetryRef.current.sparkModel || roleLabel('agent'), 'agent', undefined, ev);
        break;
      case 'agent_done':
        recordModel(ev.telemetry?.llmModel || voiceTelemetryRef.current.sparkModel || roleLabel('agent'), 'agent', ev.telemetry?.totalMs ?? 0);
        if (ev.text)
          upsertAgentMessage(
            devRef.current
              ? `[${agentShort()} • ${modelLabel(ev.telemetry?.llmModel) || roleLabel('agent')}${ev.telemetry?.servedFrom?.startsWith('prediction') ? ' • pre-answered' : ''}]: ${ev.text}`
              : `${agentShort()}: ${ev.text}`
          );
        setVoiceTelemetry((t) => ({
          ...t,
          sparkModel: ev.telemetry?.llmModel ?? t.sparkModel,
          sparkTtftMs: ev.telemetry?.ttftMs ?? null,
          sparkTotalMs: ev.telemetry?.totalMs ?? null,
          reasoningEffort: ev.telemetry?.reasoningEffort ?? t.reasoningEffort,
          lastError: ev.telemetry?.error ?? null,
        }));
        setTurns((prev) => {
          if (!prev.length) return prev;
          const last = prev[prev.length - 1];
          return [...prev.slice(0, -1), { ...last, agentText: ev.text || last.agentText, agentModel: ev.telemetry?.llmModel ?? last.agentModel, ttftMs: ev.telemetry?.ttftMs ?? null, totalMs: ev.telemetry?.totalMs ?? null }];
        });
        break;
      case 'memory':
        setMemoryFacts(ev.facts || []);
        if (ev.facts?.length)
          setChatMessages((prev) => [
            ...prev,
            { sender: 'agent', text: devRef.current ? `[Memory] ${ev.facts.length} facts from earlier sessions loaded: ${ev.facts.slice(-3).join(' ')}` : `Welcome back. I remember where we left off${ev.summary ? `: ${ev.summary}` : '.'}`, time: stampNow(), spoken: false },
          ]);
        break;
      case 'memory_updated':
        if (ev.facts?.length) setMemoryFacts((prev) => Array.from(new Set([...prev, ...ev.facts])).slice(-25));
        if (ev.facts?.length) patchLastTurn((last) => ({ memoryAdded: [...(last.memoryAdded ?? []), ...ev.facts] }));
        if (devRef.current && ev.added > 0)
          setChatMessages((prev) => [...prev, { sender: 'agent', text: `[Memory • ${roleLabel('agent')}] saved ${ev.added} new fact${ev.added === 1 ? '' : 's'}: ${ev.facts.join(' ')}`, time: stampNow() }]);
        break;
      case 'case_created':
        setCases((prev) => [...prev, ev.case].slice(-5));
        setChatMessages((prev) => [
          ...prev,
          {
            sender: 'agent',
            text: `I can't advise on that myself, so I've passed it to an underwriter as case ${ev.case.caseId}. They will review it with you.`,
            time: stampNow(),
          },
        ]);
        break;
      case 'interrupt':
        setSessionStats((s) => ({ ...s, interrupts: s.interrupts + 1 }));
        if (agentTextRef.current) upsertAgentMessage(`${devRef.current ? `[${agentShort()} • ${roleLabel('agent')}]` : agentShort()}: ${agentTextRef.current} (interrupted)`);
        break;
      case 'error':
        setVoiceTelemetry((t) => ({ ...t, lastError: ev.message }));
        setChatMessages((prev) => [
          ...prev,
          { sender: 'agent', text: agentErrorLabel(ev.message), time: stampNow() },
        ]);
        break;
      case 'closed':
        setIsListeningVoice(false);
        isListeningRef.current = false;
        agentRef.current?.stop();
        agentRef.current = null;
        setSpeakingState(false);
        setVoiceThinking(false);
        if (isCoBrowsingConnectedRef.current) {
          // A session that ran for a while before dropping starts a fresh allowance; one that drops right after
          // it came up (a flapping bot) keeps spending the same three attempts instead of looping forever.
          const ranStably = voiceReadyAtRef.current > 0 && Date.now() - voiceReadyAtRef.current > 30_000;
          voiceReadyAtRef.current = 0;
          if (ranStably) reconnectAttemptRef.current = 0;
          scheduleVoiceReconnect(null, ev.reason === 'bot-left' ? 'The voice assistant left the call.' : `Voice agent disconnected (${ev.code}).`);
        }
        break;
    }
  };

  // 5 High-Impact Value Differentiators: Explanations & Policy Evidence Data
  const POLICY_EVIDENCE_CLAUSES: Record<string, {
    title: string;
    clauseId: string;
    document: string;
    page: number;
    effectiveDate: string;
    highlightedText: string;
    summary: string;
  }> = {
    'clause-42': {
      title: 'Clause 4.2: Critical Illness 100% Lump Sum Living Benefit',
      clauseId: 'Clause 4.2 (Living Benefits)',
      document: 'NexaSure Flexi Shield Policy Document (demo product)',
      page: 7,
      effectiveDate: 'April 2024 (IRDAI Master Circular)',
      highlightedText: 'Upon first diagnosis of any of the 36 defined Critical Illnesses (including Acute Myocardial Infarction, Stroke Resulting in Permanent Symptoms, Open Chest CABG, and Cancer of Specified Severity), 100% of the Critical Illness Sum Assured (₹25,00,000) shall be paid immediately as a tax-free lump sum, irrespective of actual hospital medical expenses incurred.',
      summary: 'Pays ₹25 Lakhs directly to your bank account upon diagnosis of 36 critical conditions. Unlike regular health insurance, this is an unrestricted cash payout.',
    },
    'clause-111': {
      title: 'Clause 11.1: Section 45 Non-Contestability Protection',
      clauseId: 'Clause 11.1 (Statutory Protection)',
      document: 'Insurance Act 1938, Section 45 & Policy Incontestability Schedule',
      page: 19,
      effectiveDate: 'Statutory Law of India',
      highlightedText: 'No policy of life insurance shall be called in question on any ground whatsoever, including misstatement or fraudulent suppression of a fact, after the expiry of three continuous years from the date of issuance of the policy or the date of revival. Full disclosure at inception guarantees irreversible settlement after 36 months.',
      summary: 'After 3 continuous years, the insurance company cannot legally reject or dispute any death claim. Full disclosure today guarantees lifetime claim peace of mind.',
    },
    'clause-73': {
      title: 'Clause 7.3: Tax Treatment of Premium (illustrative)',
      clauseId: 'Clause 7.3 (Tax Certificates)',
      document: 'Income-tax Act 2025 & NexaSure Annual Tax Schedule Guide',
      page: 12,
      effectiveDate: 'Financial Year 2024-2025',
      highlightedText: 'Under the old tax regime, life insurance premiums can qualify for a deduction under sections 123 and 126 of the Income-tax Act 2025, subject to the limits and conditions there, including the ₹1,50,000 overall cap. The new regime does not allow it. Death benefits are generally tax free under section 10(10D) subject to its conditions. This is general information, not tax advice.',
      summary: 'Premiums may reduce tax under the old regime (up to the ₹1.5 lakh cap); the new regime gives no such deduction. Illustrative only, not tax advice.',
    },
    'clause-81': {
      title: 'Clause 8.1: Statutory 30-Day Electronic Free-Look Guarantee',
      clauseId: 'Clause 8.1 (Free-Look Period)',
      document: 'IRDAI Policyholders Interests Protection Regulations',
      page: 4,
      effectiveDate: 'Active Standard',
      highlightedText: 'The Policyholder has a period of thirty (30) days from the date of electronic receipt of the policy schedule to review the terms and conditions. If the Policyholder disagrees with any terms, they may return the policy with a written statement, upon which the premium paid shall be refunded after deducting a proportionate risk premium, the medical examination cost and the stamp duty.',
      summary: 'You have 30 days to review the policy after issuance. If not satisfied, you get a refund net of the proportionate risk premium, medical examination cost and stamp duty.',
    },
  };

  // Lending counterpart to POLICY_EVIDENCE_CLAUSES, same keys so selectedEvidenceClause's default
  // ('clause-42') always resolves regardless of industry. RBI-grounded in place of IRDAI: the foreclosure
  // rule here matches the one already stated in the voice-agent verifier's LOAN RULES (see vertex.py).
  const LOAN_EVIDENCE_CLAUSES: Record<string, {
    title: string;
    clauseId: string;
    document: string;
    page: number;
    effectiveDate: string;
    highlightedText: string;
    summary: string;
  }> = {
    'clause-42': {
      title: 'Clause 4.2: Loan EMI Protection — Permanent Disability EMI Waiver',
      clauseId: 'Clause 4.2 (EMI Protection Add-on)',
      document: 'Lendara Personal Loan Agreement (demo product)',
      page: 7,
      effectiveDate: 'Lender policy (demo terms)',
      highlightedText: 'Upon the borrower suffering permanent disability, 100% of the remaining Equated Monthly Instalments (EMIs) for the balance loan tenure shall be waived under the Loan EMI Protection add-on (₹42 a month), and the loan shall be marked fully discharged without further recovery action.',
      summary: 'If you suffer permanent disability, your remaining EMIs are waived in full and the loan is marked discharged — no further repayment is owed.',
    },
    'clause-111': {
      title: 'Clause 11.1: RBI Fair Practices — No Prepayment Charge on Floating-Rate Loans',
      clauseId: 'Clause 11.1 (Statutory Protection)',
      document: 'RBI Fair Practices Code for Lenders & Foreclosure Charges Circular',
      page: 19,
      effectiveDate: 'Statutory Law of India (RBI, 2023-24)',
      highlightedText: 'No bank or NBFC shall levy any pre-payment charge or foreclosure charge on any floating-rate term loan sanctioned to an individual borrower for purposes other than business. A fixed-rate loan may carry a reduced foreclosure charge only within the first year of disbursal, waived from the second year onward.',
      summary: 'On a floating-rate personal loan, RBI bars any foreclosure or prepayment charge outright. On this fixed-rate loan, a reduced charge applies only in year one, waived from year two.',
    },
    'clause-73': {
      title: 'Clause 7.3: Tax Treatment of Personal Loan Interest (illustrative)',
      clauseId: 'Clause 7.3 (Tax Certificates)',
      document: 'Income-tax Act 2025 (illustrative guidance)',
      page: 12,
      effectiveDate: 'Financial Year 2024-2025',
      highlightedText: 'Interest paid on a personal loan used for personal purposes is not deductible under the Income-tax Act 2025. A deduction may apply only where the loan proceeds are demonstrably used for a specified deductible purpose such as house construction or repair (section 24) or as a business expense; the lender does not verify end-use for this product. This is general information, not tax advice.',
      summary: "Unlike a home loan, this personal loan's EMI interest is not tax-deductible unless you can show the money was used for a specific deductible purpose. Illustrative only, not tax advice.",
    },
    'clause-81': {
      title: 'Clause 8.1: RBI Digital Lending Cooling-Off / Look-Up Period',
      clauseId: 'Clause 8.1 (Cooling-Off Period)',
      document: 'RBI Digital Lending Guidelines 2023',
      page: 4,
      effectiveDate: 'Active Standard',
      highlightedText: 'The borrower shall be given a cooling-off / look-up period of at least three (3) days (one day for loans of tenure less than seven days) from loan disbursal, during which the borrower may exit the loan by paying the principal amount and the proportionate annualised percentage rate (APR), without any penalty.',
      summary: 'You can exit this loan within 3 days of disbursal by repaying just the principal and a proportionate interest amount — no penalty.',
    },
  };

  const TERMS_AND_CONDITIONS_CLAUSES = [
    {
      id: 'tc-section-45',
      clauseNumber: 'Clause 1',
      title: 'Section 45 Statutory Claim Guarantee (3-Year Incontestability Rule)',
      category: 'Statutory Protection',
      irdaiRef: 'Insurance Act 1938, Section 45',
      summary: 'After 3 years, a life policy cannot be questioned on any ground. Within 3 years the insurer can question it only for fraud or a hidden fact that matters, and must give written grounds.',
      fullText: 'No life insurance policy can be called in question on any ground after three years from the latest of the issue date, the date risk began, the revival date or the rider date. Within those three years it can be questioned only for fraud, or for a wrong or hidden fact that matters to life expectancy, and the insurer must give the grounds in writing. If a claim is rejected for a misstatement, the premiums collected are returned within ninety days.',
    },
    {
      id: 'tc-grace-period',
      clauseNumber: 'Clause 2',
      title: '30-Day Statutory Grace Period for Premium Payment',
      category: 'Payment Safeguards',
      irdaiRef: 'IRDAI Master Circular on Life Insurance Products 2024, para 8',
      summary: 'You receive 30 calendar days of grace period for premium payments (15 days for monthly mode). Cover continues without a break and there is no late fee during this period.',
      fullText: 'A grace period of thirty (30) days from the premium due date is allowed for payment of quarterly, half-yearly, and annual premiums; fifteen (15) days for monthly mode. Single premium policies have no grace period. The policy stays in force during the grace period.',
    },
    {
      id: 'tc-free-look',
      clauseNumber: 'Clause 3',
      title: '30-Day Free-Look Cancellation',
      category: 'Consumer Rights',
      irdaiRef: 'IRDAI Master Circular on Life Insurance Products 2024, para 5',
      summary: 'You have 30 days from electronic policy receipt to review all terms. If unsatisfied, cancel and get the premium back minus a proportionate risk premium, medical examination cost and stamp duty.',
      fullText: 'The Policyholder is entitled to a 30-day Free-Look Period from the date of electronic receipt of the policy document. If the Policyholder does not agree with any terms, they may return the policy for cancellation and receive the premium paid minus a proportionate risk premium for the time covered, the medical examination cost and the stamp duty. It is not always a full refund.',
    },
    {
      id: 'tc-suicide-clause',
      clauseNumber: 'Clause 4',
      title: 'Suicide Exclusion and Minimum Refund',
      category: 'Exclusions',
      irdaiRef: 'IRDAI Master Circular on Life Insurance Products 2024, para 21',
      summary: 'In the event of suicide within 12 months of inception, the nominee gets at least 80% of the premiums paid or the surrender value, whichever is higher. Death after 12 months is not excluded for this reason.',
      fullText: 'If the Life Assured commits suicide within twelve (12) months from the Date of Inception or Date of Revival, the nominee receives at least eighty percent of the premiums paid or the surrender value, whichever is higher, provided the policy is in force. Death after twelve months is not excluded for this reason.',
    },
    {
      id: 'tc-ped-disclosure',
      clauseNumber: 'Clause 5',
      title: 'Pre-Existing Disease (PED) & Medical Acceptance',
      category: 'Underwriting',
      irdaiRef: 'IRDAI Protection of Policyholders Interests 2024 & Section 45',
      summary: 'Disclose all medical history honestly. Once the insurer accepts your declarations, a fact you disclosed cannot later be used against you.',
      fullText: 'All pre-existing medical conditions, surgical histories, or chronic illnesses disclosed in the proposal form and accepted by the underwriter cannot later be used against you. Answer every question truthfully, because the proposal is the basis of the policy.',
    },
    {
      id: 'tc-waiting-period',
      clauseNumber: 'Clause 6',
      title: 'Critical Illness Waiting Period & 14-Day Survival Period',
      category: 'Living Benefits',
      irdaiRef: 'Clause 4.2 Living Benefit Rider Schedule',
      summary: 'A 90-day waiting period from policy inception applies for Critical Illness. A 14-day survival period after diagnosis applies before the lump sum is paid. These are NexaSure demo terms, not an IRDAI rule.',
      fullText: 'The Critical Illness Living Benefit Rider is subject to an initial waiting period of ninety (90) days from the inception date. Upon confirmed medical diagnosis of any of the 36 defined illnesses and survival for fourteen (14) days, 100% of the rider sum assured is paid as a cash lump sum.',
    },
    {
      id: 'tc-csr-sla',
      clauseNumber: 'Clause 7',
      title: 'Digital Claims & 2-Hour Response Target (demo figures)',
      category: 'Claims Concierge',
      irdaiRef: 'NexaSure Service Standards (demo targets, not audited results)',
      summary: 'NexaSure registers claims digitally with a 2-hour response target and no physical paperwork required from your family. These are demo targets, not audited results.',
      fullText: 'NexaSure is committed to fair, prompt claim settlements. Claims can be registered 24x7 digitally via the customer portal or dedicated bereavement concierge with a 2-hour response target. The figures in this demo are targets, not audited results.',
    },
    {
      id: 'tc-revival-policy',
      clauseNumber: 'Clause 8',
      title: 'Policy Revival',
      category: 'Policy Continuity',
      irdaiRef: 'IRDAI Protection of Policyholders Interests 2024, lapse and revival',
      summary: 'If your policy ever lapses due to missed payments, you can revive it within five years from the first unpaid premium, as IRDAI\'s Regulations 2024 define the revival period for non-linked policies, by paying unpaid premiums with interest. A health declaration may be needed. Riders lapse and revive with the base policy (a NexaSure demo term; IRDAI sets no rule for riders of a term plan).',
      fullText: 'A lapsed policy may be revived within five years from the first unpaid premium, as IRDAI\'s Regulations 2024 define the revival period for non-linked policies, on paying the unpaid premiums with interest or a late fee, and possibly a health declaration or medical examination. As a NexaSure demo term (IRDAI sets no rule for riders of a term plan), riders lapse when the base policy lapses and are restored with it if the policy is revived within five years of the first unpaid premium, subject to the same health declaration or medical examination. This demo product has no surrender value and no paid-up value.',
    },
    {
      // Added 26 Nov 2026: the agent already cites "Section 39" and the "MWPA trust" on nomination questions
      // (see prompt.py's NOMINEES/CLAUSES rules), but had no clause here to open and highlight for it, unlike
      // every other statutory claim it makes -- a customer noticed and asked for this to be fixed.
      id: 'tc-nomination-mwpa',
      clauseNumber: 'Clause 9',
      title: 'Nomination, Minor Appointee & MWPA Trust Allocation',
      category: 'Nomination & Trust',
      irdaiRef: 'Insurance Act 1938 Section 39; Married Women\'s Property Act 1874, Section 6',
      summary: 'You may name anyone as nominee. A nominee under 18 needs an adult appointee. Taking the policy under the MWPA trust (wife and/or children only) keeps the money out of reach of your creditors and the beneficiaries cannot be changed afterwards.',
      fullText: 'Under Section 39 of the Insurance Act 1938, the policyholder may name any person as nominee to receive the policy money; if the nominee is a minor, an adult Appointee (guardian) must also be named. Taken under Section 6 of the Married Women\'s Property Act 1874, the policy becomes a trust exclusively for the wife and/or children named: the proceeds are generally protected from the policyholder\'s own creditors and cannot be reached by a court decree against them, and once elected, the beneficiaries of an MWPA policy cannot be changed. This is not protection from every possible claim.',
    },
  ];

  // Lending counterpart to TERMS_AND_CONDITIONS_CLAUSES, RBI-grounded in place of IRDAI. Same 8-clause
  // numbering scheme so clauseNumber-based lookups (e.g. `Clause ${n}`) work unchanged for either industry.
  const LOAN_TERMS_AND_CONDITIONS_CLAUSES = [
    {
      id: 'tc-no-prepayment-penalty',
      clauseNumber: 'Clause 1',
      title: 'RBI Fair Practices — No Prepayment Charge on Floating-Rate Loans',
      category: 'Statutory Protection',
      irdaiRef: 'RBI Fair Practices Code for Lenders & Foreclosure Charges Circular, 2023-24',
      summary: 'No foreclosure or prepayment charge applies on a floating-rate personal loan. On this fixed-rate loan, a reduced charge applies only in year one, waived from year two.',
      fullText: 'No bank or NBFC shall levy any pre-payment charge or foreclosure charge on any floating-rate term loan sanctioned to an individual borrower for purposes other than business. A fixed-rate loan may carry a reduced foreclosure charge only within the first year of disbursal, waived from the second year onward.',
    },
    {
      id: 'tc-penal-charges',
      clauseNumber: 'Clause 2',
      title: 'RBI Fair Lending — Reasonable, Non-Compounding Penal Charges',
      category: 'Payment Safeguards',
      irdaiRef: 'RBI Circular on Fair Lending Practice — Penal Charges in Loan Accounts, 2023',
      summary: 'A missed EMI may attract a penal charge, but it must be a reasonable, clearly disclosed flat amount — never compounded as additional interest, and never disguised as a higher interest rate.',
      fullText: 'Penal charges for a missed or delayed EMI shall be levied on the overdue amount as a reasonable, clearly disclosed flat charge, and shall not be capitalised (added to principal for future interest computation) or compounded. No additional interest component shall be introduced under the guise of a penal charge.',
    },
    {
      id: 'tc-cooling-off',
      clauseNumber: 'Clause 3',
      title: 'RBI Digital Lending — Cooling-Off / Look-Up Period',
      category: 'Consumer Rights',
      irdaiRef: 'RBI Digital Lending Guidelines, 2023',
      summary: 'You can exit this loan within 3 days of disbursal (1 day for a loan under 7 days\' tenure) by repaying the principal and a proportionate interest amount only, with no penalty.',
      fullText: 'The borrower shall be given a cooling-off / look-up period of at least three (3) days (one day for loans of tenure less than seven days) from loan disbursal, during which the borrower may exit the loan by paying the principal amount and the proportionate annualised percentage rate (APR), without any penalty.',
    },
    {
      id: 'tc-key-facts-statement',
      clauseNumber: 'Clause 4',
      title: 'Key Facts Statement (KFS) — Standardised Cost Disclosure',
      category: 'Disclosure',
      irdaiRef: 'RBI Circular on Key Facts Statement for Loans & Advances, 2024',
      summary: 'Before you sign, the lender must give you a single-page Key Facts Statement showing the all-in interest rate (APR), every fee, and the full repayment schedule in one standard format.',
      fullText: 'Regulated entities shall provide the borrower a Key Facts Statement, in the format prescribed, disclosing the Annual Percentage Rate (all-in cost of the loan including interest and all fees), a repayment schedule, and any contingent charges, before the loan agreement is executed.',
    },
    {
      id: 'tc-application-integrity',
      clauseNumber: 'Clause 5',
      title: 'Accurate Disclosure & Application Integrity',
      category: 'Underwriting',
      irdaiRef: "RBI Fair Practices Code for Lenders — borrower disclosures",
      summary: 'Disclose your income, existing loans and obligations accurately. The lender verifies what it can, but a knowingly false declaration can be treated as a basis to recall the loan.',
      fullText: 'All financial and employment information disclosed in the loan application is relied upon by the lender to assess repayment capacity and is subject to verification. A wrong or hidden material fact, if knowingly furnished, may be treated as a misrepresentation entitling the lender to recall the loan, independent of normal collection and recovery procedures.',
    },
    {
      id: 'tc-emi-protection',
      clauseNumber: 'Clause 6',
      title: 'Loan EMI Protection — Permanent Disability EMI Waiver',
      category: 'Add-On Protection',
      irdaiRef: 'Clause 4.2 Loan EMI Protection Add-on Schedule',
      summary: 'If you opted for Loan EMI Protection (₹42/month) and suffer permanent disability, your remaining EMIs are waived in full. This is a Lendara demo term, not an RBI rule.',
      fullText: 'The Loan EMI Protection add-on, where opted, waives 100% of the remaining EMIs for the balance loan tenure upon the borrower suffering permanent disability, and the loan is marked fully discharged. As a Lendara demo term, RBI sets no rule mandating or governing this specific add-on.',
    },
    {
      id: 'tc-grievance-redressal',
      clauseNumber: 'Clause 7',
      title: 'Grievance Redressal & RBI Ombudsman (demo figures)',
      category: 'Grievance Redressal',
      irdaiRef: 'RBI Integrated Ombudsman Scheme, 2021 (demo response target, not audited)',
      summary: 'Unresolved complaints can go to the RBI Ombudsman at no cost to you. Lendara targets a 2-hour first response to any digital complaint; this is a demo target, not an audited result.',
      fullText: "A complaint not resolved by the lender's own grievance redressal mechanism within the stated timeline may be escalated, free of cost, to the Reserve Bank — Integrated Ombudsman Scheme. Lendara's 2-hour first-response target for digital complaints is a demo figure, not an audited service-level result.",
    },
    {
      id: 'tc-default-recovery',
      clauseNumber: 'Clause 8',
      title: 'Default, Recovery Conduct & Credit Bureau Reporting',
      category: 'Loan Continuity',
      irdaiRef: 'RBI Fair Practices Code — recovery agent conduct and credit information reporting',
      summary: 'A missed EMI is reported to credit bureaus and may trigger recovery contact, but only at reasonable hours and without harassment, with written notice before any default is reported.',
      fullText: "Recovery of an overdue amount shall be pursued only through fair means: contact restricted to reasonable hours, no use of intimidation, and written notice to the borrower before a default is reported to a credit information company. Reporting follows RBI's credit information reporting norms and may affect the borrower's credit score.",
    },
  ];
  // Whichever clause set applies to the active industry; every usage below reads this, not the
  // insurance- or lending-specific constants directly.
  const ACTIVE_EVIDENCE_CLAUSES = industry === 'lending' ? LOAN_EVIDENCE_CLAUSES : POLICY_EVIDENCE_CLAUSES;
  const ACTIVE_TERMS_CLAUSES = industry === 'lending' ? LOAN_TERMS_AND_CONDITIONS_CLAUSES : TERMS_AND_CONDITIONS_CLAUSES;

  const WHY_ASK_THIS_EXPLANATIONS: Record<string, { title: string; en: string; hi: string; mr: string; clauseRef: string }> = {
    'field-full-name': {
      title: 'Full Legal Name Verification',
      en: 'Insurers require your name to match government records (PAN/Aadhaar) exactly so your beneficiaries face zero legal delays during death claim settlement under IRDAI norms.',
      hi: 'आईआरडीएआई नियमों के अनुसार, कानूनी नाम पैन या आधार से बिल्कुल मेल खाना चाहिए ताकि भविष्य में क्लेम निपटान में परिवार को कोई परेशानी न हो।',
      mr: 'आयआरडीएआय नियमानुसार तुमचे कायदेशीर नाव पॅन किंवा आधारशी तंतोतंत जुळणे आवश्यक आहे, जेणेकरून भविष्यात क्लेम सेटलमेंटमध्ये वारसदारांना विलंब होणार नाही.',
      clauseRef: 'Section 45 & IRDAI Master Circular on Life Insurance Products 2024',
    },
    'field-dob': {
      title: 'Date of Birth & Mortality Lock',
      en: 'Age determines your actuarial risk and base premium. By completing this proposal today, you lock in this low rate for the next 30 years without annual age-based price hikes.',
      hi: 'उम्र आपके प्रीमियम की दर तय करती है। आज प्रस्ताव भरने से आपकी यह दर अगले 30 वर्षों के लिए फ्रीज (लॉक) हो जाती है।',
      mr: 'वय तुमच्या विम्याच्या दराचा मुख्य निकष आहे. आज पॉलिसी घेतल्याने पुढील ३० वर्षांसाठी हाच कमी दर लॉक केला जातो.',
      clauseRef: 'NexaSure Flexi Shield Schedule, Section 3.1',
    },
    'field-income': {
      title: 'Annual Income & Human Life Value',
      en: 'Insurers decide how much cover your income supports and may ask for income proof. IRDAI sets no fixed multiple; insurers commonly offer about 15 to 25 times annual income when you are young, and less as you get older.',
      hi: 'आपकी आय के आधार पर बीमा कंपनी तय करती है कि कितना कवर मिलेगा और आय का प्रमाण मांग सकती है। आईआरडीएआई ने कोई तय गुणक नहीं रखा है; कम उम्र में बीमा कंपनियां आम तौर पर आय का लगभग 15 से 25 गुना कवर देती हैं।',
      mr: 'तुमच्या उत्पन्नावरून विमा कंपनी किती कव्हर द्यायचे ते ठरवते आणि उत्पन्नाचा पुरावा मागू शकते. आयआरडीएआयने कोणताही ठराविक गुणक ठरवलेला नाही; तरुण वयात विमा कंपन्या साधारणपणे उत्पन्नाच्या सुमारे १५ ते २५ पट कव्हर देतात.',
      clauseRef: 'Insurer underwriting policy (IRDAI sets no income multiple)',
    },
    'field-smoker': {
      title: 'Tobacco Disclosure & Section 45',
      en: 'Non-smokers receive a lifetime 20% discount. Accurate disclosure is vital: under Section 45, full truthfulness guarantees that your claim cannot be contested after 3 years.',
      hi: 'गैर-धूम्रपान करने वालों को 20% की लाइफटाइम छूट मिलती है। सही जानकारी देना जरूरी है ताकि सेक्शन 45 के तहत 3 साल बाद क्लेम कभी खारिज न हो सके।',
      mr: 'तंबाखूचे सेवन न करणाऱ्यांना २०% आजीवन सवलत मिळते. संपूर्ण सत्य माहिती दिल्यास कलम ४५ नुसार ३ वर्षांनंतर क्लेम कधीही फेटाळला जात नाही.',
      clauseRef: 'Section 45, Insurance Act 1938 & Clause 11.1',
    },
    'field-section45': {
      title: 'Statutory Section 45 Legal Declaration',
      en: 'Section 45 of the Insurance Act 1938 is the strongest consumer protection law in India. Once 3 years pass from policy issuance, the insurer can never legally dispute a claim.',
      hi: 'बीमा अधिनियम 1938 की धारा 45 भारत में सबसे मजबूत उपभोक्ता सुरक्षा कानून है। पॉलिसी जारी होने के 3 साल बाद बीमा कंपनी क्लेम पर कोई सवाल नहीं उठा सकती।',
      mr: 'विमा कायदा १९३८ चे कलम ४५ हा भारतातील सर्वात मोठा ग्राहक संरक्षण नियम आहे. पॉलिसी सुरू होऊन ३ वर्षे पूर्ण झाल्यानंतर कंपनी क्लेम नाकारू शकत नाही.',
      clauseRef: 'Insurance Act 1938, Section 45',
    },
  };

  // Lending counterpart to WHY_ASK_THIS_EXPLANATIONS: only the fields shared with lending (full name, DOB,
  // income) need an entry here -- field-smoker and field-section45 are insurance-only and their buttons
  // never render for industry === 'lending' (see the industry !== 'lending' guard around the smoker field).
  const LOAN_WHY_ASK_THIS_EXPLANATIONS: Record<string, { title: string; en: string; hi: string; mr: string; clauseRef: string }> = {
    'field-full-name': {
      title: 'Full Legal Name Verification',
      en: "Lenders must verify your name exactly against your PAN or Aadhaar under RBI's KYC norms, so the loan agreement, credit bureau records and repayment schedule all match the same legal identity with no delays.",
      hi: 'आरबीआई के केवाईसी नियमों के अनुसार, कानूनी नाम पैन या आधार से बिल्कुल मेल खाना चाहिए, ताकि लोन एग्रीमेंट और क्रेडिट ब्यूरो रिकॉर्ड में कोई देरी न हो।',
      mr: 'आरबीआयच्या केवायसी नियमांनुसार तुमचे कायदेशीर नाव पॅन किंवा आधारशी तंतोतंत जुळणे आवश्यक आहे, जेणेकरून कर्ज करार आणि क्रेडिट ब्युरो नोंदींमध्ये विलंब होणार नाही.',
      clauseRef: 'RBI Master Direction on KYC, 2016',
    },
    'field-dob': {
      title: 'Date of Birth & Loan Tenure Cap',
      en: 'Your age decides the maximum loan tenure this lender can offer: the loan must be fully repaid before you turn 60, so an older applicant gets a shorter tenure and a higher EMI for the same amount.',
      hi: 'आपकी उम्र यह तय करती है कि लोन की अवधि अधिकतम कितनी हो सकती है: लोन 60 वर्ष की आयु से पहले पूरा चुकाना होता है, इसलिए अधिक उम्र में अवधि कम और ईएमआई अधिक होती है।',
      mr: 'तुमचे वय कर्जाचा जास्तीत जास्त कालावधी ठरवते: वय ६० वर्षे पूर्ण होण्याआधी कर्ज पूर्णपणे फेडावे लागते, त्यामुळे जास्त वयात कालावधी कमी आणि ईएमआय जास्त असतो.',
      clauseRef: 'Lender tenure policy (RBI sets no fixed age cap for personal loans)',
    },
    'field-income': {
      title: 'Annual Income & Loan Eligibility',
      en: "Your income decides both how much you can borrow and your EMI affordability: this lender follows RBI's guidance on assessing repayment capacity, so your total EMIs, including this loan, stay within a safe share of your income.",
      hi: 'आपकी आय से यह तय होता है कि आपको कितना लोन मिल सकता है और ईएमआई कितनी वहन करने योग्य है। आरबीआई के निर्देशों के अनुसार, कुल ईएमआई आपकी आय के सुरक्षित हिस्से के भीतर रहनी चाहिए।',
      mr: 'तुमच्या उत्पन्नावरून तुम्हाला किती कर्ज मिळू शकते आणि ईएमआय किती परवडणारा आहे हे ठरते. आरबीआयच्या मार्गदर्शनानुसार, एकूण ईएमआय तुमच्या उत्पन्नाच्या सुरक्षित भागातच राहायला हवा.',
      clauseRef: 'RBI guidance on responsible lending (repayment capacity assessment)',
    },
  };

  const handleWhyAskThis = (fieldKey: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    setActiveWhyAskField(fieldKey);
    const expl = (industry === 'lending' ? LOAN_WHY_ASK_THIS_EXPLANATIONS : WHY_ASK_THIS_EXPLANATIONS)[fieldKey];
    if (!expl) return;

    playChime();
    const spoken = expl[selectedLanguage] || expl.en;
    speakText(spoken, selectedLanguage);

    // Tagged spoken: false (26 Nov 2026): speakText() above has the model say `spoken` verbatim (say_note), so
    // this bubble's own copy of that same sentence is not itself spoken -- its reason to exist is the citation
    // (clauseRef), which the spoken reply never includes. Untagged, it rendered identically to a real spoken
    // bubble, which looked like the same explanation said twice with no visible reason why.
    setChatMessages((prev) => [
      ...prev,
      {
        sender: 'agent',
        text: `[Why ${industry === 'lending' ? 'Lendara' : 'NexaSure'} Asks: ${expl.title}]: ${spoken} (Ref: ${expl.clauseRef})`,
        time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        spoken: false,
      },
    ]);
  };

  // Pixelate the SAM regions on a canvas. Runs in the browser: the un-redacted
  // image never leaves the page once SAM has located the PII.
  const pixelateRegions = (img: HTMLImageElement, regions: KycRegion[]): string => {
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0);
    for (const r of regions) {
      const pad = 6;
      const x = Math.max(0, Math.floor(r.box.left - pad));
      const y = Math.max(0, Math.floor(r.box.top - pad));
      const w = Math.min(canvas.width - x, Math.ceil(r.box.right - r.box.left + pad * 2));
      const h = Math.min(canvas.height - y, Math.ceil(r.box.bottom - r.box.top + pad * 2));
      if (w <= 0 || h <= 0) continue;
      const factor = pixelBlock(w, h); // about three blocks across the region at most, so a big number stays unreadable
      const small = document.createElement('canvas');
      small.width = Math.max(1, Math.round(w / factor));
      small.height = Math.max(1, Math.round(h / factor));
      small.getContext('2d')!.drawImage(canvas, x, y, w, h, 0, 0, small.width, small.height);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(small, 0, 0, small.width, small.height, x, y, w, h);
      ctx.imageSmoothingEnabled = true;
    }
    return canvas.toDataURL('image/png');
  };

  // Loads a bundled sample or a file the customer picked and redraws it at a working size (at most
  // 1000 px wide and 1400 px tall) so a phone photo does not become a multi-megabyte upload. All
  // later steps (blur, locate, pixelate, read) use this working copy; the original stays in the page.
  const loadSampleImage = async (url: string): Promise<HTMLImageElement> => {
    const raw = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('could not load the image (use a PNG or JPEG)'));
      i.src = url;
    });
    const scale = Math.min(1, 1000 / raw.naturalWidth, 1400 / raw.naturalHeight);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(raw.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(raw.naturalHeight * scale));
    const ctx = canvas.getContext('2d')!;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(raw, 0, 0, canvas.width, canvas.height);
    return new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('could not prepare the image'));
      i.src = canvas.toDataURL('image/png');
    });
  };

  // Printed IDs are too small for SAM 3.1, so copies are blurred until text is unreadable (the layout
  // survives) and only those copies leave the page. The blur is computed by hand in kyc-blur.ts so
  // it is the same in every browser (Firefox's canvas downscale left a sharp, aliased picture).
  const blurForLocating = blurCopy;

  // Brightness of every pixel, so a located number's box can be grown to cover its whole text line.
  const lumaOf = (img: HTMLImageElement): Uint8ClampedArray => {
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, 0, 0);
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    const out = new Uint8ClampedArray(c.width * c.height);
    for (let i = 0; i < out.length; i++) out[i] = (d[i * 4] * 299 + d[i * 4 + 1] * 587 + d[i * 4 + 2] * 114) / 1000;
    return out;
  };

  // A photo of a card (a phone picture on a desk) is cropped to the card first, because the blur widths were measured for
  // a card that fills the frame. SAM finds the card on blurred copies; if it cannot, the picture is used as it is.
  const cropToCard = async (img: HTMLImageElement): Promise<{ img: HTMLImageElement; url: string } | null> => {
    try {
      const res = await fetch('/api/sam', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ documentType: 'card-bounds', blurredDataUrls: [60, 80, 100].map((width) => blurForLocating(img, width)) }),
      });
      const data = await res.json();
      if (!res.ok || !Array.isArray(data.regions) || !data.regions.length) return null;
      recordModel(data.telemetry?.model, 'card position', data.telemetry?.totalMs ?? 0);
      const box = (data.regions as KycRegion[]).map((r) => r.box).sort((a, b) => (b.right - b.left) * (b.bottom - b.top) - (a.right - a.left) * (a.bottom - a.top))[0];
      const crop = cardCrop(box, img.naturalWidth, img.naturalHeight);
      if (!crop) return null;
      const scale = Math.min(2.5, Math.max(1, 1000 / crop.w)); // a small card is enlarged to the size the blur widths were measured on
      const c = document.createElement('canvas');
      c.width = Math.round(crop.w * scale);
      c.height = Math.round(crop.h * scale);
      const ctx = c.getContext('2d')!;
      ctx.imageSmoothingQuality = 'high';
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, crop.x, crop.y, crop.w, crop.h, 0, 0, c.width, c.height);
      const url = c.toDataURL('image/png');
      return { img: await loadSampleImage(url), url };
    } catch {
      return null;
    }
  };

  const locateTextIds = async (type: 'pan' | 'aadhaar' | 'salary-slip', img: HTMLImageElement): Promise<{ regions: KycRegion[]; ms: number }> => {
    const res = await fetch('/api/locate-ids', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // Three blur levels, so the server can keep only the positions that agree.
      body: JSON.stringify({
        documentType: type,
        // Measured with this blur: the Aadhaar number is partly readable at 63 px and 72 px wide
        // and fully at 80 px, so it is located on 48 to 54 px copies. The PAN number is unreadable
        // up to 100 px and leaks at 130 px, but below 85 px the locator often picks the wrong line,
        // so the PAN card uses 85 to 95 px; the salary slip IDs were unreadable at 105 px.
        blurredDataUrls: (type === 'aadhaar' ? [48, 50, 54] : type === 'pan' ? [85, 90, 95] : [70, 80, 90]).map((width) => blurForLocating(img, width)),
      }),
    });
    const data = await res.json();
    // The locator refuses when its answers disagree: say so plainly and ask for a retake (nothing was read).
    if (!res.ok && typeof data.error === 'string' && /^Could not confirm/.test(data.error)) throw new ShieldRefusal(`${data.error.replace(/; nothing was sent$/, '')}, so nothing was read. ${RETAKE_HINT}`);
    if (!res.ok || !Array.isArray(data.regions)) throw new Error(data.error || `Locate HTTP ${res.status}`);
    const W = img.naturalWidth;
    const H = img.naturalHeight;
    const luma = lumaOf(img);
    const regions: KycRegion[] = data.regions.map((r: { concept: string; box: { left: number; top: number; right: number; bottom: number } }) => ({
      concept: r.concept,
      // The model's box can sit a few pixels high or low: grow it to cover the whole line of digits it touches.
      box: snapBoxToInk(luma, W, H, { left: r.box.left * W, top: r.box.top * H, right: r.box.right * W, bottom: r.box.bottom * H }),
      confidence: null,
      masks: [],
      members: 1,
    }));
    recordModel(data.telemetry?.model, 'ID locator', data.telemetry?.totalMs ?? 0);
    return { regions, ms: data.telemetry?.totalMs ?? 0 };
  };

  const loadPolicyFile = async (file: File) => {
    setPolicyDoc({ name: file.name, pages: [], masked: 0, status: 'reading' });
    try {
      const { pages, masked } = await extractPolicyPages(file);
      setPolicyDoc({ name: file.name, pages, masked, status: 'ready' });
    } catch (e: any) {
      setPolicyDoc({ name: file.name, pages: [], masked: 0, status: 'error', error: e?.message || String(e) });
    }
  };
  const loadSamplePolicy = async () => {
    try {
      const res = await fetch('/samples/sample-policy.pdf');
      await loadPolicyFile(new File([await res.blob()], 'sample-nexasure-policy.pdf', { type: 'application/pdf' }));
    } catch (e: any) {
      setPolicyDoc({ name: 'sample policy', pages: [], masked: 0, status: 'error', error: e?.message || String(e) });
    }
  };
  // Share the text with the agent once a session is live (and again after a reconnect).
  useEffect(() => {
    if (policyDoc?.status !== 'ready' || !isListeningVoice || !agentRef.current) return;
    try {
      agentRef.current.sendPolicyDoc(policyDoc.name, policyDoc.pages);
    } catch (e: any) {
      setPolicyDoc((p) => p && { ...p, status: 'error', error: e?.message || String(e) });
    }
  }, [policyDoc?.status, policyDoc?.name, isListeningVoice]);

  // Run the review automatically once a document is ready, voice or mouse-loaded: the customer naturally
  // treats "load it" and "review it" as one request, not two separate steps (confirmed live 26 Nov 2026: a
  // customer asked by voice to load the sample, then separately had to ask whether Guardian had run at all).
  useEffect(() => {
    if (policyDoc?.status !== 'ready' || guardianReview.status !== 'idle') return;
    void runGuardian();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [policyDoc?.status, policyDoc?.name]);

  // ---- Integrity Guardian ----
  const proposalFacts = (): ProposalFacts => ({
    sumAssured: baseSumAssured,
    monthlyPremium: totalMonthlyPayable,
    termYears: 30,
    riders: [
      ...(selectedRiders.criticalIllness ? [`Critical illness ${ciTier === 'tier1' ? '10' : ciTier === 'tier3' ? '50' : '25'} lakh`] : []),
      ...(selectedRiders.accidentalDeath ? ['Accidental death and disability'] : []),
      ...(selectedRiders.waiverOfPremium ? ['Waiver of premium'] : []),
      ...(selectedRiders.hospitalCash ? ['Hospital daily cash'] : []),
    ],
    nomineeCount: allNominees.length,
    nomineesTotalShare: nomineeTotalShare,
    anyMinorNominee,
    smoker: profile.isSmoker,
  });

  // Loan-facts counterpart to proposalFacts(), reusing the same tier-selection state rather than a
  // separate loan-terms form: baseSumAssured's three tiers become loan-amount tiers (a simple demo
  // mapping, not a claim about real underwriting), and tenure/rate/fee/collateral are fixed demo
  // values, same spirit as the insurance premium already being a mock figure, not actuarial math.
  const loanApplicationFacts = (): LoanApplicationFacts => ({
    loanAmount: { '1cr': 500_000, '1.5cr': 750_000, '2cr': 1_000_000 }[baseSumAssured],
    tenureMonths: 36,
    interestRatePercent: 10.5,
    processingFeePercent: 1.0,
    collateralDeclared: 'none',
  });

  const draftSummary = (): DraftSummary => ({
    draftNumber: draftId || 'NXP-DRAFT',
    date: new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }),
    sumAssuredLabel: baseSumAssured === '1cr' ? '1 crore rupees' : baseSumAssured === '1.5cr' ? '1.5 crore rupees' : '2 crore rupees',
    monthlyPremium: totalMonthlyPayable,
    termYears: 30,
    riders: [
      ...(selectedRiders.criticalIllness
        ? (() => {
            const lakh = ciTier === 'tier1' ? '10' : ciTier === 'tier3' ? '50' : '25';
            return [{ name: `Critical illness ${lakh} lakh`, monthlyCost: riderRates.criticalIllness, pays: `Lump sum of ${lakh} lakh rupees on diagnosis of a covered critical illness` }];
          })()
        : []),
      ...(selectedRiders.accidentalDeath
        ? [
            {
              name: `Accidental death and disability (${atpdOption === 'income' ? 'income benefit' : 'lump sum'})`,
              monthlyCost: riderRates.accidentalDeath,
              pays: atpdOption === 'income' ? '1 lakh rupees a month for 100 months' : '50 lakh rupees lump sum',
            },
          ]
        : []),
      ...(selectedRiders.waiverOfPremium ? [{ name: 'Waiver of premium', monthlyCost: riderRates.waiverOfPremium }] : []),
      ...(selectedRiders.hospitalCash ? [{ name: 'Hospital daily cash', monthlyCost: riderRates.hospitalCash }] : []),
      ...(lifeStageEscalator ? [{ name: 'Life stage escalator', monthlyCost: riderRates.lifeStageEscalator }] : []),
    ],
    nomineeCount: allNominees.length,
    nomineesTotalShare: nomineeTotalShare,
    anyMinorNominee,
    appointeeNamed: Boolean(nomination.appointeeName.trim()),
    smoker: profile.isSmoker,
    policyholder: {
      name: profile.fullName.trim(),
      dob: profile.dob.trim(),
      gender: profile.gender,
      city: profile.city.trim(),
      pincode: profile.pincode.trim(),
      pan: profile.panNumber || undefined,
      aadhaar: profile.aadhaarNumber ? profile.aadhaarNumber.replace(/(\d{4})(?=\d)/g, '$1 ') : undefined,
      mobile: profile.mobileNumber || undefined,
    },
    nominees: allNominees.map((n, i) => ({
      name: n.name,
      relation: n.relation,
      share: Number(n.share) || 0,
      ...(i === 0 ? { dob: nomination.primaryDob.trim() || undefined } : { age: n.age }),
    })),
    appointeeName: nomination.appointeeName.trim() || undefined,
    appointeeRelation: nomination.appointeeName.trim() ? nomination.appointeeRelation : undefined,
    mwpaTrust: nomination.mwpaTrustEnabled,
    declarations: { section45Declared: underwriting.section45Consent, familyHistoryDeclared: underwriting.familyCardiacHistory, hospitalizationDeclared: underwriting.priorHospitalization },
  });

  const loadGuardianDoc = async (which: 'sample' | 'issues' | 'draft') => {
    try {
      let blob: Blob;
      let name: string;
      if (which === 'draft') {
        // Draft-PDF export stays insurance-only: the loan flow has no draft-summary document
        // to build, so this branch is unreachable for lending as long as the document picker
        // only offers 'sample'/'issues' there.
        blob = await buildDraftSummaryPdf(draftSummary());
        name = `proposed-policy-draft-${draftId}.pdf`;
      } else {
        const file = industry === 'lending'
          ? (which === 'issues' ? 'sample-loan-agreement-with-issues.pdf' : 'sample-loan-agreement.pdf')
          : (which === 'issues' ? 'sample-policy-with-issues.pdf' : 'sample-policy.pdf');
        blob = await (await fetch(`/samples/${file}`)).blob();
        name = file;
      }
      resetGuardian();
      await loadPolicyFile(new File([blob], name, { type: 'application/pdf' }));
    } catch (e: any) {
      setPolicyDoc({ name: 'document', pages: [], masked: 0, status: 'error', error: e?.message || String(e) });
    }
  };

  const sendAadhaarOtp = () => {
    if (!/^\d{12}$/.test(profile.aadhaarNumber) || !aadhaarOtp.consent) return;
    const code = String(Math.floor(100000 + Math.random() * 900000));
    setAadhaarOtp((p) => ({ ...p, stage: 'sent', sentCode: code, typed: '' }));
    setChatMessages((prev) => [
      ...prev,
      {
        sender: 'agent',
        text: `Demo OTP sent to the mobile number linked to this Aadhaar (no real SMS is sent): ${code}. This simulates UIDAI e-KYC; your Aadhaar number itself is never shown to ${roleLabel('agent')}.`,
        time: stampNow(),
      },
    ]);
  };

  const verifyAadhaarOtp = () => {
    if (aadhaarOtp.typed.length !== 6) return;
    if (aadhaarOtp.typed !== aadhaarOtp.sentCode) {
      setChatMessages((prev) => [...prev, { sender: 'agent', text: 'That OTP does not match. Please re-enter the 6-digit code shown above.', time: stampNow() }]);
      return;
    }
    setAadhaarOtp((p) => ({ ...p, stage: 'verified' }));
    setIdFromSample((p) => ({ ...p, aadhaar: true }));
    const demo = { fullName: 'Priya Sharma', dob: '15/08/1992', gender: 'Female', city: 'Pune', pincode: '411038' };
    setProfile((p) => ({
      ...p,
      fullName: p.fullName || demo.fullName,
      dob: p.dob || demo.dob,
      gender: p.gender || demo.gender,
      city: p.city || demo.city,
      pincode: p.pincode || demo.pincode,
    }));
    setChatMessages((prev) => [
      ...prev,
      {
        sender: 'agent',
        text: `Aadhaar e-KYC verified. UIDAI returns your name, date of birth and address (never the Aadhaar number itself) — already filled wherever the field was blank.`,
        time: stampNow(),
      },
    ]);
  };

  const checkCibilScore = () => {
    if (!/^[A-Z]{5}\d{4}[A-Z]$/.test(profile.panNumber)) return;
    setCibilCheck({ stage: 'checking', score: null });
    setTimeout(() => {
      setCibilCheck({ stage: 'done', score: 780 });
      setChatMessages((prev) => [
        ...prev,
        {
          sender: 'agent',
          text: `CIBIL score fetched using your PAN: 780 (Excellent). This is a soft inquiry and does not affect your credit score.`,
          time: stampNow(),
        },
      ]);
    }, 900);
  };

  const downloadDraftSummary = async () => {
    const blob = await buildDraftSummaryPdf(draftSummary());
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `proposed-policy-draft-${draftId}.pdf`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };

  const runGuardian = async () => {
    if (!policyDoc || !policyDoc.pages.length) return;
    const runId = ++guardianRunRef.current;
    guardianAbortRef.current?.abort();
    const abort = new AbortController();
    guardianAbortRef.current = abort;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, CLIENT_REVIEW_TIMEOUT_MS);
    setGuardianReview((r) => ({ ...r, status: 'running', error: undefined, startedAt: Date.now() }));
    try {
      const facts = industry === 'lending' ? loanApplicationFacts() : proposalFacts();
      // The review model has a limited call budget: the same document with the same application numbers
      // reuses the earlier review, and only a changed application (after a fix) or document asks again.
      const cacheKey = (() => {
        const text = JSON.stringify([policyDoc.pages.map((p) => p.text), industry, facts]);
        let h = 5381;
        for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
        return `nexasure.review.${h}.${text.length}`;
      })();
      let cached: GuardianResponse | null = null;
      try {
        const raw = window.sessionStorage.getItem(cacheKey);
        cached = raw ? (JSON.parse(raw) as GuardianResponse) : null;
      } catch {
        cached = null;
      }
      const res = cached
        ? ({ ok: true, status: 200, json: async () => cached } as unknown as Response)
        : await fetch('/api/guardian', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pages: policyDoc.pages, industry, proposal: facts }),
            signal: abort.signal,
          });
      const data = await res.json().catch(() => ({}));
      if (runId !== guardianRunRef.current) return; // the document changed or the run was cancelled meanwhile
      if (!res.ok || !data.review) throw Object.assign(new Error(data.error || `Guardian HTTP ${res.status}`), { status: res.status, serverError: data.error });
      const response = data as GuardianResponse;
      if (!cached) {
        try {
          window.sessionStorage.setItem(cacheKey, JSON.stringify(response));
        } catch {
          /* storage full or blocked: the review still works, it just is not remembered */
        }
      }
      // Lending's application facts are always fixed demo data (see loanApplicationFacts()), not
      // something the user progressively fills in the way insurance's profile/nomination fields are,
      // so there is no "unstarted lending application" state to protect against: the comparison
      // always runs, unlike insurance's draftHasContent-gated call below.
      const checks = industry === 'lending'
        ? runLoanChecks(response.review.facts as LoanDocumentFacts, facts as LoanApplicationFacts, { compareApplication: true })
        : runChecks(response.review.facts as DocumentFacts, facts as ProposalFacts, { compareApplication: draftHasContent });
      if (!cached) recordModel(response.model, 'document review', response.ms, response.usage); // a reused review made no model call
      setGuardianSection(0);
      setReviewedSections([]);
      const issueCount = industry === 'lending' ? countLoanIssues(checks) : countIssues(checks);
      setGuardianReview((r) => ({ status: 'done', response, checks, history: [...r.history, { at: Date.now(), issues: issueCount, model: response.model }] }));
      // Tell the agent proactively, so it announces the result instead of the customer having to ask whether
      // the review ran at all (confirmed live 26 Nov 2026).
      if (isListeningVoice && agentRef.current?.isOpen && modeRef.current === 'guardian') {
        agentRef.current.sendGuardianReviewReady(issueCount, response.review.sections.length);
      }
    } catch (e: any) {
      if (runId !== guardianRunRef.current) return;
      const message = reviewFailureMessage({ status: e?.status, error: e?.serverError ?? (e?.status ? undefined : e?.message), timedOut });
      setGuardianReview((r) => ({ ...r, status: 'error', error: `Review failed (no fallback): ${message}` }));
    } finally {
      clearTimeout(timer);
      if (guardianAbortRef.current === abort) guardianAbortRef.current = null;
    }
  };

  // The agent reads one section aloud: what the document says, what to watch, one question to put to the insurer.
  const sectionScript = (i: number): string => {
    const r = guardianReview.response?.review;
    const sec = r?.sections[i];
    if (!r || !sec) return '';
    const watch = [...sec.findings.filter((f) => f.kind !== 'ok').map((f) => f.text), ...(i === 0 ? guardianReview.checks.filter((f) => f.kind !== 'ok').map((f) => f.text) : [])].slice(0, 3);
    return [
      `Section ${i + 1} of ${r.sections.length}: ${sec.title}.`,
      sec.summary,
      watch.length ? `Worth noting: ${watch.join(' ')}` : 'I found nothing in this section that needs attention.',
      sec.suggestedQuestions[0] ? `You could ask the insurer: ${sec.suggestedQuestions[0]}` : '',
      'Ask me anything about this section, or say next section.',
    ].filter(Boolean).join(' ');
  };
  const openGuardianSection = (i: number, speak: boolean) => {
    const n = guardianReview.response?.review.sections.length ?? 0;
    if (!n) return;
    const idx = Math.min(n - 1, Math.max(0, i));
    setGuardianSection(idx);
    setReviewedSections((prev) => (prev.includes(idx) ? prev : [...prev, idx]));
    if (speak) speakText(sectionScript(idx), selectedLanguage);
  };
  const askGuardian = (q: string) => {
    setAskedQuestions((prev) => (prev.includes(q) ? prev : [...prev, q]));
    processUserSpokenQuestion(q);
  };
  const fixInApplication = (step: 1 | 2 | 3 | 4 | 5) => {
    setMode('cobrowse');
    window.setTimeout(() => goToStep(step), 50);
  };
  const downloadGuardianReport = () => {
    const r = guardianReview.response?.review;
    if (!r) return;
    const issues = guardianReview.checks.filter((f) => f.kind !== 'ok');
    const lines = [
      `# Integrity Guardian readiness report`,
      `Proposal ${draftId} · reviewed ${new Date().toLocaleString()} · ${guardianReview.response?.model}`,
      ``,
      `This is not legal or financial advice and does not predict any claim decision. You decide whether to proceed.`,
      ``,
      `## Possible issues (${issues.length})`,
      ...(issues.length ? issues.map((f) => `- ${f.text}${f.page ? ` (page ${f.page})` : ''}`) : ['- none found']),
      ``,
      `## Sections reviewed with you: ${reviewedSections.length} of ${r.sections.length}`,
      ...r.sections.map((s, i) => `- ${reviewedSections.includes(i) ? '[x]' : '[ ]'} ${s.title}`),
      ``,
      `## Questions to put to the insurer`,
      ...Array.from(new Set(r.sections.flatMap((s) => s.suggestedQuestions))).map((q) => `- [${askedQuestions.includes(q) ? 'x' : ' '}] ${q}`),
    ];
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/markdown' }));
    a.download = `guardian-report-${draftId}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };

  const requestApproval = (key: PendingApproval['key'], label: string, undo: () => void) => {
    setPendingApprovals((prev) => {
      const i = prev.findIndex((a) => a.key === key);
      if (i < 0) return [...prev, { key, label, undo }];
      // Another agent-driven change landed on this same key (e.g. the appointee set right after the primary
      // nominee, before the customer confirmed either) -- confirmed live 26 Nov 2026: the customer saw no
      // confirmation for the appointee at all, because the effect below auto-clears a pending approval the
      // moment its tracked value no longer matches `applied`, and it cannot tell "the agent changed it again"
      // from "the customer edited it themselves". Keep the original `undo` (so Undo still reverts the whole
      // streak back to before any of these agent changes, not just the latest one), but reset `applied` so
      // the effect re-captures the new value as the fresh baseline instead of comparing it to the stale one
      // and silently dismissing the approval the customer never actually confirmed.
      const next = [...prev];
      next[i] = { ...next[i], applied: undefined };
      return next;
    });
  };
  const currentValueOf = (key: PendingApproval['key']): string =>
    key === 'annualIncome' ? profile.annualIncome : key === 'isSmoker' ? String(profile.isSmoker) : JSON.stringify(nomination);
  const approvalSummary = (key: PendingApproval['key']): string =>
    key === 'annualIncome'
      ? profile.annualIncome || 'not set'
      : key === 'isSmoker'
      ? profile.isSmoker === null ? 'not set' : profile.isSmoker ? 'Smoker / tobacco user' : 'Non-smoker'
      : nomineeSummary;
  // First render after the agent's change records the value it set; any later difference means the
  // customer edited it themselves (or an undo ran), so the approval is no longer needed.
  useEffect(() => {
    setPendingApprovals((prev) => {
      let changed = false;
      const next: PendingApproval[] = [];
      for (const a of prev) {
        const now = currentValueOf(a.key);
        if (a.applied === undefined) {
          changed = true;
          next.push({ ...a, applied: now });
        } else if (a.applied !== now) changed = true;
        else next.push(a);
      }
      return changed ? next : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile.annualIncome, profile.isSmoker, nomination]);

  // Put what a document says into the form without overwriting anything the customer typed.
  // Empty fields are filled; a field that already holds a different value becomes a discrepancy
  // for the customer to resolve (features: never silently overwrite a declaration).
  const reconcileDocument = (source: string, incoming: Partial<Record<DocDiscrepancy['field'], string>>) => {
    const cur = profileRef.current as Record<string, any>;
    const norm = (field: string, v: string) =>
      field === 'fullName' ? v.toUpperCase().replace(/[^A-Z]/g, '') : field === 'gender' ? v.trim().charAt(0).toUpperCase() : v.replace(/\W/g, '').toUpperCase();
    const labels: Record<string, string> = { fullName: 'Name', dob: 'Date of birth', pincode: 'PIN code', city: 'City', gender: 'Gender', annualIncome: 'Annual income', address: 'Address', employerName: 'Employer name' };
    const patch: Record<string, string> = {};
    const found: DocDiscrepancy[] = [];
    for (const [field, value] of Object.entries(incoming)) {
      if (!value) continue;
      const typed = String(cur[field] ?? '');
      if (!typed.trim()) patch[field] = value;
      else if (norm(field, typed) !== norm(field, value)) found.push({ field: field as DocDiscrepancy['field'], label: labels[field], typed, fromDocument: value, source });
    }
    if (Object.keys(patch).length) setProfile((prev) => ({ ...prev, ...patch }));
    setDocDiscrepancies((prev) => [...prev.filter((d) => !(d.source === source && found.some((f) => f.field === d.field))), ...found]);
    return found;
  };

  const resolveDiscrepancy = (d: DocDiscrepancy, useDocument: boolean) => {
    if (useDocument) setProfile((prev) => ({ ...prev, [d.field]: d.fromDocument }));
    setDocDiscrepancies((prev) => prev.filter((x) => !(x.field === d.field && x.source === d.source)));
  };

  // 1-click KYC: SAM 3.1 locates PII -> browser pixelates it -> only the redacted image
  // goes to Muse Spark for OCR. Two Meta models, and the reader never sees the ID.
  // Income proof: Muse Spark reads the sample salary slip; account identifiers are masked server-side.
  const handleSalarySlipOcr = async (uploadUrl?: string) => {
    playChime();
    setChatMessages((prev) => [...prev, { sender: 'agent', text: devRef.current ? `Reading the sample salary slip with ${roleLabel('agent')} for income proof…` : 'Reading your salary slip for income proof…', time: stampNow(), spoken: false }]);
    try {
      const slipUrl = uploadUrl || '/samples/sample-salary-slip.png';
      setKycPanelOpen(true);
      setKycRedaction({ type: 'salary-slip', imageUrl: slipUrl, width: 1000, height: 630, regions: [], redactedDataUrl: null, samMs: null, samCached: false, locateMs: null, ocrMs: null, status: 'Locating ID numbers on a blurred copy…' });
      const slipImg = await loadSampleImage(slipUrl);
      const located = await locateTextIds('salary-slip', slipImg);
      const slipCheck = assessShield('salary-slip', located.regions, slipImg.naturalWidth, slipImg.naturalHeight);
      if (!slipCheck.ok) throw new ShieldRefusal(slipCheck.message);
      const slipRedacted = pixelateRegions(slipImg, located.regions);
      setKycRedaction((prev) => prev && { ...prev, regions: located.regions, redactedDataUrl: slipRedacted, locateMs: located.ms, status: `Pixelated in your browser. Sending redacted image to ${roleLabel('agent')}…` });
      setChatMessages((prev) => [...prev, { sender: 'agent', text: devRef.current ? `${roleLabel('agent')} located ${located.regions.length} identifiers on a blurred copy (${located.ms} ms): ${located.regions.map((r) => r.concept).join(', ')}.` : `Hidden in your browser before the reader model: ${located.regions.map((r) => r.concept).join(', ')}.`, time: stampNow(), spoken: false }]);
      const t0 = performance.now();
      const res = await fetch('/api/ocr', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ documentType: 'salary-slip', imageDataUrl: slipRedacted, leakProbe: Boolean(uploadUrl) }) });
      const data = await res.json();
      if (!res.ok || !data.fields) throw new Error(data.error || `OCR HTTP ${res.status}`);
      recordModel(data.telemetry?.model, 'document reader', data.telemetry?.totalMs ?? 0);
      const slipLeaks: string[] = Array.isArray(data.redactionLeaks) ? data.redactionLeaks : [];
      setKycRedaction((prev) => prev && { ...prev, ocrMs: Math.round(performance.now() - t0), status: slipLeaks.length ? `Warning: ${slipLeaks.join(', ')} still readable after redaction` : 'Done' });
      if (slipLeaks.length) {
        // Fail closed: a scan whose numbers could still be read is not used at all.
        setChatMessages((prev) => [...prev, { sender: 'agent', text: leakMessage(slipLeaks), time: stampNow() }]);
        track('ocr_scan', { step: activeStep, lang: selectedLanguage, meta: { type: 'salary-slip', ok: false, ownFile: Boolean(uploadUrl) } });
        return;
      }
      const f = data.fields as { fullName: string | null; employerName: string | null; monthlyGross: string | null; annualIncome: string | null; payPeriod: string | null; bankAccountMasked: string | null };
      const ms = Math.round(performance.now() - t0);
      setChatMessages((prev) => [
        ...prev,
        {
          sender: 'agent',
          text: `${devRef.current ? `${roleLabel('agent')} read the salary slip (${ms} ms)` : 'Read your salary slip'}: ${[f.employerName && `Employer: ${f.employerName}`, f.monthlyGross && `Gross: ₹${Number(f.monthlyGross).toLocaleString('en-IN')}/mo`, f.annualIncome && `Annual: ₹${Number(f.annualIncome).toLocaleString('en-IN')}`, f.bankAccountMasked && `A/c ${f.bankAccountMasked}`].filter(Boolean).join(' • ')}. Filling annual income.`,
          time: stampNow(),
        },
      ]);
      if (f.annualIncome || f.employerName) {
        speakText(`Your salary slip shows an annual income of ${Number(f.annualIncome).toLocaleString('en-IN')} rupees${f.employerName ? `, employer ${f.employerName}` : ''}. I am filling it in now.`, selectedLanguage);
        glideAgentCursorToElement('field-annual-income', 'Populate annual income and employer from salary slip', () => {
          reconcileDocument('salary slip', { annualIncome: f.annualIncome ? incomeRangeFor(f.annualIncome) : '', fullName: f.fullName || '', employerName: f.employerName || '' });
        });
      }
      track('ocr_scan', { step: activeStep, lang: selectedLanguage, meta: { type: 'salary-slip', ok: true, ownFile: Boolean(uploadUrl) } });
    } catch (e: any) {
      setKycRedaction((prev) => prev && { ...prev, status: `Failed: ${e?.message || e}` });
      setChatMessages((prev) => [...prev, { sender: 'agent', text: e instanceof ShieldRefusal ? e.message : `Income proof OCR failed (${wording('errorNote')}): ${e?.message || e}`, time: stampNow() }]);
      track('ocr_scan', { step: activeStep, lang: selectedLanguage, meta: { type: 'salary-slip', ok: false, ownFile: Boolean(uploadUrl) } });
    }
  };

  // uploadUrl: an object URL for a file the customer picked; without it a bundled fictional sample is used.
  const handleRunSampleKycOcr = async (type: 'pan' | 'aadhaar' | 'salary-slip', uploadUrl?: string) => {
    if (type === 'salary-slip') return handleSalarySlipOcr(uploadUrl);
    setKycSampleCard(type);
    setKycPanelOpen(true);
    playChime();
    const label = type === 'pan' ? 'PAN' : 'Aadhaar';
    const imageUrl = uploadUrl || `/samples/sample-${type}.png`;
    setKycRedaction({
      type,
      imageUrl,
      width: 1000,
      height: 630,
      regions: [],
      redactedDataUrl: null,
      samMs: null,
      samCached: false,
      locateMs: null,
      ocrMs: null,
      status: 'Blurring a copy in your browser…',
    });
    setChatMessages((prev) => [
      ...prev,
      { sender: 'agent', text: devRef.current ? `Sending only blurred copies of the ${uploadUrl ? 'uploaded' : 'sample'} ${label} card to ${roleLabel('vision')} to locate the photo, signature and QR code…` : `Locating the private parts of your ${label} card so they can be hidden before anything reads it…`, time: stampNow(), spoken: false },
    ]);
    try {
      // Only blurred copies leave the browser: SAM sees layout (photo, signature, QR code), never text.
      let img = await loadSampleImage(imageUrl);
      let shownUrl = imageUrl;
      if (uploadUrl) {
        setKycRedaction((prev) => prev && { ...prev, status: 'Finding the card in your picture on a blurred copy…' });
        const cropped = await cropToCard(img);
        if (cropped) {
          img = cropped.img;
          shownUrl = cropped.url;
        }
      }
      setKycRedaction((prev) => prev && { ...prev, imageUrl: shownUrl, width: img.naturalWidth, height: img.naturalHeight, status: `${roleLabel('vision')} locating the photo, signature and QR code on a blurred copy…` });
      const samRes = await fetch('/api/sam', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Same measured limits as the locator: 48 to 54 px for the Aadhaar card, 70 to 90 px for the PAN card.
        body: JSON.stringify({ documentType: type, blurredDataUrls: (type === 'aadhaar' ? [48, 50, 54] : [70, 80, 90]).map((width) => blurForLocating(img, width)) }),
      });
      const sam = await samRes.json();
      if (!samRes.ok || !Array.isArray(sam.regions)) throw new Error(sam.error || `Locator HTTP ${samRes.status}`);
      recordModel(sam.telemetry?.model, 'photo, signature, QR', sam.telemetry?.totalMs ?? 0);
      const regions: KycRegion[] = [...sam.regions];
      let locateMs: number | null = null;
      {
        setKycRedaction((prev) => prev && { ...prev, status: `Locating the ${type === 'pan' ? 'PAN' : 'Aadhaar'} number on a blurred copy…` });
        const located = await locateTextIds(type, img);
        regions.push(...located.regions);
        locateMs = located.ms;
      }
      const shieldCheck = assessShield(type, regions, img.naturalWidth, img.naturalHeight);
      if (!shieldCheck.ok) {
        // Box positions only, no document text: lets a refusal be explained from the console.
        console.warn('[shield] refused', JSON.stringify({ type, size: [img.naturalWidth, img.naturalHeight], missing: shieldCheck.missing, implausible: shieldCheck.implausible, boxes: regions.map((r) => ({ c: r.concept, b: [r.box.left, r.box.top, r.box.right, r.box.bottom].map(Math.round) })) }));
        throw new ShieldRefusal(shieldCheck.message);
      }
      const redactedDataUrl = pixelateRegions(img, regions);
      const samMs = sam.telemetry?.totalMs ?? null;
      const samCached = false;
      setKycRedaction((prev) =>
        prev && {
          ...prev,
          imageUrl: shownUrl,
          width: img.naturalWidth,
          height: img.naturalHeight,
          regions,
          redactedDataUrl,
          samMs,
          samCached,
          locateMs,
          status: `Pixelated in your browser. Sending redacted image to ${roleLabel('reader')}…`,
        }
      );
      const found = regions.map((r) => (r.members > 1 ? `${r.concept} (${r.members} glyphs)` : r.concept)).join(', ');
      setChatMessages((prev) => [
        ...prev,
        {
          sender: 'agent',
          text: devRef.current
            ? `${roleLabel('vision')} found ${regions.length} region${regions.length === 1 ? '' : 's'}: ${found || 'none'}${samMs !== null ? ` in ${samMs} ms` : ''}. Pixelated in the browser before OCR.`
            : `Hidden in your browser before the reader model: ${regions.map((r) => r.concept).join(', ') || 'nothing found'}.`,
          time: stampNow(),
          spoken: false,
        },
      ]);

      const t0 = performance.now();
      const res = await fetch('/api/ocr', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ documentType: type, imageDataUrl: redactedDataUrl, leakProbe: Boolean(uploadUrl) }),
      });
      const data = await res.json();
      if (!res.ok || !data.fields) throw new Error(data.error || `OCR HTTP ${res.status}`);
      recordModel(data.telemetry?.model, 'document reader', data.telemetry?.totalMs ?? 0);
      const ocrMs = Math.round(performance.now() - t0);
      const leaks: string[] = Array.isArray(data.redactionLeaks) ? data.redactionLeaks : [];
      setKycRedaction((prev) => prev && { ...prev, ocrMs, status: leaks.length ? `Warning: ${leaks.join(', ')} still readable after redaction` : 'Done' });
      if (leaks.length) {
        // Fail closed: a scan whose number could still be read is not used at all (nothing is filled in).
        setChatMessages((prev) => [...prev, { sender: 'agent', text: leakMessage(leaks), time: stampNow() }]);
        track('ocr_scan', { step: activeStep, lang: selectedLanguage, meta: { type, ok: false, ownFile: Boolean(uploadUrl) } });
        return;
      }
      const f = data.fields as {
        fullName: string | null;
        dob: string | null;
        gender: string | null;
        address: string | null;
        pincode: string | null;
        city?: string | null;
        idNumberMasked: string | null;
      };
      const summary = [
        f.fullName && `Name: ${f.fullName}`,
        f.dob && `DOB: ${f.dob}`,
        f.address && `Address: ${f.address}`,
        f.pincode && `Pincode: ${f.pincode}`,
        f.idNumberMasked ? `ID: ${f.idNumberMasked}` : `ID number: hidden before reading`,
      ]
        .filter(Boolean)
        .join(' • ');
      setChatMessages((prev) => [
        ...prev,
        {
          sender: 'agent',
          text: devRef.current
            ? `${roleLabel('agent')} OCR on the redacted image (${modelLabel(data.telemetry?.model) || data.telemetry?.model}, ${data.telemetry?.totalMs} ms): ${summary}. Populating the form.`
            : `Read your ${label} card: ${summary}. Filling the form.`,
          time: stampNow(),
          spoken: false,
        },
      ]);
      // Named here so the agent's own next reply does not re-ask for a field this scan already filled
      // (Vertex has no separate TTS: this line is a model generation too, so it needs the full picture).
      const filledLabels = [f.fullName && 'name', f.dob && 'date of birth', f.gender && 'gender', f.address && 'address', f.pincode && 'PIN code', f.city && 'city'].filter(Boolean) as string[];
      const filledPhrase = filledLabels.length ? ` Already filled from it: ${filledLabels.join(', ')}.` : '';
      const voice =
        selectedLanguage === 'hi'
          ? `आपके ${type === 'pan' ? 'पैन' : 'आधार'} कार्ड की निजी जानकारी आपके डिवाइस पर छिपा दी गई और म्यूज़ स्पार्क ने बाकी विवरण पढ़ लिया है। मैं फॉर्म भर रहा हूँ।`
          : `The private regions of your ${label} card were hidden in your browser before ${roleLabel('agent')} read the rest${f.fullName ? ` for ${f.fullName}` : ''}. Populating the form now.${filledPhrase}${uploadUrl ? ` Please type your ${label} number in Identity records, it was hidden before reading.` : ''}`;
      speakText(voice, selectedLanguage);
      const gender = f.gender ? (/^m/i.test(f.gender) ? 'Male' : /^f/i.test(f.gender) ? 'Female' : '') : '';
      glideAgentCursorToElement(type === 'pan' ? 'field-full-name' : 'field-city', `Populate ${label} OCR fields`, () => {
        // A sample's ID number is known to the app; a real upload's number was hidden before reading,
        // so the customer types it into Identity records.
        if (!uploadUrl) setIdFromSample((prev) => ({ ...prev, [type]: true }));
        reconcileDocument(`${label} card`, { fullName: f.fullName || '', dob: f.dob || '', address: f.address || '', pincode: f.pincode || '', city: f.city || '', gender });
        if (!uploadUrl) setProfile((prev) => ({ ...prev, ...(type === 'pan' ? { panNumber: SAMPLE_IDS.pan } : { aadhaarNumber: SAMPLE_IDS.aadhaar }) }));
      });
      track('ocr_scan', { step: activeStep, lang: selectedLanguage, meta: { type, ok: true, ownFile: Boolean(uploadUrl) } });
    } catch (e: any) {
      setKycRedaction((prev) => prev && { ...prev, status: `Failed: ${e?.message || e}` });
      setChatMessages((prev) => [
        ...prev,
        { sender: 'agent', text: e instanceof ShieldRefusal ? e.message : `KYC pipeline failed (${wording('errorNote')}): ${e?.message || e}`, time: stampNow() },
      ]);
      track('ocr_scan', { step: activeStep, lang: selectedLanguage, meta: { type, ok: false, ownFile: Boolean(uploadUrl) } });
    }
  };

  const handleDownloadAuditCertificate = async () => {
    const certId = `NEXA-AUDIT-2026-${Math.random().toString(16).substring(2, 8).toUpperCase()}`;
    const timestamp = new Date().toISOString();
    const currentMonthlyBase = monthlyBase;
    const totalSaved = annualTaxSavings;
    const netCost = Math.max(0, (totalMonthlyPayable * 12) - totalSaved);

    const certPayload = {
      certificateId: certId,
      product: 'NexaSure Flexi Shield (Pure Term Insurance)',
      irdaUin: 'Not applicable (demo product, not a registered plan)',
      generatedAt: timestamp,
      coBrowsingEngine: `OmniCB voice agent (${runtimeStrip()})`,
      applicant: {
        legalName: profile.fullName || 'Rahul Shankar Sharma',
        dateOfBirth: profile.dob || '14/08/1992',
        annualIncome: profile.annualIncome ? incomeRangeLabel(profile.annualIncome) : 'not entered',
        tobaccoUser: profile.isSmoker ? 'Yes' : 'No (20% Lifetime Non-Smoker Discount Active)',
      },
      coverageSchedule: {
        baseSumAssured: baseSumAssured === '1cr' ? '₹1.00 Crore' : baseSumAssured === '1.5cr' ? '₹1.50 Crore' : '₹2.00 Crore',
        monthlyBasePremium: `₹${currentMonthlyBase}`,
        criticalIllnessRider: selectedRiders.criticalIllness ? `Active (${ciCoverLabel} cover, Clause 4.2)` : 'Not Opted',
        waiverOfPremiumRider: selectedRiders.waiverOfPremium ? 'Active (30-year premium waiver, Clause 6.1)' : 'Not Opted',
        totalMonthlyPayable: `₹${totalMonthlyPayable}/month`,
      },
      statutoryCompliance: {
        section45InsuranceAct1938: 'ACKNOWLEDGED_FULL_DISCLOSURE (3-year statutory incontestability active)',
        section39Nomination: 'VERIFIED_DIRECT_BENEFICIARY',
        freeLookPeriod: '30-Day Statutory Electronic Free-Look Cancellation Period Guaranteed',
      },
      taxOptimizationSummary: {
        basis: 'Illustrative estimate: 31.2% slab, old tax regime only, deduction capped at ₹1.5 lakh (sections 123/126 of the Income-tax Act 2025). Not tax advice.',
        totalAnnualTaxSaved: `about ₹${totalSaved.toLocaleString()}/yr (estimate)`,
        netEffectiveYearlyCost: `₹${netCost.toLocaleString()}/yr (effective ₹${Math.round(netCost / 12)}/month)`,
      },
      eSignature: esignValid
        ? { signedBy: esign.typedName.trim(), signedAt: esign.signedAt, signatureHash: esign.hash, note: 'Demo e-sign: typed name, consent and a simulated OTP, not a real Aadhaar e-sign, not legally binding' }
        : { status: 'not signed' },
      firstPremiumPayment: paymentValid
        ? { transactionId: payment.txnId, amount: `₹${payment.amount}`, mode: payment.mode, paidAt: payment.paidAt, note: 'Demo checkout: no real money moved' }
        : { status: 'not paid' },
      auditNonRepudiation: {
        zeroAutonomousFinalSubmission: true,
        humanInTheLoopConfirmed: true,
        sha256VerificationHash: ''as string,
      },
    };
    // Real SHA-256 of the certificate content (computed in the browser with Web Crypto).
    try {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify({ ...certPayload, auditNonRepudiation: { ...certPayload.auditNonRepudiation, sha256VerificationHash: '' } })));
      certPayload.auditNonRepudiation.sha256VerificationHash = `0x${Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('')}`;
    } catch {
      certPayload.auditNonRepudiation.sha256VerificationHash = 'unavailable';
    }

    setAuditCertData(certPayload);
    setShowAuditCertModal(true);

    // Independent auditor's narrative from Meta Muse Wonder (5–10 s; this is a download, not the voice path)
    setChatMessages((prev) => [...prev, { sender: 'agent', text: devRef.current ? `${roleLabel('judge')} is writing the independent audit narrative for your certificate…` : 'Preparing the independent audit summary for your certificate…', time: stampNow() }]);
    let finalPayload: Record<string, unknown> = certPayload;
    try {
      const res = await fetch('/api/audit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ certificate: certPayload }) });
      const data = await res.json();
      if (!res.ok || !data.narrative) throw new Error(data.error || `HTTP ${res.status}`);
      finalPayload = { ...certPayload, auditorNarrative: { model: data.telemetry?.model, generatedInMs: data.telemetry?.totalMs, ...data.narrative } };
      setAuditCertData(finalPayload);
      setChatMessages((prev) => [...prev, { sender: 'agent', text: devRef.current ? `${roleLabel('judge')} audit narrative added (${data.telemetry?.totalMs} ms): ${data.narrative.summary}` : `Independent audit summary: ${data.narrative.summary}`, time: stampNow() }]);
    } catch (e: any) {
      setChatMessages((prev) => [...prev, { sender: 'agent', text: `Audit narrative failed (${wording('errorNote')}): ${e?.message || e}. Downloading the certificate without it.`, time: stampNow() }]);
    }

    const blob = new Blob([JSON.stringify(finalPayload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${certId}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    setChatMessages((prev) => [
      ...prev,
      {
        sender: 'agent',
        text: `Application Guardian Audit Certificate [${certId}] generated and downloaded. Complete legal audit trail for underwriting archived.`,
        time: 'Just now',
      },
    ]);
  };

  const updateMicMeter = (rms: number, gated: boolean) => {
    const pct = Math.min(100, Math.round(rms * 400));
    if (micDecibelBarRef.current) micDecibelBarRef.current.style.width = `${gated ? 4 : Math.max(4, pct)}%`;
    if (micDecibelTextRef.current) micDecibelTextRef.current.textContent = gated ? 'muted while agent speaks' : `${pct}%`;
  };

  // Resolves to '' when the agent is listening, otherwise to the message shown to the customer (the caller decides what to undo).
  const startVoiceListening = async (langOverride?: 'en' | 'hi' | 'mr', startMuted?: boolean): Promise<string> => {
    if (typeof window === 'undefined' || isListeningRef.current) return '';
    setMicPermissionError(null);
    setVoiceTranscriptLive('');
    setSessionTts(ttsProviderRef.current);
    const client = new VoiceAgentClient({
      lang: langOverride || latestRef.current.lang,
      voice: voicePersonaRef.current,
      accent: accentRef.current,
      ttsProvider: ttsProviderRef.current,
      priorTurns: recentTurns(),
      customerId: getCustomerId(),
      autoWelcome: false,
      industry,
      startMicMuted: !!startMuted,
      onEvent: handleAgentEvent,
      onSpeaking: setSpeakingState,
    });
    agentRef.current = client;
    isListeningRef.current = true;
    // If the browser is still waiting for the customer to answer its microphone prompt, say so.
    const micHint = setTimeout(() => setMicPermissionError('Waiting for microphone permission. Choose Allow when your browser asks.'), 6000);
    try {
      await client.start();
      clearTimeout(micHint);
      setMicPermissionError(null);
      setIsListeningVoice(true);
      playChime();
      return '';
    } catch (err: any) {
      clearTimeout(micHint);
      isListeningRef.current = false;
      agentRef.current = null;
      client.stop();
      const denied = err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError';
      const message = denied
        ? 'Microphone permission was denied. Please allow microphone access in your browser URL bar.'
        : `Could not start the voice agent: ${err?.message || err}.`;
      setMicPermissionError(message);
      return message;
    }
  };

  const stopVoiceListening = () => {
    isListeningRef.current = false;
    agentRef.current?.stop();
    agentRef.current = null;
    setIsListeningVoice(false);
    setVoiceTranscriptLive('');
    setVoiceThinking(false);
    setAgentState('listening');
    setSpeakingState(false);
    if (micDecibelBarRef.current) micDecibelBarRef.current.style.width = '0%';
    if (micDecibelTextRef.current) micDecibelTextRef.current.textContent = '0%';
  };

  const toggleVoiceListening = () => {
    if (!isCoBrowsingConnected) {
      void connectCoBrowsingSession();
      return;
    }
    if (isSpeakingRef.current && agentRef.current) {
      agentRef.current.interrupt(); // stop talking, keep listening
      return;
    }
    if (isListeningVoice) {
      stopVoiceListening();
    } else {
      void startVoiceListening();
    }
  };

  // Direct user question via typed input
  const handleAskAgent = async () => {
    if (!userQuery.trim()) return;
    const q = userQuery;
    setUserQuery('');
    if (!isCoBrowsingConnected) {
      await connectCoBrowsingSession();
    }
    processUserSpokenQuestion(q);
  };

  // Premium Calculations
  const baseRates = { '1cr': 790, '1.5cr': 1050, '2cr': 1380 };
  const riderRates = {
    criticalIllness: ciTier === 'tier1' ? 89 : ciTier === 'tier3' ? 269 : 149,
    accidentalDeath: atpdOption === 'income' ? 129 : 79,
    waiverOfPremium: 42,
    hospitalCash: 55,
    lifeStageEscalator: 49,
  };

  const monthlyBase = baseRates[baseSumAssured];
  const monthlyRiders =
    (selectedRiders.criticalIllness ? riderRates.criticalIllness : 0) +
    (selectedRiders.accidentalDeath ? riderRates.accidentalDeath : 0) +
    (selectedRiders.waiverOfPremium ? riderRates.waiverOfPremium : 0) +
    (selectedRiders.hospitalCash ? riderRates.hospitalCash : 0) +
    (lifeStageEscalator ? riderRates.lifeStageEscalator : 0);

  const subtotalMonthly = monthlyBase + monthlyRiders;
  // Individual life insurance premiums are exempt from GST (from 22 Sep 2025), so none is added.
  const totalMonthlyPayable = subtotalMonthly;
  // Illustrative only: 31.2% slab, old tax regime, deduction capped at ₹1.5 lakh, not tax advice.
  const annualTaxSavings = Math.round(Math.min(subtotalMonthly * 12, 150000) * 0.312);

  // ---- Pause and resume ----
  // The e-signature and the payment are never saved. Identity numbers are kept out of the plain draft: the local
  // copy seals them (id-seal.ts) and the copy for other devices carries them inside its resume-key encryption.
  const idNumbers = (): IdNumbers => ({ aadhaarNumber: profile.aadhaarNumber, panNumber: profile.panNumber, mobileNumber: profile.mobileNumber, fromSample: idFromSample });
  const draftSnapshot = () => ({
    v: 1,
    industry,
    profile: { ...profile, aadhaarNumber: '', panNumber: '', mobileNumber: '' },
    baseSumAssured,
    selectedRiders,
    noRiders,
    ciTier,
    atpdOption,
    lifeStageEscalator,
    nomination,
    underwriting,
    activeStep,
    lang: selectedLanguage,
  });
  const draftHasContent = Boolean(profile.fullName || profile.dob || profile.city || nomination.primaryName || activeStep > 1);

  useEffect(() => {
    const cur = currentId();
    const existing = cur ? readIndex().find((m) => m.id === cur) : null;
    if (cur && existing && loadDraft(cur)) {
      setDraftId(cur);
      setPendingResume(existing);
    } else {
      const id = newDraftId();
      setDraftId(id);
      setCurrent(id);
      setDraftReady(true);
    }
    setSavedProposals(readIndex());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!draftId || !draftReady || policyIssued || !draftHasContent) return;
    let cancelled = false;
    const t = setTimeout(async () => {
      const idsSealed = await sealIds(idNumbers());
      if (!cancelled) saveDraft(draftId, { ...draftSnapshot(), idsSealed }, activeStep);
    }, 700);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftId, draftReady, policyIssued, profile, idFromSample, baseSumAssured, selectedRiders, noRiders, ciTier, atpdOption, lifeStageEscalator, nomination, underwriting, activeStep]);

  const applyDraft = async (id: string): Promise<boolean> => {
    const d = loadDraft<any>(id);
    if (!d || d.v !== 1) return false;
    // Older saved drafts (before the lending segment existed) have no `industry` field at all: treat those as insurance.
    setIndustry(d.industry === 'lending' ? 'lending' : 'insurance');
    setHomeStep(2);
    // Identity numbers are sealed in this browser's copy (a cross-device copy is sealed on arrival, see resumeRemote).
    const ids = await openIds(d.idsSealed);
    setProfile((p) => ({ ...p, ...d.profile, aadhaarNumber: ids?.aadhaarNumber || '', panNumber: ids?.panNumber || '', mobileNumber: ids?.mobileNumber || '' }));
    setIdFromSample({ aadhaar: Boolean(ids?.fromSample?.aadhaar), pan: Boolean(ids?.fromSample?.pan) });
    if (d.baseSumAssured) setBaseSumAssured(d.baseSumAssured);
    if (d.selectedRiders) setSelectedRiders(d.selectedRiders);
    setNoRiders(Boolean(d.noRiders));
    if (d.ciTier) setCiTier(d.ciTier);
    if (d.atpdOption) setAtpdOption(d.atpdOption);
    setLifeStageEscalator(Boolean(d.lifeStageEscalator));
    if (d.nomination) setNomination((n) => ({ ...n, ...d.nomination }));
    if (d.underwriting) setUnderwriting((u) => ({ ...u, ...d.underwriting }));
    setEsign({ typedName: '', consent: false, signedAt: null, hash: null, fingerprint: null, error: null, otpCode: null, otpInput: '', otpError: null });
    setPayment({ mode: 'upi', status: 'idle', txnId: null, paidAt: null, amount: null });
    setActiveStep(Math.min(5, Math.max(1, Number(d.activeStep) || 1)));
    setDraftId(id);
    setCurrent(id);
    setDraftReady(true);
    setPendingResume(null);
    setShowResumePanel(false);
    setPausedNote(null);
    setPausedKey(null);
    setStepNotice(null);
    setMode('cobrowse');
    setEntry('done');
    markLeadStatus(id, 'resumed');
    return true;
  };

  const startNewProposal = () => {
    if (draftId && pendingResume) deleteDraft(draftId);
    const id = newDraftId();
    setCurrent(id);
    window.location.reload();
  };

  const pauseProposal = async () => {
    if (!draftId) return;
    if (payment.status !== 'paid' && (profile.fullName || /^[6-9]\d{9}$/.test(profile.mobileNumber))) {
      reportLead({ draftId, name: profile.fullName, mobile: profile.mobileNumber, step: activeStep, industry, lang: selectedLanguage, reason: 'pause_button' });
      track('proposal_paused', { step: activeStep, lang: selectedLanguage, meta: { industry } });
    }
    const saved = draftHasContent ? saveDraft(draftId, { ...draftSnapshot(), idsSealed: await sealIds(idNumbers()) }, activeStep) : true;
    setDraftReady(true);
    setSavedProposals(readIndex());
    if (isCoBrowsingConnectedRef.current) disconnectCoBrowsingSession();
    setPausedKey(null);
    if (!draftHasContent) {
      setPausedNote(`Proposal ${draftId} has nothing to save yet.`);
      return;
    }
    setPausedNote(saved ? `Proposal ${draftId} is saved in this browser. Saving an encrypted copy for other devices…` : `Could not save in this browser (storage is blocked). Proposal ${draftId} was not saved here.`);
    try {
      // The draft is encrypted here, in the browser, with a key made now; the server only ever holds ciphertext.
      const key = generateResumeKey();
      const { blob, authToken } = await encryptDraft({ ...draftSnapshot(), ids: idNumbers() }, key, draftId, activeStep);
      const old = storedAuth(draftId);
      const res = await fetch('/api/vault', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...(old ? { 'X-Vault-Auth': old } : {}) },
        body: JSON.stringify(blob),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(res.status === 403 ? 'a copy with this code was saved from another browser; open it there or resume it here with its key first' : d.error || `HTTP ${res.status}`);
      }
      storeAuth(draftId, authToken);
      setPausedKey(key);
      setPausedNote(`Proposal ${draftId} is paused. It is saved in this browser, and an encrypted copy can be opened on any device with this code and the resume key below. Your signature and payment are never saved, so you will sign and pay again. Your Aadhaar, PAN and mobile number travel inside the encrypted copy and come back when you resume.`);
    } catch (e: any) {
      setPausedNote(`Proposal ${draftId} is saved in this browser only. The encrypted copy for other devices could not be uploaded (${e?.message || e}), so it cannot be resumed on another device yet. Your copy in this browser is safe.`);
    }
  };

  const resumeRemote = async () => {
    const id = normalizeCode(remoteId);
    const key = normalizeResumeKey(remoteKey);
    if (!/^NXP-[A-HJKMNP-Z2-9]{8}$/.test(id)) return setRemoteError('Enter the application code, like NXP-7KQ2M9XD.');
    if (!key) return setRemoteError('Enter the 10-character resume key, like 7KQ2M-9XDPA.');
    setRemoteBusy(true);
    setRemoteError('');
    try {
      const res = await fetch(`/api/vault?id=${encodeURIComponent(id)}`);
      if (res.status === 404) return setRemoteError('No saved application with that code.');
      if (!res.ok) return setRemoteError(res.status === 429 ? 'Too many tries. Wait a minute and try again.' : 'Could not reach the vault. Try again.');
      const { draft, authToken } = await decryptDraft<any>(await res.json(), key, id);
      if (!draft || draft.v !== 1) return setRemoteError('That saved copy could not be read.');
      // A local copy, so resuming in this browser needs no key next time. The identity numbers are sealed for this
      // browser before they touch localStorage (sealIds returns null if that is unavailable, and they are retyped).
      const { ids: arrivedIds, ...rest } = draft;
      saveDraft(id, { ...rest, idsSealed: arrivedIds ? await sealIds(arrivedIds as IdNumbers) : null }, Number(draft.activeStep) || 1);
      storeAuth(id, authToken);
      if (await applyDraft(id)) {
        setRemoteId('');
        setRemoteKey('');
      }
    } catch (e) {
      setRemoteError(e instanceof VaultKeyError ? 'That key does not match this application.' : 'Something went wrong resuming this application.');
    } finally {
      setRemoteBusy(false);
    }
  };

  const resumeByCode = async () => {
    const id = normalizeCode(resumeCode);
    if (!id) return;
    if (!(await applyDraft(id))) setResumeError('No saved application with that code in this browser.');
    else setResumeError('');
  };

  // Policy Issuance
  const submitPolicyProposal = () => {
    if (maxReachableStep < 5 || !esignValid || !paymentValid) return;
    const id = `NEXA-LIFE-2026-${Math.floor(100000 + Math.random() * 900000)}`;
    setProposalId(id);
    setPolicyIssued(true);
    track('policy_issued', { step: activeStep, lang: selectedLanguage });
    if (draftId) deleteDraft(draftId);
    setActiveStep(5);
    const msg = industry === 'lending'
      ? selectedLanguage === 'hi'
        ? `बधाई हो! आपका Lendara लोन ${id} सफलतापूर्वक वितरित कर दिया गया है।`
        : selectedLanguage === 'mr'
        ? `अभिनंदन! तुमचे Lendara कर्ज ${id} यशस्वीपणे वितरित करण्यात आले आहे.`
        : `Congratulations! Your Lendara loan ${id} has been disbursed successfully.`
      : selectedLanguage === 'hi'
      ? `बधाई हो! आपकी NexaSure पॉलिसी ${id} सफलतापूर्वक जारी कर दी गई है।`
      : selectedLanguage === 'mr'
      ? `अभिनंदन! तुमची NexaSure पॉलिसी ${id} यशस्वीपणे जारी करण्यात आली आहे.`
      : `Congratulations! Your NexaSure policy ${id} has been generated successfully.`;
    speakText(msg, selectedLanguage);
  };

  // Architectural Inspector State
  const [showArchInspector, setShowArchInspector] = useState<boolean>(false);

  // Bring the clause the agent is explaining into view once the drawer has slid in; forget it on close.
  useEffect(() => {
    if (!showTermsDrawer) {
      setHighlightedClause(null);
      return;
    }
    if (!highlightedClause) return;
    const t = setTimeout(() => {
      document.getElementById(`clause-${highlightedClause}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 300);
    return () => clearTimeout(t);
  }, [showTermsDrawer, highlightedClause]);

  // Keyboard shortcut listener: ESC to instantly reclaim screen control
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && screenControlStatus === 'granted') {
        revokeScreenControl();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [screenControlStatus]);

  // ESC also closes whichever full-screen dialog is open, same as clicking its own close button.
  useEffect(() => {
    const anyOpen = showArchInspector || showEvidenceDrawer || showAuditCertModal || showTermsDrawer;
    if (!anyOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (showArchInspector) setShowArchInspector(false);
      else if (showEvidenceDrawer) setShowEvidenceDrawer(false);
      else if (showAuditCertModal) setShowAuditCertModal(false);
      else if (showTermsDrawer) setShowTermsDrawer(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [showArchInspector, showEvidenceDrawer, showAuditCertModal, showTermsDrawer]);

  // Glide Agent Virtual Cursor smoothly across viewport to target element
  // Which step renders each clickable target, so the agent can switch screens before clicking.
  // Move to a step only if every step before it is valid; otherwise stop at the first incomplete one
  // and say what is missing. Going back is always allowed.
  const goToStep = (target: number): boolean => {
    const { issues, maxReachable } = stepGateRef.current;
    if (target <= maxReachable) {
      setStepNotice(null);
      setActiveStep(target);
      return true;
    }
    setActiveStep(maxReachable);
    setStepNotice({ step: maxReachable, issues: issues[maxReachable].map((i) => i.msg) });
    const first = issues[maxReachable][0];
    if (first) {
      window.setTimeout(() => {
        const el = document.getElementById(first.id);
        el?.scrollIntoView({ block: 'center' });
        (el as HTMLElement | null)?.focus?.();
      }, 120);
    }
    return false;
  };

  const stepForElement = (elementId: string): number | null => {
    if (/^step-tab-/.test(elementId)) return null;
    if (/^button-sample-/.test(elementId)) return 1;
    if (/^(field-|select-|input-|option-)/.test(elementId) && elementId !== 'field-section-45') return 1;
    if (elementId === 'card-esign' || elementId === 'card-payment') return 5;
    if (/^(cover-tier-|card-)/.test(elementId) && elementId !== 'card-premium-summary') return 2;
    if (elementId === 'nomination-section') return 3;
    if (elementId === 'field-section-45') return 4;
    if (elementId === 'card-premium-summary') return 5;
    return null;
  };

  const waitForElement = (elementId: string, timeoutMs = 2500): Promise<HTMLElement | null> =>
    new Promise((resolve) => {
      const t0 = Date.now();
      const tick = () => {
        const el = document.getElementById(elementId);
        if (el) return resolve(el);
        if (Date.now() - t0 > timeoutMs) return resolve(null);
        setTimeout(tick, 100);
      };
      tick();
    });

  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  // Agent clicks run one at a time, in order: switch step if needed, wait for the element,
  // scroll it into view, measure it after layout settles, move the cursor, click, apply.
  const agentActionQueueRef = useRef<Promise<void>>(Promise.resolve());
  const glideAgentCursorToElement = (elementId: string, actionLabel: string, onArrival?: () => void, aimId?: string) => {
    if (typeof window === 'undefined') return;
    const epoch = cobrowseEpochRef.current;
    agentActionQueueRef.current = agentActionQueueRef.current
      .then(() => performAgentClick(elementId, actionLabel, epoch, onArrival, aimId))
      .catch((e) => console.warn('agent click failed', elementId, e));
  };

  const performAgentClick = async (elementId: string, actionLabel: string, epoch: number, onArrival?: () => void, aimId?: string) => {
    // The session this action was queued for may have ended (or a new one started) while it
    // was waiting in line; re-check at every await point below, not just here.
    if (epoch !== cobrowseEpochRef.current) return;
    const step = stepForElement(elementId);
    if (step && latestRef.current.activeStep !== step) {
      const reached = goToStep(step);
      if (!reached) {
        // Step gate blocked the switch (required fields missing before it); don't apply the
        // action against whatever step we actually ended up on instead.
        console.warn(`Agent target ${elementId} needs step ${step}, which is gated; skipping`);
        return;
      }
      await sleep(350); // let the new step render
    }
    const el = await waitForElement(elementId);
    if (epoch !== cobrowseEpochRef.current) return;
    if (!el) {
      console.warn(`Agent target ${elementId} not found; applying without cursor`);
      onArrival?.();
      return;
    }
    // Aim at the control itself (the exact input or select), not the label block around it.
    const aimEl: HTMLElement =
      (aimId ? document.getElementById(aimId) : null) ||
      (/^field-/.test(elementId) ? (el.querySelector('input:not([type=hidden]),select,textarea') as HTMLElement | null) : null) ||
      el;
    const isControl = aimEl !== el || /^(INPUT|SELECT|TEXTAREA)$/.test(aimEl.tagName);
    aimEl.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
    // Measure only once the element has stopped moving (smooth scroll and step changes shift it).
    let rect = aimEl.getBoundingClientRect();
    for (let i = 0; i < 20; i++) {
      await sleep(80);
      const next = aimEl.getBoundingClientRect();
      const still = Math.abs(next.top - rect.top) < 0.5 && Math.abs(next.left - rect.left) < 0.5;
      rect = next;
      if (still && i >= 3) break;
    }
    const targetX = isControl ? rect.left + Math.min(rect.width / 2, 120) : rect.left + Math.min(rect.width / 2, 160);
    const targetY = isControl ? rect.top + rect.height / 2 : rect.top + Math.min(rect.height / 2, 40);
    // The rect-stability wait above can take up to 1.6s; re-check once more before showing
    // anything, so a session that ended mid-wait doesn't resurrect the cursor afterwards.
    if (epoch !== cobrowseEpochRef.current) return;
    setSpotlightedElementId(elementId);
    setAgentCursor({ visible: true, x: targetX, y: targetY, clicking: false, label: 'OmniCB Agent (Screen Control Active)', actionDesc: actionLabel });
    await sleep(750); // matches .agent-cursor's own CSS transition duration (globals.css); keep these in sync
    if (epoch !== cobrowseEpochRef.current) {
      setAgentCursor((prev) => ({ ...prev, visible: false }));
      return;
    }
    const clickId = Date.now();
    setClickIndicators((prev) => [...prev, { id: clickId, x: targetX, y: targetY }]);
    setAgentCursor((prev) => ({ ...prev, clicking: true }));
    playChime();
    await sleep(300);
    setAgentCursor((prev) => ({ ...prev, clicking: false }));
    setClickIndicators((prev) => prev.filter((c) => c.id !== clickId));
    if (epoch !== cobrowseEpochRef.current) return; // don't apply the action's own state change after the session ended
    onArrival?.();
    await sleep(400); // brief pause before the next queued click
  };

  // Co-Control Demonstration: Critical Illness Rider
  const demonstrateRiderSelection = () => {
    if (screenControlStatus !== 'granted') {
      setScreenControlStatus('granted');
    }
    setActiveStep(2);
    setSpotlightedElementId('card-critical-illness');

    setTimeout(() => {
      glideAgentCursorToElement(
        'card-critical-illness',
        'Selecting Critical Illness Living Benefit Rider (+₹149/mo)',
        () => {
          setSelectedRiders((prev) => ({ ...prev, criticalIllness: true }));
          triggerFieldGuidance('card-critical-illness');
          setChatMessages((prev) => [
            ...prev,
            {
              sender: 'agent',
              text: '[SCREEN CONTROL ACTION]: OmniCB Agent moved its cursor to the Critical Illness Living Benefit Rider card and selected it (+₹149/mo). Nothing is saved until you confirm.',
              time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            },
          ]);
        }
      );
    }, 200);
  };

  // Co-Control Demonstration: Full Legal Name Guidance
  const demonstrateNameGuidance = () => {
    if (screenControlStatus !== 'granted') {
      setScreenControlStatus('granted');
    }
    setActiveStep(1);
    setSpotlightedElementId('input-full-name');

    setTimeout(() => {
      glideAgentCursorToElement(
        'field-full-name',
        'Guiding Full Legal Name & verifying the ID privacy shield',
        () => {
          const inputEl = document.getElementById('input-full-name') as HTMLInputElement | null;
          if (inputEl) inputEl.focus();
          triggerFieldGuidance('field-full-name');
          setChatMessages((prev) => [
            ...prev,
            {
              sender: 'agent',
              text: `[SCREEN CONTROL ACTION]: OmniCB Agent focused the Full Legal Name field. Verified ${roleLabel('vision')} client-side video redaction on Aadhaar & PAN.`,
              time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            },
          ]);
        }
      );
    }, 200);
  };

  // Co-Control Demonstration: DOB format
  const demonstrateDobFormat = () => {
    if (screenControlStatus !== 'granted') {
      setScreenControlStatus('granted');
    }
    setActiveStep(1);
    setSpotlightedElementId('input-dob');

    setTimeout(() => {
      glideAgentCursorToElement(
        'input-dob',
        'Guiding DD/MM/YYYY birth date format (e.g. 14/05/1994)',
        () => {
          const inputEl = document.getElementById('input-dob') as HTMLInputElement | null;
          if (inputEl) {
            inputEl.focus();
            if (!profile.dob) {
              setProfile((prev) => ({ ...prev, dob: '14/05/1994' }));
            }
          }
          triggerFieldGuidance('field-dob');
          setChatMessages((prev) => [
            ...prev,
            {
              sender: 'agent',
              text: '[SCREEN CONTROL ACTION]: OmniCB Agent demonstrated entering valid DD/MM/YYYY date format.',
              time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            },
          ]);
        }
      );
    }, 200);
  };

  // Emergency Revoke Screen Control
  const revokeScreenControl = () => {
    setScreenControlStatus('revoked');
    setAgentCursor((prev) => ({ ...prev, visible: false }));
    playChime();
    setChatMessages((prev) => [
      ...prev,
      {
        sender: 'agent',
        text: '[CONTROL REVOKED]: Screen control returned exclusively to you. OmniCB Agent has reverted to passive observation mode.',
        time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      },
    ]);
  };

  // Grant Screen Control
  const grantScreenControl = () => {
    setScreenControlStatus('granted');
    playChime();
    setChatMessages((prev) => [
      ...prev,
      {
        sender: 'agent',
        text: '[SCREEN CONTROL GRANTED]: Dual-cursor collaboration active. You can revoke control anytime by clicking Revoke or pressing ESC.',
        time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      },
    ]);
  };

  const nomineeDob = parseNomineeDob(nomination.primaryDob);
  const allNominees = [
    // The primary nominee's age comes from the date of birth; until it is a real date the step is blocked, so 99 is only a placeholder.
    { name: nomination.primaryName || 'Nominee 1', relation: nomination.primaryRelation, share: nomination.primaryShare, age: nomineeDob.age ?? 99 },
    ...(nomination.hasSecondaryNominee ? [{ name: nomination.secondaryName || 'Nominee 2', relation: nomination.secondaryRelation, share: nomination.secondaryShare, age: nomination.secondaryAge }] : []),
    ...(nomination.hasSecondaryNominee ? nomination.additionalNominees.map((n, i) => ({ name: n.name || `Nominee ${i + 3}`, relation: n.relation, share: n.share, age: n.age })) : []),
  ];
  const nomineeTotalShare = allNominees.reduce((sum, n) => sum + (Number(n.share) || 0), 0);
  const anyMinorNominee = allNominees.some((n) => n.age < 18);
  nominationRef.current = nomination;
  const nomineeSummary = allNominees.map((n) => `${n.name} (${n.relation}, ${n.share}%)`).join(', ');

  // Per-step validation. A step is complete only when every item below is clean.
  const dobMatch = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(profile.dob.trim());
  const dobDate = dobMatch ? new Date(Number(dobMatch[3]), Number(dobMatch[2]) - 1, Number(dobMatch[1])) : null;
  const dobReal = !!dobDate && dobDate.getDate() === Number(dobMatch![1]) && dobDate.getMonth() === Number(dobMatch![2]) - 1;
  const applicantAge = dobReal && dobDate ? Math.floor((Date.now() - dobDate.getTime()) / (365.25 * 24 * 3600 * 1000)) : null;
  const anyRiderSelected = Object.values(selectedRiders).some(Boolean) || lifeStageEscalator;
  const noRidersEffective = noRiders && !anyRiderSelected;
  const stepIssues: Record<number, Array<{ id: string; msg: string }>> = {
    1: [
      ...(profile.fullName.trim().length < 2 ? [{ id: 'field-full-name', msg: 'Enter your full legal name.' }] : []),
      ...(applicantAge === null ? [{ id: 'field-dob', msg: 'Enter your date of birth as DD/MM/YYYY.' }]
        : applicantAge < 18 || applicantAge > 65 ? [{ id: 'field-dob', msg: 'This demo product covers ages 18 to 65.' }] : []),
      ...(!profile.gender ? [{ id: 'field-gender', msg: 'Choose your gender.' }] : []),
      ...(!profile.annualIncome ? [{ id: 'field-annual-income', msg: 'Enter your annual income.' }] : []),
      ...(industry !== 'lending' && profile.isSmoker === null ? [{ id: 'field-smoking', msg: 'Say whether you use tobacco.' }] : []),
      ...(!profile.city.trim() ? [{ id: 'input-city', msg: 'Enter your city.' }] : []),
      ...(!/^\d{6}$/.test(profile.pincode.trim()) ? [{ id: 'input-pincode', msg: 'Enter your 6-digit PIN code.' }] : []),
      ...pendingApprovals
        .filter((a) => a.key !== 'nominee')
        .map((a) => ({ id: 'field-approvals', msg: `Confirm or undo what the agent entered: ${a.label} = ${approvalSummary(a.key)}.` })),
      ...docDiscrepancies.map((d) => ({
        id: 'field-discrepancies',
        msg: `${d.label} differs: you typed "${d.typed}", the ${d.source} shows "${d.fromDocument}". Choose which is correct.`,
      })),
      ...(!/^\d{12}$/.test(profile.aadhaarNumber) ? [{ id: 'field-identity', msg: 'Enter your 12-digit Aadhaar number (type it, or scan a sample document).' }] : []),
      ...(!/^[A-Z]{5}\d{4}[A-Z]$/.test(profile.panNumber) ? [{ id: 'field-identity', msg: 'Enter your PAN (like ABCDE1234F).' }] : []),
      ...(!/^[6-9]\d{9}$/.test(profile.mobileNumber) ? [{ id: 'field-identity', msg: 'Enter your 10-digit mobile number.' }] : []),
    ],
    2: !anyRiderSelected && !noRidersEffective
      ? [{ id: 'card-no-riders', msg: 'Choose at least one rider, or tick "I do not want any riders".' }]
      : [],
    3: [
      ...pendingApprovals
        .filter((a) => a.key === 'nominee')
        .map((a) => ({ id: 'nomination-section', msg: `Confirm or undo what the agent entered: ${a.label} = ${approvalSummary(a.key)}.` })),
      // A loan's co-applicant/next-of-kin is optional (unlike an insurance policy's nominee), so lending
      // never requires a name or a 100%-share total here; anything the customer does fill in still validates.
      ...(industry !== 'lending' && !nomination.primaryName.trim() ? [{ id: 'nomination-section', msg: 'Name your primary nominee.' }] : []),
      ...((industry !== 'lending' || nomination.primaryDob.trim()) && nomineeDob.error ? [{ id: 'input-nominee-dob', msg: nomineeDob.error }] : []),
      ...(nomination.hasSecondaryNominee && !nomination.secondaryName.trim() ? [{ id: 'nomination-section', msg: 'Name the second nominee.' }] : []),
      ...(nomination.hasSecondaryNominee && nomination.additionalNominees.some((n) => !n.name.trim()) ? [{ id: 'nomination-section', msg: 'Name every additional nominee.' }] : []),
      ...(industry !== 'lending' && nomineeTotalShare !== 100 ? [{ id: 'nomination-section', msg: `Nominee shares add up to ${nomineeTotalShare}%; they must total 100%.` }] : []),
      ...(anyMinorNominee && !nomination.appointeeName.trim() ? [{ id: 'nomination-section', msg: 'A nominee under 18 needs an adult appointee.' }] : []),
    ],
    4: [...(!underwriting.section45Consent ? [{ id: 'field-section-45', msg: 'Tick the Section 45 declaration.' }] : [])],
  };
  const maxReachableStep = [1, 2, 3, 4].find((n) => stepIssues[n].length > 0) ?? 5;
  stepGateRef.current = { issues: stepIssues, maxReachable: maxReachableStep };

  // What the signature covers: change any of it after signing and the signature no longer counts.
  const proposalFingerprint = JSON.stringify({
    name: profile.fullName,
    dob: profile.dob,
    income: profile.annualIncome,
    smoker: profile.isSmoker,
    cover: baseSumAssured,
    riders: selectedRiders,
    ciTier,
    atpdOption,
    lifeStageEscalator,
    nominees: nomineeSummary,
    mwpa: nomination.mwpaTrustEnabled,
    premium: totalMonthlyPayable,
  });
  const esignValid = Boolean(esign.signedAt) && esign.fingerprint === proposalFingerprint;
  const paymentValid = payment.status === 'paid' && payment.amount === totalMonthlyPayable;

  const sha256Hex = async (text: string): Promise<string> => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
  };

  // Demo e-sign now has a simulated OTP step (requestEsignOtp -> verifyEsignOtp) instead of signing the
  // moment the name is typed: closer to a real Aadhaar e-sign flow, still clearly marked as a demo since
  // there is no real SMS and the code is shown right on screen rather than sent anywhere.
  const requestEsignOtp = () => {
    const typed = esign.typedName.trim().replace(/\s+/g, ' ');
    const expected = (profile.fullName || '').trim().replace(/\s+/g, ' ');
    const fail = (error: string) => setEsign((e) => ({ ...e, error }));
    if (!esign.consent) return fail('Please tick the declaration first.');
    if (!expected) return fail('Add your full name in Step 1 first.');
    if (typed.toLowerCase() !== expected.toLowerCase()) return fail(`Type your name exactly as it is on the form: ${expected}`);
    const code = String(Math.floor(100000 + Math.random() * 900000));
    setEsign((e) => ({ ...e, otpCode: code, otpInput: '', otpError: null, error: null }));
    setChatMessages((prev) => [...prev, { sender: 'agent', text: `A one-time code was sent for your e-sign (demo: no real SMS, so it is shown on screen here: ${code}). Enter it to sign.`, time: stampNow() }]);
    track('esign_otp_sent', { step: activeStep, lang: selectedLanguage });
  };

  const verifyEsignOtp = async () => {
    if (!esign.otpCode) return;
    const typed = esign.typedName.trim().replace(/\s+/g, ' ');
    if (esign.otpInput.trim() !== esign.otpCode) {
      setEsign((e) => ({ ...e, otpError: 'Incorrect code. Check it and try again, or resend.' }));
      return;
    }
    const signedAt = new Date().toISOString();
    try {
      const hash = await sha256Hex(`${proposalFingerprint}|${typed}|${signedAt}`);
      setEsign((e) => ({ ...e, signedAt, hash, fingerprint: proposalFingerprint, error: null, otpError: null, otpCode: null }));
      setChatMessages((prev) => [...prev, { sender: 'agent', text: `${industry === 'lending' ? 'Loan agreement' : 'Proposal'} e-signed by ${typed} after OTP verification (demo e-sign: not legally binding). You can pay the first ${industry === 'lending' ? 'EMI' : 'premium'} now.`, time: stampNow() }]);
      track('esign_signed', { step: activeStep, lang: selectedLanguage });
    } catch {
      setEsign((e) => ({ ...e, otpError: 'Signing needs a secure (HTTPS) page. Open the app over HTTPS or on localhost.' }));
    }
  };

  const payFirstPremium = () => {
    if (!esignValid || payment.status === 'processing') return;
    const amount = totalMonthlyPayable;
    setPayment((p) => ({ ...p, status: 'processing' }));
    track('payment_submitted', { step: activeStep, lang: selectedLanguage, meta: { mode: payment.mode } });
    setTimeout(() => {
      const txnId = `NEXA-TXN-${Math.floor(100000000 + Math.random() * 900000000)}`;
      setPayment((p) => ({ ...p, status: 'paid', txnId, paidAt: new Date().toISOString(), amount }));
      setChatMessages((prev) => [...prev, { sender: 'agent', text: `First ${industry === 'lending' ? 'EMI' : 'premium'} of ₹${amount} received (demo checkout: no real money moved). Transaction ${txnId}. You can ${industry === 'lending' ? 'disburse your loan' : 'issue your policy'} now.`, time: stampNow() }]);
      track('payment_succeeded', { step: activeStep, lang: selectedLanguage, meta: { mode: payment.mode } });
      markLeadStatus(draftId, 'converted');
    }, 1500);
  };

  const buildPolicyCardInput = () => ({
    policyholder: profile.fullName || 'Rahul Shankar Sharma',
    sumAssured: baseSumAssured === '1cr' ? 'Rs 1 Crore' : baseSumAssured === '1.5cr' ? 'Rs 1.5 Crore' : 'Rs 2 Crore',
    term: '30 years',
    riders: [
      selectedRiders.criticalIllness && `Critical Illness ${ciTier === 'tier1' ? 'Rs 10 Lakh' : ciTier === 'tier3' ? 'Rs 50 Lakh' : 'Rs 25 Lakh'}`,
      selectedRiders.accidentalDeath && 'Accidental Cover',
      selectedRiders.waiverOfPremium && 'Waiver of Premium',
    ].filter(Boolean) as string[],
    monthlyPremium: `Rs ${totalMonthlyPayable}`,
    nominee: nomination.primaryName ? nomineeSummary : null,
  });

  // Session-worker prefetch: Muse Image renders the policy card while the customer is still on the last step,
  // so it is already there at issuance instead of 10–20 s later.
  useEffect(() => {
    if (activeStep < 4) return;
    const policy = buildPolicyCardInput();
    const key = JSON.stringify(policy);
    if (policyCardKeyRef.current === key) return;
    policyCardKeyRef.current = key;
    let cancelled = false;
    setPolicyCard({ status: 'generating', dataUrl: null, ms: null });
    (async () => {
      try {
        const res = await fetch('/api/policy-card', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ policy }) });
        const data = await res.json();
        if (!res.ok || !data.dataUrl) throw new Error(data.error || `HTTP ${res.status}`);
        if (!cancelled) setPolicyCard({ status: 'ready', dataUrl: data.dataUrl, ms: data.ms });
      } catch (e: any) {
        if (!cancelled) setPolicyCard({ status: 'error', dataUrl: null, ms: null, error: e?.message || String(e) });
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeStep, profile.fullName, baseSumAssured, selectedRiders, ciTier, totalMonthlyPayable, nomination.primaryName, nomination.primaryRelation, nomination.primaryShare]);

  // The server runs a different agent per tab (own prompt, knowledge base and voice), so keep it matching the
  // visible tab: on connect, and whenever the customer switches. A switch during a live session is introduced once.
  useEffect(() => {
    const agent = agentRef.current;
    if (!isListeningVoice || !agent || !agent.isOpen) {
      introducedModeRef.current = null;
      return;
    }
    agent.setMode(mode);
    if (introducedModeRef.current !== null && introducedModeRef.current !== mode) {
      const line =
        mode === 'guardian'
          ? `I'm Integrity Guardian, the independent reviewer. I explain your ${industry === 'lending' ? 'loan agreement' : 'policy document'} and flag anything worth querying. I never change your application.`
          : 'Back with the co-browsing agent. Tell me what to fill in next.';
      // No separate manually-pushed chat bubble here (removed 26 Nov 2026): speakText's natural:true asks the
      // model to convey this in its own words (not word for word), and that paraphrased reply already lands in
      // the transcript through the normal reply-handling path -- the exact same duplicate-announcement pattern
      // already fixed once this session for the connect-time greeting (see maybeSpeakAgentWelcome), just on the
      // mode-switch introduction instead.
      speakText(line, selectedLanguage, undefined, { natural: true });
    }
    introducedModeRef.current = mode;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, isListeningVoice]);

  // Refresh the picture every 45 s while a session is live, so it is never older than the agent's 90 s limit.
  const [shotTick, setShotTick] = useState(0);
  useEffect(() => {
    if (!isListeningVoice) return;
    const id = window.setInterval(() => setShotTick((n) => n + 1), 45_000);
    return () => window.clearInterval(id);
  }, [isListeningVoice]);

  // Visual grounding: send Muse Spark a JPEG of the form area when the step changes while the agent is live.
  useEffect(() => {
    const el = formBodyRef.current;
    if (!el || !isListeningVoice || isSharingPaused || mode === 'guardian') return; // the reviewer never receives form pictures
    let cancelled = false;
    const step = activeStep;
    const t = setTimeout(async () => {
      try {
        // Identity-number fields (data-sensitive) are left out of the picture, even if one has focus.
        const dataUrl = await toJpeg(el, {
          quality: 0.6,
          pixelRatio: 0.6,
          backgroundColor: '#ffffff',
          cacheBust: false,
          // Embedding web fonts fails in Firefox (the picture then never reaches the agent); the system font is fine for the agent.
          skipFonts: true,
          filter: (node) => !(node instanceof HTMLElement && node.dataset.sensitive === 'true'),
        });
        if (!cancelled && dataUrl.length < 1_800_000) {
          agentRef.current?.sendScreenshot(dataUrl);
          setAgentView({ frameDataUrl: dataUrl, sentAt: Date.now(), step });
        }
      } catch (e) {
        console.warn('viewport screenshot failed', e);
      }
    }, 700);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [activeStep, isListeningVoice, isSharingPaused, shotTick, mode]);

  // The agent cursor is positioned in viewport pixels; a step change replaces the DOM under it.
  useEffect(() => {
    setAgentCursor((prev) => (prev.visible ? { ...prev, visible: false } : prev));
    setSpotlightedElementId(null);
  }, [activeStep]);

  // Funnel telemetry: a session's furthest step reached, so the admin view can see where customers drop off.
  useEffect(() => {
    track('step_reached', { step: activeStep, lang: selectedLanguage });
  }, [activeStep]);

  useEffect(() => {
    if (mode === 'guardian') track('guardian_opened', { step: activeStep, lang: selectedLanguage });
  }, [mode]);

  // Keep what the long-lived agent callbacks need current (every render).
  useEffect(() => {
    latestRef.current = { applyAction: applyAgentAction, lang: selectedLanguage, screenState: getLiveScreenSnapshot, activeStep };
    // Dev only: lets a browser test drive the agent cursor without a live voice session.
    if (process.env.NODE_ENV !== 'production') (window as any).__coverpilot = latestRef;
    voicePersonaRef.current = selectedVoicePersona;
    accentRef.current = englishAccent;
    devRef.current = showDevPanel;
  });

  // Persona or accent change -> the server switches the Google voice for the next sentence.
  useEffect(() => {
    agentRef.current?.setVoice(selectedVoicePersona, englishAccent);
  }, [selectedVoicePersona, englishAccent]);

  // The live form state is part of the LLM prompt: push it to the agent whenever it changes,
  // unless the customer paused sharing.
  const screenStateTimer = useRef<number | null>(null);
  const screenStateKeyRef = useRef('');
  useEffect(() => {
    if (isSharingPaused) return;
    // Typing (profile, nominee fields, focus) is coalesced for 300 ms so a full snapshot is not sent on every keystroke.
    // Anything else (step, Confirm/Undo, discrepancies, checkout, Guardian progress, sharing resumed) is sent at once:
    // the agent must see a Confirm the customer pressed before its next turn, and an immediate send carries the latest typing too.
    const promptKey = JSON.stringify([
      activeStep, baseSumAssured, selectedRiders, underwriting, ciTier, atpdOption, lifeStageEscalator, terminalIllnessCover,
      pendingApprovals.map((p) => [p.key, p.applied]), docDiscrepancies, esignValid, paymentValid, showTermsDrawer, highlightedClause,
      mode, guardianSection, reviewedSections, guardianReview.status, guardianReview.checks, noRiders,
    ]);
    const send = () => {
      screenStateTimer.current = null;
      agentRef.current?.sendScreenState(getLiveScreenSnapshot());
    };
    if (screenStateTimer.current !== null) window.clearTimeout(screenStateTimer.current);
    if (promptKey !== screenStateKeyRef.current) {
      screenStateKeyRef.current = promptKey;
      send();
      return;
    }
    screenStateTimer.current = window.setTimeout(send, 300);
    return () => {
      if (screenStateTimer.current !== null) window.clearTimeout(screenStateTimer.current);
    };
    // Everything in getLiveScreenSnapshot() must be listed below, or the agent keeps working from stale state: it kept
    // saying a Confirm was pending after the customer had pressed it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeStep, profile, baseSumAssured, selectedRiders, underwriting, currentFocusedField, nomination, ciTier, atpdOption, lifeStageEscalator, terminalIllnessCover, isSharingPaused, pendingApprovals, docDiscrepancies, esignValid, paymentValid, showTermsDrawer, highlightedClause, mode, guardianSection, reviewedSections, guardianReview.status, guardianReview.checks, noRiders]);

  // Tear the live session down if the component unmounts.
  useEffect(() => {
    return () => {
      agentRef.current?.stop();
      localAudioRef.current?.pause();
    };
  }, []);

  const currentGuidanceItem = GUIDANCE_CONTENT[activeGuidanceKey] || GUIDANCE_CONTENT['field-full-name'];

  // Exactly which form details go to Muse Spark (shown in the sidebar widget and the full-size frame modal).
  const agentDetailLines = [
    `Step ${activeStep} of 5`,
    `Cover: ${baseSumAssured === '1cr' ? '₹1 Cr' : baseSumAssured === '1.5cr' ? '₹1.5 Cr' : '₹2 Cr'}`,
    `Riders: ${[selectedRiders.criticalIllness && 'Critical Illness', selectedRiders.accidentalDeath && 'Accidental', selectedRiders.waiverOfPremium && 'Waiver', selectedRiders.hospitalCash && 'Hospital Cash'].filter(Boolean).join(', ') || 'none'}`,
    `Name: ${profile.fullName || '—'} · DOB: ${profile.dob || '—'}`,
    `Income: ${profile.annualIncome ? incomeRangeLabel(profile.annualIncome) : '—'} · Pincode: ${profile.pincode || '—'}`,
    `Nominees: ${nomination.primaryName ? nomineeSummary : '—'}`,
  ];
  const agentFrameLabel = isSharingPaused
    ? 'paused'
    : agentView.sentAt
    ? `updated ${new Date(agentView.sentAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
    : 'nothing sent yet';

  const downloadCase = (c: CaseRecord) => {
    const blob = new Blob([JSON.stringify(c, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${c.caseId}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const pageContent = (
    <div className="min-h-screen lg:h-screen lg:overflow-hidden bg-[#f8fafc] text-[#0f172a] flex flex-col font-sans">
      
      {entry === 'choose' && (
        <div className="fixed inset-0 z-[60] bg-[#f8fafc] overflow-y-auto" id="entry-chooser">
          <div className="min-h-full flex flex-col items-center justify-center gap-6 px-4 py-8">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/brand/velox-coverpilot-mark.png" alt="CoverPilot by Velox AI" className="w-32 rounded-3xl shadow-lg" />
            <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-500">
              <span className="size-1.5 rounded-full bg-[#DA291C]" />
              <span>CoverPilot by Velox AI</span>
            </div>
            {/* Resuming a saved proposal does not need an industry pre-picked: applyDraft() restores the saved
                industry along with everything else, so this stays reachable before either tile is clicked too. */}
            <button
              id="entry-resume-other"
              onClick={() => {
                setResumeError('');
                setRemoteError('');
                setSavedProposals(readIndex());
                setShowResumePanel(true);
              }}
              className="text-xs font-semibold text-[#DA291C] underline"
            >
              Resume a saved application (on this or another device)
            </button>
            {homeStep === 1 && (
              <>
                <div className="text-center">
                  <h1 className="text-xl font-bold text-[#111827]">Which would you like to explore?</h1>
                  <p className="text-sm text-slate-500">{LENDING_DEMO_ENABLED ? 'One voice assistant, two demo products. You can switch any time from here.' : 'One voice assistant for your life insurance proposal.'}</p>
                </div>
                <div className={`grid gap-4 w-full ${LENDING_DEMO_ENABLED ? 'grid-cols-1 sm:grid-cols-2 max-w-3xl' : 'grid-cols-1 max-w-md'}`} data-testid="industry-tiles">
                  <button
                    id="industry-tile-insurance"
                    onClick={() => {
                      setIndustry('insurance');
                      setBaseSumAssured('1.5cr');
                      setHomeStep(2);
                    }}
                    className="group flex flex-col items-start justify-start text-left rounded-2xl border-2 border-slate-200 hover:border-[#DA291C] bg-white p-6 shadow-sm hover:shadow-md transition-all"
                  >
                    <span className="flex size-10 items-center justify-center rounded-xl bg-[#FEECEB] text-[#DA291C] group-hover:bg-[#DA291C] group-hover:text-white transition-colors">
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                        <path d="M12 2.5 4.5 5.5V11c0 5.25 3.3 9.15 7.5 10.5 4.2-1.35 7.5-5.25 7.5-10.5V5.5L12 2.5Z" stroke="currentColor" strokeWidth="1.75" strokeLinejoin="round" />
                        <path d="m9 12 2 2 4-4.5" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </span>
                    <div className="mt-3 text-[11px] font-bold uppercase tracking-wide text-slate-500">Insurance</div>
                    <div className="text-base font-bold text-[#0f172a]">Life insurance policy</div>
                    <p className="mt-1 text-sm text-slate-600">
                      Apply for a term life policy, or have Integrity Guardian review a proposed policy against IRDAI rules and your application.
                    </p>
                    <span className="mt-3 inline-block text-sm font-semibold text-[#DA291C]">Explore insurance →</span>
                  </button>
                  {LENDING_DEMO_ENABLED && (
                  <button
                    id="industry-tile-lending"
                    onClick={() => {
                      setIndustry('lending');
                      // The loan-amount tier (baseSumAssured) is reused from the insurance cover tiers
                      // (see loanApplicationFacts()) and otherwise keeps whatever the insurance flow left
                      // it at. Its '1.5cr' default (₹7,50,000) would mismatch the lending sample
                      // documents' fixed ₹5,00,000 loan amount on every fresh session, so pin it to the
                      // matching tier here, before any application work has started.
                      setBaseSumAssured('1cr');
                      setHomeStep(2);
                    }}
                    className="flex flex-col items-start justify-start text-left rounded-2xl border-2 border-slate-200 hover:border-[#DA291C] bg-white p-5 shadow-sm transition-colors"
                  >
                    <div className="text-[11px] font-bold uppercase tracking-wide text-slate-500">Lending</div>
                    <div className="text-base font-bold text-[#0f172a]">Personal loan</div>
                    <p className="mt-1 text-sm text-slate-600">
                      Apply for a personal loan, or have Integrity Guardian review a proposed loan agreement against your application.
                    </p>
                    <span className="mt-3 inline-block text-sm font-semibold text-[#DA291C]">Explore lending →</span>
                  </button>
                  )}
                </div>
                <div className="w-full max-w-3xl rounded-2xl border border-slate-200/80 bg-gradient-to-b from-slate-50 to-white p-5 text-center">
                  <div className="flex items-center justify-center gap-2">
                    {MODEL_PROVIDER_PUBLIC === 'vertex' && (
                      <span className="flex items-center gap-1 rounded-full bg-white px-1.5 py-1 shadow-sm ring-1 ring-slate-200">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src="/brand/gemini-spark.svg" alt="" width={18} height={18} className="shrink-0" />
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src="/brand/google-g.svg" alt="" width={18} height={18} className="shrink-0" />
                      </span>
                    )}
                    <span className="text-xs font-semibold text-slate-700">{wording('runtimeTitle')}</span>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center justify-center gap-1.5">
                    {runtimeStrip().split(' · ').map((m) => (
                      <span key={m} className="rounded-full border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600">{m}</span>
                    ))}
                  </div>
                  <div className="mt-3 flex flex-wrap items-center justify-center gap-1.5">
                    {'Review → Resolve → Regenerate → Review again'.split(' → ').map((step, i, steps) => (
                      <span key={step} className="flex items-center gap-1.5">
                        <span className="rounded-full bg-slate-100 px-2.5 py-1 text-[11px] font-medium text-slate-600">{step}</span>
                        {i < steps.length - 1 && <span className="text-slate-300" aria-hidden="true">→</span>}
                      </span>
                    ))}
                  </div>
                </div>
              </>
            )}

            {homeStep === 2 && (
              <>
                <button
                  onClick={() => setHomeStep(1)}
                  className="text-xs font-semibold text-slate-500 hover:text-[#0f172a] self-start sm:self-center"
                >
                  ← Change industry ({industry === 'lending' ? 'Lending' : 'Insurance'})
                </button>
                <div className="text-center">
                  <h1 className="text-xl font-bold text-[#111827]">What would you like to do?</h1>
                  <p className="text-sm text-slate-500">One voice assistant, two ways to help. Demo product, not a real {industry === 'lending' ? 'lender' : 'insurer'}.</p>
                  <p className="mt-1 text-xs font-semibold text-slate-500" data-testid="hackathon-tag">
                    {industry === 'lending' ? wording('buildTag').replace('fictional insurer', 'fictional lender') : wording('buildTag')}
                  </p>
                </div>
                {pendingResume && (
                  <div className="rounded-xl border border-slate-300 bg-slate-50 px-3 py-2 text-xs text-slate-700 flex flex-wrap items-center gap-2">
                    <span>
                      You have a saved application <strong className="font-mono">{pendingResume.id}</strong> (step {pendingResume.step}).
                    </span>
                    <button
                      onClick={async () => {
                        if (await applyDraft(pendingResume.id)) {
                          setMode('cobrowse');
                          setEntry('done');
                        }
                      }}
                      className="px-3 py-1 rounded-lg bg-[#DA291C] hover:bg-[#B91C1C] text-white font-semibold"
                    >
                      Resume it
                    </button>
                  </div>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 w-full max-w-3xl">
                  <button
                    id="entry-new-policy"
                    onClick={() => {
                      setMode('cobrowse');
                      setEntry('done');
                    }}
                    className="flex flex-col items-start justify-start text-left rounded-2xl border-2 border-slate-200 hover:border-[#DA291C] bg-white p-5 shadow-sm transition-colors"
                  >
                    <div className="text-[11px] font-bold uppercase tracking-wide text-slate-500">Co-browsing agent</div>
                    <div className="text-base font-bold text-[#0f172a]">{industry === 'lending' ? 'Apply for a loan' : 'Start a new policy'}</div>
                    <p className="mt-1 text-sm text-slate-600">
                      The voice assistant explains each question and fills your application with you, step by step. You only click where a declaration, signature or payment is yours to make.
                    </p>
                    <span className="mt-3 inline-block text-sm font-semibold text-[#DA291C]">Co-browse my application →</span>
                  </button>
                  <button
                    id="entry-review-policy"
                    onClick={() => {
                      setMode('guardian');
                      setEntry('done');
                      // The transcript opens with the Guardian's own introduction, not the co-browsing agent's.
                      setChatMessages([
                        {
                          sender: 'agent',
                          role: 'guardian',
                          text: industry === 'lending'
                            ? `${OPENING('guardian', 'lending', 'en')} ${WHAT_I_DO.guardian.lending.en} Load a loan agreement and press Run Integrity Guardian, or connect the live voice session to ask me directly.`
                            : `${OPENING('guardian', 'insurance', 'en')} ${WHAT_I_DO.guardian.insurance.en} Load a policy and press Run Integrity Guardian, or connect the live voice session to ask me directly.`,
                          time: 'Just now',
                        },
                      ]);
                    }}
                    className="flex flex-col items-start justify-start text-left rounded-2xl border-2 border-transparent bg-[#0f172a] hover:bg-[#1e293b] p-5 shadow-sm transition-colors"
                  >
                    <div className="text-[11px] font-bold uppercase tracking-wide text-white">Independent reviewer · Integrity Guardian</div>
                    <div className="text-base font-bold text-white">{industry === 'lending' ? 'Review my loan agreement' : 'Review a policy'}</div>
                    <p className="mt-1 text-sm text-slate-300">
                      Review a proposed {industry === 'lending' ? 'loan agreement' : 'policy'} (this demo uses sample documents). Integrity Guardian explains it section by section, checks it against your application and the rules, and answers every question with page references.
                    </p>
                    <span className="mt-3 inline-block text-sm font-semibold text-red-400">{industry === 'lending' ? 'Review my loan agreement →' : 'Review my policy →'}</span>
                  </button>
                </div>
                <div className="w-full max-w-3xl rounded-2xl border border-slate-200/80 bg-gradient-to-b from-slate-50 to-white p-5 text-center">
                  <div className="flex items-center justify-center gap-2">
                    {MODEL_PROVIDER_PUBLIC === 'vertex' && (
                      <span className="flex items-center gap-1 rounded-full bg-white px-1.5 py-1 shadow-sm ring-1 ring-slate-200">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src="/brand/gemini-spark.svg" alt="" width={18} height={18} className="shrink-0" />
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src="/brand/google-g.svg" alt="" width={18} height={18} className="shrink-0" />
                      </span>
                    )}
                    <span className="text-xs font-semibold text-slate-700">{wording('runtimeTitle')}</span>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center justify-center gap-1.5">
                    {runtimeStrip().split(' · ').map((m) => (
                      <span key={m} className="rounded-full border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600">{m}</span>
                    ))}
                  </div>
                  <div className="mt-3 flex flex-wrap items-center justify-center gap-1.5">
                    {'Review → Resolve → Regenerate → Review again'.split(' → ').map((step, i, steps) => (
                      <span key={step} className="flex items-center gap-1.5">
                        <span className="rounded-full bg-slate-100 px-2.5 py-1 text-[11px] font-medium text-slate-600">{step}</span>
                        {i < steps.length - 1 && <span className="text-slate-300" aria-hidden="true">→</span>}
                      </span>
                    ))}
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* 2. Main NexaSure Header */}
      <header className="shrink-0 bg-white border-b border-slate-200 z-30">
        <div className="w-full px-4 lg:px-6 py-1.5 flex flex-col items-start lg:flex-row lg:items-center justify-between gap-2 lg:gap-3">
          <div className="flex items-center gap-3 min-w-0">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/brand/velox-coverpilot-mark.png" alt="CoverPilot by Velox AI" width={44} height={44} className="h-11 w-auto rounded-lg shadow-sm" />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-2">
                <span className="text-lg font-bold tracking-tight text-[#111827]">{industry === 'lending' ? 'Lendara' : 'NexaSure'}</span>
                <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-red-50 text-[#B91C1C] border border-red-200">
                  {industry === 'lending' ? 'Personal Loan' : 'Life Flexi Shield'}</span>
              </div>
              <p className="text-[11px] text-slate-500 truncate max-w-[36rem]">{industry === 'lending' ? 'AI-first digital lending company · Demo product, not a real lender' : 'AI-first digital insurance company · Demo product, not a real insurer'}</p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap lg:justify-end">
            {/* Language switcher */}
            <div className="flex items-center gap-0.5 bg-[#0f172a] p-0.5 rounded-full">
              {([['en', 'English'], ['hi', 'हिंदी'], ['mr', 'मराठी']] as const).map(([l, label]) => (
                <button
                  key={l}
                  onClick={() => handleLanguageChange(l)}
                  className={`px-2.5 py-1 rounded-full text-[11px] font-bold transition-all ${
                    selectedLanguage === l ? 'bg-white text-[#0f172a]' : 'text-white/70 hover:text-white'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            {/* Audio Unmute & Test Button */}
            <button
              onClick={testAndUnmuteAudio}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold transition-colors border border-slate-200"
              title="Click to enable sound and test voice"
            >
              <span>Test audio</span>
            </button>

            {/* Policy/Loan Evidence Drawer Toggle */}
            <button
              onClick={() => setShowEvidenceDrawer(true)}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold transition-colors border border-slate-200"
              title={`View verbatim ${industry === 'lending' ? 'RBI loan' : 'IRDAI policy'} clauses & verified citations`}
            >
              <span>{industry === 'lending' ? 'Loan Evidence' : 'Policy Evidence'}</span>
            </button>

            {/* Statutory Terms & Conditions Drawer Toggle */}
            <button
              id="btn-terms-conditions"
              onClick={() => setShowTermsDrawer(true)}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold transition-colors border border-slate-200"
              title={`View statutory Terms and Conditions & ${industry === 'lending' ? 'RBI borrower' : 'IRDAI consumer'} protections`}
            >
              <span>Terms & Conditions</span>
            </button>

            {/* Pause and resume: each application has its own code */}
            <span
              className="hidden xl:inline-flex items-center px-2 py-1 rounded-full bg-slate-100 text-slate-600 text-[11px] border border-slate-200"
              style={{ fontFamily: 'var(--font-mono-labels)' }}
              title={`This ${industry === 'lending' ? 'loan application' : 'proposal'}'s unique code`}
            >
              {draftId || '…'}
            </span>
            <button
              onClick={pauseProposal}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold transition-colors border border-slate-200"
              title={`Save this ${industry === 'lending' ? 'loan application' : 'proposal'} and stop the live session`}
            >
              <span>Pause</span>
            </button>
            <button
              onClick={() => {
                setSavedProposals(readIndex());
                setResumeError('');
                setShowResumePanel(true);
              }}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold transition-colors border border-slate-200"
              title={`Continue a paused ${industry === 'lending' ? 'loan application' : 'proposal'}`}
            >
              <span>Resume</span>
            </button>

            {/* Application Guardian Audit Certificate */}
            <button
              onClick={handleDownloadAuditCertificate}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold transition-colors border border-slate-200"
              title="Download verified compliance and disclosure audit certificate"
            >
              <span>Audit Certificate</span>
            </button>

          </div>
        </div>
      </header>

      {idlePaused && !isCoBrowsingConnected && (
        <div role="status" data-testid="idle-paused" className="shrink-0 mx-4 lg:mx-6 mt-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 flex flex-wrap items-center gap-2">
          <span>Session paused after 3 minutes of inactivity. Your conversation and form are kept.</span>
          <button data-testid="idle-resume" onClick={() => void connectCoBrowsingSession()} className="px-3 py-1 rounded-lg bg-[#DA291C] hover:bg-[#B91C1C] text-white font-semibold">
            Resume session
          </button>
        </div>
      )}

      {pendingResume && (
        <div role="alert" className="shrink-0 mx-4 lg:mx-6 mt-2 rounded-xl border border-slate-300 bg-slate-50 px-3 py-2 text-xs text-slate-700 flex flex-wrap items-center gap-2">
          <span>
            You have a saved application <strong className="font-mono">{pendingResume.id}</strong> (step {pendingResume.step}, saved {new Date(pendingResume.savedAt).toLocaleString()}).
          </span>
          <button onClick={() => applyDraft(pendingResume.id)} className="px-3 py-1 rounded-lg bg-[#DA291C] hover:bg-[#B91C1C] text-white font-semibold">Resume it</button>
          <button onClick={startNewProposal} className="px-3 py-1 rounded-lg bg-white border border-slate-300 font-semibold">Start a new {industry === 'lending' ? 'loan application' : 'proposal'}</button>
        </div>
      )}

      {(showResumePanel || pausedNote) && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/40 p-4" onClick={() => { if (pausedKey) return; setShowResumePanel(false); setPausedNote(null); }}>
          <div className="w-full max-w-md rounded-2xl bg-white p-4 shadow-xl text-sm text-slate-800" onClick={(e) => e.stopPropagation()}>
            {pausedNote ? (
              <>
                <h3 className="font-bold text-base mb-1">Proposal paused</h3>
                <p className="text-xs text-slate-600 mb-3">{pausedNote}</p>
                <div className="flex items-center justify-between gap-2">
                  <span data-testid="vault-id" className="font-mono text-base font-bold tracking-wider">{draftId}</span>
                  <button
                    onClick={() => navigator.clipboard?.writeText(draftId).catch(() => {})}
                    className="px-3 py-1 rounded-lg border border-slate-300 text-xs font-semibold"
                  >
                    Copy code
                  </button>
                </div>
                {pausedKey && (
                  <div className="mt-3 rounded-xl border border-amber-300 bg-amber-50 p-2.5">
                    <div className="text-xs font-semibold text-amber-900">Resume key (shown once)</div>
                    <div className="mt-1 flex items-center justify-between gap-2">
                      <span data-testid="vault-key" className="font-mono text-base font-bold tracking-wider text-amber-950">{pausedKey}</span>
                      <button
                        onClick={() => navigator.clipboard?.writeText(pausedKey).catch(() => {})}
                        className="px-3 py-1 rounded-lg border border-amber-400 bg-white text-xs font-semibold"
                      >
                        Copy key
                      </button>
                    </div>
                    <p className="mt-1.5 text-[11px] text-amber-900">
                      Saved encrypted: we cannot read it. This key cannot be recovered. Anyone with both the code and the key can open this draft, so keep the key private.
                    </p>
                  </div>
                )}
                <div className="mt-4 text-right">
                  <button
                    onClick={() => {
                      setPausedNote(null);
                      setPausedKey(null);
                    }}
                    className="px-4 py-1.5 rounded-lg bg-[#DA291C] hover:bg-[#B91C1C] text-white text-xs font-semibold"
                  >
                    {pausedKey ? 'I have saved the key' : 'Close'}
                  </button>
                </div>
              </>
            ) : (
              <>
                <h3 className="font-bold text-base mb-1">Resume an application</h3>
                <p className="text-xs text-slate-600 mb-2">Applications paused in this browser. Your ID numbers are kept sealed in this browser; signature and payment are never saved.</p>
                <ul className="mb-3 max-h-40 overflow-y-auto divide-y divide-slate-100">
                  {savedProposals.length === 0 && <li className="py-2 text-xs text-slate-500">Nothing saved yet.</li>}
                  {savedProposals.map((m) => (
                    <li key={m.id} className="py-1.5 flex items-center justify-between gap-2 text-xs">
                      <span>
                        <span className="font-mono font-bold">{m.id}</span>
                        <span className="text-slate-500"> · step {m.step} · {new Date(m.savedAt).toLocaleString()}</span>
                      </span>
                      <span className="flex gap-1.5">
                        <button onClick={() => applyDraft(m.id)} className="px-2 py-0.5 rounded-lg bg-[#DA291C] hover:bg-[#B91C1C] text-white font-semibold">Resume</button>
                        <button
                          onClick={() => {
                            deleteDraft(m.id);
                            setSavedProposals(readIndex());
                          }}
                          className="px-2 py-0.5 rounded-lg border border-slate-300"
                        >
                          Delete
                        </button>
                      </span>
                    </li>
                  ))}
                </ul>
                <div className="flex gap-2">
                  <input
                    value={resumeCode}
                    onChange={(e) => setResumeCode(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && resumeByCode()}
                    placeholder="Code, e.g. NXP-7KQ2M9XD"
                    className="flex-1 px-3 py-1.5 rounded-lg border border-slate-300 text-xs font-mono"
                  />
                  <button onClick={resumeByCode} className="px-3 py-1.5 rounded-lg bg-[#DA291C] hover:bg-[#B91C1C] text-white text-xs font-semibold">Resume</button>
                </div>
                {resumeError && <p className="mt-1 text-xs text-red-600">{resumeError}</p>}
                <div className="mt-4 border-t border-slate-200 pt-3">
                  <h4 className="text-sm font-bold">Resume on another device</h4>
                  <p className="text-xs text-slate-600 mb-2">Enter the application code and the resume key you were shown when you paused. The draft is decrypted in this browser; the server cannot read it.</p>
                  <div className="flex flex-col gap-2">
                    <input
                      data-testid="vault-resume-id"
                      value={remoteId}
                      onChange={(e) => setRemoteId(e.target.value)}
                      placeholder="Proposal code, e.g. NXP-7KQ2M9XD"
                      className="px-3 py-1.5 rounded-lg border border-slate-300 text-xs font-mono"
                    />
                    <input
                      data-testid="vault-resume-key"
                      value={remoteKey}
                      onChange={(e) => setRemoteKey(e.target.value)}
                      onKeyDown={(e) => e.key === 'Enter' && resumeRemote()}
                      placeholder="Resume key, e.g. 7KQ2M-9XDPA"
                      autoComplete="off"
                      className="px-3 py-1.5 rounded-lg border border-slate-300 text-xs font-mono"
                    />
                    <button
                      data-testid="vault-resume-button"
                      onClick={resumeRemote}
                      disabled={remoteBusy}
                      className="px-3 py-1.5 rounded-lg bg-[#DA291C] hover:bg-[#B91C1C] disabled:opacity-60 text-white text-xs font-semibold"
                    >
                      {remoteBusy ? 'Opening…' : 'Resume on another device'}
                    </button>
                    {remoteError && <p data-testid="vault-error" className="text-xs text-red-600">{remoteError}</p>}
                  </div>
                </div>
                <div className="mt-3 text-right">
                  <button onClick={() => setShowResumePanel(false)} className="px-3 py-1 rounded-lg border border-slate-300 text-xs">Close</button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* Co-Browsing Status Bar: session controls and dual-cursor screen control */}
      {isCoBrowsingConnected && (
        <div className={`shrink-0 bg-[#0f172a] text-white px-4 lg:px-6 py-1.5 border-b border-white/10 transition-all ${
          isScreenSharing && !isSharingPaused ? 'screen-share-active-border' : ''
        }`}>
          <div className="w-full flex flex-wrap items-center justify-between gap-3 text-xs">
            
            {/* Left: Stream Telemetry */}
            <div className="flex items-center gap-3">
              <div className="flex items-center gap-2">
                <span className={`size-2.5 rounded-full ${
                  !isScreenSharing || isSharingPaused ? 'bg-amber-400' : 'bg-red-500 animate-pulse'
                }`} />
                <span className="font-bold tracking-wide">
                  {isSharingPaused
                    ? 'Sharing paused'
                    : isScreenSharing
                    ? 'Live session'
                    : 'Not connected'}</span>
              </div>
              <span className="text-white/30 hidden md:inline">|</span>
              <span className="text-[11px] tabular-nums text-slate-300 hidden md:inline">
                {showDevPanel
                  ? `Agent ${agentState.toUpperCase()} • ${modelLabel(voiceTelemetry.asrModel) || roleLabel('asr')} realtime ASR • ${modelLabel(voiceTelemetry.sparkModel) || roleLabel('agent')} streaming • ${sessionTts === 'meta-mms' ? 'Meta MMS TTS (experimental)' : roleLabel('tts')} ${voiceTelemetry.ttsVoice ? `(${voiceTelemetry.ttsVoice})` : ''}`
                  : `Agent ${agentState === 'listening' ? 'listening' : agentState === 'thinking' ? 'thinking' : 'speaking'} • ${isSharingPaused ? 'sharing paused' : 'sharing this form'}`}</span>
            </div>

            {/* Right: Screen Control & Privacy Badges + Actions */}
            <div className="flex flex-wrap items-center gap-2">
              
              {/* Two-Way WebRTC Voice Track Badge & Push-to-Talk Toggle */}
              <button
                onClick={toggleVoiceListening}
                className={`px-3 py-1 rounded-full text-[11px] font-semibold border transition-all flex items-center gap-1.5 ${
                  isListeningVoice
                    ? 'bg-red-950 text-red-300 border-red-500 animate-pulse ring-2 ring-red-400'
                    : isSpeaking
                    ? 'bg-white/10 text-slate-200 border-white/20 ring-2 ring-white/20'
                    : 'bg-emerald-950/80 text-emerald-300 border-emerald-500/50 hover:bg-emerald-900/80'
                }`}
                title="Start or stop listening"
              >
                <span className={`size-2 rounded-full ${isListeningVoice ? 'bg-red-400 animate-ping' : isSpeaking ? 'bg-slate-300 animate-ping' : 'bg-emerald-400 animate-pulse'}`} />
                <span>{isListeningVoice
                    ? 'Listening'
                    : isSpeaking
                    ? 'Assistant speaking'
                    : 'Voice off'}</span>
              </button>

              {/* Zero-PII Privacy Filter Toggle */}
              <button
                onClick={() => setPrivacyShieldActive(!privacyShieldActive)}
                className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border transition-all flex items-center gap-1.5 ${
                  privacyShieldActive
                    ? 'bg-emerald-950/80 text-emerald-300 border-emerald-500/50'
                    : 'bg-red-950/80 text-red-300 border-red-500/50'
                }`}
                title={wording('shieldTitle')}
              >
                <span>{privacyShieldActive ? '' : ''}</span>
                <span>ID privacy shield: {privacyShieldActive ? 'ACTIVE' : 'OFF'}</span>
              </button>

              {/* Screen Control Status Pill */}
              <div className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border flex items-center gap-1.5 ${
                screenControlStatus === 'granted'
                  ? 'bg-white/10 text-white border-white/20'
                  : 'bg-white/10 text-slate-300 border-white/15'
              }`}>
                <span></span>
                <span>Control: {screenControlStatus === 'granted' ? `${agentLabel(mode)} Active` : 'User Exclusive'}</span>
              </div>

              {/* Pause / Resume Button */}
              <button
                onClick={() => setIsSharingPaused(!isSharingPaused)}
                className="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-white text-[11px] font-medium border border-white/20 transition-all"
              >
                {isSharingPaused ? 'Resume sharing' : 'Pause sharing'}
              </button>

              {/* Grant / Revoke Screen Control */}
              {screenControlStatus === 'granted' ? (
                <button
                  onClick={revokeScreenControl}
                  title="The agent can demonstrate field navigation. Click here or press ESC to reclaim control at any time."
                  className="px-3 py-1 rounded-lg bg-red-600/90 hover:bg-red-600 text-white text-[11px] font-bold border border-red-400/40 transition-all flex items-center gap-1"
                >
                  <span></span>
                  <span>Revoke Control</span>
                </button>
              ) : (
                <button
                  onClick={grantScreenControl}
                  className="px-3 py-1 rounded-lg bg-[#DA291C] hover:bg-[#B91C1C] text-white text-[11px] font-bold border border-red-400/40 transition-all flex items-center gap-1"
                >
                  <span></span>
                  <span>Grant Control</span>
                </button>
              )}

              {/* Disconnect Button */}
              <button
                onClick={() => disconnectCoBrowsingSession()}
                className="px-3 py-1 rounded-lg bg-red-700 hover:bg-red-800 text-white text-[11px] font-bold border border-red-500 transition-all flex items-center gap-1"
              >
                <span></span>
                <span>Disconnect</span>
              </button>
            </div>

          </div>
        </div>
      )}

      {/* Two capabilities, one agent */}
      <div role="tablist" aria-label="Agent mode" className="shrink-0 bg-white border-b border-slate-200 px-4 lg:px-6 pt-1.5 flex items-center gap-1.5 text-xs">
        {(
          [
            ['cobrowse', '1. Co-browse your application'],
            ['guardian', industry === 'lending' ? '2. Integrity Guardian: review your loan agreement' : '2. Integrity Guardian: review your proposed policy'],
          ] as const
        ).map(([m, label]) => (
          <button
            key={m}
            id={`mode-tab-${m}`}
            role="tab"
            aria-selected={mode === m}
            onClick={() => setMode(m)}
            className={`px-3 py-1.5 rounded-t-lg font-semibold border border-b-0 ${mode === m ? 'bg-white text-[#DA291C] border-slate-300 shadow-[inset_0_-2px_0_0_#DA291C]' : 'bg-slate-100 text-slate-500 border-transparent hover:text-slate-700'}`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* 3. Stepper Navigation */}
      <nav hidden={mode !== 'cobrowse'} className="shrink-0 bg-white border-b border-slate-200 px-4 lg:px-6 py-1">
        <div className="w-full flex items-center justify-between">
          <div className="flex items-center gap-2 sm:gap-4 overflow-x-auto text-xs py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            
            {/* Step 1 */}
            <button
              id="step-tab-1"
              aria-current={activeStep === 1 ? 'step' : undefined}
              onClick={() => goToStep(1)}
              className={`flex items-center gap-2 transition-all whitespace-nowrap ${
                activeStep === 1 ? 'text-[#DA291C] font-bold' : activeStep > 1 ? 'text-emerald-700 font-semibold' : 'text-slate-400'
              }`}
            >
              <span className={`size-6 rounded-full flex items-center justify-center text-xs font-bold ${
                activeStep > 1 ? 'bg-emerald-100 text-emerald-700 border border-emerald-300' : activeStep === 1 ? 'bg-[#DA291C] text-white' : 'bg-slate-100 text-slate-400 border border-slate-200'
              }`}>
                {activeStep > 1 ? '✓' : '1'}</span>
              <span>1. Profile & Eligibility</span>
            </button>

            <span className="text-slate-600">→</span>

            {/* Step 2 */}
            <button
              id="step-tab-2"
              aria-current={activeStep === 2 ? 'step' : undefined}
              onClick={() => goToStep(2)}
              className={`flex items-center gap-2 transition-all whitespace-nowrap ${
                activeStep === 2 ? 'text-[#DA291C] font-bold' : activeStep > 2 ? 'text-emerald-700 font-semibold' : 'text-slate-400'
              }`}
            >
              <span className={`size-6 rounded-full flex items-center justify-center text-xs font-bold ${
                activeStep > 2 ? 'bg-emerald-100 text-emerald-700 border border-emerald-300' : activeStep === 2 ? 'bg-[#DA291C] text-white' : 'bg-slate-100 text-slate-400 border border-slate-200'
              }`}>
                {activeStep > 2 ? '✓' : '2'}</span>
              <span>2. {industry === 'lending' ? 'Loan Amount & Tenure' : 'Cover & Riders'}</span>
            </button>

            <span className="text-slate-600">→</span>

            {/* Step 3 */}
            <button
              id="step-tab-3"
              aria-current={activeStep === 3 ? 'step' : undefined}
              onClick={() => goToStep(3)}
              className={`flex items-center gap-2 transition-all whitespace-nowrap ${
                activeStep === 3 ? 'text-[#DA291C] font-bold' : activeStep > 3 ? 'text-emerald-700 font-semibold' : 'text-slate-400'
              }`}
            >
              <span className={`size-6 rounded-full flex items-center justify-center text-xs font-bold ${
                activeStep > 3 ? 'bg-emerald-100 text-emerald-700 border border-emerald-300' : activeStep === 3 ? 'bg-[#DA291C] text-white' : 'bg-slate-100 text-slate-400 border border-slate-200'
              }`}>
                {activeStep > 3 ? '✓' : '3'}</span>
              <span>3. {industry === 'lending' ? 'Co-Applicant & Nominee' : 'Beneficiary & MWPA Trust'}</span>
            </button>

            <span className="text-slate-600">→</span>

            {/* Step 4 */}
            <button
              id="step-tab-4"
              aria-current={activeStep === 4 ? 'step' : undefined}
              onClick={() => goToStep(4)}
              className={`flex items-center gap-2 transition-all whitespace-nowrap ${
                activeStep === 4 ? 'text-[#DA291C] font-bold' : activeStep > 4 ? 'text-emerald-700 font-semibold' : 'text-slate-400'
              }`}
            >
              <span className={`size-6 rounded-full flex items-center justify-center text-xs font-bold ${
                activeStep > 4 ? 'bg-emerald-100 text-emerald-700 border border-emerald-300' : activeStep === 4 ? 'bg-[#DA291C] text-white' : 'bg-slate-100 text-slate-400 border border-slate-200'
              }`}>
                {activeStep > 4 ? '✓' : '4'}</span>
              <span>4. {industry === 'lending' ? 'Income & Employment' : 'Underwriting & Declarations'}</span>
            </button>

            <span className="text-slate-600">→</span>

            {/* Step 5 */}
            <button
              id="step-tab-5"
              aria-current={activeStep === 5 ? 'step' : undefined}
              onClick={() => goToStep(5)}
              className={`flex items-center gap-2 transition-all whitespace-nowrap ${
                activeStep === 5 ? 'text-[#DA291C] font-bold' : 'text-slate-400'
              }`}
            >
              <span className={`size-6 rounded-full flex items-center justify-center text-xs font-bold ${
                activeStep === 5 ? 'bg-[#DA291C] text-white' : 'bg-slate-100 text-slate-400 border border-slate-200'
              }`}>
                5</span>
              <span>5. {industry === 'lending' ? 'Loan Schedule & Terms' : 'Policy Schedule & Terms'}</span>
            </button>

          </div>

          <div className="hidden xl:block text-xs text-slate-500 shrink-0 ml-8 pl-6 border-l border-slate-200">
            {profile.fullName ? (
              <span>Applicant: <strong className="text-slate-800">{profile.fullName}</strong></span>
            ) : presenterMode ? null : (
              <span className="text-slate-400">Select a field to hear guidance</span>
            )}
          </div>
        </div>
      </nav>

      {/* 4. Main Page Layout */}
      <main className="flex-1 lg:min-h-0 w-full px-4 lg:px-6 py-2 flex flex-col gap-2 relative lg:overflow-hidden">

        {/* Co-Browsing Assist Invitation Banner */}
        {!isCoBrowsingConnected && !dismissOffer && (
          <div className="shrink-0 px-3 py-2 rounded-xl bg-[#0f172a] text-white flex flex-col lg:flex-row items-start lg:items-center justify-between gap-2 lg:gap-3 shadow-sm border border-white/10 animate-fade-in">
            <div className="flex flex-wrap items-center gap-2 lg:gap-3 min-w-0">
              <div className="size-8 rounded-lg bg-white/10 flex items-center justify-center text-[11px] font-bold border border-white/15 shrink-0">
                OB
              </div>
              <h3 className="text-sm font-bold tracking-tight text-white shrink-0">Need assistance with your {industry === 'lending' ? 'loan application' : 'proposal'}?</h3>
              <span className="text-[11px] px-2 py-0.5 rounded-md bg-white/10 text-slate-200 font-medium border border-white/15 shrink-0">
                Live voice assistant</span>
              <p
                className="text-xs text-slate-300 truncate hidden xl:block"
                title={`Talk to the assistant while you fill in the form. It explains ${industry === 'lending' ? 'add-ons' : 'riders'}, income tiers and clauses, and can fill fields for you with your consent.`}
              >
                Talk to the assistant while you fill in the form. It explains {industry === 'lending' ? 'add-ons' : 'riders'}, income tiers and clauses, and can fill fields for you with your consent.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 lg:shrink-0">
              <button
                onClick={connectCoBrowsingSession}
                disabled={isConnecting}
                className="px-4 py-1.5 rounded-lg bg-white hover:bg-red-50 text-[#B91C1C] font-semibold text-xs transition-colors flex items-center gap-2"
              >
                <span>Accept and start co-browsing</span>
              </button>
              <button
                onClick={() => setDismissOffer(true)}
                className="px-3 py-1.5 rounded-lg bg-transparent hover:bg-white/10 text-slate-200 font-medium text-xs border border-white/20 transition-colors"
              >
                Fill manually
              </button>
            </div>
          </div>
        )}

        <div className="flex-1 lg:min-h-0 grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_clamp(340px,30%,440px)] gap-3">
        {/* Form Body (8 Columns): scrolls on its own */}
        <div ref={formBodyRef} className="@container lg:min-h-0 lg:overflow-y-auto lg:pr-2 flex flex-col gap-4">

          {stepNotice && stepNotice.step === activeStep && stepIssues[activeStep]?.length > 0 && (
            <div role="alert" className="shrink-0 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              <strong>Finish this step before moving on:</strong>
              <ul className="list-disc pl-4 mt-1">
                {stepIssues[activeStep].map((i) => (
                  <li key={i.msg}>{i.msg}</li>
                ))}
              </ul>
            </div>
          )}

          {pendingApprovals.length > 0 && (
            <div id="field-approvals" role="alert" className="shrink-0 rounded-xl border border-slate-300 bg-slate-50 px-3 py-2 text-xs text-slate-700 flex flex-col gap-1.5">
              <strong>The agent entered this for you. Please confirm it is right:</strong>
              {pendingApprovals.map((a) => (
                <div key={a.key} className="flex flex-wrap items-center gap-2">
                  <span>
                    {a.label}: <strong>{approvalSummary(a.key)}</strong>
                  </span>
                  <button
                    onClick={() => setPendingApprovals((prev) => prev.filter((x) => x.key !== a.key))}
                    className="px-2.5 py-0.5 rounded-lg bg-[#DA291C] hover:bg-[#B91C1C] text-white font-semibold"
                  >
                    Confirm
                  </button>
                  <button
                    onClick={() => {
                      a.undo();
                      setPendingApprovals((prev) => prev.filter((x) => x.key !== a.key));
                    }}
                    className="px-2.5 py-0.5 rounded-lg bg-white border border-slate-300 font-semibold"
                  >
                    Undo
                  </button>
                </div>
              ))}
            </div>
          )}

          {mode === 'guardian' && (
            // The draft-PDF option (canUseDraft below) stays insurance-only, since loadGuardianDoc's
            // 'draft' branch is not wired for a loan draft summary; it is disabled outright under
            // lending rather than relying on the document-picker's own labels to keep it out of reach.
            <GuardianView
              industry={industry}
              doc={policyDoc}
              review={guardianReview}
              currentSection={guardianSection}
              reviewedSections={reviewedSections}
              askedQuestions={askedQuestions}
              comparing={industry === 'lending' ? true : draftHasContent}
              allowOwnFile={ALLOW_OWN_FILES}
              canUseDraft={industry !== 'lending' && (maxReachableStep >= 5 || stepIssues[1].length === 0)}
              onFile={(f) => { resetGuardian(); loadPolicyFile(f); }}
              onSample={loadGuardianDoc}
              onClear={() => { setPolicyDoc(null); agentRef.current?.clearPolicyDoc(); resetGuardian(); }}
              onRun={runGuardian}
              onSection={(i) => openGuardianSection(i, isListeningVoice)}
              onVoiceReview={() => openGuardianSection(0, true)}
              onAsk={askGuardian}
              onFix={fixInApplication}
              onDownloadReport={downloadGuardianReport}
            />
          )}

          {/* STEP 1: Blank Profile (Click any field -> auto-played regional guidance!) */}
          {mode === 'cobrowse' && activeStep === 1 && (
            <div className="nx-card p-4 flex flex-col gap-3">
              <div className="pb-2 border-b border-slate-100 flex items-center justify-between">
                <div>
                  <h2 className="text-base font-bold text-[#111827]">Step 1: Applicant Profile & Eligibility</h2>
                  <p className="text-xs text-slate-500">
                    Select a field to hear guidance in <strong>{selectedLanguage === 'hi' ? 'हिंदी' : selectedLanguage === 'mr' ? 'मराठी' : 'English'}</strong>.
                  </p>
                </div>
              </div>

              {/* Feature 3: 1-Click Sample KYC Document Ingestion (Meta Muse Image OCR Demo) */}
              <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0 flex-1">
                  <span className="text-2xl"></span>
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-semibold text-slate-900">Read a sample document</span>
                      <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-white text-slate-600 border border-slate-200">
                        Original stays in your browser</span>
                    </div>
                    <p className="text-[11px] text-slate-600 line-clamp-2">
                      Only blurred copies, where text is unreadable, go to {wording('locatorModels')}. Photo, signature, QR code and ID numbers are then pixelated in your browser, so the reading model never sees them. Name and date of birth stay readable.
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 w-full sm:w-auto shrink-0">
                  <button
                    id="button-sample-pan"
                    type="button"
                    onClick={() => handleRunSampleKycOcr('pan')}
                    className="flex-1 sm:flex-none px-3 py-1.5 rounded-full bg-white hover:bg-slate-100 text-slate-800 border border-slate-300 font-semibold text-xs transition-colors flex items-center justify-center gap-1.5"
                  >
                    <span></span>
                    <span>Sample PAN Card</span>
                  </button>
                  <button
                    id="button-sample-aadhaar"
                    type="button"
                    onClick={() => handleRunSampleKycOcr('aadhaar')}
                    className="flex-1 sm:flex-none px-3 py-1.5 rounded-full bg-white hover:bg-slate-100 text-slate-800 border border-slate-300 font-semibold text-xs transition-colors flex items-center justify-center gap-1.5"
                  >
                    <span></span>
                    <span>Masked Aadhaar</span>
                  </button>
                  <button
                    id="button-sample-salary-slip"
                    type="button"
                    onClick={() => handleRunSampleKycOcr('salary-slip')}
                    className="flex-1 sm:flex-none px-3 py-1.5 rounded-full bg-white hover:bg-slate-100 text-slate-800 border border-slate-300 font-semibold text-xs transition-colors flex items-center justify-center gap-1.5"
                  >
                    <span></span>
                    <span>Salary Slip</span>
                  </button>
                </div>
              </div>

              {ALLOW_OWN_FILES && (
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-600 -mt-1">
                <span className="font-semibold text-slate-700">Or use your own file:</span>
                <select
                  aria-label="Document type"
                  value={uploadDocType}
                  onChange={(e) => setUploadDocType(e.target.value as 'pan' | 'aadhaar' | 'salary-slip')}
                  className="px-2 py-1 rounded-lg border border-slate-300 bg-white text-slate-800 text-[11px]"
                >
                  <option value="pan">PAN card</option>
                  <option value="aadhaar">Aadhaar card</option>
                  <option value="salary-slip">Salary slip</option>
                </select>
                <button
                  type="button"
                  onClick={() => uploadInputRef.current?.click()}
                  className="px-3 py-1 rounded-full bg-white hover:bg-slate-100 text-slate-800 border border-slate-300 font-semibold text-[11px]"
                >
                  Choose a PNG, JPEG or one-page PDF
                </button>
                <input
                  ref={uploadInputRef}
                  type="file"
                  accept="image/png,image/jpeg,application/pdf"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (!file) return;
                    if (file.type === 'application/pdf') {
                      // One-page PDFs (e-Aadhaar, e-PAN, payslips) are drawn to an image in the browser, then follow the same path.
                      rasterizeIdPdf(file).then(
                        (png) => handleRunSampleKycOcr(uploadDocType, URL.createObjectURL(png)),
                        (err) => setChatMessages((prev) => [...prev, { sender: 'agent', text: err?.message || ID_PDF_MESSAGES.unreadable, time: stampNow() }]),
                      );
                      return;
                    }
                    if (!/^image\/(png|jpeg)$/.test(file.type) || file.size > 15 * 1024 * 1024) {
                      setChatMessages((prev) => [...prev, { sender: 'agent', text: 'Please choose a PNG or JPEG image, or a one-page PDF, under 15 MB.', time: stampNow() }]);
                      return;
                    }
                    handleRunSampleKycOcr(uploadDocType, URL.createObjectURL(file));
                  }}
                />
                <span className="text-slate-500">
                  Your original is never uploaded: only blurred copies and the hidden-parts version leave the page. This is checked, not guaranteed. On an unusual layout or a poor photo it may stop and ask you to retake it, and nothing is filled in until it is sure.
                </span>
              </div>
              )}


              {kycRedaction && (
                // data-sensitive: this panel shows the original card, so the form screenshot sent to the agent leaves it out.
                <div data-sensitive="true" className={`${kycPanelOpen ? 'p-3' : 'px-3 py-1'} rounded-xl bg-slate-50 text-slate-800 border border-slate-200 flex flex-col gap-2`}>
                  <button
                    type="button"
                    onClick={() => {
                      if (kycCollapseTimer.current) clearTimeout(kycCollapseTimer.current);
                      setKycPanelOpen((v) => !v);
                    }}
                    className="flex flex-wrap items-center justify-between gap-2 text-[11px] w-full text-left"
                    title={kycPanelOpen ? 'Hide the documents' : 'Show the documents'}
                  >
                    <span className="font-bold"> Privacy shield • {kycRedaction.type.replace('-', ' ').toUpperCase()}</span>
                    <span className={kycRedaction.status.startsWith('Warning') || kycRedaction.status.startsWith('Failed') ? 'text-red-600 font-semibold' : 'text-slate-500'}>
                      {kycRedaction.status}
                      {showDevPanel && kycRedaction.samMs !== null ? ` • ${roleLabel('vision')} ${kycRedaction.samMs} ms${kycRedaction.samCached ? '(cached)' : ''}` : ''}
                      {showDevPanel && kycRedaction.locateMs !== null ? ` • ${roleLabel('reader')} locate ${kycRedaction.locateMs} ms` : ''}
                      {showDevPanel && kycRedaction.ocrMs !== null ? ` • ${roleLabel('reader')} OCR ${kycRedaction.ocrMs} ms` : ''}
                      {kycRedaction.status === 'Done' ? ' ✓' : ''} {kycPanelOpen ? '▾' : '▸'}</span>
                  </button>
                  {kycPanelOpen && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <div>
                      <div className="text-[11px] text-slate-400 mb-1">{showDevPanel ? `1. ${roleLabel('vision')} boxes + pixel masks (one request per concept)` : '1. Private regions found on your card'}</div>
                      <svg viewBox={`0 0 ${kycRedaction.width} ${kycRedaction.height}`} className="w-full rounded-lg border border-slate-200 bg-white">
                        <image href={kycRedaction.imageUrl} width={kycRedaction.width} height={kycRedaction.height} />
                        {kycRedaction.regions.map((r, i) => (
                          <g key={i}>
                            {r.masks.map((m, k) => (
                              <path key={k} d={m.path} transform={`translate(${m.left} ${m.top})`} fill="rgba(244,63,94,0.5)" />
                            ))}
                            <rect
                              x={r.box.left}
                              y={r.box.top}
                              width={r.box.right - r.box.left}
                              height={r.box.bottom - r.box.top}
                              fill="none"
                              stroke="#f43f5e"
                              strokeWidth={3}
                            />
                            <text x={r.box.left} y={Math.max(16, r.box.top - 6)} fill="#be123c"fontSize={18} fontWeight={700}>
                              {r.concept}
                              {showDevPanel && r.confidence !== null ? ` ${(r.confidence * 100).toFixed(0)}%` : ''}
                            </text>
                          </g>
                        ))}
                      </svg>
                    </div>
                    <div>
                      <div className="text-[11px] text-slate-400 mb-1">{showDevPanel ? `2. What ${roleLabel('agent')} receives (pixelated in your browser)` : '2. What the agent reads (hidden parts pixelated in your browser)'}</div>
                      {kycRedaction.redactedDataUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={kycRedaction.redactedDataUrl} alt="Redacted document sent to OCR"className="w-full rounded-lg border border-slate-200" />
                      ) : (
                        <div className="w-full aspect-[1000/630] rounded-lg border border-slate-200 bg-slate-100 animate-pulse" />
                      )}
                    </div>
                  </div>
                  )}
                </div>
              )}

              {/* Input Fields */}
              <div className="grid grid-cols-1 @xl:grid-cols-2 @4xl:grid-cols-3 gap-x-3 gap-y-0 text-xs">
                
                {/* 1. Full Legal Name (Auto-Play on Click/Focus) */}
                <div
                  id="field-full-name"
                  onClick={() => handleFieldClickOrFocus('field-full-name')}
                  className={`p-2.5 rounded-xl border transition-all cursor-pointer ${
                    spotlightedElementId === 'input-full-name'
                      ? 'co-browse-spotlight'
                      : 'border-transparent hover:border-slate-200 hover:bg-slate-50/50'
                  }`}
                >
                  <div className="flex items-center justify-between mb-1.5">
                    <div className="flex items-center gap-2">
                      <label className="text-slate-700 font-semibold">
                        Full Legal Name <span className="text-red-500">*</span>
                      </label>
                      <button
                        type="button"
                        onClick={(e) => handleWhyAskThis('field-full-name', e)}
                        className="text-[11px] text-slate-500 hover:text-[#DA291C] font-medium transition-colors flex items-center gap-1"
                        title={`Why does ${industry === 'lending' ? 'Lendara' : 'NexaSure'} ask this?`}
                      >
                        <span>Why?</span>
                      </button>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        triggerFieldGuidance('field-full-name');
                      }}
                      className="text-[11px] text-[#DA291C] hover:underline font-semibold transition-colors flex items-center gap-1"
                    >
                      <span>Hear guidance</span>
                    </button>
                  </div>
                  <input
                    id="input-full-name"
                    type="text"
                    value={profile.fullName}
                    onFocus={() => handleFieldClickOrFocus('field-full-name')}
                    onChange={(e) => {
                      setProfile(prev => ({ ...prev, fullName: e.target.value }));
                      setIdleSeconds(0);
                    }}
                    placeholder="e.g. Ramesh Shankar Thorat (as on Aadhaar/PAN)"
                    className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-slate-900 font-medium focus:outline-none focus:border-[#DA291C] focus:ring-2 focus:ring-red-100"
                  />
                  <span className="text-[11px] text-slate-500 mt-1 block">
                    Refer to your Aadhaar or PAN card. Use Hear guidance for spoken advice.</span>
                </div>

                {/* 2. Date of Birth (Auto-Play DD/MM/YYYY explanation on click) */}
                <div
                  id="field-dob"
                  onClick={() => handleFieldClickOrFocus('field-dob')}
                  className={`p-2.5 rounded-xl border transition-all cursor-pointer ${
                    spotlightedElementId === 'input-dob'
                      ? 'co-browse-spotlight'
                      : 'border-transparent hover:border-slate-200 hover:bg-slate-50/50'
                  }`}
                >
                  <div className="flex items-center justify-between mb-1.5">
                    <div className="flex items-center gap-2">
                      <label className="text-slate-700 font-semibold">
                        Date of Birth (DD/MM/YYYY) <span className="text-red-500">*</span>
                      </label>
                      <button
                        type="button"
                        onClick={(e) => handleWhyAskThis('field-dob', e)}
                        className="text-[11px] text-slate-500 hover:text-[#DA291C] font-medium transition-colors flex items-center gap-1"
                        title={`Why does ${industry === 'lending' ? 'Lendara' : 'NexaSure'} ask this?`}
                      >
                        <span>Why?</span>
                      </button>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        triggerFieldGuidance('field-dob');
                      }}
                      className="text-[11px] text-[#DA291C] hover:underline font-semibold transition-colors flex items-center gap-1"
                    >
                      <span>Hear guidance</span>
                    </button>
                  </div>
                  <input
                    id="input-dob"
                    type="text"
                    value={profile.dob}
                    onFocus={() => handleFieldClickOrFocus('field-dob')}
                    onChange={(e) => {
                      setProfile(prev => ({ ...prev, dob: e.target.value }));
                      setIdleSeconds(0);
                    }}
                    placeholder="DD/MM/YYYY (e.g. 14/05/1994)"
                    maxLength={10}
                    className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-slate-900 font-medium focus:outline-none focus:border-[#DA291C] focus:ring-2 focus:ring-red-100"
                  />
                  <span className="text-[11px] text-slate-500 mt-1 block">
                    Day/Month/Year format. Use Hear guidance for a spoken explanation.</span>
                </div>

                {/* 3. Gender */}
                <div
                  id="field-gender"
                  onClick={() => handleFieldClickOrFocus('field-gender')}
                  className={`p-2.5 rounded-xl border transition-all cursor-pointer ${
                    spotlightedElementId === 'field-gender' ? 'co-browse-spotlight' : 'border-transparent'
                  }`}
                >
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="text-slate-700 font-semibold">
                      Gender <span className="text-red-500">*</span>
                    </label>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        triggerFieldGuidance('field-gender');
                      }}
                      className="text-[11px] text-[#DA291C] hover:underline font-semibold transition-colors flex items-center gap-1"
                    >
                      <span>Hear guidance</span>
                    </button>
                  </div>
                  <div className="flex gap-2">
                    {['Male', 'Female'].map((g) => (
                      <button
                        key={g}
                        id={`option-gender-${g.toLowerCase()}`}
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setProfile(prev => ({ ...prev, gender: g }));
                          handleFieldClickOrFocus('field-gender');
                        }}
                        className={`flex-1 py-2.5 px-3 rounded-xl border text-xs font-semibold transition-all ${
                          profile.gender === g
                            ? 'border-[#0f172a] bg-[#0f172a] text-white'
                            : 'border-slate-300 bg-white text-slate-700 hover:border-slate-400'
                        }`}
                      >
                        {g}
                      </button>
                    ))}
                  </div>
                </div>

                {/* 4. Annual Income */}
                <div
                  id="field-annual-income"
                  onClick={() => handleFieldClickOrFocus('field-annual-income')}
                  className={`p-2.5 rounded-xl border transition-all cursor-pointer ${
                    spotlightedElementId === 'select-annual-income' ? 'co-browse-spotlight' : 'border-transparent'
                  }`}
                >
                  <div className="flex items-center justify-between mb-1.5">
                    <div className="flex items-center gap-2">
                      <label className="text-slate-700 font-semibold">
                        Annual Income (Gross) <span className="text-red-500">*</span>
                      </label>
                      <button
                        type="button"
                        onClick={(e) => handleWhyAskThis('field-income', e)}
                        className="text-[11px] text-slate-500 hover:text-[#DA291C] font-medium transition-colors flex items-center gap-1"
                        title={`Why does ${industry === 'lending' ? 'Lendara' : 'NexaSure'} ask this?`}
                      >
                        <span>Why?</span>
                      </button>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        triggerFieldGuidance('field-annual-income');
                      }}
                      className="text-[11px] text-[#DA291C] hover:underline font-semibold transition-colors flex items-center gap-1"
                    >
                      <span>Hear guidance</span>
                    </button>
                  </div>
                  <select
                    id="select-annual-income"
                    aria-label="Annual income (gross)"
                    value={profile.annualIncome}
                    onFocus={() => handleFieldClickOrFocus('field-annual-income')}
                    onChange={(e) => {
                      setProfile(prev => ({ ...prev, annualIncome: e.target.value }));
                      setIdleSeconds(0);
                    }}
                    className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-slate-900 font-medium bg-white focus:outline-none focus:border-[#DA291C] focus:ring-2 focus:ring-red-100"
                  >
                    <option value="">-- Select Annual Income Range --</option>
                    <option value="5L-10L">₹5,00,000 - ₹10,00,000</option>
                    <option value="10L-15L">₹10,00,000 - ₹15,00,000</option>
                    <option value="15L-20L">₹15,00,000 - ₹20,00,000 (Recommended)</option>
                    <option value="20L-35L">₹20,00,000 - ₹35,00,000</option>
                    <option value="35L+">Above ₹35,00,000</option>
                  </select>
                  <span className="text-[11px] text-slate-500 mt-1 block">
                    Gross income before taxes as per Form 16 / ITR</span>
                </div>

                {/* 4b. Employer Name (auto-filled by Salary Slip OCR, alongside Annual Income) */}
                <div
                  id="field-employer-name"
                  onClick={() => handleFieldClickOrFocus('field-employer-name')}
                  className={`p-2.5 rounded-xl border transition-all cursor-pointer ${
                    spotlightedElementId === 'input-employer-name' ? 'co-browse-spotlight' : 'border-transparent hover:border-slate-200 hover:bg-slate-50/50'
                  }`}
                >
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="text-slate-700 font-semibold">Employer Name</label>
                    <span className="text-[11px] text-[#DA291C] font-bold"> Auto-guidance</span>
                  </div>
                  <input
                    id="input-employer-name"
                    type="text"
                    value={profile.employerName}
                    onFocus={() => handleFieldClickOrFocus('field-employer-name')}
                    onChange={(e) => setProfile(prev => ({ ...prev, employerName: e.target.value }))}
                    placeholder="e.g. Infosys Ltd"
                    className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-slate-900 font-medium focus:outline-none focus:border-[#DA291C] focus:ring-2 focus:ring-red-100"
                  />
                  <span className="text-[11px] text-slate-500 mt-1 block">
                    Filled from your salary slip when scanned above.</span>
                </div>

                {/* 5. Tobacco / Smoking Status: an insurance underwriting question, not asked for a loan */}
                {industry !== 'lending' && (
                <div
                  id="field-smoking"
                  onClick={() => handleFieldClickOrFocus('field-smoking')}
                  className={`p-2.5 rounded-xl border transition-all cursor-pointer ${
                    spotlightedElementId === 'field-smoking' ? 'co-browse-spotlight' : 'border-transparent'
                  }`}
                >
                  <div className="flex items-center justify-between mb-1.5">
                    <div className="flex items-center gap-2">
                      <label className="text-slate-700 font-semibold">
                        Tobacco / Smoking Habit <span className="text-red-500">*</span>
                      </label>
                      <button
                        type="button"
                        onClick={(e) => handleWhyAskThis('field-smoker', e)}
                        className="text-[11px] text-slate-500 hover:text-[#DA291C] font-medium transition-colors flex items-center gap-1"
                        title="Why does NexaSure ask this?"
                      >
                        <span>Why?</span>
                      </button>
                    </div>
                    <span className="text-[11px] text-[#DA291C] font-bold"> Auto-guidance</span>
                  </div>
                  <div className="flex gap-2">
                    <button
                      id="option-smoker-no"
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setProfile(prev => ({ ...prev, isSmoker: false }));
                        handleFieldClickOrFocus('field-smoking');
                      }}
                      className={`flex-1 py-2.5 px-3 rounded-xl border text-xs font-semibold transition-all ${
                        profile.isSmoker === false
                          ? 'border-[#0f172a] bg-[#0f172a] text-white'
                          : 'border-slate-300 bg-white text-slate-700 hover:border-slate-400'
                      }`}
                    >
                      {profile.isSmoker === false ? '✓ ' : ''}Non-Smoker (20% Discount)
                    </button>
                    <button
                      id="option-smoker-yes"
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setProfile(prev => ({ ...prev, isSmoker: true }));
                        handleFieldClickOrFocus('field-smoking');
                      }}
                      className={`flex-1 py-2.5 px-3 rounded-xl border text-xs font-semibold transition-all ${
                        profile.isSmoker === true
                          ? 'border-[#0f172a] bg-[#0f172a] text-white'
                          : 'border-slate-300 bg-white text-slate-700 hover:border-slate-400'
                      }`}
                    >
                      Smoker / Tobacco
                    </button>
                  </div>
                  <span className="text-[11px] text-slate-400 mt-1 block">
                    No tobacco consumption in last 12 months</span>
                </div>
                )}

                {/* 6. Complete Address (auto-filled by Aadhaar/PAN OCR) */}
                <div
                  id="field-address"
                  onClick={() => handleFieldClickOrFocus('field-address')}
                  className={`p-2.5 rounded-xl border transition-all cursor-pointer ${
                    spotlightedElementId === 'input-address' ? 'co-browse-spotlight' : 'border-transparent hover:border-slate-200 hover:bg-slate-50/50'
                  }`}
                >
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="text-slate-700 font-semibold">Complete Address</label>
                    <span className="text-[11px] text-[#DA291C] font-bold"> Auto-guidance</span>
                  </div>
                  <input
                    id="input-address"
                    type="text"
                    value={profile.address}
                    onFocus={() => handleFieldClickOrFocus('field-address')}
                    onChange={(e) => setProfile(prev => ({ ...prev, address: e.target.value }))}
                    placeholder="e.g. Flat 4B, Shivaji Housing Society, FC Road"
                    className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-slate-900 font-medium focus:outline-none focus:border-[#DA291C] focus:ring-2 focus:ring-red-100"
                  />
                  <span className="text-[11px] text-slate-500 mt-1 block">
                    Filled from your Aadhaar or PAN card when scanned above.</span>
                </div>

                {/* 7. City & Pincode */}
                <div
                  id="field-city"
                  onClick={() => handleFieldClickOrFocus('field-city')}
                  className={`p-2.5 rounded-xl border transition-all cursor-pointer ${
                    spotlightedElementId === 'field-city' ? 'co-browse-spotlight' : 'border-transparent'
                  }`}
                >
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="text-slate-700 font-semibold">City & PIN Code</label>
                    <span className="text-[11px] text-[#DA291C] font-bold"> Auto-guidance</span>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      id="input-city"
                      type="text"
                      value={profile.city}
                      onFocus={() => handleFieldClickOrFocus('field-city')}
                      onChange={(e) => setProfile(prev => ({ ...prev, city: e.target.value }))}
                      placeholder="e.g. Pune"
                      className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-slate-900 font-medium focus:outline-none focus:border-[#DA291C]"
                    />
                    <input
                      id="input-pincode"
                      type="text"
                      value={profile.pincode}
                      onFocus={() => handleFieldClickOrFocus('field-city')}
                      onChange={(e) => setProfile(prev => ({ ...prev, pincode: e.target.value }))}
                      placeholder="e.g. 411038"
                      maxLength={6}
                      className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-slate-900 font-medium focus:outline-none focus:border-[#DA291C]"
                    />
                  </div>
                </div>

              </div>

              {docDiscrepancies.length > 0 && (
                <div id="field-discrepancies" className="rounded-xl border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900 flex flex-col gap-1.5">
                  <strong>A document does not match what you typed. Pick the correct value:</strong>
                  {docDiscrepancies.map((d) => (
                    <div key={`${d.source}-${d.field}`} className="flex flex-wrap items-center gap-2">
                      <span>
                        {d.label}: you typed <strong>{d.typed}</strong>, {d.source} shows <strong>{d.fromDocument}</strong>
                      </span>
                      <button onClick={() => resolveDiscrepancy(d, false)} className="px-2 py-0.5 rounded-lg bg-white border border-amber-300 font-semibold">Keep mine</button>
                      <button onClick={() => resolveDiscrepancy(d, true)} className="px-2 py-0.5 rounded-lg bg-white border border-amber-300 font-semibold">Use the document's</button>
                    </div>
                  ))}
                </div>
              )}

              {/* Identity records: filled by a sample scan or typed by the user; kept on this device, shown masked */}
              <div id="field-identity" className="px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
                <span
                  className="font-bold text-slate-800 shrink-0"
                  title="Required. Scan a sample document above or enter your own numbers. They stay on this device and the agent only ever sees them masked."
                >
                  Identity records <span className="text-red-500">*</span>
                </span>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 flex-1 min-w-[18rem]">
                  <MaskedIdField
                    label="Aadhaar"
                    value={profile.aadhaarNumber}
                    placeholder="12 digits"
                    inputMode="numeric"
                    mask={maskAadhaar}
                    sanitize={(r) => r.replace(/\D/g, '').slice(0, 12)}
                    valid={(v) => /^\d{12}$/.test(v)}
                    fromSample={idFromSample.aadhaar}
                    onChange={(v) => {
                      setIdFromSample((p) => ({ ...p, aadhaar: false }));
                      setAadhaarOtp({ stage: 'idle', sentCode: '', typed: '', consent: false });
                      setProfile((p) => ({ ...p, aadhaarNumber: v }));
                    }}
                  />
                  <MaskedIdField
                    label="PAN"
                    value={profile.panNumber}
                    placeholder="ABCDE1234F"
                    mask={maskPan}
                    sanitize={(r) => r.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10)}
                    valid={(v) => /^[A-Z]{5}\d{4}[A-Z]$/.test(v)}
                    fromSample={idFromSample.pan}
                    onChange={(v) => {
                      setIdFromSample((p) => ({ ...p, pan: false }));
                      setCibilCheck({ stage: 'idle', score: null });
                      setProfile((p) => ({ ...p, panNumber: v }));
                    }}
                  />
                  <MaskedIdField
                    label="Mobile"
                    value={profile.mobileNumber}
                    placeholder="10 digits"
                    inputMode="numeric"
                    mask={maskMobile}
                    sanitize={(r) => r.replace(/\D/g, '').slice(0, 10)}
                    valid={(v) => /^[6-9]\d{9}$/.test(v)}
                    onChange={(v) => setProfile((p) => ({ ...p, mobileNumber: v }))}
                  />
                </div>
                <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 shrink-0">
                  Masked from OmniCB Agent</span>
              </div>

              {/* Aadhaar OTP e-KYC and PAN/CIBIL check: optional, text-only verification, alongside the document-scan path above */}
              {(AADHAAR_EKYC_DEMO_ENABLED || industry === 'lending') && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {AADHAAR_EKYC_DEMO_ENABLED && (
                <div id="field-aadhaar-otp" className="p-3 rounded-xl border border-slate-200 bg-white text-xs space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-slate-800">Aadhaar e-KYC (OTP)</span>
                    {aadhaarOtp.stage === 'verified' && (
                      <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">✓ Verified</span>
                    )}
                  </div>
                  {aadhaarOtp.stage !== 'verified' && (
                    <>
                      <label className="flex items-start gap-2 text-[11px] text-slate-600">
                        <input
                          type="checkbox"
                          checked={aadhaarOtp.consent}
                          onChange={(e) => setAadhaarOtp((p) => ({ ...p, consent: e.target.checked }))}
                          className="mt-0.5 size-3.5 rounded text-[#DA291C] border-slate-300"
                        />
                        <span>I consent to Aadhaar-based e-KYC to verify my identity and fetch my name, date of birth and address from UIDAI.</span>
                      </label>
                      {aadhaarOtp.stage === 'idle' && (
                        <button
                          type="button"
                          disabled={!/^\d{12}$/.test(profile.aadhaarNumber) || !aadhaarOtp.consent}
                          onClick={sendAadhaarOtp}
                          className="px-3 py-1.5 rounded-lg bg-[#0f172a] hover:bg-[#1e293b] disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold text-[11px]"
                        >
                          Send OTP
                        </button>
                      )}
                      {aadhaarOtp.stage === 'sent' && (
                        <div className="space-y-1.5">
                          <p className="text-[11px] text-amber-700 font-semibold">Demo OTP: {aadhaarOtp.sentCode} (no real SMS is sent)</p>
                          <div className="flex items-center gap-2">
                            <input
                              type="text"
                              inputMode="numeric"
                              placeholder="6-digit OTP"
                              value={aadhaarOtp.typed}
                              onChange={(e) => setAadhaarOtp((p) => ({ ...p, typed: e.target.value.replace(/\D/g, '').slice(0, 6) }))}
                              className="w-28 px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs font-bold tracking-widest tabular-nums"
                            />
                            <button
                              type="button"
                              disabled={aadhaarOtp.typed.length !== 6}
                              onClick={verifyAadhaarOtp}
                              className="px-3 py-1.5 rounded-lg bg-[#DA291C] hover:bg-[#B91C1C] disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold text-[11px]"
                            >
                              Verify
                            </button>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                  {aadhaarOtp.stage === 'verified' && (
                    <p className="text-[11px] text-slate-500">Name, date of birth and address were fetched from UIDAI and filled above where blank.</p>
                  )}
                </div>
                )}

                {/* CIBIL/credit score is a lending-underwriting concept (loan repayment risk) with no place in
                    life insurance underwriting (health risk) -- lending-only (reported live 26 Nov 2026 as
                    showing unconditionally on the insurance side). Aadhaar e-KYC above stays shared: both
                    industries legitimately use it for identity verification. */}
                {industry === 'lending' && (
                <div id="field-cibil-check" className="p-3 rounded-xl border border-slate-200 bg-white text-xs space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-slate-800">Credit score check (PAN)</span>
                    {cibilCheck.stage === 'done' && (
                      <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">
                        {cibilCheck.score} · Excellent</span>
                    )}
                  </div>
                  {cibilCheck.stage !== 'done' ? (
                    <>
                      <p className="text-[11px] text-slate-500">A soft inquiry using your PAN. It does not affect your credit score and is not visible to other lenders.</p>
                      <button
                        type="button"
                        disabled={!/^[A-Z]{5}\d{4}[A-Z]$/.test(profile.panNumber) || cibilCheck.stage === 'checking'}
                        onClick={checkCibilScore}
                        className="px-3 py-1.5 rounded-lg bg-[#0f172a] hover:bg-[#1e293b] disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold text-[11px]"
                      >
                        {cibilCheck.stage === 'checking' ? 'Checking…' : 'Check CIBIL Score'}
                      </button>
                    </>
                  ) : (
                    <p className="text-[11px] text-slate-500">Soft inquiry only — this check does not affect your CIBIL score.</p>
                  )}
                </div>
                )}
              </div>
              )}

              <div className="flex justify-end pt-1.5 border-t border-slate-100">
                <button
                  onClick={() => {
                    if (goToStep(2)) setIdleSeconds(0);
                    else {
                      const first = stepIssues[1][0];
                      if (first) triggerFieldGuidance(first.id);
                    }
                  }}
                  className="px-5 py-2 rounded-full bg-[#DA291C] hover:bg-[#B91C1C] text-white font-bold text-xs uppercase tracking-wider transition-all shadow-sm flex items-center gap-2"
                >
                  <span>Continue to Step 2: {industry === 'lending' ? 'Loan Amount & Tenure' : 'Cover & Riders'}</span>
                  <span>→</span>
                </button>
              </div>
            </div>
          )}

          {/* STEP 2: Cover & Rider Selection */}
          {mode === 'cobrowse' && activeStep === 2 && (
            <div className="flex flex-col gap-6">

              {/* Base Plan Selection */}
              <div className="nx-card p-4">
                <div className="pb-3 border-b border-slate-100 mb-4 flex items-center justify-between">
                  <div>
                    <h2 className="text-base font-bold text-[#111827]">{industry === 'lending' ? 'Step 2.1: Loan Amount' : 'Step 2.1: Base Life Protection Cover'}</h2>
                    <p className="text-xs text-slate-500">{industry === 'lending' ? 'Choose how much you would like to borrow' : 'Guaranteed tax-free lump sum payout to family under Section 10(10D)'}</p>
                  </div>
                  <span className="text-xs font-semibold px-2.5 py-1 rounded-lg bg-slate-100 text-slate-700">
                    {industry === 'lending' ? 'Fixed Interest Rate' : '30-Year Rate Guarantee'}</span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                  {(industry === 'lending'
                    ? [
                        { id: '1cr', title: '₹5,00,000', sub: 'Standard eligibility', rate: 790 },
                        { id: '1.5cr', title: '₹7,50,000', sub: 'Recommended for income > 15L', rate: 1050, badge: 'Recommended' },
                        { id: '2cr', title: '₹10,00,000', sub: 'Priority approval tier', rate: 1380 },
                      ]
                    : [
                        { id: '1cr', title: '₹1.00 Crore', sub: 'Essential Family Protection', rate: 790 },
                        { id: '1.5cr', title: '₹1.50 Crore', sub: 'Recommended for Income > 15L', rate: 1050, badge: 'Recommended' },
                        { id: '2cr', title: '₹2.00 Crore', sub: 'High Net Worth Security', rate: 1380 },
                      ]
                  ).map((tier) => (
                    <div
                      key={tier.id}
                      id={`cover-tier-${tier.id}`}
                      onClick={() => setBaseSumAssured(tier.id as any)}
                      className={`p-4 rounded-xl border transition-all cursor-pointer relative flex flex-col justify-between ${
                        baseSumAssured === tier.id
                          ? 'border-[#0f172a] bg-slate-50'
                          : tier.badge
                          ? 'border-red-300 bg-red-50'
                          : 'border-slate-200 bg-white hover:border-slate-300'
                      }`}
                    >
                      {tier.badge && (
                        <span className="absolute -top-2.5 right-3 text-[11px] font-bold px-2 py-0.5 rounded-full uppercase tracking-wide bg-[#DA291C] text-white">
                          {tier.badge}</span>
                      )}
                      <div>
                        <div className="flex items-center justify-between mb-1">
                          <span className="text-sm font-bold text-[#111827]">{tier.title}</span>
                          {baseSumAssured === tier.id && (
                            <span className="size-5 rounded-full bg-[#0f172a] text-white flex items-center justify-center text-xs font-bold">
                              ✓</span>
                          )}
                        </div>
                        <p className="text-xs text-slate-500 leading-tight">{tier.sub}</p>
                      </div>
                      <div className="mt-4 pt-2.5 border-t border-slate-100 flex items-baseline justify-between tabular-nums">
                        <span className="text-base font-bold text-[#DA291C]">₹{tier.rate}</span>
                        <span className="text-[11px] text-slate-500">/month</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Add-on Riders (Clicking auto-plays guidance): insurance keeps the full cafeteria of riders and
                  tier ladders; lending gets a single, simple protection product further down instead (and only
                  below the Rs 10L loan-amount tier), rather than the same wide range of options. */}
              {industry !== 'lending' && (
              <div className="nx-card p-4">
                <div className="pb-3 border-b border-slate-100 mb-4 flex items-center justify-between">
                  <div>
                    <h2 className="text-base font-bold text-[#111827] flex items-center gap-2">
                      <span>Step 2.2: Optional Riders</span>
                      <span className="text-xs font-semibold px-2.5 py-0.5 rounded-lg bg-slate-100 text-slate-700">
                        Riders</span>
                    </h2>
                    <p className="text-xs text-slate-500">Click any card to add/remove and hear auto-played guidance.</p>
                  </div>
                  <button
                    onClick={() => triggerFieldGuidance('card-critical-illness')}
                    className="text-xs font-semibold px-2.5 py-1 rounded-lg bg-red-50 hover:bg-red-100 text-[#B91C1C] border border-red-200 transition-colors flex items-center gap-1"
                  >
                    <span>Hear Rider Advice</span>
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 @4xl:grid-cols-4 gap-3">
                  
                  {/* Rider 1: Critical Illness */}
                  <div
                    id="card-critical-illness"
                    onClick={() => {
                      setSelectedRiders(prev => ({ ...prev, criticalIllness: !prev.criticalIllness }));
                      triggerFieldGuidance('card-critical-illness');
                    }}
                    className={`p-4 rounded-xl border transition-all cursor-pointer relative ${
                      spotlightedElementId === 'card-critical-illness'
                        ? 'co-browse-spotlight shadow-sm'
                        : selectedRiders.criticalIllness
                        ? 'border-[#0f172a] bg-slate-50'
                        : 'border-slate-200 bg-white hover:border-slate-300'
                    }`}
                  >
                    {selectedRiders.criticalIllness && (
                      <span className="absolute top-3.5 right-3.5 size-5 rounded-full bg-[#0f172a] text-white flex items-center justify-center text-xs font-bold">
                        ✓</span>
                    )}
                    <div className="flex items-baseline justify-between mb-1 pr-6">
                      <h3 className="text-sm font-bold text-[#111827]">Critical Illness Cover</h3>
                      <span className="text-xs tabular-nums font-bold text-[#DA291C] whitespace-nowrap shrink-0">+₹149/mo</span>
                    </div>
                    <p className="text-xs text-slate-600 leading-relaxed mb-2.5">
                      ₹25,00,000 cash lump sum paid on first diagnosis of 36 critical illnesses including Heart Attack, Cancer, and Stroke.
                    </p>
                    <div className="flex items-center justify-between text-[11px] font-medium text-slate-500 tabular-nums">
                      <span className="px-2 py-0.5 rounded bg-slate-50 text-slate-600 border border-slate-200">Surviving Illness Benefit</span>
                      <span className="text-[#DA291C] font-bold"> Click for Advice</span>
                    </div>
                  </div>

                  {/* Rider 2: Accidental Death */}
                  <div
                    id="card-accidental-death"
                    onClick={() => {
                      setSelectedRiders(prev => ({ ...prev, accidentalDeath: !prev.accidentalDeath }));
                      setIdleSeconds(0);
                    }}
                    className={`p-4 rounded-xl border transition-all cursor-pointer relative ${
                      selectedRiders.accidentalDeath
                        ? 'border-[#0f172a] bg-slate-50'
                        : 'border-slate-200 bg-white hover:border-slate-300'
                    }`}
                  >
                    {selectedRiders.accidentalDeath && (
                      <span className="absolute top-3.5 right-3.5 size-5 rounded-full bg-[#0f172a] text-white flex items-center justify-center text-xs font-bold">
                        ✓</span>
                    )}
                    <div className="flex items-baseline justify-between mb-1 pr-6">
                      <h3 className="text-sm font-bold text-[#111827]">Accidental Death Cover</h3>
                      <span className="text-xs tabular-nums font-bold text-[#DA291C] whitespace-nowrap shrink-0">+₹79/mo</span>
                    </div>
                    <p className="text-xs text-slate-600 leading-relaxed mb-2.5">
                      Doubles total payout (additional ₹1.00 Crore) in case of accidental demise or permanent occupational disability.
                    </p>
                    <div className="text-[11px] font-medium text-slate-500 tabular-nums">
                      <span>Transit & Occupational Protection</span>
                    </div>
                  </div>

                  {/* Rider 3: Waiver of Premium */}
                  <div
                    id="card-waiver-premium"
                    onClick={() => {
                      setSelectedRiders(prev => ({ ...prev, waiverOfPremium: !prev.waiverOfPremium }));
                      triggerFieldGuidance('card-waiver-premium');
                    }}
                    className={`p-4 rounded-xl border transition-all cursor-pointer relative ${
                      spotlightedElementId === 'card-waiver-premium'
                        ? 'co-browse-spotlight shadow-sm'
                        : selectedRiders.waiverOfPremium
                        ? 'border-[#0f172a] bg-slate-50'
                        : 'border-slate-200 bg-white hover:border-slate-300'
                    }`}
                  >
                    {selectedRiders.waiverOfPremium && (
                      <span className="absolute top-3.5 right-3.5 size-5 rounded-full bg-[#0f172a] text-white flex items-center justify-center text-xs font-bold">
                        ✓</span>
                    )}
                    <div className="flex items-baseline justify-between mb-1 pr-6">
                      <h3 className="text-sm font-bold text-[#111827]">Waiver of Premium (WOP)</h3>
                      <span className="text-xs tabular-nums font-bold text-[#DA291C] whitespace-nowrap shrink-0">+₹42/mo</span>
                    </div>
                    <p className="text-xs text-slate-600 leading-relaxed mb-2.5">
                      If you suffer permanent disability, all future premiums for the next 30 years are 100% waived; policy stays active.
                    </p>
                    <div className="flex items-center justify-between text-[11px] font-medium text-emerald-700 tabular-nums">
                      <span>Policy Continuity Guarantee</span>
                      <span className="text-[#DA291C] font-bold"> Click for Advice</span>
                    </div>
                  </div>

                  {/* Rider 4: Hospital Daily Cash */}
                  <div
                    id="card-hospital-cash"
                    onClick={() => {
                      setSelectedRiders(prev => ({ ...prev, hospitalCash: !prev.hospitalCash }));
                      setIdleSeconds(0);
                    }}
                    className={`p-4 rounded-xl border transition-all cursor-pointer relative ${
                      selectedRiders.hospitalCash
                        ? 'border-[#0f172a] bg-slate-50'
                        : 'border-slate-200 bg-white hover:border-slate-300'
                    }`}
                  >
                    {selectedRiders.hospitalCash && (
                      <span className="absolute top-3.5 right-3.5 size-5 rounded-full bg-[#0f172a] text-white flex items-center justify-center text-xs font-bold">
                        ✓</span>
                    )}
                    <div className="flex items-baseline justify-between mb-1 pr-6">
                      <h3 className="text-sm font-bold text-[#111827]">Hospital Daily Cash Allowance</h3>
                      <span className="text-xs tabular-nums font-bold text-[#DA291C] whitespace-nowrap shrink-0">+₹55/mo</span>
                    </div>
                    <p className="text-xs text-slate-600 leading-relaxed mb-2.5">
                      Pays ₹2,000 for each day of hospitalisation, to cover incidental expenses and loss of daily income.
                    </p>
                    <div className="text-[11px] font-medium text-slate-500 tabular-nums">
                      <span>Demo rider terms</span>
                    </div>
                  </div>

                </div>

                {/* Complex Benefit Ladders & Tiered Protection */}
                <div id="card-benefit-ladders"className="mt-5 p-5 rounded-2xl bg-slate-50 border border-slate-200 space-y-4">
                  <div className="flex items-center justify-between pb-2 border-b border-slate-200">
                    <div>
                      <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700 flex items-center gap-1.5">
                        <span>{roleLabel('judge')} • Rider Payout Options</span>
                        <span className="text-[11px] px-2 py-0.5 rounded-lg bg-slate-100 text-slate-700 tabular-nums">
                          Actuarial Dynamic Tiers</span>
                      </h3>
                      <p className="text-[11px] text-slate-600">Select living benefit ladders and milestone-based coverage escalators.</p>
                    </div>
                  </div>

                  {/* 1. Critical Illness Coverage Tier Ladder */}
                  <div className="space-y-2">
                    <div className="flex justify-between items-center text-xs font-semibold text-slate-800">
                      <span>1. Critical Illness Living Benefit Tier Ladder:</span>
                      <span className="text-[11px] tabular-nums text-[#DA291C] font-bold">
                        {ciTier === 'tier1' ? '₹10 Lakhs (+₹89/mo)' : ciTier === 'tier3' ? '₹50 Lakhs (+₹269/mo)' : '₹25 Lakhs (+₹149/mo) [Recommended]'}</span>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
                      {[
                        { tier: 'tier1'as const, name: 'Tier 1: Silver', cover: '₹10,00,000', illnesses: '10 Major Conditions', price: '+₹89/mo' },
                        { tier: 'tier2'as const, name: 'Tier 2: Gold (Rec.)', cover: '₹25,00,000', illnesses: '36 Critical Conditions', price: '+₹149/mo' },
                        { tier: 'tier3'as const, name: 'Tier 3: Platinum', cover: '₹50,00,000', illnesses: '64 Conditions + 2nd Opinion', price: '+₹269/mo' },
                      ].map((t) => (
                        <div
                          key={t.tier}
                          onClick={() => {
                            setSelectedRiders(prev => ({ ...prev, criticalIllness: true }));
                            setCiTier(t.tier);
                          }}
                          className={`p-3 rounded-xl border cursor-pointer transition-all ${
                            selectedRiders.criticalIllness && ciTier === t.tier
                              ? 'border-[#0f172a] bg-slate-50'
                              : 'border-slate-200 bg-white hover:border-slate-300'
                          }`}
                        >
                          <div className="flex justify-between items-baseline mb-1">
                            <span className="font-bold text-slate-900 text-xs">{t.name}</span>
                            <span className="tabular-nums text-[#DA291C] font-bold text-[11px]">{t.price}</span>
                          </div>
                          <strong className="text-sm font-bold text-slate-800 block">{t.cover}</strong>
                          <span className="text-[11px] text-slate-500 block">{t.illnesses}</span>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* 2. Accidental Total & Permanent Disability (ATPD) Income Ladder */}
                  <div className="space-y-2 pt-2 border-t border-slate-200">
                    <div className="flex justify-between items-center text-xs font-semibold text-slate-800">
                      <span>2. Accidental Disability Payout Structure Ladder:</span>
                      <span className="text-[11px] tabular-nums text-[#DA291C] font-bold">
                        {atpdOption === 'income' ? '₹1 Lakh/mo for 100 Months (+₹129/mo)' : '₹50 Lakhs Lump Sum (+₹79/mo)'}</span>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                      <div
                        onClick={() => {
                          setSelectedRiders(prev => ({ ...prev, accidentalDeath: true }));
                          setAtpdOption('lump');
                        }}
                        className={`p-3 rounded-xl border cursor-pointer transition-all ${
                          selectedRiders.accidentalDeath && atpdOption === 'lump'
                            ? 'border-[#0f172a] bg-slate-50'
                            : 'border-slate-200 bg-white hover:border-slate-300'
                        }`}
                      >
                        <div className="flex justify-between items-baseline mb-0.5">
                          <span className="font-bold text-slate-900">Option A: Lump Sum Cash</span>
                          <span className="tabular-nums text-[#DA291C] font-bold text-[11px]">+₹79/mo</span>
                        </div>
                        <p className="text-[11px] text-slate-600">Immediate ₹50,00,000 cash transfer upon accidental disability.</p>
                      </div>

                      <div
                        onClick={() => {
                          setSelectedRiders(prev => ({ ...prev, accidentalDeath: true }));
                          setAtpdOption('income');
                        }}
                        className={`p-3 rounded-xl border cursor-pointer transition-all ${
                          selectedRiders.accidentalDeath && atpdOption === 'income'
                            ? 'border-[#0f172a] bg-slate-50'
                            : 'border-slate-200 bg-white hover:border-slate-300'
                        }`}
                      >
                        <div className="flex justify-between items-baseline mb-0.5">
                          <span className="font-bold text-slate-900">Option B: Salary Replacement Ladder</span>
                          <span className="tabular-nums text-[#DA291C] font-bold text-[11px]">+₹129/mo</span>
                        </div>
                        <p className="text-[11px] text-slate-600">₹1,00,000/month regular income for 100 continuous months (₹1.00 Cr total).</p>
                      </div>
                    </div>
                  </div>

                  {/* 3. Life Stage Cover Escalator & Terminal Illness */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-slate-200 text-xs">
                    <label className="flex items-start gap-2.5 p-3 rounded-xl bg-white border border-slate-200 cursor-pointer hover:border-slate-300 transition-all">
                      <input
                        type="checkbox"
                        checked={lifeStageEscalator}
                        onChange={(e) => setLifeStageEscalator(e.target.checked)}
                        className="mt-0.5 size-4 rounded text-[#0f172a] focus:ring-[#0f172a]"
                      />
                      <div>
                        <div className="flex justify-between items-baseline">
                          <span className="font-bold text-slate-900">Life Stage Cover Escalator</span>
                          <span className="tabular-nums text-[#DA291C] font-bold text-[11px]">+₹49/mo</span>
                        </div>
                        <p className="text-[11px] text-slate-500 leading-tight mt-0.5">
                          Auto-boost cover by 10% annually or 50% on marriage / 25% on child birth with zero medical re-tests.
                        </p>
                      </div>
                    </label>

                    <div className="p-3 rounded-xl bg-emerald-50/70 border border-emerald-200 flex items-start gap-2">
                      <span className="text-emerald-700 text-base"></span>
                      <div>
                        <div className="flex justify-between items-baseline">
                          <span className="font-bold text-emerald-950">Terminal Illness Accelerated Payout</span>
                          <span className="tabular-nums text-emerald-800 font-bold text-[11px]">Built-in (₹0)</span>
                        </div>
                        <p className="text-[11px] text-emerald-800 leading-tight mt-0.5">
                          100% of sum assured paid immediately upon medical diagnosis of terminal illness (&lt; 6 months).
                        </p>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
              )}

              {/* Lending: one simple, optional protection product instead of a rider cafeteria — and only
                  below the Rs 10,00,000 loan-amount tier (matches the Rs 2cr tier id reused for lending). */}
              {industry === 'lending' && (
                baseSumAssured === '2cr' ? (
                  <div className="nx-card p-4 text-xs text-slate-500">
                    Personal Loan Protection is available for loan amounts under ₹10,00,000. Choose a lower loan amount in Step 2.1 to add it.
                  </div>
                ) : (
                  <div className="nx-card p-4">
                    <div className="pb-3 border-b border-slate-100 mb-4">
                      <h2 className="text-base font-bold text-[#111827] flex items-center gap-2">
                        <span>Step 2.2: Personal Loan Protection</span>
                        <span className="text-xs font-semibold px-2.5 py-0.5 rounded-lg bg-slate-100 text-slate-700">Optional</span>
                      </h2>
                      <p className="text-xs text-slate-500">One simple cover, not a menu of products. Click to add or remove.</p>
                    </div>
                    <div
                      id="card-waiver-premium"
                      onClick={() => {
                        setSelectedRiders(prev => ({ ...prev, waiverOfPremium: !prev.waiverOfPremium }));
                        triggerFieldGuidance('card-waiver-premium');
                      }}
                      className={`p-4 rounded-xl border transition-all cursor-pointer relative max-w-md ${
                        spotlightedElementId === 'card-waiver-premium'
                          ? 'co-browse-spotlight shadow-sm'
                          : selectedRiders.waiverOfPremium
                          ? 'border-[#0f172a] bg-slate-50'
                          : 'border-slate-200 bg-white hover:border-slate-300'
                      }`}
                    >
                      {selectedRiders.waiverOfPremium && (
                        <span className="absolute top-3.5 right-3.5 size-5 rounded-full bg-[#0f172a] text-white flex items-center justify-center text-xs font-bold">
                          ✓</span>
                      )}
                      <div className="flex items-baseline justify-between mb-1 pr-6">
                        <h3 className="text-sm font-bold text-[#111827]">Loan EMI Protection</h3>
                        <span className="text-xs tabular-nums font-bold text-[#DA291C] whitespace-nowrap shrink-0">+₹42/mo</span>
                      </div>
                      <p className="text-xs text-slate-600 leading-relaxed mb-2.5">
                        If you suffer permanent disability, your remaining EMIs for the rest of the loan tenure are 100% waived; the loan stays in good standing.
                      </p>
                      <div className="text-[11px] font-medium text-slate-500">
                        Purely optional — not a condition of this loan. You are free to choose any lender, or none.
                      </div>
                    </div>
                  </div>
                )
              )}

              <label
                id="card-no-riders"
                className={`flex items-center gap-2 px-3 py-2 rounded-xl border text-xs cursor-pointer ${
                  spotlightedElementId === 'card-no-riders' ? 'co-browse-spotlight' : 'border-slate-200 bg-slate-50'
                }`}
              >
                <input
                  type="checkbox"
                  checked={noRidersEffective}
                  onChange={(e) => {
                    if (e.target.checked) {
                      setSelectedRiders({ criticalIllness: false, accidentalDeath: false, waiverOfPremium: false, hospitalCash: false });
                      setLifeStageEscalator(false);
                    }
                    setNoRiders(e.target.checked);
                  }}
                  className="size-4 rounded text-[#0f172a] border-slate-300"
                />
                <span className="text-slate-700">{industry === 'lending' ? 'I do not want any add-ons (loan amount only)' : 'I do not want any riders (base cover only)'}</span>
              </label>

              <div className="flex justify-between items-center pt-2">
                <button
                  onClick={() => setActiveStep(1)}
                  className="px-5 py-2.5 rounded-xl bg-white border border-slate-300 text-slate-700 font-semibold text-xs hover:bg-slate-50 transition-colors"
                >
                  ← Back to Step 1
                </button>
                <button
                  onClick={() => {
                    if (goToStep(3)) setIdleSeconds(0);
                  }}
                  className="px-6 py-3 rounded-xl bg-[#DA291C] hover:bg-[#B91C1C] text-white font-bold text-xs uppercase tracking-wider transition-all shadow-sm flex items-center gap-2"
                >
                  <span>Continue to Step 3: {industry === 'lending' ? 'Co-Applicant & Nominee' : 'Beneficiary & MWPA Trust'}</span>
                  <span>→</span>
                </button>
              </div>

            </div>
          )}

          {/* STEP 3: Beneficiary Nomination & Statutory Trust (IRDAI Section 39 & MWPA 1874) */}
          {mode === 'cobrowse' && activeStep === 3 && (
            <div id="nomination-section"className="nx-card p-4 flex flex-col gap-5">
              <div className="pb-3 border-b border-slate-100 flex items-center justify-between">
                <div>
                  <h2 className="text-base font-bold text-[#111827] flex items-center gap-2">
                    <span>{industry === 'lending' ? 'Step 3: Co-Applicant & Nominee Details' : 'Step 3: Beneficiary Nomination & Statutory MWPA Trust'}</span>
                    {industry !== 'lending' && (
                    <span className="text-xs font-semibold px-2.5 py-0.5 rounded-lg bg-slate-100 text-slate-700">
                      IRDAI Section 39</span>
                    )}
                  </h2>
                  <p className="text-xs text-slate-500">{industry === 'lending' ? 'Add a co-applicant or next of kin for this loan application' : "Designate legal beneficiaries and protect claim proceeds under Married Women's Property Act"}</p>
                </div>
                <button
                  type="button"
                  onClick={() => triggerFieldGuidance('nomination-section')}
                  className="text-xs font-semibold px-2.5 py-1 rounded-lg bg-red-50 hover:bg-red-100 text-[#B91C1C] border border-red-200 transition-colors flex items-center gap-1"
                >
                  <span>{industry === 'lending' ? 'Hear Co-Applicant Advice' : 'Hear Nomination Advice'}</span>
                </button>
              </div>

              {industry === 'lending' && (
                <div className="p-3 rounded-xl border border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-800">Do you want to add a co-applicant or nominee for this loan?</span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setWantsCoApplicant(false)}
                      className={`px-3 py-1.5 rounded-lg border text-xs font-semibold transition-all ${
                        !wantsCoApplicant ? 'border-[#0f172a] bg-[#0f172a] text-white' : 'border-slate-300 bg-white text-slate-700 hover:border-slate-400'
                      }`}
                    >
                      {!wantsCoApplicant ? '✓ ' : ''}No
                    </button>
                    <button
                      type="button"
                      onClick={() => setWantsCoApplicant(true)}
                      className={`px-3 py-1.5 rounded-lg border text-xs font-semibold transition-all ${
                        wantsCoApplicant ? 'border-[#0f172a] bg-[#0f172a] text-white' : 'border-slate-300 bg-white text-slate-700 hover:border-slate-400'
                      }`}
                    >
                      {wantsCoApplicant ? '✓ ' : ''}Yes
                    </button>
                  </div>
                </div>
              )}

              {(industry !== 'lending' || wantsCoApplicant) && (
              <>
              {/* Meta Muse Wonder AI Recommendation Card: the MWPA trust mechanism is a life-insurance-only
                  claim-protection concept, so it stays out of the lending flow entirely rather than being relabeled */}
              {industry !== 'lending' && (
              <div className="p-4 rounded-2xl bg-red-50/70 border border-red-200 text-slate-800 flex flex-col gap-3">
                <div className="flex items-start justify-between">
                  <div className="flex items-center gap-2">
                    <span className="text-xl"></span>
                    <div>
                      <h4 className="text-xs font-bold uppercase tracking-wider text-[#DA291C]">
                        {roleLabel('judge')} • Suggested split (not a rule)
                      </h4>
                      <p className="text-xs text-slate-700 font-medium">
                        One common split for a family with a minor child is <strong>70% to Spouse</strong> and <strong>30% to Minor Child</strong> with an adult appointee. It is a suggestion, not an IRDAI rule, and you can choose any split totalling 100%.
                      </p>
                    </div>
                  </div>
                  <span className="px-2 py-0.5 rounded-lg bg-white text-[#DA291C] text-[11px] tabular-nums font-bold border border-red-200 shrink-0">
                    Suggestion</span>
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-red-200/60">
                  <button
                    type="button"
                    onClick={() => {
                      setNomination({
                        primaryName: 'Priya Ramesh Thorat',
                        primaryRelation: 'Spouse',
                        primaryDob: '19/08/1996',
                        primaryShare: 70,
                        hasSecondaryNominee: true,
                        secondaryName: 'Aarav Ramesh Thorat',
                        secondaryRelation: 'Child',
                        secondaryAge: 7,
                        secondaryShare: 30,
                        appointeeName: 'Shankar Thorat',
                        appointeeRelation: 'Grandparent',
                        additionalNominees: [],
                        mwpaTrustEnabled: true,
                      });
                      speakText(
                        selectedLanguage === 'hi'
                          ? 'मेटा म्यूज वंडर ने 70% पत्नी और 30% बच्चे के विभाजन के साथ MWPA ट्रस्ट शील्ड लागू कर दी है।'
                          : selectedLanguage === 'mr'
                          ? 'मेटा म्यूज वंडरने ७०% पत्नी आणि ३०% मुलाच्या वाट्यासह MWPA ट्रस्ट शील्ड लागू केले आहे.'
                          : 'Applied recommended 70/30 nomination split with Married Women\'s Property Act Trust Shield.',
                        selectedLanguage
                      );
                    }}
                    className="px-3.5 py-1.5 rounded-xl bg-[#DA291C] hover:bg-[#B91C1C] text-white text-xs font-bold transition-all flex items-center gap-1.5"
                  >
                    <span>Apply Recommended 70/30 Split</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setNomination(prev => ({ ...prev, mwpaTrustEnabled: !prev.mwpaTrustEnabled }));
                    }}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-all flex items-center gap-1.5 ${
                      nomination.mwpaTrustEnabled
                        ? 'bg-emerald-100 text-emerald-900 border-emerald-300'
                        : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                    }`}
                  >
                    <span>{nomination.mwpaTrustEnabled ? '' : ''}</span>
                    <span>MWPA Sec 6 Creditor Shield: {nomination.mwpaTrustEnabled ? 'ACTIVE (Irrevocable Trust)' : 'ENABLE'}</span>
                  </button>
                </div>
              </div>
              )}

              {/* Primary Nominee Form */}
              <div className="p-4 rounded-xl border border-slate-200 bg-white space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider flex items-center gap-1.5">
                    {industry !== 'lending' && <span className="size-2 rounded-full bg-[#DA291C]" />}
                    <span>{industry === 'lending' ? 'Co-Applicant / Next of Kin (optional)' : 'Primary Nominee (Direct Claimant)'}</span>
                  </h3>
                  <span className="text-[11px] tabular-nums text-slate-500 font-bold">Share: {nomination.primaryShare}%</span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                  <div>
                    <label className="text-[11px] font-semibold text-slate-700 block mb-1">Full Legal Name</label>
                    <input
                      type="text"
                      placeholder="e.g. Priya Ramesh Thorat"
                      value={nomination.primaryName}
                      onChange={(e) => setNomination(prev => ({ ...prev, primaryName: e.target.value }))}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 font-medium focus:ring-2 focus:ring-[#DA291C] focus:border-[#DA291C]"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] font-semibold text-slate-700 block mb-1">Relationship</label>
                    <select
                      aria-label="Primary nominee relationship"
                      value={nomination.primaryRelation}
                      onChange={(e) => setNomination(prev => ({ ...prev, primaryRelation: e.target.value }))}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 font-medium focus:ring-2 focus:ring-[#DA291C] focus:border-[#DA291C]"
                    >
                      <option value="Spouse">Spouse (Wife / Husband)</option>
                      <option value="Son">Son</option>
                      <option value="Daughter">Daughter</option>
                      <option value="Father">Father</option>
                      <option value="Mother">Mother</option>
                      <option value="Sibling">Brother / Sister</option>
                    </select>
                  </div>
                  <div>
                    <label className="text-[11px] font-semibold text-slate-700 block mb-1">Date of birth</label>
                    <input
                      id="input-nominee-dob"
                      data-testid="input-nominee-dob"
                      type="text"
                      inputMode="numeric"
                      placeholder="Nominee date of birth (DD/MM/YYYY)"
                      value={nomination.primaryDob}
                      onChange={(e) => setNomination(prev => ({ ...prev, primaryDob: e.target.value }))}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 font-medium focus:ring-2 focus:ring-[#DA291C] focus:border-[#DA291C]"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] font-semibold text-slate-700 block mb-1">Share Allocation %</label>
                    <input
                      type="number"
                      aria-label="Primary nominee share allocation percent"
                      min={10}
                      max={100}
                      value={nomination.primaryShare}
                      onChange={(e) => setNomination(prev => ({ ...prev, primaryShare: parseInt(e.target.value, 10) || 100 }))}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 tabular-nums font-bold focus:ring-2 focus:ring-[#DA291C] focus:border-[#DA291C]"
                    />
                  </div>
                </div>
              </div>

              {/* Secondary / Minor Nominee Toggle */}
              <div className="p-4 rounded-xl border border-slate-200 bg-slate-50 space-y-3">
                <div className="flex items-center justify-between">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={nomination.hasSecondaryNominee}
                      onChange={(e) => setNomination(prev => ({ ...prev, hasSecondaryNominee: e.target.checked }))}
                      className="size-4 rounded text-[#DA291C] focus:ring-[#DA291C]"
                    />
                    <span className="text-xs font-bold text-slate-900">{industry === 'lending' ? 'Add a second co-applicant or nominee' : 'Add Contingent / Minor Nominee (IRDAI Section 39)'}</span>
                  </label>
                  {nomination.hasSecondaryNominee && (
                    <span className="text-[11px] tabular-nums text-slate-500 font-bold">Share: {nomination.secondaryShare}%</span>
                  )}
                </div>

                {nomination.hasSecondaryNominee && (
                  <div className="space-y-3 pt-2 border-t border-slate-200">
                    <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                      <div>
                        <label className="text-[11px] font-semibold text-slate-700 block mb-1">Nominee Name</label>
                        <input
                          type="text"
                          placeholder="e.g. Aarav Ramesh Thorat"
                          value={nomination.secondaryName}
                          onChange={(e) => setNomination(prev => ({ ...prev, secondaryName: e.target.value }))}
                          className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 font-medium"
                        />
                      </div>
                      <div>
                        <label className="text-[11px] font-semibold text-slate-700 block mb-1">Relationship</label>
                        <select
                          aria-label="Second nominee relationship"
                          value={nomination.secondaryRelation}
                          onChange={(e) => setNomination(prev => ({ ...prev, secondaryRelation: e.target.value }))}
                          className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 font-medium"
                        >
                          <option value="Child">Child (Minor Son/Daughter)</option>
                          <option value="Spouse">Spouse</option>
                          <option value="Parent">Parent</option>
                        </select>
                      </div>
                      <div>
                        <label className="text-[11px] font-semibold text-slate-700 block mb-1">Age (Years)</label>
                        <input
                          type="number"
                          min={1}
                          max={99}
                          value={nomination.secondaryAge}
                          onChange={(e) => setNomination(prev => ({ ...prev, secondaryAge: parseInt(e.target.value, 10) || 7 }))}
                          className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 tabular-nums font-bold"
                        />
                      </div>
                      <div>
                        <label className="text-[11px] font-semibold text-slate-700 block mb-1">Share %</label>
                        <input
                          type="number"
                          min={1}
                          max={100}
                          value={nomination.secondaryShare}
                          onChange={(e) => setNomination(prev => ({ ...prev, secondaryShare: parseInt(e.target.value, 10) || 30 }))}
                          className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 tabular-nums font-bold"
                        />
                      </div>
                    </div>

                  </div>
                )}
              </div>

              {/* Third and fourth nominees, for example a second child */}
              {nomination.hasSecondaryNominee && (
                <div className="p-4 rounded-xl border border-slate-200 bg-slate-50 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-slate-900">More nominees <span className="font-normal text-slate-500">(up to 4 in total)</span></span>
                    <button
                      type="button"
                      disabled={nomination.additionalNominees.length >= 2}
                      onClick={() =>
                        setNomination((prev) => ({
                          ...prev,
                          additionalNominees: [...prev.additionalNominees, { name: '', relation: 'Child', age: 5, share: 0 }].slice(0, 2),
                        }))
                      }
                      className="px-3 py-1.5 rounded-lg bg-white border border-slate-300 text-xs font-semibold text-[#B91C1C] hover:bg-red-50 disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      + Add another nominee
                    </button>
                  </div>
                  {nomination.additionalNominees.map((n, i) => (
                    <div key={i} className="grid grid-cols-1 sm:grid-cols-[1fr_9rem_5rem_5rem_auto] gap-3 items-end pt-2 border-t border-slate-200">
                      <div>
                        <label className="text-[11px] font-semibold text-slate-700 block mb-1">Nominee {i + 3} name</label>
                        <input
                          type="text"
                          placeholder="e.g. Anaya Thorat"
                          value={n.name}
                          onChange={(e) => setNomination((prev) => ({ ...prev, additionalNominees: prev.additionalNominees.map((x, k) => (k === i ? { ...x, name: e.target.value } : x)) }))}
                          className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 font-medium"
                        />
                      </div>
                      <div>
                        <label className="text-[11px] font-semibold text-slate-700 block mb-1">Relationship</label>
                        <select
                          aria-label={`Nominee ${i + 3} relationship`}
                          value={n.relation}
                          onChange={(e) => setNomination((prev) => ({ ...prev, additionalNominees: prev.additionalNominees.map((x, k) => (k === i ? { ...x, relation: e.target.value } : x)) }))}
                          className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 font-medium"
                        >
                          <option value="Child">Child</option>
                          <option value="Spouse">Spouse</option>
                          <option value="Parent">Parent</option>
                          <option value="Sibling">Sibling</option>
                        </select>
                      </div>
                      <div>
                        <label className="text-[11px] font-semibold text-slate-700 block mb-1">Age</label>
                        <input
                          type="number"
                          min={0}
                          max={99}
                          value={n.age}
                          onChange={(e) => setNomination((prev) => ({ ...prev, additionalNominees: prev.additionalNominees.map((x, k) => (k === i ? { ...x, age: parseInt(e.target.value, 10) || 0 } : x)) }))}
                          className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 tabular-nums font-bold"
                        />
                      </div>
                      <div>
                        <label className="text-[11px] font-semibold text-slate-700 block mb-1">Share %</label>
                        <input
                          type="number"
                          min={0}
                          max={100}
                          value={n.share}
                          onChange={(e) => setNomination((prev) => ({ ...prev, additionalNominees: prev.additionalNominees.map((x, k) => (k === i ? { ...x, share: parseInt(e.target.value, 10) || 0 } : x)) }))}
                          className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 tabular-nums font-bold"
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() => setNomination((prev) => ({ ...prev, additionalNominees: prev.additionalNominees.filter((_, k) => k !== i) }))}
                        className="px-2.5 py-2 rounded-lg bg-white border border-slate-300 text-xs font-semibold text-red-600 hover:bg-red-50"
                        title="Remove this nominee"
                      >
                        Remove
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {/* Shares must total 100 across every nominee */}
              <div
                className={`flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl border text-xs font-semibold ${
                  nomineeTotalShare === 100 ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-red-50 border-red-200 text-red-700'
                }`}
              >
                <span>
                  {nomineeTotalShare === 100
                    ? `Total share 100% across ${allNominees.length} nominee${allNominees.length === 1 ? '' : 's'}`
                    : `Shares add up to ${nomineeTotalShare}%. They must total 100% before you continue.`}
                </span>
                {allNominees.length > 1 && nomineeTotalShare !== 100 && (
                  <button
                    type="button"
                    onClick={() =>
                      setNomination((prev) => {
                        const n = 1 + (prev.hasSecondaryNominee ? 1 + prev.additionalNominees.length : 0);
                        const each = Math.floor(100 / n);
                        return {
                          ...prev,
                          primaryShare: 100 - each * (n - 1),
                          secondaryShare: each,
                          additionalNominees: prev.additionalNominees.map((x) => ({ ...x, share: each })),
                        };
                      })
                    }
                    className="px-3 py-1 rounded-lg bg-white border border-red-300 text-red-700 hover:bg-red-100"
                  >
                    Split equally
                  </button>
                )}
              </div>

              {/* A minor nominee needs an adult appointee (Insurance Act section 39) */}
            {/* If minor nominee (<18 yrs), Appointee Details required under IRDAI Sec 39 */}
            {anyMinorNominee && (
              <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 space-y-2">
                <div className="flex items-center gap-1.5 text-amber-900 text-xs font-bold">
                  <span>Minor nominee detected (under 18 years)</span>
                  <span className="text-[11px] tabular-nums bg-amber-100 px-2 py-0.5 rounded text-amber-800">
                    IRDAI Section 39 Requirement: Adult Appointee Mandated</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="text-[11px] font-semibold text-amber-900 block mb-1">Appointee Full Legal Name</label>
                    <input
                      type="text"
                      placeholder="e.g. Shankar Thorat"
                      value={nomination.appointeeName}
                      onChange={(e) => setNomination(prev => ({ ...prev, appointeeName: e.target.value }))}
                      className="w-full px-3 py-1.5 rounded-lg border border-amber-300 text-xs text-slate-900 font-medium"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] font-semibold text-amber-900 block mb-1">Relationship to Minor</label>
                    <input
                      type="text"
                      placeholder="e.g. Paternal Grandfather"
                      value={nomination.appointeeRelation}
                      onChange={(e) => setNomination(prev => ({ ...prev, appointeeRelation: e.target.value }))}
                      className="w-full px-3 py-1.5 rounded-lg border border-amber-300 text-xs text-slate-900 font-medium"
                    />
                  </div>
                </div>
              </div>
            )}
              </>
              )}

              <div className="flex justify-between items-center pt-2 border-t border-slate-100">
                <button
                  onClick={() => setActiveStep(2)}
                  className="px-5 py-2.5 rounded-xl bg-white border border-slate-300 text-slate-700 font-semibold text-xs hover:bg-slate-50"
                >
                  ← Back to Step 2: {industry === 'lending' ? 'Loan Amount' : 'Benefit Ladders'}
                </button>
                <button
                  onClick={() => {
                    if (goToStep(4)) setIdleSeconds(0);
                  }}
                  className="px-6 py-3 rounded-full bg-[#DA291C] hover:bg-[#B91C1C] text-white font-bold text-xs uppercase tracking-wider transition-all shadow-sm flex items-center gap-2"
                >
                  <span>Continue to Step 4: {industry === 'lending' ? 'Income & Employment' : 'Medical Disclosures'}</span>
                  <span>→</span>
                </button>
              </div>
            </div>
          )}

          {/* STEP 4: Medical Disclosures */}
          {mode === 'cobrowse' && activeStep === 4 && (
            <div className="nx-card p-4 flex flex-col gap-5">
              <div className="pb-3 border-b border-slate-100 flex items-center justify-between">
                <div>
                  <h2 className="text-base font-bold text-[#111827]">{industry === 'lending' ? 'Step 4: Income & Employment Declarations' : 'Step 4: Medical & Underwriting Disclosures'}</h2>
                  <p className="text-xs text-slate-500">{industry === 'lending' ? 'Confirm your income and employment details for this loan application' : 'Statutory health declarations required under Section 45 of Insurance Act 1938'}</p>
                  <p className="text-[11px] text-slate-500 mt-1">{industry === 'lending' ? 'This assistant explains the form, not your finances. The lender decides loan approval.' : 'This assistant explains the form, not your health. For any medical question, please speak to your doctor. Underwriting decides medical acceptance.'}</p>
                </div>
                <button
                  onClick={() => triggerFieldGuidance('field-section-45')}
                  className="text-xs font-semibold px-2.5 py-1 rounded-lg bg-red-50 hover:bg-red-100 text-[#B91C1C] border border-red-200 transition-colors flex items-center gap-1"
                >
                  <span>{industry === 'lending' ? 'Why declare this?' : 'Why declare health history?'}</span>
                </button>
              </div>

              <div className="space-y-3.5 text-xs">
                
                {/* Family History */}
                <label className="flex items-start gap-3 p-4 rounded-xl bg-slate-50 border border-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={underwriting.familyCardiacHistory}
                    onChange={(e) => setUnderwriting(prev => ({ ...prev, familyCardiacHistory: e.target.checked }))}
                    className="mt-0.5 size-4 rounded text-[#DA291C] border-slate-300 focus:ring-[#DA291C]"
                  />
                  <div className="text-slate-700">
                    <span className="font-bold text-[#111827] block mb-0.5">{industry === 'lending' ? 'Existing Loans & Credit Obligations' : 'Family Cardiac & Chronic Disease History'}</span>
                    <span>{industry === 'lending' ? 'I have other active loans, credit cards, or EMIs with any other bank or NBFC.' : 'Father, mother, or siblings diagnosed with heart attack, coronary bypass surgery, or stroke before age 60.'}</span>
                  </div>
                </label>

                {/* Prior Hospitalization */}
                <label className="flex items-start gap-3 p-4 rounded-xl bg-slate-50 border border-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={underwriting.priorHospitalization}
                    onChange={(e) => setUnderwriting(prev => ({ ...prev, priorHospitalization: e.target.checked }))}
                    className="mt-0.5 size-4 rounded text-[#DA291C] border-slate-300 focus:ring-[#DA291C]"
                  />
                  <div className="text-slate-700">
                    <span className="font-bold text-[#111827] block mb-0.5">{industry === 'lending' ? 'Recent Change in Employment' : 'Prior Hospitalization or Major Surgery'}</span>
                    <span>{industry === 'lending' ? 'I have changed jobs, employer, or primary source of income in the past 12 months.' : 'Any inpatient medical treatment or specialized medication lasting longer than 48 hours in the past 5 years.'}</span>
                  </div>
                </label>

                {/* Section 45 Declaration (Click triggers guidance) */}
                <label
                  id="field-section-45"
                  onClick={() => triggerFieldGuidance('field-section-45')}
                  className={`flex items-start gap-3 p-4 rounded-xl border transition-all cursor-pointer ${
                    spotlightedElementId === 'field-section-45'
                      ? 'co-browse-spotlight'
                      : underwriting.section45Consent
                      ? 'border-[#0f172a] bg-slate-100 ring-1 ring-[#0f172a]/20'
                      : 'border-slate-200 bg-slate-50 hover:border-slate-300'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={underwriting.section45Consent}
                    onChange={(e) => setUnderwriting(prev => ({ ...prev, section45Consent: e.target.checked }))}
                    className="mt-0.5 size-4 rounded text-[#DA291C] border-slate-300 focus:ring-[#DA291C]"
                  />
                  <div className="text-slate-700">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-[#111827] block mb-0.5">{industry === 'lending' ? 'Income & Employment Declaration' : 'Section 45 Statutory Declaration & Claim Guarantee'}</span>
                      <span className="text-[11px] text-[#DA291C] font-bold"> Auto-guidance</span>
                    </div>
                    <span>{industry === 'lending' ? 'I declare that all income and employment details provided above and in my application are accurate.' : 'I declare that all health disclosures are authentic. After 3 continuous policy years, Section 45 protects against claim rejection.'}</span>
                  </div>
                </label>

              </div>

              <div className="flex justify-between items-center pt-2 border-t border-slate-100">
                <button
                  onClick={() => setActiveStep(3)}
                  className="px-5 py-2.5 rounded-xl bg-white border border-slate-300 text-slate-700 font-semibold text-xs hover:bg-slate-50"
                >
                  ← Back to Step 3: {industry === 'lending' ? 'Co-Applicant & Nominee' : 'Beneficiary & MWPA'}
                </button>
                <button
                  onClick={() => {
                    if (!goToStep(5)) triggerFieldGuidance('field-section-45');
                  }}
                  className="px-6 py-3 rounded-full bg-[#DA291C] hover:bg-[#B91C1C] text-white font-bold text-xs uppercase tracking-wider transition-all shadow-sm flex items-center gap-2"
                >
                  <span>{industry === 'lending' ? 'Review & Confirm Loan (Step 5)' : 'Review & Issue Policy (Step 5)'}</span>
                  <span>→</span>
                </button>
              </div>
            </div>
          )}

          {/* STEP 5: Summary & Issuance */}
          {mode === 'cobrowse' && activeStep === 5 && (
            <div className="nx-card p-4 flex flex-col gap-5">
              <div className="pb-3 border-b border-slate-100 flex items-center justify-between">
                <div>
                  <h2 className="text-base font-bold text-[#111827]">{industry === 'lending' ? 'Step 5: Loan Schedule, Terms & Disbursal' : 'Step 5: Policy Schedule, Terms & Instant Issuance'}</h2>
                  <p className="text-xs text-slate-500">{industry === 'lending' ? 'Review your final loan schedule, nominee details & terms' : 'Review your final coverage schedule, beneficiary details & statutory terms'}</p>
                </div>
                <span
                  className={`text-xs font-semibold px-2.5 py-1 rounded-lg border ${
                    maxReachableStep >= 5 ? 'bg-emerald-50 text-emerald-800 border-emerald-200' : 'bg-amber-50 text-amber-800 border-amber-200'
                  }`}
                >
                  {maxReachableStep >= 5 ? 'Checks passed' : 'Checks need attention'}
                </span>
              </div>

              {/* Application guardian: every check the proposal has to pass, and what is still open */}
              <div className="rounded-xl border border-slate-200 bg-white p-3 text-xs">
                <div className="font-bold text-slate-900 mb-1.5">Application check</div>
                <ul className="flex flex-col gap-1">
                  {[
                    { label: 'Applicant profile complete, matches your documents', issues: stepIssues[1].map((i) => i.msg) },
                    { label: industry === 'lending' ? 'Loan amount and add-ons chosen' : 'Cover and riders chosen', issues: stepIssues[2].map((i) => i.msg) },
                    { label: 'Nominees valid (shares total 100%, any minor has an appointee)', issues: stepIssues[3].map((i) => i.msg) },
                    { label: industry === 'lending' ? 'Income and employment declarations made by you' : 'Health and Section 45 declarations made by you', issues: stepIssues[4].map((i) => i.msg) },
                    { label: industry === 'lending' ? 'You signed the loan agreement (demo e-sign)' : 'You signed the proposal (demo e-sign)', issues: esignValid ? [] : ['Not signed yet.'] },
                    { label: industry === 'lending' ? 'First EMI paid (demo payment)' : 'First premium paid (demo payment)', issues: paymentValid ? [] : ['Not paid yet.'] },
                  ].map((c) => (
                    <li key={c.label} className="flex items-start gap-2">
                      <span className={c.issues.length ? 'text-amber-600' : 'text-emerald-600'}>{c.issues.length ? '!' : '✓'}</span>
                      <span className="text-slate-700">
                        {c.label}
                        {c.issues.map((m) => (
                          <span key={m} className="block text-amber-700">{m}</span>
                        ))}
                      </span>
                    </li>
                  ))}
                </ul>
                <p className="mt-1.5 text-[11px] text-slate-500">Nothing here is decided for you: you make the declarations, sign and pay.</p>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {/* downloadDraftSummary/buildDraftSummaryPdf only knows how to build an insurance proposal PDF, so
                      both this button and "Review it with Integrity Guardian" stay insurance-only (same as
                      GuardianView's canUseDraft above) — there is no lending equivalent of a proposed loan draft yet. */}
                  {industry !== 'lending' && (
                    <>
                    <button onClick={downloadDraftSummary} className="px-3 py-1 rounded-lg bg-white border border-slate-300 font-semibold">
                      Download proposed policy (draft)
                    </button>
                    <button
                      onClick={async () => {
                        setMode('guardian');
                        await loadGuardianDoc('draft');
                      }}
                      className="px-3 py-1 rounded-lg bg-[#DA291C] hover:bg-[#B91C1C] text-white font-semibold"
                    >
                      Review it with Integrity Guardian
                    </button>
                    <span className="text-[11px] text-slate-500">A proposed policy generated from your application, not an issued policy and not proof of insurance.</span>
                    </>
                  )}
                </div>
              </div>

              <div className="p-5 rounded-xl bg-slate-50 border border-slate-200 space-y-2.5 text-xs text-slate-700">
                <div className="flex justify-between pb-2 border-b border-slate-200">
                  <span className="text-slate-500">{industry === 'lending' ? 'Applicant Name:' : 'Policyholder Name:'}</span>
                  <span className="font-bold text-slate-900">{profile.fullName || 'Ramesh Shankar Thorat'}</span>
                </div>
                <div className="flex justify-between pb-2 border-b border-slate-200">
                  <span className="text-slate-500">Date of Birth:</span>
                  <span className="font-bold text-slate-900">{profile.dob || '14/05/1994'}</span>
                </div>
                <div className="flex justify-between pb-2 border-b border-slate-200">
                  <span className="text-slate-500">{industry === 'lending' ? 'Loan Amount:' : 'Base Life Protection Cover:'}</span>
                  <span className="font-bold text-slate-900">
                    {industry === 'lending'
                      ? (baseSumAssured === '1cr' ? '₹5,00,000' : baseSumAssured === '1.5cr' ? '₹7,50,000' : '₹10,00,000')
                      : (baseSumAssured === '1cr' ? '₹1.00 Crore' : baseSumAssured === '1.5cr' ? '₹1.50 Crore' : '₹2.00 Crore')}</span>
                </div>
                {selectedRiders.criticalIllness && (
                  <div className="flex justify-between text-[#DA291C] font-medium pb-2 border-b border-slate-200">
                    <span>+ Critical Illness Cover:</span>
                    <span>{ciTier === 'tier1' ? '₹10,00,000 (Tier 1 Silver)' : ciTier === 'tier3' ? '₹50,00,000 (Tier 3 Platinum)' : '₹25,00,000 (Tier 2 Gold)'}</span>
                  </div>
                )}
                {selectedRiders.accidentalDeath && (
                  <div className="flex justify-between text-[#DA291C] font-medium pb-2 border-b border-slate-200">
                    <span>+ Accidental Disability Cover:</span>
                    <span>{atpdOption === 'income' ? '₹1 Lakh/mo for 100 Months (Salary Replacement)' : '₹50,00,000 Lump Sum'}</span>
                  </div>
                )}
                {lifeStageEscalator && (
                  <div className="flex justify-between text-[#DA291C] font-medium pb-2 border-b border-slate-200">
                    <span>+ Life Stage Cover Escalator:</span>
                    <span>Active (+10% Annual Cover Boost)</span>
                  </div>
                )}
                <div className="flex justify-between text-slate-700 pb-2 border-b border-slate-200">
                  <span className="text-slate-500">{industry === 'lending' ? 'Nominee / Next of Kin:' : 'Designated Nominee & Trust:'}</span>
                  <span className="font-bold text-slate-900">
                    {nomination.primaryName
                      ? nomineeSummary
                      : industry === 'lending'
                      ? 'None'
                      : `Priya Ramesh Thorat (${nomination.primaryRelation}, ${nomination.primaryShare}%)`}
                    {nomination.mwpaTrustEnabled ? ' • MWPA Trust Shield Active' : ''}</span>
                </div>

                <div className="border-t border-slate-300 pt-3 flex justify-between items-baseline text-sm font-bold text-slate-900">
                  <span>{industry === 'lending' ? 'Total Monthly EMI:' : 'Total Monthly Premium (no GST on life cover):'}</span>
                  <span className="text-xl font-bold text-[#DA291C] tabular-nums">₹{totalMonthlyPayable}/mo</span>
                </div>
              </div>

              {policyIssued ? (
                <div className="p-6 rounded-2xl bg-emerald-50 border border-emerald-300 text-center flex flex-col items-center gap-3">
                  <div className="size-12 rounded-full bg-emerald-600 text-white flex items-center justify-center font-bold text-xl shadow-sm">
                    ✓
                  </div>
                  <div>
                    <h3 className="text-base font-bold text-emerald-950">{industry === 'lending' ? 'Loan Approved Successfully!' : 'NexaSure Policy Issued Successfully!'}</h3>
                    <p className="text-xs tabular-nums text-emerald-800 mt-1">
                      {industry === 'lending' ? 'Loan Reference ID' : 'Policy Certificate ID'}: <strong className="text-slate-900 font-bold">{proposalId}</strong>
                    </p>
                  </div>
                  <p className="text-xs text-slate-600 max-w-md">
                    {industry === 'lending'
                      ? `Your EMI of ₹${totalMonthlyPayable}/month is confirmed. Official loan agreement dispatched to your registered email.`
                      : `Your lifelong rate of ₹${totalMonthlyPayable}/month is locked. Official policy certificate dispatched to your registered email.`}
                  </p>
                  {policyCard.status === 'ready' && policyCard.dataUrl ? (
                    <div className="w-full max-w-md flex flex-col items-center gap-2">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={policyCard.dataUrl} alt={`${industry === 'lending' ? 'Loan' : 'Policy'} summary card generated by ${roleLabel('image')}`}className="w-full rounded-xl border border-emerald-200 shadow-sm" />
                      <span className="text-[11px] tabular-nums text-emerald-700">
                        {industry === 'lending' ? 'Loan' : 'Policy'} card rendered by {roleLabel('image')} in {policyCard.ms} ms (pre-generated on the last step)</span>
                      <a
                        href={policyCard.dataUrl}
                        download={`${proposalId || (industry === 'lending' ? 'loan' : 'policy')}-card`}
                        className="mt-1 px-5 py-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold transition-all shadow-sm"
                      >
                         Download {industry === 'lending' ? 'Loan' : 'Policy'} Card
                      </a>
                    </div>
                  ) : policyCard.status === 'generating' ? (
                    <div className="w-full max-w-md aspect-square rounded-xl border border-emerald-200 bg-white/60 animate-pulse flex items-center justify-center text-xs text-emerald-800">
                      {roleLabel('image')} is rendering your {industry === 'lending' ? 'loan' : 'policy'} card…
                    </div>
                  ) : policyCard.status === 'error' ? (
                    <p className="text-[11px] text-red-700">{industry === 'lending' ? 'Loan' : 'Policy'} card failed ({wording('errorNote')}): {policyCard.error}</p>
                  ) : null}
                  <button
                    onClick={handleDownloadAuditCertificate}
                    className="mt-1 px-5 py-2.5 rounded-xl bg-[#DA291C] hover:bg-[#B91C1C] text-white text-xs font-bold transition-all shadow-sm flex items-center gap-1.5"
                  >
                    <span></span>
                    <span>Download Application Guardian Audit Certificate</span>
                  </button>
                </div>
              ) : (
                <>
                {/* 1. E-sign the proposal */}
                <div id="card-esign" className={`p-4 rounded-xl border space-y-3 ${esignValid ? 'border-emerald-300 bg-emerald-50/50' : 'border-slate-200 bg-white'}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-bold text-slate-900">1. E-sign your {industry === 'lending' ? 'loan agreement' : 'proposal'} {esignValid ? '✓' : ''}</h3>
                    <span className="text-[11px] font-semibold px-2 py-0.5 rounded-md bg-amber-100 text-amber-800">Demo e-sign: simulated OTP, not legally binding</span>
                  </div>
                  {esignValid ? (
                    <div className="text-xs text-emerald-900 space-y-1">
                      <div className="font-bold">Signed by {esign.typedName.trim()} on {esign.signedAt ? new Date(esign.signedAt).toLocaleString() : ''}</div>
                      <div className="font-mono text-[11px] break-all text-slate-500">Signature hash: {esign.hash}</div>
                      <button
                        type="button"
                        onClick={() => setEsign((e) => ({ ...e, signedAt: null, hash: null, fingerprint: null, otpCode: null, otpInput: '', otpError: null }))}
                        className="underline text-[11px]"
                      >
                        Sign again
                      </button>
                    </div>
                  ) : esign.otpCode ? (
                    <div className="space-y-2">
                      <p className="text-xs text-slate-700">
                        Enter the 6-digit code to sign as <strong>{esign.typedName.trim()}</strong>. (Demo: no real SMS, the code was shown in the chat.)
                      </p>
                      <div className="flex flex-wrap items-end gap-3">
                        <div>
                          <label htmlFor="field-esign-otp" className="text-[11px] font-semibold text-slate-700 block mb-1">
                            One-time code
                          </label>
                          <input
                            id="field-esign-otp"
                            type="text"
                            inputMode="numeric"
                            maxLength={6}
                            value={esign.otpInput}
                            onChange={(e) => setEsign((s2) => ({ ...s2, otpInput: e.target.value.replace(/\D/g, ''), otpError: null }))}
                            onKeyDown={(e) => e.key === 'Enter' && verifyEsignOtp()}
                            className="w-28 px-3 py-2 rounded-lg border border-slate-300 text-sm text-slate-900 font-mono tracking-widest"
                            aria-label="One-time code to e-sign"
                          />
                        </div>
                        <button type="button" onClick={verifyEsignOtp} className="px-5 py-2.5 rounded-xl bg-[#DA291C] hover:bg-[#B91C1C] text-white font-bold text-xs">
                          Verify &amp; sign
                        </button>
                        <button type="button" onClick={requestEsignOtp} className="text-[11px] underline text-slate-600">
                          Resend code
                        </button>
                      </div>
                      {esign.otpError && <p className="text-xs text-red-600 font-medium">{esign.otpError}</p>}
                    </div>
                  ) : (
                    <>
                      {esign.signedAt && <p className="text-xs font-semibold text-amber-700">Your details changed after you signed, so please sign again.</p>}
                      <label className="flex items-start gap-2 text-xs text-slate-700 cursor-pointer">
                        <input type="checkbox" checked={esign.consent} onChange={(e) => setEsign((s2) => ({ ...s2, consent: e.target.checked, error: null }))} className="mt-0.5 size-4 rounded text-[#0f172a]" />
                        <span>{industry === 'lending'
                          ? 'I declare that the information in this loan agreement is true and complete, and I understand that wrong or hidden facts can lead to the lender recalling the loan. I agree to sign electronically.'
                          : 'I declare that the information in this proposal is true and complete, and I understand that wrong or hidden facts can let the insurer reject a claim (Insurance Act section 45). I agree to sign electronically.'}</span>
                      </label>
                      <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-3 items-end">
                        <div>
                          <label className="text-[11px] font-semibold text-slate-700 block mb-1">Type your full name to sign</label>
                          <input
                            type="text"
                            value={esign.typedName}
                            onChange={(e) => setEsign((s2) => ({ ...s2, typedName: e.target.value, error: null }))}
                            placeholder={profile.fullName || 'Your full name'}
                            className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 font-medium"
                          />
                          {esign.typedName && (
                            <div className="mt-1 text-xl text-slate-800" style={{ fontFamily: '"Snell Roundhand","Brush Script MT",cursive' }}>{esign.typedName}</div>
                          )}
                        </div>
                        <button type="button" onClick={requestEsignOtp} className="px-5 py-2.5 rounded-xl bg-[#DA291C] hover:bg-[#B91C1C] text-white font-bold text-xs">Send code &amp; sign (demo)</button>
                      </div>
                      {esign.error && <p className="text-xs text-red-600 font-medium">{esign.error}</p>}
                    </>
                  )}
                </div>

                {/* 2. Pay the first premium */}
                <div id="card-payment" className={`p-4 rounded-xl border space-y-3 ${paymentValid ? 'border-emerald-300 bg-emerald-50/50' : 'border-slate-200 bg-white'} ${esignValid ? '' : 'opacity-60'}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-bold text-slate-900">2. Pay your first {industry === 'lending' ? 'EMI' : 'premium'} {paymentValid ? '✓' : ''}</h3>
                    <span className="text-[11px] font-semibold px-2 py-0.5 rounded-md bg-amber-100 text-amber-800">Demo checkout: no real money is taken</span>
                  </div>
                  {paymentValid ? (
                    <div className="text-xs text-emerald-900 space-y-0.5">
                      <div className="font-bold">₹{payment.amount} received · transaction {payment.txnId}</div>
                      <div className="text-slate-500">{payment.paidAt ? new Date(payment.paidAt).toLocaleString() : ''} · {payment.mode === 'upi' ? 'UPI' : payment.mode === 'card' ? 'Card' : payment.mode === 'netbanking' ? 'Net banking' : 'Monthly auto-pay'}</div>
                    </div>
                  ) : (
                    <>
                      {payment.status === 'paid' && <p className="text-xs font-semibold text-amber-700">The {industry === 'lending' ? 'EMI' : 'premium'} changed after you paid, so please pay again.</p>}
                      <div className="flex flex-wrap items-center gap-2">
                        {([['upi', 'UPI'], ['card', 'Card'], ['netbanking', 'Net banking'], ['autopay', 'Monthly auto-pay']] as const).map(([m, label]) => (
                          <button
                            key={m}
                            type="button"
                            disabled={!esignValid}
                            onClick={() => setPayment((pm) => ({ ...pm, mode: m }))}
                            className={`px-3 py-1.5 rounded-lg border text-xs font-semibold ${payment.mode === m ? 'bg-[#DA291C] border-[#DA291C] text-white' : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'} disabled:cursor-not-allowed`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <span className="text-xs text-slate-600">{industry === 'lending' ? (
                          <>First EMI: <strong className="text-slate-900 tabular-nums">₹{totalMonthlyPayable}</strong>. Your loan is disbursed once the first EMI is set up.</>
                        ) : (
                          <>First month's premium: <strong className="text-slate-900 tabular-nums">₹{totalMonthlyPayable}</strong>. Your cover starts once the first premium is received.</>
                        )}</span>
                        <button
                          type="button"
                          disabled={!esignValid || payment.status === 'processing'}
                          onClick={payFirstPremium}
                          className="px-5 py-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-xs disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          {payment.status === 'processing' ? 'Processing…' : `Pay ₹${totalMonthlyPayable} (demo)`}
                        </button>
                      </div>
                      {!esignValid && <p className="text-[11px] text-slate-500">Sign the {industry === 'lending' ? 'loan agreement' : 'proposal'} first.</p>}
                    </>
                  )}
                </div>

                <div className="flex flex-wrap justify-between items-center gap-3 pt-2 border-t border-slate-100">
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => setActiveStep(4)}
                      className="px-5 py-2.5 rounded-xl bg-white border border-slate-300 text-slate-700 font-semibold text-xs hover:bg-slate-50"
                    >
                      ← Back to Step 4: {industry === 'lending' ? 'Income & Employment' : 'Medical'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowTermsDrawer(true)}
                      className="px-4 py-2.5 rounded-xl bg-red-50 hover:bg-red-100 text-[#0f172a] border border-red-300 font-bold text-xs flex items-center gap-1.5 transition-all"
                      title="Review all statutory Terms & Conditions before binding"
                    >
                      <span>Review Terms (T&C)</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleDownloadAuditCertificate}
                      className="px-4 py-2.5 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-900 border border-emerald-300 font-bold text-xs flex items-center gap-1.5 transition-all"
                      title="Download Application Guardian Audit Certificate"
                    >
                      <span>Audit Certificate</span>
                    </button>
                  </div>
                  <button
                    onClick={submitPolicyProposal}
                    disabled={!esignValid || !paymentValid}
                    title={!esignValid || !paymentValid ? `Sign the ${industry === 'lending' ? 'loan agreement and pay the first EMI' : 'proposal and pay the first premium'} first` : undefined}
                    className="px-7 py-3.5 rounded-xl bg-[#DA291C] hover:bg-[#B91C1C] text-white font-bold text-xs uppercase tracking-wider shadow-sm transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {industry === 'lending' ? `Confirm & Disburse Loan (₹${totalMonthlyPayable}/mo EMI)` : `Confirm & Lock Policy (₹${totalMonthlyPayable}/mo)`}
                  </button>
                </div>
                </>
              )}
            </div>
          )}

        </div>

        {/* Right Sticky Sidebar: Premium Breakdown & Docked OmniCB Advisor */}
        <div className="lg:min-h-0 lg:overflow-y-auto flex flex-col gap-3">
          
          {/* Premium Breakdown Card */}
          <div className="nx-card p-3 shrink-0">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500">{industry === 'lending' ? 'EMI Summary' : 'Premium Summary'}</h3>
              <button
                type="button"
                onClick={() => setShowPremiumDetail((v) => !v)}
                className="text-[11px] text-slate-500 hover:text-[#0f172a]"
              >
                {showPremiumDetail ? 'Hide breakdown ▾' : 'Breakdown ▸'}
              </button>
            </div>
            <div className="flex items-baseline justify-between mt-0.5 font-sans">
              <span className="flex items-baseline gap-2">
                <span className="font-bold text-sm text-[#111827]">Monthly Payable:</span>
                <span className="text-2xl font-bold text-[#0f172a] tabular-nums">₹{totalMonthlyPayable}</span>
              </span>
              {industry !== 'lending' && (
              <span className="text-[11px] text-emerald-700">
                est. tax saving <span className="font-bold tabular-nums">₹{annualTaxSavings}</span>/yr
              </span>
              )}
            </div>
            {showPremiumDetail && (<>
            <div className="space-y-2 text-xs tabular-nums text-slate-600 mt-2 pt-2 border-t border-slate-100">
              <div className="flex justify-between">
                <span>{industry === 'lending'
                  ? `Loan Amount (${baseSumAssured === '1cr' ? '₹5L' : baseSumAssured === '1.5cr' ? '₹7.5L' : '₹10L'}):`
                  : `Base Cover (${baseSumAssured === '1cr' ? '₹1 Cr' : baseSumAssured === '1.5cr' ? '₹1.5 Cr' : '₹2 Cr'}):`}</span>
                <span className="text-slate-900 font-semibold">₹{monthlyBase}</span>
              </div>

              {selectedRiders.criticalIllness && (
                <div className="flex justify-between text-[#DA291C]">
                  <span>+ Critical Illness (₹25L):</span>
                  <span>+₹149</span>
                </div>
              )}

              {selectedRiders.accidentalDeath && (
                <div className="flex justify-between text-[#DA291C]">
                  <span>+ Accidental Cover:</span>
                  <span>+₹79</span>
                </div>
              )}

              {selectedRiders.waiverOfPremium && (
                <div className="flex justify-between text-[#DA291C]">
                  <span>+ Premium Waiver:</span>
                  <span>+₹42</span>
                </div>
              )}

              {selectedRiders.hospitalCash && (
                <div className="flex justify-between text-[#DA291C]">
                  <span>+ Hospital Cash:</span>
                  <span>+₹55</span>
                </div>
              )}

              <div className="flex justify-between text-slate-500 pt-2 border-t border-slate-100">
                <span>Subtotal:</span>
                <span>₹{subtotalMonthly}</span>
              </div>

              <div className="flex justify-between text-slate-500">
                <span>GST on individual life cover:</span>
                <span>Exempt</span>
              </div>

            </div>
            <div className="mt-2">
            {/* Feature 1: Illustrative tax & net cost widget */}
            <div className="p-3 rounded-2xl bg-white border border-slate-200 text-slate-800 flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5">
                  <span className="text-sm"></span>
                  <button type="button" onClick={() => setShowTaxBreakdownWidget((v) => !v)} className="text-xs font-bold text-emerald-950 hover:text-[#0f172a]">Tax & Net Cost (estimate) {showTaxBreakdownWidget ? '▾' : '▸'}</button>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setShowEvidenceDrawer(true)}
                    className="text-[11px] text-slate-600 hover:text-[#0f172a] hover:underline font-bold"
                  >
                    View Clause 7.3 
                  </button>
                  <span className="text-[11px] tabular-nums font-bold px-2 py-0.5 rounded-lg bg-emerald-100 text-emerald-800 border border-emerald-200">
                    Illustrative</span>
                </div>
              </div>

              {showTaxBreakdownWidget && (<>
              <div className="grid grid-cols-2 gap-2 text-[11px] pt-0.5">
                <div className="p-2 rounded-xl bg-white/90 border border-emerald-100">
                  <span className="text-[11px] text-slate-500 block">Gross Premium:</span>
                  <strong className="text-xs text-slate-900 font-bold tabular-nums">₹{totalMonthlyPayable}/mo</strong>
                  <span className="text-[11px] text-slate-400 block tabular-nums">(₹{(totalMonthlyPayable * 12).toLocaleString()}/yr)</span>
                </div>
                <div className="p-2 rounded-xl bg-emerald-100/70 border border-emerald-200">
                  <span className="text-[11px] text-emerald-700 block font-semibold">Total Tax Saved:</span>
                  <strong className="text-xs text-emerald-900 font-bold tabular-nums">
                    -₹{annualTaxSavings.toLocaleString()}/yr
                  </strong>
                  <span className="text-[11px] text-emerald-700 block font-bold">
                    Old regime, 31.2% slab</span>
                </div>
              </div>

              <div className="p-2 rounded-xl bg-white border border-emerald-200 flex justify-between items-center text-[11px]">
                <div>
                  <span className="text-[11px] text-slate-500 block">Net Effective Cost:</span>
                  <strong className="text-sm font-bold text-[#0f172a] tabular-nums">
                    ₹{Math.round(Math.max(0, (totalMonthlyPayable * 12) - annualTaxSavings) / 12)}/mo
                  </strong>
                </div>
                <div className="text-right">
                  <span className="text-[11px] font-bold text-emerald-700 block">
                    Saves about {Math.round((annualTaxSavings / (totalMonthlyPayable * 12)) * 100)}%</span>
                  <span className="text-[11px] text-slate-400 tabular-nums">after tax refund</span>
                </div>
              </div>

              <p className="text-[11px] text-slate-500 leading-tight">
                Illustrative only. Applies to the old tax regime; rider tax treatment depends on the rider terms. Not tax advice.
              </p>
            </>)}
            </div>

            </div>
            </>)}
          </div>

          {/* DOCKED OMNICB CO-BROWSE AGENT (MINIMAL: CONTROLS & TRANSCRIPT ONLY) */}
          <div className="p-3 rounded-2xl border border-white/10 shadow-sm flex flex-col gap-2 bg-[#0f172a] flex-1 min-h-[300px] overflow-y-auto [&>*]:shrink-0">

            {/* Header with Connection Status & Connect/Disconnect Button */}
            <div className="flex items-center justify-between pb-3 border-b border-white/10">
              <div className="flex items-center gap-2.5">
                <div className="size-9 rounded-xl flex items-center justify-center text-white font-bold text-xs bg-[#DA291C]">
                  {mode === 'guardian' ? 'IG' : 'OB'}
                </div>
                <div>
                  <h4 className="text-xs font-bold text-white" data-agent-role={agentRole}>{mode === 'guardian' ? 'Integrity Guardian' : 'OmniCB Co-Browse'}</h4>
                  <p className="text-[11px] text-slate-400 font-medium">
                    {isCoBrowsingConnected ? (
                      <span className="text-emerald-400 font-bold flex items-center gap-1">
                        <span className="size-1.5 rounded-full bg-emerald-500 animate-pulse" />
                        {mode === 'guardian' ? 'Live voice & document review' : 'Live voice & form sync'}</span>
                    ) : (
                      <span className="text-slate-300">Disconnected</span>
                    )}
                  </p>
                </div>
              </div>

              {/* Connect / Disconnect Action Button */}
              {isCoBrowsingConnected ? (
                <button
                  onClick={() => disconnectCoBrowsingSession()}
                  className="px-3 py-1.5 rounded-xl bg-red-700 hover:bg-red-800 text-white font-bold text-xs border border-red-500 transition-all flex items-center gap-1.5"
                >
                  <span></span>
                  <span>Disconnect</span>
                </button>
              ) : (
                <button
                  onClick={connectCoBrowsingSession}
                  disabled={isConnecting}
                  className="px-3 py-1.5 rounded-xl bg-[#DA291C] hover:bg-[#B91C1C] text-white font-bold text-xs transition-all flex items-center gap-1.5 shadow-sm"
                >
                  <span></span>
                  <span>{isConnecting ? 'Connecting...' : 'Connect'}</span>
                </button>
              )}
            </div>

            {/* Collapsible session controls: sharing, control, language, voice, accent */}
            <button
              type="button"
              onClick={() => setShowSessionControls((v) => !v)}
              className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-[11px] transition-all"
            >
              <span className="font-bold text-white uppercase tracking-wider" style={{ fontFamily: 'var(--font-mono-labels)' }}>Session controls</span>
              <span className="flex items-center gap-2 text-slate-300">
                <span className="truncate">
                  {selectedLanguage === 'en' ? 'English' : selectedLanguage === 'hi' ? 'हिंदी' : 'मराठी'} · {selectedVoicePersona.charAt(0).toUpperCase() + selectedVoicePersona.slice(1)}
                  {selectedLanguage === 'en' ? ` · ${englishAccent === 'us' ? 'US' : 'Indian'}` : ''}
                  {isSharingPaused ? ' · sharing paused' : ''}
                  {screenControlStatus === 'granted' ? ' · control on' : ''}
                </span>
                <span>{showSessionControls ? '▾' : '▸'}</span>
              </span>
            </button>

            {showSessionControls && (
            <div className="flex flex-col gap-2">
            {/* Essential Screen Controls Row */}
            <div className="grid grid-cols-2 gap-2 p-2 rounded-xl bg-slate-50 border border-slate-200 text-[11px]">
              {/* Screen Share Toggle */}
              <button
                onClick={() => setIsSharingPaused(!isSharingPaused)}
                disabled={!isCoBrowsingConnected}
                className={`p-2 rounded-lg font-bold flex items-center justify-center gap-1.5 transition-all ${
                  !isCoBrowsingConnected
                    ? 'bg-slate-100 text-slate-400 cursor-not-allowed'
                    : isSharingPaused
                    ? 'bg-amber-100 text-amber-800 border border-amber-300'
                    : 'bg-white hover:bg-slate-100 text-slate-800 border border-slate-200'
                }`}
              >
                <span>{isSharingPaused ? 'Resume sharing' : 'Pause sharing'}</span>
              </button>

              {/* Remote Control Toggle */}
              <button
                onClick={() => {
                  if (screenControlStatus === 'granted') {
                    revokeScreenControl();
                  } else {
                    grantScreenControl();
                  }
                }}
                disabled={!isCoBrowsingConnected}
                className={`p-2 rounded-lg font-bold flex items-center justify-center gap-1.5 transition-all ${
                  !isCoBrowsingConnected
                    ? 'bg-slate-100 text-slate-400 cursor-not-allowed'
                    : screenControlStatus === 'granted'
                    ? 'bg-[#0f172a] text-white'
                    : 'bg-white hover:bg-slate-100 text-slate-800 border border-slate-200'
                }`}
              >
                <span>{screenControlStatus === 'granted' ? 'Control Active' : 'Grant Control'}</span>
              </button>
            </div>

            {/* Language Selection */}
            <div className="flex items-center justify-between px-2.5 py-1.5 rounded-xl bg-slate-50 border border-slate-200 text-[11px]">
              <span className="text-slate-600 font-medium">Language:</span>
              <div className="flex gap-1">
                {(['en', 'hi', 'mr'] as const).map((l) => (
                  <button
                    key={l}
                    onClick={() => handleLanguageChange(l)}
                    className={`px-2 py-0.5 rounded text-[11px] font-bold transition-all ${
                      selectedLanguage === l
                        ? 'bg-[#0f172a] text-white'
                        : 'bg-white text-slate-700 hover:bg-slate-100 border border-slate-200'
                    }`}
                  >
                    {l === 'en' ? 'English' : l === 'hi' ? 'हिंदी' : 'मराठी'}
                  </button>
                ))}
              </div>
            </div>

            {/* Curated Best Neural Voices */}
            <div className="flex items-center justify-between px-2.5 py-1.5 rounded-xl bg-slate-50 border border-slate-200 text-[11px]">
              <span className="text-slate-600 font-medium">Voice:</span>
              <div className="flex gap-1">
                {[
                  { id: 'veena', label: 'Veena', sub: 'Female Indian Accent Advisor' },
                  { id: 'rishi', label: 'Rishi', sub: 'Male Indian Accent Advisor' },
                  { id: 'nova', label: 'Nova', sub: 'Warm Natural Advisor' },
                  { id: 'aura', label: 'Aura', sub: 'Executive AI Tone' },
                ].map((v) => (
                  <button
                    key={v.id}
                    type="button"
                    onClick={() => {
                      setSelectedVoicePersona(v.id as any);
                      playChime();
                    }}
                    title={v.sub}
                    className={`px-2 py-0.5 rounded text-[11px] font-bold transition-all ${
                      selectedVoicePersona === v.id
                        ? 'bg-[#0f172a] text-white'
                        : 'bg-white text-slate-700 hover:bg-slate-100 border border-slate-200'
                    }`}
                  >
                    {v.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Spoken-output engine. Google is the default; Meta MMS is experimental (local server, slower, one voice per language). */}
            <div className="flex items-center justify-between px-2.5 py-1.5 rounded-xl bg-slate-50 border border-slate-200 text-[11px]">
              <span className="text-slate-600 font-medium">TTS:</span>
              <div className="flex gap-1">
                {([
                  ['google', 'Google'],
                  ['meta-mms', 'Meta MMS (Experimental)'],
                ] as const).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    disabled={id === 'meta-mms'}
                    aria-disabled={id === 'meta-mms'}
                    title={id === 'meta-mms' ? 'Experimental and not enabled in this demo: voice is Google Cloud TTS' : 'Google Cloud TTS'}
                    onClick={() => {
                      if (id === 'meta-mms') return;
                      setTtsProvider(id);
                      ttsProviderRef.current = id;
                    }}
                    className={`px-2 py-0.5 rounded text-[11px] font-bold transition-all ${
                      id === 'meta-mms'
                        ? 'bg-slate-100 text-slate-400 border border-slate-200 cursor-not-allowed'
                        : ttsProvider === id ? 'bg-[#0f172a] text-white' : 'bg-white text-slate-700 hover:bg-slate-100 border border-slate-200'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {/* English accent (Hindi / Marathi use their own hi-IN / mr-IN voices) */}
            <div className="flex items-center justify-between px-2.5 py-1.5 rounded-xl bg-slate-50 border border-slate-200 text-[11px]">
              <span className="text-slate-600 font-medium">English accent:</span>
              <div className="flex gap-1">
                {([
                  ['in', 'Indian'],
                  ['us', 'US'],
                ] as const).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => {
                      setEnglishAccent(id);
                      playChime();
                    }}
                    className={`px-2 py-0.5 rounded text-[11px] font-bold transition-all ${
                      englishAccent === id ? 'bg-[#0f172a] text-white' : 'bg-white text-slate-700 hover:bg-slate-100 border border-slate-200'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            {/* What the agent sees: exactly what is sent to Muse Spark, with a pause control */}
            <div className="rounded-xl bg-slate-50 text-slate-800 border border-slate-200 overflow-hidden">
              <button type="button"onClick={() => setShowAgentView((v) => !v)} className="w-full flex items-center justify-between px-3 py-2 text-[11px] font-bold">
                <span>What the agent sees</span>
                <span className="font-normal text-slate-400">{agentFrameLabel} {showAgentView ? '▾' : '▸'}</span>
              </button>
              {showAgentView && (
                <div className="px-3 pb-3 flex flex-col gap-2 text-[11px]">
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <div className="text-slate-400 mb-1">Last frame sent{agentView.step ? `(step ${agentView.step})` : ''}</div>
                      {agentView.frameDataUrl ? (
                        <button
                          type="button"
                          onClick={() => setShowAgentFrameModal(true)}
                          title="Open full size"
                          className="group relative w-full rounded-lg border border-slate-200 bg-white overflow-hidden cursor-zoom-in"
                        >
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={agentView.frameDataUrl} alt="The reduced-size frame of this form last sent to the agent" className="w-full block" />
                          <span className="absolute inset-x-0 bottom-0 bg-black/60 text-white text-[10px] font-bold py-1 text-center opacity-0 group-hover:opacity-100 transition-opacity">
                            Click to view full size
                          </span>
                        </button>
                      ) : (
                        <div className="w-full aspect-[4/3] rounded-lg border border-dashed border-slate-200 flex items-center justify-center text-slate-500">
                          {isCoBrowsingConnected ? 'Sent on step changes' : 'Not connected'}
                        </div>
                      )}
                    </div>
                    <div>
                      <div className="text-slate-400 mb-1">Form details sent</div>
                      <ul className="space-y-0.5 text-slate-700">
                        {agentDetailLines.map((line) => (
                          <li key={line}>{line}</li>
                        ))}
                        <li className="text-slate-400">Not sent: Aadhaar, PAN and mobile numbers (masked placeholders only)</li>
                      </ul>
                    </div>
                  </div>
                  {kycRedaction?.redactedDataUrl && (
                    <div className="text-slate-400">Document read by the agent: the version shown in the privacy shield above, with photos, signatures, QR codes and ID numbers pixelated.</div>
                  )}
                  <div className="flex items-center justify-between pt-1 border-t border-slate-200">
                    <button
                      type="button"
                      onClick={() => setIsSharingPaused((p) => !p)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-bold ${isSharingPaused ? 'bg-emerald-600 text-white' : 'bg-amber-500 text-slate-900'}`}
                    >
                      {isSharingPaused ? 'Resume sharing' : 'Pause sharing'}
                    </button>
                    <label className="flex items-center gap-1.5 text-slate-400 cursor-pointer">
                      <input type="checkbox"checked={showDevPanel} onChange={(e) => setShowDevPanel(e.target.checked)} className="accent-[#DA291C]" />
                      Under the hood (models, timings)
                    </label>
                  </div>
                  <p className="text-slate-500 leading-tight">Frames are reduced-size snapshots taken when you change steps, not a video stream. Pausing stops frames and form details from being sent; voice stays on.</p>
                </div>
              )}
            </div>

            </div>
            )}

            {/* Two-Way Conversational Voice Mic Button */}
            <div className="flex flex-col gap-2">
              <button
                type="button"
                onClick={toggleVoiceListening}
                className={`w-full py-3 px-4 rounded-full font-bold text-xs transition-all flex items-center justify-center gap-2.5 shadow-sm ${
                  !isCoBrowsingConnected
                    ? 'bg-white/10 hover:bg-white/20 text-slate-200 border border-white/20'
                    : isListeningVoice
                    ? 'bg-[#DA291C] hover:bg-[#B91C1C] text-white ring-4 ring-red-400/40'
                    : voiceThinking
                    ? 'bg-amber-700 text-white ring-2 ring-amber-300'
                    : isSpeaking
                    ? 'bg-white/10 text-white ring-2 ring-white/20'
                    : 'bg-[#DA291C] hover:bg-[#B91C1C] text-white'
                }`}
              >
                {(isListeningVoice || isSpeaking) && (
                  <div className="flex items-center gap-1 h-3.5">
                    <span className="w-1 bg-white rounded-full eq-bar-1" />
                    <span className="w-1 bg-white rounded-full eq-bar-2" />
                    <span className="w-1 bg-white rounded-full eq-bar-3" />
                  </div>
                )}
                <span>{!isCoBrowsingConnected
                    ? 'Start a session to talk'
                    : isListeningVoice
                    ? 'Listening hands-free (click to stop)'
                    : voiceThinking
                    ? `${roleLabel('agent')} reasoning…`
                    : isSpeaking
                    ? 'Agent Speaking… (click to interrupt)'
                    : wording('liveVoiceButton')}</span>
              </button>

              {micPermissionError && (
                <div className="p-2 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-[11px]"> {micPermissionError}</div>
              )}

              {showDevPanel && (prefetchInfo || verifications.length > 0 || memoryFacts.length > 0) && (
                <div className="p-2 rounded-xl bg-slate-50 border border-slate-200 text-[11px] text-slate-700 flex flex-col gap-1">
                  {memoryFacts.length > 0 && (
                    <div>
                      <span className="font-bold">Customer memory</span> <span className="text-slate-400">({memoryFacts.length} facts, SQLite, extracted by {roleLabel('agent')})</span>
                      <ul className="list-disc pl-4">
                        {memoryFacts.slice(-3).map((f, i) => (
                          <li key={i} className="truncate">{f}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {prefetchInfo && (
                    <div>
                      <span className="font-bold"> Pre-answered by {roleLabel('agent')}</span> <span className="text-slate-400">({prefetchInfo.ms} ms, step {prefetchInfo.step ?? '?'})</span>
                      <ul className="list-disc pl-4">
                        {prefetchInfo.questions.map((q, i) => (
                          <li key={i} className="truncate">{q}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {verifications.slice(-2).map((v) => (
                    <div key={v.id} className="truncate">
                      <span className="font-bold"> {roleLabel('judge')}</span> {v.status === 'pending' ? 'verifying…' : v.status} · {v.actionTitle}
                      {v.reason ? ` — ${v.reason}` : ''}
                    </div>
                  ))}
                </div>
              )}

              {/* Dynamic Mic Decibel Level & Transcript */}
              {isListeningVoice && (
                <div className="px-2 py-1 rounded-xl bg-red-50 border border-red-200 text-red-950 text-[11px] flex flex-col gap-0.5">
                  <div className="flex items-center gap-2 text-[11px] text-red-700 tabular-nums font-bold">
                    <span className="size-1.5 rounded-full bg-red-500 animate-ping" />
                    <span style={{ fontFamily: 'var(--font-mono-labels)' }}>MIC</span>
                    <div className="flex-1 h-1.5 rounded-full bg-red-200 overflow-hidden">
                      <div
                        ref={micDecibelBarRef}
                        className="h-full bg-gradient-to-r from-emerald-500 via-amber-500 to-red-600 transition-all duration-75"
                        style={{ width: '10%' }}
                      />
                    </div>
                    <span ref={micDecibelTextRef}>0%</span>
                  </div>
                  <p className="text-[11px] text-red-900 truncate">
                    {voiceTranscriptLive ? `"${voiceTranscriptLive}"` : 'Listening to your voice now...'}
                  </p>
                  {showDevPanel && (
                  <p className="text-[11px] text-red-700/80 tabular-nums leading-tight">
                    ASR {voiceTelemetry.asrModel || '…'}
                    {voiceTelemetry.sparkTtftMs !== null
                      ? ` • ${roleLabel('agent')} first token ${voiceTelemetry.sparkTtftMs} ms, total ${voiceTelemetry.sparkTotalMs} ms (${voiceTelemetry.reasoningEffort})`
                      : ''}
                    {voiceTelemetry.ttsMs !== null ? ` • Google TTS ${voiceTelemetry.ttsMs} ms (${voiceTelemetry.ttsVoice})` : ''}
                  </p>
                  )}
                </div>
              )}
            </div>

            {/* Live Conversation Transcript */}
            <div className="flex flex-col flex-1 min-h-[90px]">
              <div className="flex items-center justify-between text-[11px] font-bold text-white pb-1.5 border-b border-white/10">
                <span className="uppercase tracking-wider" style={{ fontFamily: 'var(--font-mono-labels)' }}>Conversation Transcript</span>
                <span className="text-[11px] font-normal text-slate-300" style={{ fontFamily: 'var(--font-mono-labels)' }}>{chatMessages.length} entries</span>
              </div>
              
              <div ref={chatBottomRef} tabIndex={0} role="log" aria-label="Conversation with the agent" className="flex-1 min-h-0 overflow-y-auto space-y-2 py-2 pr-1 text-xs">
                {chatMessages.map((msg, i) => (
                  <div
                    key={i}
                    className={`p-3 rounded-xl leading-relaxed ${
                      msg.spoken === false
                        ? 'bg-transparent text-slate-400 border border-dashed border-white/10'
                        : msg.sender === 'agent'
                        ? 'bg-white/5 text-slate-100'
                        : 'bg-white/10 text-white ml-6 border border-white/10'
                    }`}
                  >
                    <div className="flex justify-between text-[11px] text-slate-300 tabular-nums mb-1">
                      <span className="font-bold uppercase tracking-wider" style={{ fontFamily: 'var(--font-mono-labels)' }}>
                        {msg.sender === 'agent' ? agentLabel(msg.role) : 'You'}
                        {msg.spoken === false ? ' · not spoken' : ''}
                      </span>
                      <span style={{ fontFamily: 'var(--font-mono-labels)' }}>{msg.time}</span>
                    </div>
                    <p className={msg.spoken === false ? 'italic' : undefined}>{msg.text}</p>
                  </div>
                ))}
              </div>
            </div>

            {/* Ask Question Input with Mic Button */}
            <div className="pt-2 border-t border-white/10 flex gap-2 items-center">
              <div className="relative flex-1">
                <input
                  data-testid="ask-input"
                  type="text"
                  value={userQuery}
                  onChange={(e) => setUserQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleAskAgent();
                  }}
                  placeholder={
                    selectedLanguage === 'hi'
                      ? 'माइक से बोलें या प्रश्न लिखें...'
                      : selectedLanguage === 'mr'
                      ? 'माईक द्वारे बोला किंवा प्रश्न टाईप करा...'
                      : 'Ask a question or speak via mic...'
                  }
                  className="w-full pl-3 pr-9 py-2 rounded-xl border border-white/20 bg-white/5 text-xs text-white placeholder:text-slate-400 focus:outline-none focus:border-[#DA291C]"
                />
                <button
                  type="button"
                  onClick={toggleVoiceListening}
                  className={`absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-full transition-all ${
                    isListeningVoice ? 'bg-red-500 text-white animate-pulse' : 'text-slate-400 hover:text-[#DA291C]'
                  }`}
                  title="Speak your question using microphone"
                >
                  
                </button>
              </div>

              <button
                data-testid="ask-button"
                onClick={handleAskAgent}
                disabled={!userQuery.trim() || isConnecting}
                title={isConnecting ? 'Reconnecting…' : undefined}
                className="px-3.5 py-2 rounded-xl bg-[#DA291C] hover:bg-[#B91C1C] disabled:opacity-50 text-white font-bold text-xs transition-all flex items-center gap-1"
              >
                <span>{isConnecting ? 'Reconnecting…' : 'Ask'}</span>
              </button>
            </div>

          </div>

        </div>
        </div>
      </main>

      {/* 5. Pure Co-Browsing: Agent Remote Virtual Cursor.
          Always mounted (opacity-toggled, not conditionally rendered) so top/left changes always
          have a previous value to transition from - a freshly-mounted element can't animate its
          first move, which used to make the very first glide of each session pop in instead. */}
      <div
        className="agent-cursor"
        aria-hidden="true"
        style={{ left: `${agentCursor.x}px`, top: `${agentCursor.y}px`, opacity: agentCursor.visible ? 1 : 0 }}
      >
        <div className="relative">
          {/* Sleek SVG Cursor Pointer */}
          <svg
            className={`w-7 h-7 text-[#DA291C] filter drop- shadow-sm transition-transform duration-150 ${
              agentCursor.clicking ? 'scale-75' : 'scale-100'
            }`}
            viewBox="0 0 24 24"
            fill="currentColor"
          >
            <path d="M4 0l16 12.279-6.951 1.17 4.325 8.817-3.596 1.734-4.35-8.879-5.428 5.428v-20.549z" />
          </svg>
          {/* Agent Avatar Badge & Action Tooltip */}
          <div className="absolute left-6 top-3 bg-[#0f172a] text-white text-[11px] font-sans px-2.5 py-1.5 rounded-lg shadow-sm border border-slate-700 whitespace-nowrap flex flex-col gap-0.5">
            <span className="font-bold flex items-center gap-1.5 text-slate-300">
              <span className="size-2 rounded-full bg-emerald-400 animate-ping" />
              <span>{agentCursor.label}</span></span>
            <span className="text-[11px] text-white font-medium">{agentCursor.actionDesc}</span>
          </div>
        </div>
      </div>

      {/* Click Ripple Indicators */}
      {clickIndicators.map((ind) => (
        <div
          key={ind.id}
          className="agent-click-indicator"
          style={{ left: `${ind.x}px`, top: `${ind.y}px` }}
        />
      ))}

      {/* 6. Meta Multimodal Architecture & Video Pipeline Inspector Modal */}
      {showArchInspector && (
        <div className="fixed inset-0 z-[99999] bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div role="dialog" aria-modal="true" aria-labelledby="arch-inspector-title" className="bg-white rounded-3xl max-w-3xl w-full max-h-[90vh] overflow-y-auto shadow-sm border border-slate-200 flex flex-col">

            {/* Modal Header */}
            <div className="p-6 bg-[#0f172a] text-white rounded-t-3xl flex items-center justify-between border-b border-slate-800">
              <div className="flex items-center gap-3">
                <div className="size-10 rounded-2xl bg-[#DA291C] flex items-center justify-center font-bold text-base shadow-sm">
                  OB
                </div>
                <div>
                  <h3 id="arch-inspector-title" className="text-base font-bold">{wording('architectureTitle')}</h3>
                  <p className="text-xs text-slate-300">Real-Time Screen/Video Feed Perception & Dual-Cursor Pipeline</p>
                </div>
              </div>
              <button
                onClick={() => setShowArchInspector(false)}
                aria-label="Close architecture inspector"
                className="size-8 rounded-full bg-white/10 hover:bg-white/20 text-white flex items-center justify-center font-bold text-sm transition-all"
              >
                ✕
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-6 space-y-6 text-xs text-slate-700">
              
              {/* Section 1: Meta Models Table */}
              <div>
                <h4 className="text-sm font-bold text-[#111827] mb-2 flex items-center gap-2">
                  <span>1.</span>
                  <span>Which model does what</span>
                </h4>
                <div className="overflow-x-auto rounded-xl border border-slate-200">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-50 text-slate-800 font-bold border-b border-slate-200">
                      <tr>
                        <th className="p-3">Model / Technology</th>
                        <th className="p-3">What it does here</th>
                        <th className="p-3">Where it is used</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {(MODEL_PROVIDER_PUBLIC === 'vertex' ? VERTEX_MODEL_CARDS : [
                        { name: 'Muse Spark 1.3', tag: 'Meta Model API', does: 'Reads the form state, a screenshot of the form and the passages found for the question, answers in English, Hindi or Marathi and returns one allowed action.', role: 'Replies for the OmniCB co-browse agent; reads documents after the private parts are hidden; finds ID numbers on blurred copies; writes underwriter case notes.' },
                        { name: 'Muse Spark Open', tag: 'Open weights, served on Modal', does: 'Reads a whole masked policy document in one call and returns its sections, coverage, exclusions, the facts it states and questions to put to the insurer.', role: 'Everything the Integrity Guardian does: the document review and its spoken answers. The co-browse agent does not use it, and if it is unavailable the Guardian shows an error.' },
                        { name: 'Muse Wonder', tag: 'Meta Model API', does: 'Checks each action the agent took against what the customer said: approve, amend, reject, or ask for one more detail. Rejected actions are reverted.', role: 'Action verifier, and the narrative in the audit certificate.' },
                        { name: 'Muse Voice Transcribe', tag: 'Meta Model API', does: 'Real-time speech to text for English, Hindi and Marathi from the customer microphone.', role: 'Customer voice in. The session is reopened before its 60 minute limit.' },
                        { name: 'SAM 3.1', tag: 'Meta Model API', does: 'Finds the photo, signature and QR code on heavily blurred copies of an ID card.', role: 'Privacy shield: the original image stays in the browser and the browser hides those areas before anything reads the card.' },
                        { name: 'Muse Image', tag: 'Meta Model API', does: 'Generates the personalised policy summary card.', role: 'Policy card at the end of the application.' },
                        { name: 'Google Cloud Text-to-Speech', tag: 'Not a Meta model', does: 'Speaks the agents\' replies. Meta has no text-to-speech model, so this is the one outside voice service.', role: 'Voice out. The two agents use different voices.' },
                        { name: 'Muse Glimmer and Muse Code', tag: 'Not used', does: 'Muse Glimmer (open weights for local agents) is not part of this product. Muse Code is a coding tool and is not part of the product either.', role: 'None.' },
                      ]).map((r) => (
                        <tr key={r.name} className="hover:bg-slate-50/50 align-top">
                          <td className="p-3 font-bold text-[#DA291C]">
                            <span>{r.name}</span>
                            <div><span className="text-[11px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-normal">{r.tag}</span></div>
                          </td>
                          <td className="p-3">{r.does}</td>
                          <td className="p-3">{r.role}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Section 2: How a turn works */}
              <div>
                <h4 className="text-sm font-bold text-[#111827] mb-2 flex items-center gap-2">
                  <span>2.</span>
                  <span>What happens on each turn</span>
                </h4>
                <div className="p-4 rounded-2xl bg-slate-900 text-white space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-4 gap-2 text-center text-[11px]">
                    <div className="p-2.5 rounded-xl bg-slate-100 border border-slate-200 text-slate-900">
                      <div className="text-emerald-700 font-bold mb-1">1. Voice in</div>
                      <span>Microphone audio goes over WebRTC to the agent; {roleLabel('asr')} turns it into text.</span>
                    </div>
                    <div className="p-2.5 rounded-xl bg-slate-100 border border-slate-200 text-slate-900">
                      <div className="text-amber-700 font-bold mb-1">2. Reason</div>
                      <span>{roleLabel('agent')} gets the form state, a screenshot and a few retrieved passages, and replies with one allowed action.</span>
                    </div>
                    <div className="p-2.5 rounded-xl bg-slate-100 border border-slate-200 text-slate-900">
                      <div className="text-[#0f172a] font-bold mb-1">3. Check</div>
                      <span>The step gate and {roleLabel('judge')} check the action; material answers wait for your Confirm.</span>
                    </div>
                    <div className="p-2.5 rounded-xl bg-[#0f172a] border border-[#0f172a]">
                      <div className="text-white font-bold mb-1">4. Act and speak</div>
                      <span>The form is updated with a visible second cursor and the reply is spoken by {roleLabel('tts')}.</span>
                    </div>
                  </div>
                  <ul className="list-disc pl-4 space-y-1 text-slate-300 text-[11px] font-sans pt-1">
                    <li><strong>What the model receives:</strong> the form values as JSON, a reduced-size picture of the form (identity-number fields left out), and only the passages that match your question. Aadhaar, PAN and mobile numbers you type are never sent.</li>
                    <li><strong>Documents:</strong> the original stays in your browser. Only heavily blurred copies, where text cannot be read, go to {wording('locatorModels')}; the reader then gets the image with those areas pixelated. Name, date of birth, address and PIN stay readable on that image and do go to {wording('readerModel')}.</li>
                    <li><strong>Two agents:</strong> the co-browsing agent fills the application; Integrity Guardian reviews the proposed policy with its own prompt, knowledge base and voice and never changes the application.</li>
                    <li><strong>Your control:</strong> pause sharing or revoke control at any time (ESC); you make the declarations, sign and pay yourself.</li>
                  </ul>
                </div>
              </div>

            </div>

            {/* Modal Footer */}
            <div className="p-4 bg-slate-50 rounded-b-3xl border-t border-slate-100 flex justify-end">
              <button
                onClick={() => setShowArchInspector(false)}
                className="px-5 py-2 rounded-xl bg-[#DA291C] hover:bg-[#B91C1C] text-white font-bold text-xs transition-all"
              >
                Close Inspector
              </button>
            </div>

          </div>
        </div>
      )}

      {/* Feature 2: Interactive Policy Evidence Drawer (Visual Grounding Proof) */}
      {showEvidenceDrawer && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex justify-end transition-opacity">
          <div role="dialog" aria-modal="true" aria-labelledby="evidence-drawer-title" className="w-full max-w-xl bg-white h-full shadow-sm flex flex-col p-6 overflow-y-auto animate-in slide-in-from-right duration-200">
            <div className="flex items-center justify-between pb-4 border-b border-slate-200">
              <div className="flex items-center gap-2.5">
                <span className="text-2xl"></span>
                <div>
                  <h3 id="evidence-drawer-title" className="text-sm font-bold text-slate-950">Official {industry === 'lending' ? 'Loan' : 'Policy'} Evidence Viewer</h3>
                  <p className="text-[11px] text-slate-500 tabular-nums">Demo product, not a registered plan • {industry === 'lending' ? 'Lendara Personal Loan' : 'NexaSure Flexi Shield'}</p>
                </div>
              </div>
              <button
                onClick={() => setShowEvidenceDrawer(false)}
                aria-label="Close policy evidence viewer"
                className="size-8 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs flex items-center justify-center transition-all"
              >
                ✕
              </button>
            </div>

            {/* Clause Selector Tabs */}
            <div className="flex gap-1.5 my-3 overflow-x-auto pb-1 text-xs">
              {Object.entries(ACTIVE_EVIDENCE_CLAUSES).map(([key, item]) => (
                <button
                  key={key}
                  onClick={() => setSelectedEvidenceClause(key)}
                  className={`px-3 py-1.5 rounded-xl font-bold whitespace-nowrap transition-all text-[11px] ${
                    selectedEvidenceClause === key
                      ? 'bg-[#DA291C] text-white'
                      : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                  }`}
                >
                  {item.clauseId}
                </button>
              ))}
            </div>

            {/* Rendered Document View */}
            {ACTIVE_EVIDENCE_CLAUSES[selectedEvidenceClause] && (
              <div className="flex-1 flex flex-col gap-4">
                <div className="p-4 rounded-2xl bg-amber-50/60 border border-amber-200 flex flex-col gap-2">
                  <div className="flex justify-between items-center text-[11px] text-amber-900 tabular-nums">
                    <span className="font-bold">{ACTIVE_EVIDENCE_CLAUSES[selectedEvidenceClause].document}</span>
                    <span>Page {ACTIVE_EVIDENCE_CLAUSES[selectedEvidenceClause].page}</span>
                  </div>
                  <h4 className="text-xs font-bold text-slate-900">{ACTIVE_EVIDENCE_CLAUSES[selectedEvidenceClause].title}</h4>

                  {/* Highlighted Yellow Text Excerpt */}
                  <div className="p-3.5 rounded-xl bg-amber-100/90 border-l-4 border-amber-500 text-xs text-slate-950 leading-relaxed font-serif">
                    "{ACTIVE_EVIDENCE_CLAUSES[selectedEvidenceClause].highlightedText}"
                  </div>

                  <p className="text-[11px] text-amber-950 font-medium">
                     <strong>Plain English Explanation:</strong> {ACTIVE_EVIDENCE_CLAUSES[selectedEvidenceClause].summary}
                  </p>
                </div>

                <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-950 text-xs flex items-center gap-2">
                  <span className="text-base"></span>
                  <span><strong>Source:</strong> wording follows IRDAI's master circulars. NexaSure is a fictional demo product, so this is not a filed policy contract.</span>
                </div>
              </div>
            )}

            <div className="pt-4 border-t border-slate-200 flex justify-end">
              <button
                onClick={() => setShowEvidenceDrawer(false)}
                className="px-5 py-2 rounded-xl bg-[#DA291C] hover:bg-[#B91C1C] text-white font-bold text-xs"
              >
                Close Evidence Viewer
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Feature 5: Application Guardian Audit Certificate Modal */}
      {/* Full-size view of the last frame sent to Muse Spark */}
      {showAgentFrameModal && (
        <div
          className="fixed inset-0 z-[99998] bg-black/70 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setShowAgentFrameModal(false)}
        >
          <div
            className="bg-white rounded-2xl shadow-2xl w-full max-w-6xl max-h-[92vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-5 py-3 border-b border-slate-200">
              <div>
                <h3 className="text-sm font-bold text-slate-900">What the agent sees</h3>
                <p className="text-[11px] text-slate-500">
                  Reduced-size frame sent to {roleLabel('agent')}{agentView.step ? ` on step ${agentView.step}` : ''} · {agentFrameLabel}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowAgentFrameModal(false)}
                className="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold"
              >
                Close
              </button>
            </div>
            <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[1fr_280px]">
              <div className="min-h-0 overflow-auto bg-slate-100 p-3 flex items-start justify-center">
                {agentView.frameDataUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={agentView.frameDataUrl} alt="Full-size view of the frame last sent to the agent" className="max-w-full h-auto rounded-lg border border-slate-200 bg-white shadow" />
                ) : (
                  <div className="text-slate-500 text-sm py-20">No frame has been sent yet.</div>
                )}
              </div>
              <div className="border-t lg:border-t-0 lg:border-l border-slate-200 p-4 text-[12px] overflow-auto">
                <div className="text-slate-400 font-bold uppercase tracking-wider text-[10px] mb-2">Form details sent</div>
                <ul className="space-y-1 text-slate-700">
                  {agentDetailLines.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
                <div className="mt-3 p-2.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-[11px] leading-snug">
                  Form details and screenshots contain only masked placeholders for Aadhaar, PAN and mobile numbers. A document you choose to scan is read separately, with photos, signatures, QR codes and ID numbers pixelated first.
                </div>
                <p className="mt-3 text-slate-500 text-[11px] leading-snug">
                  Frames are taken when you change steps, not streamed. Pause sharing stops frames and form details; voice stays on.
                </p>
              </div>
            </div>
          </div>
        </div>
      )}

      {showAuditCertModal && auditCertData && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div role="dialog" aria-modal="true" aria-labelledby="audit-cert-title" className="w-full max-w-2xl bg-white rounded-3xl shadow-sm border border-slate-200 p-6 flex flex-col gap-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <div className="flex items-center gap-2.5">
                <span className="text-2xl"></span>
                <div>
                  <h3 id="audit-cert-title" className="text-base font-bold text-slate-950">Application Guardian Audit Certificate</h3>
                  <p className="text-xs text-slate-500 tabular-nums">Legal Non-Repudiation & Transparency Record</p>
                </div>
              </div>
              <button
                onClick={() => setShowAuditCertModal(false)}
                aria-label="Close audit certificate"
                className="size-8 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs flex items-center justify-center transition-all"
              >
                ✕
              </button>
            </div>

            <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 space-y-3 text-xs">
              <div className="flex justify-between items-center text-[11px] pb-2 border-b border-slate-200">
                <span className="text-slate-500 tabular-nums">Certificate Hash:</span>
                <span className="font-bold text-slate-900 tabular-nums">{auditCertData.certificateId}</span>
              </div>

              <div className="grid grid-cols-2 gap-3 text-[11px]">
                <div>
                  <span className="text-slate-500 block">Applicant:</span>
                  <strong className="text-slate-900">{auditCertData.applicant.legalName}</strong>
                </div>
                <div>
                  <span className="text-slate-500 block">Date of Birth:</span>
                  <strong className="text-slate-900">{auditCertData.applicant.dateOfBirth}</strong>
                </div>
                <div>
                  <span className="text-slate-500 block">Sum Assured:</span>
                  <strong className="text-slate-900">{auditCertData.coverageSchedule.baseSumAssured}</strong>
                </div>
                <div>
                  <span className="text-slate-500 block">Total Monthly Payable:</span>
                  <strong className="text-[#DA291C]">{auditCertData.coverageSchedule.totalMonthlyPayable}</strong>
                </div>
              </div>

              <div className="p-2.5 rounded-xl bg-slate-100 border border-slate-200 text-[11px] text-slate-700">
                <strong>Statutory Compliance Check:</strong> {auditCertData.statutoryCompliance.section45InsuranceAct1938}
              </div>

              <div className="p-2.5 rounded-xl bg-emerald-50/80 border border-emerald-200 text-[11px] text-emerald-950">
                <strong>Tax Optimization:</strong> {auditCertData.taxOptimizationSummary.totalAnnualTaxSaved}, illustrative, old regime only. Not tax advice.
              </div>

              <div className="p-2 rounded-lg bg-slate-100 text-[11px] text-slate-600 tabular-nums">
                SHA-256 Non-Repudiation Hash: {auditCertData.auditNonRepudiation.sha256VerificationHash}
              </div>
            </div>

            <div className="flex justify-between items-center pt-2">
              <span className="text-xs text-emerald-700 font-bold flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-emerald-500 animate-pulse" />
                Certificate File Saved to Downloads</span>
              <button
                onClick={() => setShowAuditCertModal(false)}
                className="px-5 py-2 rounded-xl bg-[#DA291C] hover:bg-[#B91C1C] text-white font-bold text-xs"
              >
                Close Certificate
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Feature 6: Statutory Terms & Conditions Interactive Drawer */}
      {showTermsDrawer && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex justify-end transition-opacity">
          <div role="dialog" aria-modal="true" aria-labelledby="terms-drawer-title" className="w-full max-w-2xl bg-white h-full shadow-sm flex flex-col overflow-hidden animate-in slide-in-from-right duration-200">
            {/* Header */}
            <div className="p-5 border-b border-slate-200 bg-[#0f172a] text-white flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="size-9 rounded-xl bg-white/10 flex items-center justify-center text-lg shadow-sm border border-white/20">

                </div>
                <div>
                  <h3 id="terms-drawer-title" className="text-sm font-bold text-white flex items-center gap-2">
                    <span>Statutory Terms & Conditions (T&C)</span>
                    <span className="text-[11px] tabular-nums px-2 py-0.5 rounded-lg bg-white/10 text-white/80 border border-white/20">
                      Demo product</span>
                  </h3>
                  <p className="text-[11px] text-white/70">Verbatim legal clauses, exclusions, grace periods, and incontestability rules</p>
                </div>
              </div>
              <button
                onClick={() => setShowTermsDrawer(false)}
                aria-label="Close terms and conditions"
                className="size-8 rounded-full bg-white/10 hover:bg-white/20 text-white flex items-center justify-center text-sm font-bold transition-all"
              >
                ✕
              </button>
            </div>

            {/* Search & Quick Filter */}
            <div className="p-4 border-b border-slate-100 bg-slate-50 flex flex-col gap-2.5">
              <div className="relative">
                <input
                  type="text"
                  placeholder="Search clauses (e.g. Section 45, Grace Period, Suicide, Free-Look, PED)..."
                  value={termsSearchQuery}
                  onChange={(e) => setTermsSearchQuery(e.target.value)}
                  className="w-full pl-9 pr-4 py-2 rounded-xl border border-slate-300 text-xs text-slate-900 placeholder:text-slate-400 focus:ring-2 focus:ring-[#DA291C] focus:border-[#DA291C] bg-white"
                />
                <span className="absolute left-3 top-2.5 text-xs text-slate-400"></span>
                {termsSearchQuery && (
                  <button
                    onClick={() => setTermsSearchQuery('')}
                    aria-label="Clear search"
                    className="absolute right-3 top-2.5 text-xs text-slate-400 hover:text-slate-600"
                  >
                    ✕
                  </button>
                )}
              </div>

              {/* Quick Voice Question Prompts */}
              <div className="flex flex-wrap gap-1.5 items-center">
                <span className="text-[11px] font-bold text-slate-500 uppercase tracking-wider">Ask {agentLabel(mode)}:</span>
                {(industry === 'lending'
                  ? [
                      'What is the cooling-off period?',
                      'Is there a prepayment penalty?',
                      'What if I miss an EMI?',
                      'What is Loan EMI Protection?',
                    ]
                  : [
                      'What is the 30-day Free-Look?',
                      'What is Section 45?',
                      'What is the Grace Period?',
                      'What is the Suicide Clause?',
                    ]
                ).map((prompt, pIdx) => (
                  <button
                    key={pIdx}
                    type="button"
                    onClick={() => {
                      setUserQuery(prompt);
                      processUserSpokenQuestion(prompt);
                    }}
                    className="text-[11px] px-2.5 py-1 rounded-lg bg-white hover:bg-red-50 text-[#B91C1C] border border-red-200 font-semibold transition-all"
                  >
                     {prompt}
                  </button>
                ))}
              </div>
            </div>

            {/* Clauses List */}
            <div className="flex-1 overflow-y-auto p-5 space-y-3.5">
              {ACTIVE_TERMS_CLAUSES
                .filter(
                  (c) =>
                    c.title.toLowerCase().includes(termsSearchQuery.toLowerCase()) ||
                    c.summary.toLowerCase().includes(termsSearchQuery.toLowerCase()) ||
                    c.fullText.toLowerCase().includes(termsSearchQuery.toLowerCase()) ||
                    c.category.toLowerCase().includes(termsSearchQuery.toLowerCase())
                )
                .map((c) => (
                  <div
                    key={c.id}
                    id={`clause-${c.id}`}
                    className={`p-4 rounded-xl border transition-all space-y-2 ${
                      highlightedClause === c.id
                        ? 'border-[#0f172a] ring-2 ring-[#0f172a]/40 bg-slate-100 shadow-md'
                        : 'border-slate-200 bg-white hover:border-slate-300'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] tabular-nums font-bold px-2 py-0.5 rounded-md bg-slate-100 text-slate-700 border border-slate-200">
                        {c.clauseNumber} • {c.category}</span>
                      {highlightedClause === c.id && (
                        <span className="text-[11px] font-bold px-2 py-0.5 rounded-md bg-[#0f172a] text-white">Being explained</span>
                      )}
                      <span className="text-[11px] tabular-nums text-slate-400">{c.irdaiRef}</span>
                    </div>
                    <h4 className="text-xs font-bold text-slate-900">{c.title}</h4>
                    <p className="text-xs text-slate-600 leading-relaxed font-medium bg-slate-50 p-2.5 rounded-lg border border-slate-100">
                      {c.summary}
                    </p>
                    <div className="text-[11px] text-slate-500 italic border-l-2 border-[#DA291C] pl-3 py-0.5">
                      "{c.fullText}"
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        const askQuery = `Please explain ${c.title} in simple terms.`;
                        processUserSpokenQuestion(askQuery);
                      }}
                      className="text-[11px] font-bold text-[#DA291C] hover:underline flex items-center gap-1 pt-1"
                    >
                      <span>Hear {agentLabel(mode)} Voice Explanation</span>
                      <span>→</span>
                    </button>
                  </div>
                ))}
            </div>

            {/* Drawer Footer */}
            <div className="p-4 border-t border-slate-200 bg-slate-50 flex items-center justify-between">
              <span className="text-[11px] text-slate-500">
                Statutory Compliance: Insurance Regulatory & Development Authority of India (IRDAI)</span>
              <button
                onClick={() => setShowTermsDrawer(false)}
                className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold transition-all"
              >
                Close Drawer
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 7. Footer */}
      <footer className="shrink-0 bg-[#0f172a] text-white text-[10px] px-4 lg:px-6 py-1 border-t border-slate-800">
        <div className="w-full flex items-center justify-between gap-3">
          <span
            className="truncate text-slate-400/80"
            title={industry === 'lending'
              ? 'Lendara is a fictional AI-first digital lending company created for a hackathon demo. Lendara Personal Loan is a sample unsecured loan product, not a registered lending plan, and nothing here is an offer of credit.'
              : 'NexaSure is a fictional AI-first digital insurance company created for a hackathon demo. NexaSure Flexi Shield is a sample term life product, not a registered insurance plan, and nothing here is an offer of insurance. Insurance is the subject matter of solicitation.'}
          >
            {industry === 'lending'
              ? 'Lendara · AI-first digital lending company · Demo product, not a real lender or offer'
              : 'NexaSure · AI-first digital insurance company · Demo product, not a real insurer or offer · Insurance is the subject matter of solicitation'}
          </span>
          <span className="shrink-0 text-slate-300">Powered by {wording('providerName')}</span>
        </div>
      </footer>

    </div>
  );

  if (presenterMode) {
    return (
      <div className="flex h-screen overflow-hidden bg-[#0f172a]">
        <div className="flex-1 min-w-0 overflow-hidden">{pageContent}</div>
        <PresenterPanel turns={turns} memoryFacts={memoryFacts} agentState={agentState} stats={sessionStats} usage={modelUsage} cases={cases} onDownloadCase={downloadCase} />
      </div>
    );
  }

  return pageContent;
}
