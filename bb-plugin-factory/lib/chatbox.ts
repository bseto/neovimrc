// Floating Foreman chat box: position and size in px, kept inside the window.
export type Box = { x: number; y: number; w: number; h: number };
export const MIN_W = 320;
export const MIN_H = 280;
const M = 8; // gap to the window edge

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi));

export function defaultBox(vw: number, vh: number): Box {
  const w = 440, h = Math.min(600, vh * 0.8);
  return clampBox({ x: vw - w - 16, y: vh - h - 16, w, h }, vw, vh);
}

// Max size is the window minus the margin; the min wins on a tiny window.
export function clampBox(b: Box, vw: number, vh: number): Box {
  const w = clamp(b.w, MIN_W, Math.max(MIN_W, vw - 2 * M));
  const h = clamp(b.h, MIN_H, Math.max(MIN_H, vh - 2 * M));
  return { w, h, x: clamp(b.x, M, Math.max(M, vw - w - M)), y: clamp(b.y, M, Math.max(M, vh - h - M)) };
}

export function parseBox(raw: string | null): Box | null {
  try {
    const b = JSON.parse(raw ?? "null") as Partial<Box> | null;
    return b && [b.x, b.y, b.w, b.h].every((n) => typeof n === "number" && Number.isFinite(n)) ? (b as Box) : null;
  } catch {
    return null;
  }
}
