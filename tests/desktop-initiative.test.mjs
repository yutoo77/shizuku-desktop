import test from 'node:test';
import assert from 'node:assert/strict';
import { initiativeDecision, initiativeLine, initiativeOptions, INITIATIVE_OFF } from '../src/desktop-initiative.mjs';

const morning = new Date(2026, 11, 1, 8, 0), evening = new Date(2026, 11, 1, 22, 0);

test('initiative options are separate, default off, and local Quiet time is checked on each use', () => {
  assert.equal(initiativeOptions(INITIATIVE_OFF, { voiceReady: true, modelAllowed: true, now: morning }), null);
  assert.equal(initiativeOptions({ display: false, speak: true, model: true }, { voiceReady: false, modelAllowed: true, now: morning }), null);
  assert.equal(initiativeOptions({ display: true, speak: false, model: false }, { voiceReady: false, modelAllowed: true, now: evening }), null);
  assert.deepEqual(initiativeOptions({ display: false, speak: true, model: true }, { voiceReady: true, modelAllowed: false, now: morning }),
    { enabled: true, display: false, speak: true, paused: false, model_planning: false, local_minute: 480, quiet_start: 1320, quiet_end: 480 });
  assert.equal(initiativeOptions({ display: true, speak: false, model: true }, { voiceReady: false, modelAllowed: true, now: morning }).model_planning, true);
});

test('only bounded, independently redeemable offers leave the Core adapter', () => {
  const id = 'b1'.repeat(16);
  assert.deepEqual(initiativeDecision({ action: 'suggest', label: 'not yet confirmed', preview: 'not visible' }), { action: 'wait' });
  assert.deepEqual(initiativeDecision({ action: 'suggest', display_offer: id, speech_offer: 'not a token', preview: 'not visible' }),
    { action: 'suggest', display: id, speech: null });
  assert.deepEqual(initiativeDecision({ action: 'pending', plan_offer: id, retry_after_ms: 170000 }), { action: 'pending', plan: id, retryMs: 4000 });
  assert.equal(initiativeLine('短く、一緒に考えよう。'), '短く、一緒に考えよう。');
  assert.equal(initiativeLine('https://example.test'), null);
  assert.equal(initiativeLine('行の先\n行の後'), null);
});
