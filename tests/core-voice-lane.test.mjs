import test from 'node:test';
import assert from 'node:assert/strict';
import { createCoreSpeechTurn } from '../src/core-voice-lane.mjs';

const grant = { leaseId: '77ba0fa13b00429fab26c59ba7f4c012', ttlMs: 6000 };
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
}

test('stopped-before-acquisition can only release a late grant, not restart audio', async () => {
  const acquire = deferred(), released = [];
  const turn = createCoreSpeechTurn({ acquire: () => acquire.promise, renew() { assert.fail(); },
    async release(id) { released.push(id); } }, { onLost() { assert.fail(); } });
  const result = turn.acquire('manual');
  turn.retire(Promise.resolve(true));
  acquire.resolve(grant);
  assert.equal(await result, false);
  assert.equal(turn.remaining(), 0);
  await tick(); assert.deepEqual(released, [grant.leaseId]);
});

test('pending or absent silence proof never releases a potentially active owner', async () => {
  let now = 40000;
  const released = [], silence = deferred();
  const turn = createCoreSpeechTurn({ async acquire(kind) { assert.equal(kind, 'manual'); now += 150; return grant; },
    renew() { assert.fail(); }, async release(id) { released.push(id); } },
  { onLost() { assert.fail(); }, clock: () => now, wallClock: () => now + 18000 });
  assert.equal(await turn.acquire('manual'), true);
  assert.equal(turn.remaining(), 5500, 'measured from local request start, not receive time');
  turn.retire(silence.promise);
  await tick(); assert.deepEqual(released, []);
  silence.resolve(false);
  await tick(); assert.deepEqual(released, []);
  assert.equal(turn.remaining(), 0);
});

test('failed or revoked renewal shuts down before a new playback permit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 60_000, lost = 0, released = null;
  const turn = createCoreSpeechTurn({ async acquire() { return grant; },
    async renew(id) { assert.equal(id, grant.leaseId); throw new Error('interrupted'); },
    async release(id) { released = id; } }, { onLost() { lost++; }, clock: () => now, wallClock: () => now + 13000 });
  assert.equal(await turn.acquire('initiative'), true);
  now += 1200; t.mock.timers.tick(1200); await tick();
  assert.equal(lost, 1);
  assert.equal(turn.remaining(), 0);
  assert.equal(released, null);
  turn.retire(Promise.resolve(true));
  await tick(); assert.equal(released, grant.leaseId);
});
