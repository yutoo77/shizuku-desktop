import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CORE_REACTION_MS, isDesktopReaction, projectCoreReaction, sampleCoreReaction } from '../src/core-performance.mjs';
import { createDialogueSession } from '../src/dialogue-session.mjs';

const joy = { emotion: 'happy', gesture: 'soft_bounce', intensity: .9 };
const casual = { scene: 'casual', intent: 'celebrate', delivery: 'warm', intensity: .64 };
const next = () => new Promise(resolve => setImmediate(resolve));

test('only named gesture and expression data is projected, and malformed plans retain text-only fallback', () => {
  const reaction = projectCoreReaction(joy, casual);
  assert.ok(reaction && isDesktopReaction(reaction));
  assert.deepEqual(Object.keys(reaction).sort(), ['expression', 'face', 'gesture', 'motion']);
  assert.equal(reaction.gesture, 'soft_bounce');
  assert.equal(reaction.face, 'happy');
  for (const performance of [{ ...joy, emotion: 'new-face' }, { ...joy, gesture: 'rotation.x' },
    { ...joy, intensity: Number.NaN }, { ...joy, intensity: 1.01 }]) {
    assert.equal(projectCoreReaction(performance, casual), null);
  }
  assert.equal(projectCoreReaction(joy, { ...casual, intensity: .75 }), null);
  assert.equal(projectCoreReaction(joy, { ...casual, delivery: 'invalid' }), null);
  assert.equal(isDesktopReaction({ ...reaction, motion: 40 }), false);
  assert.equal(isDesktopReaction({ ...reaction, gesture: 'none' }), false);
});

test('Core policy can reduce optional movement separately from smiling; serious delivery never cheers', () => {
  const usual = projectCoreReaction(joy, casual);
  for (const override of [{ scene: 'consultation' }, { intent: 'serious' }, { delivery: 'subdued' }]) {
    const serious = projectCoreReaction(joy, { ...casual, ...override });
    assert.equal(serious.gesture, 'none');
    assert.equal(serious.face, 'relaxed');
    assert.ok(serious.expression < usual.expression);
  }
  const quiet = projectCoreReaction(joy, { ...casual, policy: { frequency: 'less', expression: 'less' } });
  assert.equal(quiet.gesture, 'none');
  assert.equal(quiet.face, 'happy');
  assert.ok(quiet.expression < usual.expression);
  const nod = { ...joy, gesture: 'small_nod' };
  assert.ok(projectCoreReaction(nod, { ...casual, policy: { motion: 'less' } }).motion < projectCoreReaction(nod, casual).motion);
  assert.equal(projectCoreReaction({ gesture: 'none', emotion: 'cautious', intensity: .36 }, { ...casual, scene: 'consultation' }), null);
});

test('three local cue profiles are distinct, finite, bounded and return to rest without translating the root', () => {
  const samples = [];
  for (const gesture of ['small_nod', 'head_tilt', 'soft_bounce']) {
    const reaction = projectCoreReaction({ ...joy, gesture }, casual);
    const offsets = ({ nod, turn, tilt, chest, expression }) => [nod, turn, tilt, chest, expression];
    assert.deepEqual(offsets(sampleCoreReaction(reaction, 0)), [0, 0, 0, 0, 0]);
    for (let at = 0; at < CORE_REACTION_MS; at += 10) {
      const frame = sampleCoreReaction(reaction, at);
      assert.ok(offsets(frame).every(Number.isFinite));
      assert.ok(Math.max(Math.abs(frame.nod), Math.abs(frame.turn), Math.abs(frame.tilt), Math.abs(frame.chest)) < .071);
      assert.ok(frame.expression <= .28);
    }
    assert.deepEqual(offsets(sampleCoreReaction(reaction, CORE_REACTION_MS)), [0, 0, 0, 0, 0]);
    assert.ok(sampleCoreReaction(reaction, Number.NaN).done);
    samples.push(JSON.stringify(offsets(sampleCoreReaction(reaction, 640))));
  }
  assert.equal(new Set(samples).size, 3);
});

test('cancellation discards stale acting, and the committed reaction never becomes a message or provider history', async () => {
  const calls = [], committed = [];
  const reaction = projectCoreReaction(joy, casual);
  const session = createDialogueSession({
    provider: 'adaptive-core',
    reply(text, context) { return new Promise(resolve => calls.push({ text, context, resolve })); },
    onCommitted: (...details) => committed.push(details),
  });
  session.send('古い返答');
  await next();
  session.cancel();
  session.send('新しい返答');
  await next();
  calls[0].resolve({ text: 'すでに停止', reaction });
  await next();
  assert.equal(calls[0].context.signal.aborted, true);
  assert.deepEqual(committed, []);
  calls[1].resolve({ text: '確定した返答', reaction });
  await next();
  assert.deepEqual(committed, [['確定した返答', reaction, null]]);
  assert.equal(session.snapshot().messages.at(-1).reaction, undefined);
  session.send('続き');
  await next();
  assert.deepEqual(calls[2].context.history.map(({ text }) => text), ['新しい返答', '確定した返答']);
  assert.ok(calls[2].context.history.every(message => !Object.hasOwn(message, 'reaction')));
  session.dispose();
});
