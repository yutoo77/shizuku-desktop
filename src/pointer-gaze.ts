import type { Point, Rectangle } from 'electron';

/** Small local offsets, with positive y below the neutral gaze. */
export type PointerGaze = { x: number; y: number };

export function projectPointerGaze(point: Point, bounds: Rectangle, sitting: boolean): PointerGaze | null {
  const x = point.x - bounds.x;
  const y = point.y - bounds.y;
  const distance = Math.hypot(Math.max(0, -x, x - bounds.width), Math.max(0, -y, y - bounds.height));
  const fringe = Math.min(90, bounds.width * .25);
  if (fringe <= 0 || distance >= fringe) return null;
  const influence = 1 - distance / fringe;
  const offset = (value: number) => Math.round(Math.max(-1, Math.min(1, value)) * influence * 32) / 32;
  return { x: offset(x / bounds.width * 2 - 1), y: offset((y / bounds.height - (sitting ? .34 : .15)) * 2) };
}
