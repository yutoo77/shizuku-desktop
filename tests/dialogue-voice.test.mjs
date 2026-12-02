import test from 'node:test';
import assert from 'node:assert/strict';
import { createDialogueVoice } from '../src/dialogue-voice.mjs';

function fixture() {
  const calls = [], packets = [], mouths = [], stops = [], playback = [];
  const voice = createDialogueVoice({
    synthesize: (text, { signal }) => new Promise((resolve, reject) => calls.push({ text, signal, resolve, reject })),
    onAudio: packet => packets.push(packet), onMouth: (...args) => mouths.push(args), onStop: id => stops.push(id),
    onPlayback: (...args) => playback.push(args),
  });
  const packet = { audio: new ArrayBuffer(44), cues: [], duration: .01 };
  return { voice, calls, packets, mouths, stops, playback, packet };
}

test('voice is opt-in; enabling never reads previous replies', async () => {
  const f = fixture();
  await f.voice.speak('無音');
  assert.equal(f.calls.length, 0);
  assert.equal(f.voice.setEnabled('true'), false);
  f.voice.setEnabled(true);
  assert.equal(f.calls.length, 0);
  f.voice.dispose();
});

test('cancel aborts synthesis and discards a late result, without replay', async () => {
  const f = fixture(); f.voice.setEnabled(true);
  const pending = f.voice.speak('最初');
  f.voice.stop();
  assert.equal(f.calls[0].signal.aborted, true);
  f.calls[0].resolve(f.packet); await pending;
  assert.equal(f.packets.length, 0);
  assert.deepEqual(f.playback, [['manual', 'stopped']], 'cancellation does not ask the body to present a reply');
  assert.equal(f.voice.snapshot().status, 'idle');
  assert.deepEqual(f.mouths.at(-1), [null, 0]);
  f.voice.dispose();
});

test('only current playback can animate or finish; stale errors do not affect new speech', async () => {
  const f = fixture(); f.voice.setEnabled(true);
  let pending = f.voice.speak('最初'); f.calls[0].resolve(f.packet); await pending;
  const old = f.packets[0].id;
  assert.equal(f.voice.mouth(old, 'aa', .5), false);
  assert.equal(f.voice.report(old, 'playing'), true);
  assert.equal(f.voice.mouth(old, 'aa', .5), true);
  assert.equal(f.voice.mouth(old, 'malicious-expression', .5), false);
  assert.equal(f.voice.mouth(old, 'aa', NaN), false);
  assert.equal(f.voice.mouth(old, 'aa', 2), false);
  f.voice.stop(); pending = f.voice.speak('次'); f.calls[1].resolve(f.packet); await pending;
  const current = f.packets[1].id;
  assert.equal(f.voice.report(old, 'error'), false);
  assert.equal(f.voice.report(old, 'ended'), false);
  assert.equal(f.voice.report(current, 'playing'), true);
  assert.equal(f.voice.report(current, 'ended'), true);
  assert.equal(f.voice.snapshot().status, 'idle');
  f.voice.dispose();
});

test('voice off and dispose discard errors and prevent future synthesis', async () => {
  const f = fixture(); f.voice.setEnabled(true);
  const pending = f.voice.speak('秘密ではない確認文');
  f.voice.setEnabled(false);
  f.calls[0].reject(new Error('raw private server body')); await pending;
  assert.equal(f.voice.snapshot().error, null);
  await f.voice.speak('無音'); assert.equal(f.calls.length, 1);
  f.voice.dispose(); assert.equal(f.voice.setEnabled(true), false);
});

test('synthesis failures expose a fixed error and leave text conversation independent', async () => {
  const f = fixture(); f.voice.setEnabled(true);
  const pending = f.voice.speak('返答'); f.calls[0].reject(new Error('http://secret/body')); await pending;
  assert.equal(f.voice.snapshot().status, 'error');
  assert.deepEqual(f.playback, [['manual', 'failed']], 'no playback started, so the text response may be presented once');
  assert.match(f.voice.snapshot().error, /VOICEVOX/);
  assert.doesNotMatch(f.voice.snapshot().error, /secret/);
  f.voice.stop(); assert.equal(f.voice.snapshot().error, null);
  f.voice.dispose();
});

const tick = () => new Promise(resolve => setImmediate(resolve));

test('an initiative uses one bounded clip, authenticates only at the final renderer permit, and checks scope again', async () => {
  const calls = [], packets = [], leaseId = 'ab'.repeat(16);
  let resolveVerify, allowed = true;
  const voice = createDialogueVoice({
    async synthesize() { calls.push('whole'); return { audio: new ArrayBuffer(44), cues: [], duration: 1 }; },
    async *stream() { assert.fail('initiative cannot queue unvalidated follow-up clips'); },
    async getLease() { return { async acquire(kind) { calls.push(kind); return true; }, remaining: () => 1000,
      currentId: () => leaseId, retire() {} }; },
    onAudio: packet => packets.push(packet),
  });
  voice.setEnabled(true);
  await voice.speak('続きも一緒に考えよう。', null, 'initiative', {
    allowed: () => allowed,
    verify: (_signal, lease) => new Promise(resolve => { assert.equal(lease, leaseId); calls.push('verify'); resolveVerify = resolve; }),
  });
  await tick();
  assert.deepEqual(calls, ['whole','initiative']);
  assert.equal(packets.length, 1);
  assert.equal(packets[0].initiative, true);
  assert.equal(packets[0].retainContext, undefined);
  assert.equal(packets[0].leaseId, undefined);
  const id = packets[0].id;
  assert.equal(voice.permit(id), 0);
  const requests = [voice.authorize(id), voice.authorize(id)];
  assert.equal(calls.filter(value => value === 'verify').length, 1);
  allowed = false; resolveVerify(true);
  assert.deepEqual(await Promise.all(requests), [0,0], 'a consent response cannot resurrect a now-paused utterance');
  assert.equal(voice.report(id, 'playing'), false);
  assert.notEqual(voice.snapshot().status, 'playing');
  voice.dispose();
});

test('one coordinated utterance retains its grant between segments, then waits for stop proof', async () => {
  const packets = [], retired = [];
  let issueGrant, silence, lanes = 0;
  const voice = createDialogueVoice({
    async *stream() {
      yield { audio: new ArrayBuffer(44), cues: [], duration: 1, hasNext: true, gapMs: 0 };
      yield { audio: new ArrayBuffer(44), cues: [], duration: 1, hasNext: false, gapMs: 0 };
    },
    async getLease() {
      lanes++;
      return { acquire: () => new Promise(resolve => { issueGrant = resolve; }), remaining: () => 1000,
        retire: proof => { void proof.then(value => retired.push(value)); } };
    },
    onStop: (_id, confirm) => confirm ? new Promise(resolve => { silence = resolve; }) : undefined,
    onAudio: packet => packets.push(packet),
  });
  voice.setEnabled(true); await voice.speak('最初です。次です。'); await tick();
  assert.equal(lanes, 1); assert.equal(packets.length, 0);
  issueGrant(true); await tick();
  const first = packets[0]; assert.ok(first.coordinated); assert.equal(voice.permit(first.id), 1000);
  assert.ok(voice.report(first.id, 'playing')); assert.ok(voice.report(first.id, 'ended')); await tick();
  assert.equal(lanes, 1);
  const next = packets[1]; assert.ok(next.coordinated); assert.equal(voice.permit(first.id), 0);
  assert.equal(voice.permit(next.id), 1000);
  voice.stop(); await tick();
  assert.equal(voice.permit(next.id), 0); assert.equal(voice.report(next.id, 'playing'), false);
  assert.deepEqual(retired, []);
  silence(true); await tick(); assert.deepEqual(retired, [true]);
  voice.dispose();
});

function pipelineFixture({ metrics, canPlay } = {}) {
  const pulls = [], packets = [], mouths = [], playback = [];
  const voice = createDialogueVoice({
    async *stream(text, { signal, onTiming }) {
      for (let index = 0; index < 3; index++) {
        onTiming?.('audio_query_start', index);
        yield await new Promise((resolve, reject) => pulls.push({ text, index, signal, resolve, reject }));
      }
    },
    metrics, canPlay,
    onAudio: packet => packets.push(packet), onMouth: (...args) => mouths.push(args),
    onPlayback: (...args) => playback.push(args),
  });
  voice.setEnabled(true);
  const release = (index, gapMs = 0) => pulls[index].resolve({ audio: new ArrayBuffer(44), cues: [], duration: .1, hasNext: pulls[index].index < 2, gapMs });
  return { voice, pulls, packets, mouths, playback, release };
}

test('committed reply pipelines only one future packet, preserving sequence and timing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = pipelineFixture({ metrics: true });
  const first = f.voice.speak('fixture content is private');
  assert.equal(f.pulls.length, 1);
  f.release(0); await first;
  assert.equal(f.packets.length, 1);
  assert.equal(f.packets[0].retainContext, true);
  assert.equal(f.pulls.length, 2, 'next synthesis can already start');
  const one = f.packets[0].id;
  assert.deepEqual(f.playback, [], 'synthesis and packet dispatch do not start the body cue');
  assert.ok(f.voice.report(one, 'playing'));
  f.release(1, 180); await tick();
  assert.equal(f.packets.length, 1, 'the prefetch cannot interrupt the current packet');
  assert.equal(f.pulls.length, 2, 'there is at most one look-ahead packet');
  assert.ok(f.voice.report(one, 'ended'));
  assert.deepEqual(f.playback, [['manual', 'started']], 'the first pause is within the same reply');
  assert.deepEqual(f.mouths.at(-1), [null, 0]);
  assert.equal(f.voice.report(one, 'error'), false);
  t.mock.timers.tick(160);
  assert.equal(f.packets.length, 1);
  t.mock.timers.tick(40);
  assert.equal(f.packets.length, 2);
  const two = f.packets[1].id;
  assert.ok(two > one && f.voice.report(two, 'playing'));
  assert.equal(f.pulls.length, 3);
  f.release(2); await tick();
  assert.ok(f.voice.report(two, 'ended'));
  const three = f.packets[2].id;
  assert.ok(three > two && f.voice.report(three, 'playing'));
  assert.equal(f.packets[2].retainContext, undefined);
  assert.ok(f.voice.report(three, 'ended'));
  assert.deepEqual(f.playback, [['manual', 'started'], ['manual', 'finished']]);
  assert.equal(f.voice.snapshot().status, 'idle');
  const timing = f.voice.snapshot().timing;
  assert.equal(timing.filter(item => item.phase === 'playing_ack').length, 3);
  assert.doesNotMatch(JSON.stringify(timing), /fixture|private/);
  f.voice.dispose();
});

test('disabling during prefetch drops stale audio before a fresh enabled reply', async () => {
  const f = pipelineFixture();
  const first = f.voice.speak('old'); f.release(0); await first;
  const old = f.packets[0].id;
  assert.ok(f.voice.report(old, 'playing'));
  assert.equal(f.voice.setEnabled(false), true);
  assert.ok(f.pulls[1].signal.aborted);
  assert.equal(f.voice.report(old, 'ended'), false);
  assert.equal(f.voice.snapshot().timing, undefined);
  assert.equal(f.voice.setEnabled(true), true);
  const fresh = f.voice.speak('new'); f.release(2); await fresh;
  f.release(1); await tick();
  assert.equal(f.packets.length, 2);
  assert.equal(f.pulls[3].text, 'new');
  assert.ok(f.packets[1].id > old);
  assert.equal(f.voice.report(old, 'error'), false);
  f.voice.dispose();
  f.release(3); await tick();
  assert.equal(f.packets.length, 2);
});

test('a later local-engine failure keeps the current packet playing and the reply readable', async () => {
  const f = pipelineFixture();
  const first = f.voice.speak('feedback'); f.release(0); await first;
  const id = f.packets[0].id;
  f.voice.report(id, 'playing');
  f.pulls[1].reject(new Error('PRIVATE engine failure')); await tick();
  assert.equal(f.voice.snapshot().status, 'playing');
  assert.equal(f.packets.length, 1);
  assert.ok(f.voice.report(id, 'ended'));
  assert.equal(f.voice.snapshot().status, 'error');
  assert.deepEqual(f.playback, [['manual', 'started'], ['manual', 'failed']]);
  assert.doesNotMatch(f.voice.snapshot().error, /PRIVATE/);
  f.voice.dispose();
});

test('playback permission is checked again after a packet has been prefetched', async () => {
  let allowed = true;
  const f = pipelineFixture({ canPlay: () => allowed });
  const first = f.voice.speak('committed'); f.release(0); await first;
  const id = f.packets[0].id;
  assert.ok(f.voice.report(id, 'playing'));
  f.release(1); await tick();
  allowed = false;
  assert.ok(f.voice.report(id, 'ended'));
  assert.ok(f.pulls[1].signal.aborted);
  assert.equal(f.packets.length, 1);
  assert.equal(f.voice.snapshot().status, 'idle');
  f.voice.dispose();
});
