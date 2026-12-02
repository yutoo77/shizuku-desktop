import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recoveredDraftPlacement, submittedDraftOutcome } from '../src/dialogue-draft.mjs';

const before = { id: '1', role: 'user', text: '了解' };
const sent = { ...before, id: '3' };
const response = { id: '4', role: 'assistant', text: 'うん。' };
const draft = { source: ' 了解 ', provider: 'adaptive-core', seen: new Set(['1', '2']), clearedAt: 3 };
const state = (messages, patch = {}) => ({ status: 'idle', provider: 'adaptive-core', messages, ...patch });

test('only the new matching turn settles; unrelated old history, pending text and a provider switch do not', () => {
  assert.equal(submittedDraftOutcome(state([before, response]), draft), null);
  assert.equal(submittedDraftOutcome(state([sent], { status: 'pending' }), draft), null);
  assert.equal(submittedDraftOutcome(state([sent, response], { provider: 'local-demo' }), draft), null);
  assert.equal(submittedDraftOutcome(state([before, sent, response]), draft), 'complete');
});

test('distinguishes an explicit not-sent proof from a stopped or uncertain delivery', () => {
  assert.equal(submittedDraftOutcome(state([sent], { status: 'error', delivery: 'not-sent' }), draft), 'not-sent');
  assert.equal(submittedDraftOutcome(state([sent], { status: 'error', delivery: 'uncertain' }), draft), 'uncertain');
  assert.equal(submittedDraftOutcome(state([sent], { status: 'error' }), draft), 'uncertain');
  assert.equal(submittedDraftOutcome(state([sent]), draft), 'uncertain');
});

test('restore only to the same untouched frame; preserve newer edits, intentional clear and composition separately', () => {
  assert.equal(recoveredDraftPlacement(draft, { input: draft.source, version: 4, composing: false }), 'present');
  assert.equal(recoveredDraftPlacement(draft, { input: '', version: 3, composing: false }), 'restore');
  assert.equal(recoveredDraftPlacement(draft, { input: '', version: 4, composing: false }), 'keep-separately');
  assert.equal(recoveredDraftPlacement(draft, { input: '後で話す', version: 3, composing: false }), 'keep-separately');
  assert.equal(recoveredDraftPlacement(draft, { input: '', version: 3, composing: true }), 'keep-separately');
});
