import { NextRequest } from 'next/server';
import { guard, LIMITS, readJsonLimited } from '@/lib/rate-limit';
import { getProvider, ProviderError, type LocateResult } from '@/lib/provider';

/**
 * Locates the photo, signature and QR code on an ID card with the provider's vision model (Meta SAM 3.1 on the
 * Meta Model API; Gemini's bounding boxes on Vertex AI).
 *
 * The model never receives the document itself. The browser blurs it until printed text is unreadable
 * (a few tens of pixels wide, measured: the Aadhaar number is partly readable at 63 px and 72 px, not at 54 px)
 * and sends only those copies. Photos, signatures and QR codes survive that blur, so the model can
 * still find them; its boxes are in pixels of the image it was sent, which the browser draws on
 * the sharp image. Each concept is asked on every copy and the boxes are merged; a concept that
 * is not found on any copy fails the request, so nothing is read from an unprotected card.
 * The ID numbers are located separately (/api/locate-ids).
 */

// What the vision model must find on each document. The PAN and Aadhaar numbers are not its job: it does not
// see small printed IDs, and on a blurred copy it cannot see the digits at all.
const CONCEPTS: Record<string, string[]> = {
  aadhaar: ['QR code', 'photo'],
  pan: ['photo', 'signature'],
  // Where the card is in a photo of it (a phone picture on a desk), so the picture can be cropped to the card before
  // the other regions are located. Not a private region: it is only used to crop.
  'card-bounds': ['flat rectangular card'], // measured: "ID card" and "card" find nothing on a blurred copy; this finds the card at 60, 80 and 100 px
};

export interface SamRegion {
  concept: string;
  box: { left: number; top: number; right: number; bottom: number };
  confidence: number | null;
  masks: Array<{ path: string; left: number; top: number }>;
  members: number;
}

function iou(a: SamRegion['box'], b: SamRegion['box']): number {
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  if (w <= 0 || h <= 0) return 0;
  const inter = w * h;
  return inter / ((a.right - a.left) * (a.bottom - a.top) + (b.right - b.left) * (b.bottom - b.top) - inter);
}

/** Merge the boxes several blurred copies found for one concept: overlapping boxes become their union. */
function mergeBoxes(concept: string, items: LocateResult['items']): SamRegion[] {
  const groups: Array<typeof items> = [];
  for (const it of items) {
    const g = groups.find((grp) => grp.some((o) => iou(o.box, it.box) >= 0.3));
    if (g) g.push(it);
    else groups.push([it]);
  }
  return groups.map((g) => ({
    concept,
    box: {
      left: Math.min(...g.map((i) => i.box.left)),
      top: Math.min(...g.map((i) => i.box.top)),
      right: Math.max(...g.map((i) => i.box.right)),
      bottom: Math.max(...g.map((i) => i.box.bottom)),
    },
    confidence: g.reduce((m, i) => Math.max(m, i.confidence ?? 0), 0) || null,
    masks: g.flatMap((i) => (i.mask ? [i.mask] : [])).slice(0, 1),
    members: g.length,
  }));
}

export async function POST(req: NextRequest) {
  const limited = guard(req, LIMITS.sam);
  if (limited) return limited;
  const read = await readJsonLimited(req, LIMITS.sam.maxBodyBytes, {});
  if (!read.ok) return read.response;
  const body = read.body ?? {};
  const documentType = String(body.documentType || '');
  const concepts = CONCEPTS[documentType];
  if (!concepts) return Response.json({ error: 'documentType must be "pan", "aadhaar" or "card-bounds"' }, { status: 400 });
  const variants: string[] = Array.isArray(body.blurredDataUrls) ? body.blurredDataUrls : [];
  if (
    variants.length < 1 ||
    variants.length > 3 ||
    !variants.every((v) => typeof v === 'string' && /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(v) && v.length <= 3_000_000)
  ) {
    return Response.json({ error: 'blurredDataUrls must be 1 to 3 PNG/JPEG data URLs, each under 3 MB' }, { status: 400 });
  }
  const t0 = Date.now();
  try {
    const provider = getProvider();
    const SAM_MODEL = provider.models.vision;
    const segmentConcept = (v: string, c: string) => provider.locateRegions(v, c);
    let results = await Promise.all(concepts.flatMap((c) => variants.map((v) => segmentConcept(v, c))));
    // A concept missing on every copy is retried once (the model can come back empty), then fails.
    const missing = () => concepts.filter((c) => !results.some((r) => r.concept === c && r.items.length > 0));
    const retry = missing();
    if (retry.length) {
      const again = await Promise.all(retry.flatMap((c) => variants.map((v) => segmentConcept(v, c))));
      results = [...results, ...again];
    }
    for (const c of missing()) {
      const seen = results.filter((r) => r.concept === c).map((r) => `${r.found} boxes, best confidence ${r.best ?? 'none'}`);
      console.error(`[sam] no ${c} on ${documentType} (${variants.length} copies, 2 tries): ${seen.join('; ')}`);
      throw new Error(`Could not find the ${c} on the card; nothing was sent for reading`);
    }
    const regions = concepts.flatMap((c) => mergeBoxes(c, results.filter((r) => r.concept === c).flatMap((r) => r.items)));
    return Response.json({ model: SAM_MODEL, regions, telemetry: { model: SAM_MODEL, totalMs: Date.now() - t0, copies: variants.length } });
  } catch (err: any) {
    const message = err instanceof ProviderError ? err.message : `Region location failed: ${err?.message || err}`;
    console.error('[sam]', message);
    return Response.json({ error: message }, { status: err instanceof ProviderError ? 502 : 500 });
  }
}
