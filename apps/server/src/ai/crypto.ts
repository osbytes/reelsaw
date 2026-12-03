/**
 * Secrets at rest (provider API keys entered in Settings): AES-256-GCM with a key derived from
 * BETTER_AUTH_SECRET by HKDF, so one operator secret protects both sessions and stored keys. Losing
 * or rotating that secret makes stored keys unreadable; they are then ignored and the admin enters
 * them again (ai/providers.ts says so in the UI).
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

export interface SecretBox {
  encrypt(plain: string): string;
  decrypt(sealed: string): string;
  /** `decrypt`, and whether the current secret sealed it (false: a previous one did, so seal it again) */
  open(sealed: string): { plain: string; current: boolean };
}

const VERSION = "v1";

const keyOf = (secret: string, purpose: string) => Buffer.from(hkdfSync("sha256", secret, "reelsaw", purpose, 32));

function openWith(key: Buffer, sealed: string): string {
  const [v, b64] = sealed.split(":");
  if (v !== VERSION || !b64) throw new Error("unknown ciphertext format");
  const buf = Buffer.from(b64, "base64");
  if (buf.length < 28) throw new Error("ciphertext too short");
  const decipher = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
}

/**
 * `previous`: secrets that sealed values before a rotation. They still open what they sealed (GCM's tag tells the
 * keys apart); everything new is sealed with `secret`. Social tokens use it (SOCIAL_TOKEN_SECRET_PREVIOUS).
 */
export function createSecretBox(secret: string, purpose = "provider-keys", previous: readonly string[] = []): SecretBox {
  const key = keyOf(secret, purpose);
  const older = previous.filter((p) => p && p !== secret).map((p) => keyOf(p, purpose));
  const open = (sealed: string) => {
    try {
      return { plain: openWith(key, sealed), current: true };
    } catch (err) {
      for (const k of older) {
        try {
          return { plain: openWith(k, sealed), current: false };
        } catch {
          // not this one either: try the next previous secret, then rethrow the current key's error
        }
      }
      throw err;
    }
  };
  return {
    encrypt(plain) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      return `${VERSION}:${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64")}`;
    },
    decrypt: (sealed) => open(sealed).plain,
    open,
  };
}
