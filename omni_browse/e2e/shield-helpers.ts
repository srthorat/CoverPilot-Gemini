// Shared by shield.spec.ts and shield-lending.spec.ts. Plain helpers only, no `test()` calls: importing a .spec.ts
// file runs its top-level test() registrations as a side effect of the import, which would otherwise drag the
// whole insurance-side card-manifest sweep into every file that imports from it.

/** Longest run of characters of `id` that appears, in order, in one of the strings read from the image. */
export function leakedRun(id: string, strings: string[]): number {
  const compact = strings.map((s) => s.toUpperCase().replace(/[^A-Z0-9]/g, ''));
  let best = 0;
  for (let i = 0; i < id.length; i++)
    for (let j = i + best + 1; j <= id.length; j++) {
      const part = id.slice(i, j);
      if (compact.some((s) => s.includes(part))) best = part.length;
      else break;
    }
  return best;
}
