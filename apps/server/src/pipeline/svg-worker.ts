/**
 * Child process entry for untrusted SVG work (raster.ts svgSizeBounded / rasterizeSvgBounded): answers the one
 * request the parent sends over IPC, then exits; the parent kills it if it runs out of time.
 */
import { serveSvgWork } from "./raster.js";

serveSvgWork();
