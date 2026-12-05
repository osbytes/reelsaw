import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  classifyYtdlpError,
  fatalYtdlpLine,
  isAgeRestricted,
  isDownloadBlocked,
  isPageMissing,
  isPermanentDownloadFailure,
  largestReportedFile,
} from "../src/ytdlp-errors.js";

const PAGE_404 = "ERROR: [generic] zapier-logo: Unable to download webpage: HTTP Error 404: Not Found (caused by <HTTPError 404: Not Found>)";

describe("fatalYtdlpLine", () => {
  it("is the last ERROR line only", () => {
    assert.equal(fatalYtdlpLine(`[download] Got error: HTTP Error 404\nERROR: first\nWARNING: x\nERROR: last`), "ERROR: last");
    assert.equal(fatalYtdlpLine("yt-dlp exited with 1"), undefined);
  });
});

describe("isPermanentDownloadFailure", () => {
  it("fails a page 404 / 410, an unsupported URL, a private or removed video", () => {
    assert.ok(isPermanentDownloadFailure(PAGE_404));
    assert.ok(isPermanentDownloadFailure("ERROR: [generic] x: Unable to download webpage: HTTP Error 410: Gone"));
    assert.ok(isPermanentDownloadFailure("ERROR: Unsupported URL: https://example.com/"));
    assert.ok(isPermanentDownloadFailure("ERROR: [youtube] abc: Private video. Sign in if you've been granted access"));
    assert.ok(isPermanentDownloadFailure("ERROR: [youtube] abc: This video has been removed by the uploader"));
  });
  it("keeps retryable what another attempt can change", () => {
    // a 404 named in a retry notice or warning, not the fatal line
    assert.ok(!isPermanentDownloadFailure(`[download] Got error: HTTP Error 404: Not Found. Retrying (1/10)...\nERROR: timed out`));
    assert.ok(!isPermanentDownloadFailure(`WARNING: [generic] HTTP Error 404 on a fallback\nERROR: Connection reset`));
    // the media URL (signed, expiring) answered 404
    assert.ok(!isPermanentDownloadFailure("ERROR: unable to download video data: HTTP Error 404: Not Found"));
    assert.ok(!isPermanentDownloadFailure("ERROR: [youtube] abc: Sign in to confirm you're not a bot"));
    assert.ok(!isPermanentDownloadFailure("ERROR: [youtube] abc: Sign in to confirm your age"));
    assert.ok(!isPermanentDownloadFailure("ERROR: [youtube] abc: Video unavailable. The uploader has not made this video available in your country"));
    assert.ok(!isPermanentDownloadFailure("ERROR: Unable to download webpage: HTTP Error 429: Too Many Requests"));
    assert.ok(!isPermanentDownloadFailure("ERROR: Unable to download webpage: HTTP Error 503: Service Unavailable"));
    assert.ok(!isPermanentDownloadFailure("Unsupported URL")); // no fatal line
  });
});

describe("classifyYtdlpError", () => {
  it("walks every proxy on a page 404 without opening a circuit", () => {
    assert.equal(classifyYtdlpError(PAGE_404), "other");
    assert.ok(isPageMissing(PAGE_404));
  });
  it("stops the walk on an unsupported URL or a removed video", () => {
    assert.equal(classifyYtdlpError("ERROR: Unsupported URL: https://example.com/"), "content");
    assert.equal(classifyYtdlpError("ERROR: [youtube] abc: This video has been removed by the uploader"), "content");
  });
  it("keeps the proxy faults and aborts", () => {
    assert.equal(classifyYtdlpError("ERROR: Unable to download webpage: HTTP Error 403: Forbidden"), "proxy");
    assert.equal(classifyYtdlpError("The operation was aborted"), "abort");
    assert.equal(classifyYtdlpError("ERROR: unable to download video data: HTTP Error 404: Not Found"), "other");
  });
  it("a proxy that refuses the tunnel (407, a used-up plan) is the exit's fault", () => {
    const exhausted =
      "ERROR: [youtube] abc: Unable to download API page: <urlopen error Tunnel connection failed: 407 TRAFFIC_EXHAUSTED> (caused by ProxyError('<urlopen error Tunnel connection failed: 407 TRAFFIC_EXHAUSTED>'))";
    assert.equal(classifyYtdlpError(exhausted), "proxy");
    assert.equal(classifyYtdlpError("[http @ 0x1] HTTP error 407 Proxy Authentication Required\nERROR: ffmpeg exited with code 1"), "proxy");
  });
});

describe("largestReportedFile", () => {
  it("is the biggest part yt-dlp reports", () => {
    assert.equal(largestReportedFile({ requested_formats: [{ filesize: 10 }, { filesize_approx: 30 }], filesize_approx: 20 }), 30);
    assert.equal(largestReportedFile({ title: "x" }), null);
  });
});

describe("isDownloadBlocked", () => {
  it("a bot check or a refused page on the fatal line is a block", () => {
    assert.ok(isDownloadBlocked("ERROR: [youtube] abc: Sign in to confirm you're not a bot"));
    assert.ok(isDownloadBlocked("ERROR: [youtube] abc: Unable to download API page: HTTP Error 403: Forbidden"));
  });

  it("a rate limit, a 403 on the media URL, a retried 403 or a removed video is not", () => {
    assert.ok(!isDownloadBlocked("ERROR: HTTP Error 429: Too Many Requests"));
    assert.ok(!isDownloadBlocked("ERROR: unable to download video data: HTTP Error 403: Forbidden"));
    assert.ok(!isDownloadBlocked("[download] Got error: HTTP Error 403: Forbidden. Retrying (1/10)...\nERROR: Read timed out"));
    assert.ok(!isDownloadBlocked("ERROR: [youtube] abc: Video unavailable. This video has been removed by the uploader"));
  });
});

describe("isAgeRestricted", () => {
  const AGE = "ERROR: [youtube] abc: Sign in to confirm your age. This video may be inappropriate for some users.";
  it("is YouTube's age check, on every exit alike, and not a bot check", () => {
    assert.ok(isAgeRestricted(AGE));
    assert.equal(classifyYtdlpError(AGE), "content");
    assert.ok(!isDownloadBlocked(AGE));
  });
  it("is not a page or a 403 whose words merely contain 'age'", () => {
    assert.ok(!isAgeRestricted("ERROR: [youtube] abc: Unable to download webpage: HTTP Error 403: Forbidden"));
    assert.ok(!isAgeRestricted("[youtube] abc: confirm your age? no\nERROR: Read timed out"));
  });
});
