/** A box on a frame, as fractions of its width and height: [left, top, right, bottom]. */
export type Box = [number, number, number, number];

/**
 * Corner radii for an outline drawn inside a rounded, clipped frame. A corner that sits in one of the
 * frame's corners takes the frame's inner radius, so the frame's curve does not cut the outline off;
 * every other corner keeps the outline's own small radius. Order: top-left, top-right, bottom-right,
 * bottom-left. Shared by the reframe demo on the page and the share card, which draw the same boxes.
 */
export function boxCornerRadii(box: Box, frameInner: number, own: number): [number, number, number, number] {
  const eps = 0.005;
  const left = box[0] <= eps;
  const top = box[1] <= eps;
  const right = box[2] >= 1 - eps;
  const bottom = box[3] >= 1 - eps;
  return [left && top ? frameInner : own, right && top ? frameInner : own, right && bottom ? frameInner : own, left && bottom ? frameInner : own];
}

/** The same radii as a CSS `border-radius` value. */
export function boxBorderRadius(box: Box, frameInner: number, own: number): string {
  return boxCornerRadii(box, frameInner, own)
    .map((r) => `${r}px`)
    .join(" ");
}
