import test from 'node:test';
import assert from 'node:assert/strict';
import { projectPointerGaze } from '../src/pointer-gaze.ts';

const bounds = { x: -320, y: 48, width: 300, height: 440 };

test('far cursor positions never leave a gaze target, including past a diagonal edge', () => {
  assert.equal(projectPointerGaze({ x: 56, y: 48 }, bounds, false), null);
  assert.equal(projectPointerGaze({ x: 40, y: -12 }, bounds, false), null);
});

test('nearby gaze fades as the cursor moves out, with signs relative to the model', () => {
  const faceHeight = 48 + 66;
  const edge = projectPointerGaze({ x: -320, y: faceHeight }, bounds, false);
  const near = projectPointerGaze({ x: -350, y: faceHeight }, bounds, false);
  const far = projectPointerGaze({ x: -380, y: faceHeight }, bounds, false);
  assert.equal(edge.x, -1);
  assert.ok(edge.x < near.x && near.x < far.x && far.x < 0);
  assert.equal(projectPointerGaze({ x: -20, y: faceHeight }, bounds, false).x, 1);
});

test('the neutral direction follows standing and sitting face heights', () => {
  const point = { x: -170, y: 48 + 66 };
  assert.deepEqual(projectPointerGaze(point, bounds, false), { x: 0, y: 0 });
  assert.ok(projectPointerGaze(point, bounds, true).y < 0);
  assert.ok(projectPointerGaze({ ...point, y: 48 + 350 }, bounds, true).y > 0);
});
