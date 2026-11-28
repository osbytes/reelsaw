import { MAX_SUBTITLE_BYTES } from "../transcript-files.js";

/**
 * Largest request body /api/trpc and /api/mcp read. The biggest input either takes is a pasted subtitle file
 * (transcripts.importTranscript / import_transcript text, MAX_SUBTITLE_BYTES characters); three bytes a character
 * covers any UTF-8 text with its JSON escapes, and a megabyte the rest of the request. Without a limit the adapters
 * read whatever an approved account sends into memory before validating it.
 */
export const API_BODY_LIMIT_BYTES = 3 * MAX_SUBTITLE_BYTES + 1024 * 1024;

/** Most corrections transcripts.review decides in one call: far more than any transcript is flagged with. */
export const MAX_REVIEW_DECISIONS = 10_000;

/**
 * The upload's name from its x-filename header (URI-encoded by the web app and the API docs), made safe to keep:
 * no path separators, at most 200 characters. Null when the header is not valid URI encoding (a stray "%").
 */
export function uploadFilename(header: string | undefined): string | null {
  let name: string;
  try {
    name = decodeURIComponent(header ?? "upload.mp4");
  } catch {
    return null;
  }
  return name.replace(/[\\/]/g, "_").slice(0, 200);
}

/**
 * The policy a user's source file is served with: opened as a page (an SVG or HTML upload), it runs no script and
 * has no origin. Only `sandbox`, so a video opened in its own tab still plays; a <video> element ignores it.
 */
export const USER_FILE_CSP = "sandbox";
