import type { AssetLayer, AudioLayer, TextLayer } from "./index.js";

/**
 * How each surface treats each clip-layer field (docs/FEATURES.md, "Field ledgers"). Every field of the layer schemas
 * must have an entry here, or this file does not compile, so a new field cannot ship while one surface quietly
 * ignores it: the contributor says what the editor preview does with it and how the CLI sets it.
 *
 * - `preview`: `"same"` when the editor preview shows or plays it as the render does; otherwise `"differs: <why>"`,
 *   which also goes in the feature's spec and in the UI where the user would be surprised.
 * - `cli`: the `reelsaw clip-layers` flag that sets it (`test/layer-surfaces.test.ts` checks that the usage line names
 *   it), `"--set"` when only the JSON list sets it, or `"implicit"` for identity fields.
 * MCP needs no entry: `update_clip { layers }` takes the shared schema itself, so a new field is there already.
 */
export interface LayerFieldSurfaces {
  preview: "same" | `differs: ${string}`;
  cli: `--${string}` | "implicit";
}

export const ASSET_LAYER_SURFACES = {
  id: { preview: "same", cli: "implicit" },
  kind: { preview: "same", cli: "implicit" },
  assetId: { preview: "same", cli: "--add" },
  start: { preview: "same", cli: "--from" },
  end: { preview: "same", cli: "--to" },
  x: { preview: "same", cli: "--x" },
  y: { preview: "same", cli: "--y" },
  w: { preview: "same", cli: "--w" },
  opacity: { preview: "same", cli: "--opacity" },
  fade: { preview: "same", cli: "--fade" },
  loop: { preview: "same", cli: "--loop" },
  freeze: { preview: "same", cli: "--freeze" },
  sound: { preview: "same", cli: "--sound" },
} as const satisfies Record<keyof AssetLayer, LayerFieldSurfaces>;

export const TEXT_LAYER_SURFACES = {
  id: { preview: "same", cli: "implicit" },
  kind: { preview: "same", cli: "implicit" },
  text: { preview: "same", cli: "--add-text" },
  start: { preview: "same", cli: "--from" },
  end: { preview: "same", cli: "--to" },
  x: { preview: "same", cli: "--x" },
  y: { preview: "same", cli: "--y" },
  size: { preview: "same", cli: "--size" },
  color: { preview: "same", cli: "--color" },
  box: { preview: "same", cli: "--box" },
  font: { preview: "same", cli: "--font" },
  opacity: { preview: "same", cli: "--opacity" },
  fade: { preview: "same", cli: "--fade" },
} as const satisfies Record<keyof TextLayer, LayerFieldSurfaces>;

export const AUDIO_LAYER_SURFACES = {
  id: { preview: "same", cli: "implicit" },
  kind: { preview: "same", cli: "implicit" },
  assetId: { preview: "same", cli: "--add-sound" },
  start: { preview: "same", cli: "--from" },
  end: { preview: "same", cli: "--to" },
  offset: { preview: "same", cli: "--offset" },
  volume: { preview: "same", cli: "--volume" },
  duck: { preview: "differs: the preview plays music at its volume without ducking under speech", cli: "--duck" },
  fade: { preview: "differs: the preview starts and stops music without its fades", cli: "--fade" },
  loop: { preview: "same", cli: "--loop" },
} as const satisfies Record<keyof AudioLayer, LayerFieldSurfaces>;
