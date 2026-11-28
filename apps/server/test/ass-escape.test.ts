/**
 * User text and the transcript language in the ASS script (pipeline/captions.ts). A line break other than LF (a lone
 * CR, NEL, U+2028) went into a Dialogue line as is; libass ends a line there, so the rest of a text layer was read as
 * script lines of its own (a style redefining the watermark's, another event). The language went into the header
 * raw. Each line break is now \N, other controls are dropped, and the header takes only a well-formed language tag.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { defaultStyle } from "@reelsaw/shared";
import { assLanguage, buildAss, esc } from "../src/pipeline/captions.js";

const INJECT = "Style: Watermark,Arial,1,&H00FFFFFF&,&H00FFFFFF&,&HFF000000&,&HFF000000&,0,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1";
/** the script's lines as libass splits them: on CR, LF, CRLF and the Unicode line ends */
const scriptLines = (ass: string) => ass.split(/\r\n|[\r\n\u0085\u2028\u2029]/);

describe("ASS escaping", () => {
  for (const [name, br] of [
    ["LF", "\n"],
    ["CR", "\r"],
    ["CRLF", "\r\n"],
    ["NEL", "\u0085"],
    ["line separator", "\u2028"],
    ["paragraph separator", "\u2029"],
  ]) {
    it(`a ${name} in a text layer stays inside its Dialogue line`, () => {
      const ass = buildAss([], {
        width: 1080,
        height: 1920,
        font: "DejaVu Sans",
        style: defaultStyle,
        watermark: "reelsaw.com",
        texts: [{ text: `Hi${br}${INJECT}`, start: 1, end: 4, x: 0.5, y: 0.5, size: 0.05, color: "#FFFFFF", box: false, opacity: 1 }],
      });
      const lines = scriptLines(ass);
      assert.equal(lines.filter((l) => l.startsWith("Style: Watermark,")).length, 1, ass);
      assert.ok(
        lines.some((l) => l.startsWith("Dialogue: 1,") && l.includes(`Hi\\N${INJECT}`)),
        ass,
      );
    });
  }

  it("drops other control characters and turns a tab into a space", () => {
    assert.equal(esc("a\tb\u0000c\u001bd\u007fe"), "a bcde");
    assert.equal(esc("{\\b1}x"), "/b1x");
  });

  it("writes only a well-formed language tag into the header", () => {
    assert.equal(assLanguage("pt-br"), "pt-BR");
    assert.equal(assLanguage("en"), "en");
    assert.equal(assLanguage("en\r[Events]"), undefined);
    assert.equal(assLanguage("en\nStyle: x"), undefined);
    assert.equal(assLanguage(undefined), undefined);
    const ass = buildAss([], { width: 1080, height: 1920, font: "DejaVu Sans", style: defaultStyle, language: "en\rStyle: Watermark,x" });
    assert.ok(!scriptLines(ass).some((l) => l.startsWith("Language:") || l.startsWith("Style: Watermark,x")), ass);
    assert.ok(buildAss([], { width: 1080, height: 1920, font: "DejaVu Sans", style: defaultStyle, language: "ja" }).includes("Language: ja\n"));
  });
});
