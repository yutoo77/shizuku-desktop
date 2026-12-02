import test from 'node:test';
import assert from 'node:assert/strict';
import { dialogueBounds } from '../src/dialogue-layout.mjs';

const compact = { width: 360, height: 100 };
const workArea = { x: -1280, y: 50, width: 1280, height: 700 };

test('places dialogue to the avatar side near either edge in signed work-area coordinates', () => {
  const leftAvatar = { x: -1280, y: 330, width: 250, height: 420 };
  const rightAvatar = { ...leftAvatar, x: -250 };
  assert.deepEqual(dialogueBounds(workArea, leftAvatar, compact), { x: -1020, y: 650, ...compact });
  assert.deepEqual(dialogueBounds(workArea, rightAvatar, compact), { x: -620, y: 650, ...compact });
  assert.deepEqual(dialogueBounds(workArea, rightAvatar, { ...compact, nearFace: true }), { x: -620, y: 410, ...compact });
});

test('places dialogue above a centered avatar when lateral space fails', () => {
  const area = { x: 40, y: 20, width: 500, height: 700 };
  const avatar = { x: 160, y: 290, width: 250, height: 420 };
  assert.deepEqual(dialogueBounds(area, avatar, compact), { x: 105, y: 180, ...compact });
});

test('expanding content stays put when possible and clamps in a smaller work area', () => {
  const avatar = { x: -320, y: 250, width: 220, height: 400 };
  const previous = { x: -900, y: 450 };
  assert.deepEqual(dialogueBounds(workArea, avatar, { width: 360, height: 220 }, previous), { ...previous, width: 360, height: 220 });
  const area = { x: -120, y: -40, width: 270, height: 190 };
  assert.deepEqual(dialogueBounds(area, avatar, compact, previous), { x: -120, y: 50, width: 270, height: 100 });
});
