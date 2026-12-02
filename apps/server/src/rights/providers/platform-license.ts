/**
 * The reuse licence the platform records for the video (yt-dlp's `license`). YouTube offers two: "Standard YouTube
 * License" (no reuse granted; says nothing about clipping, so no signal) and Creative Commons Attribution (reuse allowed
 * with credit). Vimeo and others report CC variants; a NoDerivs one forbids edits, which a clip is.
 *
 * The Creative Commons licence elements are a closed set fixed by the licence suite (BY, SA, NC, ND, plus CC0), so they
 * are matched here; anything else the site reports is left alone rather than guessed at.
 */
import type { RightsSignal } from "@reelsaw/shared";
import type { RightsProvider } from "../signals.js";

type Found = Omit<RightsSignal, "provider">;

/** Pure: the signal a licence string carries, or null when it grants nothing we can read. */
export function licenseSignal(license: string, url: string | null): Found | null {
  const l = license.toLowerCase();
  const at = { license, ...(url ? { url } : {}) };
  if (/\bcc0\b|public domain/.test(l)) return { stance: "allows", strength: "license", summary: `Released as ${license}: no permission needed`, ...at };
  if (!/creative commons|\bcc[- ]by\b/.test(l)) return null;
  const noDerivs = /no ?deriv|\bnd\b/.test(l);
  if (noDerivs)
    return { stance: "forbids", strength: "license", summary: `Licensed ${license}: copies are allowed but edits, including clips, are not`, ...at };
  const conditions = [
    "credit the creator",
    ...(/non-?commercial|\bnc\b/.test(l) ? ["no commercial use (monetised accounts count)"] : []),
    ...(/share ?alike|\bsa\b/.test(l) ? ["publish the clip under the same licence"] : []),
  ].join("; ");
  return { stance: "allows", strength: "license", summary: `Licensed ${license}: reuse is allowed`, conditions, ...at };
}

export const platformLicense: RightsProvider = {
  id: "platform-license",
  applies: (f) => !!f.license,
  collect: async (f) => {
    const found = f.license ? licenseSignal(f.license, f.url) : null;
    return found ? [found] : [];
  },
};
