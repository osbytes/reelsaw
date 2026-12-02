/**
 * What makes two transcript fixes "the same fix": a name fix that changes the same heard words into the same
 * suggestion. One definition for the entity pass (a rejected pair is never proposed again), the fix popover's
 * "Reject all" and review_transcript_flags' allLikeThis.
 */

/** Letters and digits of any script, lowercased and without diacritics ("Zoë" matches "Zoe"). */
export function normFixText(s: string) {
  return s
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

/** The key a rejected fix is remembered by: what was heard and what was proposed, spelling-insensitive. */
export function fixPairKey(heard: string, suggested: string): string {
  return `${normFixText(heard)}→${normFixText(suggested)}`;
}

interface PairFlag {
  id: string;
  kind: string;
  subkind?: string | undefined;
  heard: string;
  suggested: string;
}

/**
 * Every detector name fix in `flags` that makes the same change as `flag` (itself included), or none when `flag`
 * is not one: cuts and loops depend on their context, and your own corrections are not suggestions.
 */
export function sameFixes<F extends PairFlag>(flags: readonly F[], flag: PairFlag): F[] {
  if (flag.kind !== "entity" || flag.subkind === "manual") return [];
  const key = fixPairKey(flag.heard, flag.suggested);
  return flags.filter((f) => f.kind === "entity" && f.subkind !== "manual" && fixPairKey(f.heard, f.suggested) === key);
}
