import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createAdaptiveCore } from '../src/adaptive-core.mjs';

const baseUrl = 'http://127.0.0.1:18234';
const webUrl = 'http://127.0.0.1:15234';
const token = 'synthetic-test-token-not-a-credential-01';
const instance = 'ad07966add424e2da67b4ce61cd2b530';
const message = '架空の学習ノートについて教えて。';

test('speech uses only the authenticated, pinned Core lease and no-content activity endpoints', async () => {
  const calls = [], leaseId = 'abcdef0123456789abcdef0123456789';
  let capabilities = ['shared_speech_lease_v1'];
  const core = createAdaptiveCore({ baseUrl, token, async fetcher(url, options) {
    calls.push([url, options]);
    if (url.endsWith('/api/core/status')) return Response.json({ protocol: 1, client: 'desktop', instance, capabilities });
    if (url.endsWith('/activity') || options.method === 'DELETE') return new Response(null, { status: 204 });
    return Response.json({ lease_id: leaseId, ttl_ms: 6000 });
  } });
  const lane = core.speechLane(await core.inspectSpeech());
  const grant = await lane.acquire('manual');
  assert.deepEqual(grant, { leaseId, ttlMs: 6000 });
  await lane.renew(leaseId, new AbortController().signal);
  await lane.activity();
  await lane.release(leaseId);
  assert.deepEqual(calls.slice(1).map(([url, options]) => [url, options.method, options.headers['x-adaptive-expected-instance'], options.body]), [
    [`${baseUrl}/api/core/speech/lease`, 'POST', instance, '{"kind":"manual"}'],
    [`${baseUrl}/api/core/speech/lease`, 'PATCH', instance, `{"lease_id":"${leaseId}"}`],
    [`${baseUrl}/api/core/speech/activity`, 'POST', instance, undefined],
    [`${baseUrl}/api/core/speech/lease`, 'DELETE', instance, undefined],
  ]);
  assert.equal(calls.at(-1)[1].headers['x-adaptive-speech-lease'], leaseId);
  assert.ok(calls.slice(1).every(([, options]) => options.headers.authorization === `Bearer ${token}`));
  await assert.rejects(lane.release('bad lease'), { status: 400 });
  assert.equal(calls.length, 5);
  await assert.rejects(core.inspectSpeech('03a158ff5bd944cc97f7bb5edd07e1b6'), { status: 409 });
  capabilities = [];
  await assert.rejects(core.inspectSpeech(), { status: 409 }); // Legacy configured Core is text-only.
});

test('Core initiative options and tokens are scoped to committed opted-in Desktop turns and the live delivery lease', async () => {
  const calls = [], speech = 'c2'.repeat(16), display = 'd3'.repeat(16), lease = 'e4'.repeat(16);
  let optedIn = false, ownsDevice = true;
  const options = { enabled: true, display: true, speak: true, paused: false, model_planning: false, local_minute: 1000, quiet_start: 1320, quiet_end: 480 };
  const core = createAdaptiveCore({ baseUrl, token, async fetcher(url, request) {
    if (url.endsWith('/status')) return Response.json({ protocol: 1, client: 'desktop', instance,
      capabilities: ['desktop_dialogue_stream_v1','shared_speech_lease_v1','desktop_proactive_v1'] });
    if (url.endsWith('/health')) return Response.json({ status: 'ready', provider: 'mock' });
    const body = JSON.parse(request.body);
    calls.push({ url, request, body });
    if (url.endsWith('/stream')) {
      const frame = { type: 'complete', response: { provider: 'mock', session_id: body.session_id, reply: '確定済みの返事。',
        proactive: { action: 'suggest', speech_offer: speech, display_offer: display, preview: '未確認のテキスト' } } };
      return new Response(JSON.stringify(frame) + '\n', { headers: { 'content-type': 'application/x-ndjson' } });
    }
    if (url.endsWith('/presentation')) return Response.json({ label: '合成のノート' });
    if (url.endsWith('/claim')) return Response.json({ text: '続きも一緒に考えよう。', delivery_token: speech });
    if (url.endsWith('/delivery') && ownsDevice) return new Response(null, { status: 204 });
    return Response.json({ detail: 'stale' }, { status: 409 });
  } });
  const session = core.session(await core.inspect(), { initiative: () => optedIn ? options : null });
  const signal = new AbortController().signal;
  assert.equal(await session.reply(message, { signal }), '確定済みの返事。');
  assert.equal(calls[0].body.proactive, undefined);
  assert.equal(calls[0].request.headers['x-adaptive-desktop-proactive'], undefined);
  optedIn = true;
  assert.deepEqual(await session.reply(message, { signal }), { text: '確定済みの返事。', initiative: { action: 'suggest', display, speech } });
  const id = calls[1].body.session_id;
  assert.match(id, /^desk-[a-f0-9]{32}$/u);
  assert.equal(calls[1].request.headers['x-adaptive-desktop-proactive'], 'desktop_proactive_v1');
  assert.equal(await session.presentInitiative(display, options, signal), '「合成のノート」の続き、一緒に考えてみる？');
  assert.deepEqual(await session.claimInitiative(speech, options, signal), { text: '続きも一緒に考えよう。', delivery: speech });
  await session.deliverInitiative(speech, options, signal, lease);
  assert.equal(calls.at(-1).request.headers['x-adaptive-speech-lease'], lease);
  assert.equal(calls.at(-1).body.session_id, id);
  assert.equal(calls.at(-1).request.headers['x-adaptive-expected-instance'], instance);
  assert.equal(calls.at(-1).request.headers['x-adaptive-expected-provider'], 'mock');
  await assert.rejects(session.deliverInitiative(speech, options, signal), { status: 409 });
  ownsDevice = false;
  await assert.rejects(session.deliverInitiative(speech, options, signal, lease), { status: 409 });
});

function fixture(initialProvider, { testProvider } = {}) {
  const calls = [];
  let provider = initialProvider;
  let responseProvider;
  let acting = {};
  const core = createAdaptiveCore({
    baseUrl, token: 'synthetic-test-token-not-a-credential-01', testProvider,
    async fetcher(url, options) {
      const parsed = new URL(url);
      assert.equal(parsed.origin, baseUrl);
      assert.equal(options.redirect, 'error');
      const path = parsed.pathname;
      calls.push({ path, options });
      if (path === '/api/core/status') return Response.json({ protocol: 1, client: 'desktop' });
      if (path === '/api/health') return Response.json({ status: 'ready', provider });
      if (path === '/api/dialogue') {
        if (options.headers['x-adaptive-expected-provider'] !== provider) {
          return Response.json({ detail: 'reconnect_shared_core' }, { status: 409 });
        }
        return Response.json({ provider: responseProvider ?? provider, reply: '架空の返答。', ...acting });
      }
      assert.equal(options.method, 'DELETE');
      return new Response(null, { status: 204 });
    },
  });
  return {
    core, calls,
    setProvider(next) { provider = next; },
    changeResponseProvider(next) { responseProvider = next; },
    setActing(next) { acting = next; },
  };
}

test('Ollama Core negotiates and pins the local provider in a Desktop-scoped turn', async () => {
  const { core, calls } = fixture('ollama');
  const provider = await core.status();
  assert.equal(provider, 'ollama');
  const reply = await core.session(provider).reply(message, { signal: new AbortController().signal });
  assert.equal(reply, '架空の返答。');
  assert.deepEqual(calls.map(({ path }) => path), ['/api/core/status', '/api/health', '/api/dialogue']);
  const { method, headers, body } = calls[2].options;
  assert.equal(method, 'POST');
  assert.equal(headers['x-adaptive-expected-provider'], 'ollama');
  assert.match(JSON.parse(body).session_id, /^desk-[a-f0-9]{32}$/u);
  assert.equal(JSON.parse(body).message, message);
});

test('the authenticated response projects one bounded reaction without returning extra Core fields', async () => {
  const { core, setActing } = fixture('mock', { testProvider: 'mock' });
  const adapter = core.session(await core.status());
  setActing({
    performance: { emotion: 'curious', gesture: 'head_tilt', intensity: .4, cues: [{ gesture: 'never-forward' }] },
    stage_direction: { scene: 'casual', intent: 'curiosity', intensity: .3, policy: { memory_ids: ['private-id'] } },
  });
  assert.deepEqual(await adapter.reply(message, { signal: new AbortController().signal }), {
    text: '架空の返答。', reaction: { gesture: 'head_tilt', face: 'none', motion: .3, expression: 0 },
  });
  setActing({ performance: { emotion: 'happy', gesture: 'custom_code', intensity: .4 } });
  assert.equal(await adapter.reply(message, { signal: new AbortController().signal }), '架空の返答。');
});

test('Ollama Core does not retry or follow a change to the paid provider', async () => {
  const { core, calls, setProvider } = fixture('ollama');
  const session = core.session(await core.status());
  setProvider('openai');
  await assert.rejects(session.reply(message, { signal: new AbortController().signal }), { code: 'core-unavailable' });
  assert.deepEqual(
    calls.filter(({ path }) => path === '/api/dialogue').map(({ options }) => options.headers['x-adaptive-expected-provider']),
    ['ollama'],
  );
  assert.equal(calls.filter(({ path }) => path === '/api/health').length, 1);
});

test('a reply that reports a different provider is discarded', async () => {
  const { core, changeResponseProvider } = fixture('ollama');
  const session = core.session(await core.status());
  changeResponseProvider('openai');
  await assert.rejects(session.reply(message, { signal: new AbortController().signal }), { code: 'core-unavailable' });
});

test('test mode stays Mock-only and unknown providers are rejected', async () => {
  for (const provider of ['ollama', 'openai']) {
    const { core, calls } = fixture(provider, { testProvider: 'mock' });
    await assert.rejects(core.status(), { status: 503 });
    assert.throws(() => core.session(provider), { status: 503 });
    assert.ok(calls.every(({ path }) => path !== '/api/dialogue'));
  }
  const mock = fixture('mock', { testProvider: 'mock' });
  assert.equal(await mock.core.status(), 'mock');
  await assert.rejects(fixture('unknown').core.status(), { status: 503 });
});

test('explicit local integration mode accepts only Ollama, never OpenAI or Mock', async () => {
  for (const provider of ['openai', 'mock']) {
    const { core, calls } = fixture(provider, { testProvider: 'ollama' });
    await assert.rejects(core.status(), { status: 503 });
    assert.throws(() => core.session(provider), { status: 503 });
    assert.ok(calls.every(({ path }) => path !== '/api/dialogue'));
  }
  const { core } = fixture('ollama', { testProvider: 'ollama' });
  const provider = await core.status();
  assert.equal(provider, 'ollama');
  assert.equal(await core.session(provider).reply(message, { signal: new AbortController().signal }), '架空の返答。');
});

test('management handoff requires the same live Core and never sends the Desktop credential to Web', async () => {
  let webStatus = { protocol: 1, client: 'web', instance };
  let webBytes = null;
  let desktopInstance = instance;
  const core = createAdaptiveCore({
    baseUrl, webUrl, token,
    async fetcher(url, options) {
      const headers = new Headers(options.headers);
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      assert.equal(options.credentials, 'omit');
      if (url === `${baseUrl}/api/core/status`) {
        assert.equal(headers.get('authorization'), `Bearer ${token}`);
        return Response.json({ protocol: 1, client: 'desktop', instance: desktopInstance });
      }
      if (url === `${baseUrl}/api/health`) return Response.json({ status: 'ready', provider: 'mock' });
      assert.equal(url, `${webUrl}/api/core/status`);
      assert.deepEqual([...headers], []);
      return webBytes ? new Response(webBytes) : Response.json(webStatus);
    },
  });
  assert.equal(core.managementConfigured, true);
  assert.equal(await core.managementTarget(), `${webUrl}/#shared-memory`);
  for (const failed of [
    { protocol: 1, client: 'web', instance: 'ac07966add424e2da67b4ce61cd2b530' },
    { protocol: 1, client: 'desktop', instance },
    { protocol: 2, client: 'web', instance },
    { protocol: 1, client: 'web' },
  ]) {
    webStatus = failed;
    await assert.rejects(core.managementTarget());
  }
  webStatus = { protocol: 1, client: 'web', instance };
  webBytes = 'x'.repeat(4097);
  await assert.rejects(core.managementTarget());
  webBytes = null;
  desktopInstance = undefined;
  await assert.rejects(core.managementTarget());
  assert.equal(await core.status(), 'mock', 'older Core remains usable for dialogue');
});

test('invalid, same-port and non-loopback Web configuration cannot trigger a request', async () => {
  for (const unsafe of [
    '', baseUrl, 'http://127.0.0.1:018234', 'http://127.0.0.1:0', 'http://127.0.0.1:65536',
    'https://127.0.0.1:15234', 'http://localhost:15234', 'http://127.0.0.1:15234/',
    'http://127.0.0.1:15234@invalid.test', 'http://127.0.0.1:15234/?token=test',
  ]) {
    const fetcher = () => { assert.fail('unexpected network attempt'); };
    const core = createAdaptiveCore({ baseUrl, webUrl: unsafe, token, fetcher });
    assert.equal(core.managementConfigured, false);
    await assert.rejects(core.managementTarget(), { status: 503 });
  }
});

test('memory use sends the existing text with its revision and never retries stale state', async () => {
  const id = 'ab'.repeat(16);
  const calls = [];
  const core = createAdaptiveCore({
    baseUrl, token,
    async fetcher(url, options) {
      calls.push({ url, method: options.method, body: JSON.parse(options.body) });
      return Response.json({}, { status: 409 });
    },
  });
  await assert.rejects(core.setMemoryEnabled(id, 7, message, false), { status: 409 });
  await assert.rejects(core.setMemoryEnabled(id, 0, message, false), { status: 422 });
  await assert.rejects(core.setMemoryEnabled(id, '7', message, false), { status: 422 });
  await assert.rejects(core.setMemoryEnabled(id, 7, message, 'false'), { status: 422 });
  await assert.rejects(core.setMemoryEnabled(id, 7, ' ', false), { status: 422 });
  await assert.rejects(core.setMemoryEnabled('../health', 7, message, false), { status: 422 });
  assert.deepEqual(calls, [{ url: `${baseUrl}/api/memories/${id}`, method: 'PATCH', body: { content: message, enabled: false, expected_revision: 7 } }]);
});

const streamCapabilities = ['desktop_dialogue_stream_v1', 'desktop_turn_pacing_v1'];
const ndjsonType = { 'content-type': 'application/x-ndjson; charset=utf-8' };

function currentCore({ makeStream, capabilities = streamCapabilities, initialProvider = 'mock' } = {}) {
  const calls = [];
  let currentInstance = instance, provider = initialProvider;
  return {
    calls,
    setInstance(value) { currentInstance = value; },
    setProvider(value) { provider = value; },
    core: createAdaptiveCore({
      baseUrl, token,
      async fetcher(url, options) {
        const path = new URL(url).pathname;
        calls.push({ path, options });
        if (path === '/api/core/status') return Response.json({ protocol: 1, client: 'desktop', instance: currentInstance, capabilities });
        if (path === '/api/health') return Response.json({ status: 'ready', provider });
        assert.equal(options.headers['x-adaptive-expected-instance'], currentInstance);
        if (options.method === 'DELETE') return new Response(null, { status: 204 });
        const request = JSON.parse(options.body);
        assert.equal(options.headers['x-adaptive-expected-provider'], provider);
        assert.match(request.session_id, /^desk-[a-f0-9]{32}$/u);
        if (path === '/api/dialogue') return Response.json({ provider, reply: '旧型と話せる。' });
        assert.equal(path, '/api/dialogue/stream');
        return makeStream(request);
      },
    }),
  };
}

test('the negotiated stream is bounded and only final scoped speech controls reach the caller', async () => {
  const current = currentCore({ makeStream(request) {
    assert.deepEqual(Object.keys(request).sort(), ['adaptive_context', 'message', 'response_style', 'session_id', 'speech_cadence', 'speech_rate_adaptation']);
    assert.equal(request.adaptive_context, true);
    assert.equal(request.response_style, 'concise');
    assert.equal(request.speech_cadence, true);
    assert.equal(request.speech_rate_adaptation, true);
    const wire = [
      { type: 'text_delta', delta: '共有。' },
      { type: 'turn_pacing', gap_ms: 360, speed_percent: 108 },
      { type: 'text_delta', delta: '確定前。' },
      { type: 'complete', response: { provider: 'mock', session_id: request.session_id, reply: '共有の返答。',
        speech_guidance: { gap_ms: 180, speed_percent: 92, speed_source: 'approved', private: 'must not surface' },
        stage_direction: { gesture: 'arbitrary' }, api_key: 'must not surface' } },
    ].map(frame => JSON.stringify(frame) + '\n').join('');
    const bytes = new TextEncoder().encode(wire);
    return new Response(new ReadableStream({ start(controller) {
      // Include split multibyte characters, not just split lines.
      for (let i = 0; i < bytes.length; i += 5) controller.enqueue(bytes.slice(i, i + 5));
      controller.close();
    } }), { headers: ndjsonType });
  } });
  const binding = await current.core.inspect();
  assert.deepEqual(binding, { provider: 'mock', instance, streaming: true, pacing: true });
  const previews = [];
  const result = await current.core.session(binding).reply(message, {
    signal: new AbortController().signal, onPreview: value => previews.push(value),
  });
  assert.deepEqual(previews, ['共有。', '共有。確定前。']);
  assert.deepEqual(result, { text: '共有の返答。', speech: { gapMs: 180, speedPercent: 92 } });
  assert.equal(current.calls.filter(call => call.options.method === 'POST').length, 1);
});

test('legacy capability absence uses only full JSON; changed connection blocks delivery with no POST', async () => {
  const legacy = currentCore({ capabilities: undefined });
  const oldCore = currentCore({ capabilities: [] });
  const binding = await oldCore.core.inspect();
  assert.deepEqual(binding, { provider: 'mock', instance, streaming: false, pacing: false });
  assert.equal(await oldCore.core.session(binding).reply(message, { signal: new AbortController().signal }), '旧型と話せる。');
  assert.equal(oldCore.calls.filter(call => call.options.method === 'POST').length, 1);
  for (const change of [current => current.setInstance('a'.repeat(32)), current => current.setProvider('openai')]) {
    const bound = legacy.core.session(await legacy.core.inspect());
    change(legacy);
    await assert.rejects(bound.reply(message, { signal: new AbortController().signal }), { code: 'core-reconnect', delivery: 'not-sent' });
    assert.ok(legacy.calls.every(call => call.options.method !== 'POST'));
  }
});

test('cancel closes a stalled NDJSON pipe and retires only the exact scoped session', async () => {
  const bytes = new TextEncoder().encode('{"type":"text_delta","delta":"途中"}\n');
  let stopped = 0;
  const current = currentCore({ makeStream() {
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(bytes); },
      cancel() { stopped++; },
    }), { headers: ndjsonType });
  } });
  const controller = new AbortController();
  await assert.rejects(current.core.session(await current.core.inspect()).reply(message, {
    signal: controller.signal, onPreview() { controller.abort(); },
  }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, 1);
  const post = current.calls.find(call => call.options.method === 'POST');
  const id = JSON.parse(post.options.body).session_id;
  assert.deepEqual(current.calls.filter(call => call.options.method === 'DELETE').map(call => call.path),
    [`/api/dialogue/sessions/${id}/active`, `/api/dialogue/sessions/${id}`]);
});

test('malformed, truncated and mis-scoped streams never fall back or return a reply', async () => {
  const corrupt = [
    new Uint8Array([0xff, 0xfe]),
    '{"type":"text_delta","delta":"途中"}\n',
    JSON.stringify({ type: 'text_delta', delta: '字'.repeat(4001) }) + '\n',
    JSON.stringify({ type: 'complete', response: { provider: 'mock', session_id: 'web-session', reply: '無効' } }) + '\n',
  ];
  for (const body of corrupt) {
    const current = currentCore({ makeStream: () => new Response(body, { headers: ndjsonType }) });
    await assert.rejects(current.core.session(await current.core.inspect()).reply(message, { signal: new AbortController().signal }));
    assert.equal(current.calls.filter(call => call.options.method === 'POST').length, 1);
  }
});
