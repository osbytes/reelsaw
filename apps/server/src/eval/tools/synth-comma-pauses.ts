/**
 * Writes the selection suite's `comma-pauses` fixture: a punctuated transcript whose speaker stops for a long time
 * after commas, and clips proposed to end in those pauses (suites/selection.ts, the cases with `expectEnd`).
 *
 * The text is original (written for this fixture). Gaps between words are drawn from the 5% steps measured on 28,469
 * commas and the sentence ends of 103 punctuated English podcast transcripts: 1 comma in 20 is followed by 0.6 s or
 * more. The pauses under test are written into the text as `,@seconds`. Seeded, so the file is reproducible.
 *
 * Run: pnpm tsx src/eval/tools/synth-comma-pauses.ts
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { endsClause, endsSentence, type Word } from "@reelsaw/shared";
import { toSentences } from "../../pipeline/transcript.js";
import { rng } from "./rng.js";

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../../../eval/fixtures/selection/comma-pauses/transcript.json");

const COMMA_GAPS = [0, 0, 0.02, 0.02, 0.04, 0.06, 0.06, 0.08, 0.1, 0.1, 0.12, 0.14, 0.16, 0.18, 0.2, 0.24, 0.28, 0.34, 0.44];
const END_GAPS = [0, 0, 0.02, 0.08, 0.12, 0.14, 0.16, 0.2, 0.22, 0.26, 0.3, 0.34, 0.38, 0.44, 0.5, 0.6, 0.7, 0.88, 1.18, 1.96];

/** `#id` after a pause names the case of a clip proposed to end there; its sentence ends at the next full stop. */
const TEXT = `
My uncle ran the only ferry on that lake for thirty one years. He never once learned how to swim. People would ask him
about it every single summer. He would tell them the boat was the part that floats. That was his whole safety talk. One
morning the engine quit about halfway across with nine people on board and a goat. The goat was not his idea. He looked
at everybody, he looked at the engine, and then he put on his hat,@1.4#list and he started to sing. Nobody knew the song.
The goat seemed to know it a little. After ten minutes a fishing boat came by to see what the noise was. They threw us a
rope and pulled us in. My uncle charged them for the concert. That is the kind of man he was. He kept a notebook of
everything that ever broke on that boat, and if you opened it to any page at all you would find the same three words
written in pencil,@1.7#punchline it was fine. It was never fine. I have the notebook at home now. My aunt gave it to me
after he retired. She said to keep it away from the insurance people. The last page has a drawing of the goat. He wrote
the date under it and the price of the rope. When the new owners took over they asked him for a manual. He gave them the
hat. They thought he was joking. So the first week they were out there with a brand new engine and a radio and a map,
and of course the thing died in exactly the same spot,@0.9#spot right by the big rock. They called him on the radio.
He asked them if anybody on board could sing. Nobody could. He told them that was their first mistake. Then he drove
down to the shore and waited with a sandwich. It took them two hours to paddle back. He had saved them half of it.
When they finally climbed out they asked him how he had done it for so long,@2.3#answer and he pointed at the goat.
It was standing on the dock the whole time. Nobody had seen it arrive. I still think about that goat. It lived to be
nineteen years old. They named the new boat after it. My uncle said it was the least they could do. He still will not
go in the water.
`;

const r = rng(20261231);
const draw = (pool: number[]) => pool[Math.floor(r() * pool.length)] ?? 0;
const round = (n: number) => Number(n.toFixed(3));

const words: Word[] = [];
/** the clips to propose: each ends in the long pause after `word` */
const marks: Array<{ id: string; at: number; word: Word }> = [];
let t = 0.8;
for (const token of TEXT.trim().split(/\s+/)) {
  const [text = "", pause = ""] = token.split("@");
  const [seconds, id] = pause.split("#");
  // about three words a second, longer words longer
  const dur = Math.min(0.6, Math.max(0.12, 0.05 * text.length + (r() - 0.5) * 0.08));
  const word = { text, start: round(t), end: round(t + dur) };
  words.push(word);
  if (id) marks.push({ id, at: words.length - 1, word });
  t += dur + (seconds ? Number(seconds) : endsSentence(text) ? draw(END_GAPS) : endsClause(text) ? draw(COMMA_GAPS) : 0);
}

const starts = words.filter((_, i) => endsSentence(words[i - 1]?.text ?? ".")).map((w) => w.start);
const cases = marks.map(({ id, at, word }) => {
  const last = words.slice(at + 1).find((w) => endsSentence(w.text));
  if (!last) throw new Error(`the sentence of #${id} never ends`);
  // the clip starts at the sentence start nearest 30 s before the pause
  const far = (s: number) => Math.abs(s - (word.end - 30));
  const start = starts.reduce((a, b) => (far(b) < far(a) ? b : a));
  return {
    id: `pause-after-comma-${id}`,
    propose: [start, round(word.end + 0.1)],
    // the end pad is 0.35 s, less when the next sentence starts sooner
    expectEnd: round(last.end + 0.2),
    tolerance: 0.25,
    windowStart: start,
    note: `the speaker stops after "${word.text}" and then finishes the sentence, on "${last.text}"`,
  };
});

await fs.mkdir(path.dirname(FILE), { recursive: true });
await fs.writeFile(
  FILE,
  `${JSON.stringify(
    {
      note: "Synthetic: original text; gaps drawn from those measured after commas and full stops in real podcast transcripts, four long pauses after a comma written in. Regenerate with src/eval/tools/synth-comma-pauses.ts.",
      title: "The ferry and the goat (synthetic, long pauses after commas)",
      language: "en",
      durationSec: round(t + 1),
      cases,
      segments: toSentences(words, undefined, "en"),
      words,
    },
    null,
    1,
  )}\n`,
);
console.log(`wrote ${FILE}`);
