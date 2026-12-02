/** @typedef {import('electron').Rectangle} Rect */

/**
 * Prefer the side of the avatar, then above or below it. Clamp to the
 * current work area even when overlap is unavoidable on a small display.
 * @param {Rect} area
 * @param {Rect} avatar
 * @param {{width:number,height:number,nearFace?:boolean}} size
 * @param {{x:number,y:number}|null} [previous]
 * @returns {Rect}
 */
export function dialogueBounds(area, avatar, size, previous = null) {
  const width = Math.min(area.width, size.width), height = Math.min(area.height, size.height);
  const right = area.x + area.width, bottom = area.y + area.height;
  const clampX = x => Math.max(area.x, Math.min(right - width, Math.round(x)));
  const clampY = y => Math.max(area.y, Math.min(bottom - height, Math.round(y)));
  if (previous) return { x: clampX(previous.x), y: clampY(previous.y), width, height };

  const left = avatar.x - width - 10, nextRight = avatar.x + avatar.width + 10;
  const above = avatar.y - height - 10, below = avatar.y + avatar.height + 10;
  const alignedSide = clampY(size.nearFace ? avatar.y + avatar.height * .31 - height / 2 : avatar.y + avatar.height - height);
  if (left >= area.x) return { x: clampX(left), y: alignedSide, width, height };
  if (nextRight + width <= right) return { x: clampX(nextRight), y: alignedSide, width, height };
  const centered = clampX(avatar.x + (avatar.width - width) / 2);
  if (above >= area.y) return { x: centered, y: clampY(above), width, height };
  if (below + height <= bottom) return { x: centered, y: clampY(below), width, height };
  const leftSpace = avatar.x - area.x, rightSpace = right - avatar.x - avatar.width;
  return { x: clampX(leftSpace >= rightSpace ? left : nextRight), y: alignedSide, width, height };
}
