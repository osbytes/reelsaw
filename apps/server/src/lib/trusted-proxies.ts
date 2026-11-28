import { BlockList, isIP } from "node:net";

/**
 * TRUSTED_PROXIES (config.ts) as a list `node:net` can match: comma-separated addresses ("::1") and CIDR ranges
 * ("172.16.0.0/12"). Throws on an entry that is neither, so a typo fails at boot instead of trusting nobody.
 */
export function parseTrustedProxies(list: string): BlockList {
  const out = new BlockList();
  for (const raw of list.split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    const m = /^([^/]+)(?:\/(\d{1,3}))?$/.exec(entry);
    const family = m?.[1] ? isIP(m[1]) : 0;
    const prefix = m?.[2] === undefined ? null : Number(m[2]);
    if (!m?.[1] || !family || (prefix !== null && prefix > (family === 4 ? 32 : 128)))
      throw new Error(`TRUSTED_PROXIES: "${entry}" is not an IP address or a CIDR range`);
    const type = family === 4 ? "ipv4" : "ipv6";
    if (prefix === null) out.addAddress(m[1], type);
    else out.addSubnet(m[1], prefix, type);
  }
  return out;
}
