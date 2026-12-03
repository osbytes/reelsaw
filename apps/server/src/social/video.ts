/**
 * A rendered clip as a provider reads it (social/providers/types.ts VideoSource): byte ranges straight from storage
 * (a local file, or ranged GETs on S3), so an upload never copies the whole render to scratch first, and a share link
 * for the platforms that fetch by URL.
 */
import { open, stat } from "node:fs/promises";
import type { Readable } from "node:stream";
import type { Services } from "../services.js";
import { getOrCreateLink } from "../media-links/service.js";
import type { VideoSource } from "./providers/types.js";

async function drain(body: Readable): Promise<Uint8Array> {
  const parts: Buffer[] = [];
  for await (const chunk of body) parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(parts);
}

/** `Content-Range: bytes 0-0/12345` → 12345 */
export function totalFromContentRange(h: string | undefined): number | null {
  const m = /\/(\d+)\s*$/.exec(h ?? "");
  return m ? Number(m[1]) : null;
}

export async function clipVideo(
  svc: Services,
  clip: { id: string; outputKey: string; outputBytes: number | null; durationSec: number },
  userId: string,
): Promise<VideoSource> {
  const { storage } = svc;
  const first = await storage.openRead(clip.outputKey, "bytes=0-0");
  let size: number | null;
  if ("file" in first) size = (await stat(first.file)).size;
  else {
    size = totalFromContentRange(first.headers["Content-Range"]) ?? clip.outputBytes;
    first.body.destroy();
  }
  if (!size) throw new Error(`rendered clip ${clip.id} has no size`);
  const total = size;
  return {
    size: total,
    durationSec: clip.durationSec,
    contentType: "video/mp4",
    async read(start, end) {
      const loc = await storage.openRead(clip.outputKey, `bytes=${start}-${end - 1}`);
      if ("file" in loc) {
        const fh = await open(loc.file, "r");
        try {
          const buf = Buffer.alloc(end - start);
          const { bytesRead } = await fh.read(buf, 0, end - start, start);
          if (bytesRead !== end - start) throw new Error(`rendered clip ${clip.id} is shorter than ${total} bytes`);
          return buf;
        } finally {
          await fh.close();
        }
      }
      const bytes = await drain(loc.body);
      if (bytes.length !== end - start) throw new Error(`rendered clip ${clip.id}: asked for ${end - start} bytes, storage returned ${bytes.length}`);
      return bytes;
    },
    // a fresh link for each post, labelled so it shows for what it is in Settings → Share links, gone after a day
    publicUrl: async () => (await getOrCreateLink(svc, userId, { kind: "clip", clipId: clip.id }, { source: "social", ttlDays: 1, label: "Social post" })).url,
  };
}
