import { randomUUID } from 'node:crypto';
import { DialogueReplyError } from './dialogue-error.mjs';
import { projectCoreReaction } from './core-performance.mjs';
import { initiativeDecision, initiativeLine } from './desktop-initiative.mjs';

/** @typedef {{id: string, revision: number, content: string, enabled?: boolean}} SharedMemory */
/** @typedef {'mock' | 'ollama' | 'openai'} CoreProvider */
/** @typedef {{provider: CoreProvider, instance: string | null, streaming: boolean, pacing: boolean, proactive?:true, proactiveModel?:true}} CoreBinding */
/** @typedef {import('./desktop-initiative.mjs').InitiativeOptions} InitiativeOptions */
/** @typedef {{gapMs: 0|180|360, speedPercent: 92|100|108}} SpeechGuidance */
/** @typedef {{leaseId: string, ttlMs: number}} SpeechLeaseGrant */

const INSTANCE = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/u;
const MAX_REPLY = 4000;
const MAX_LINE = 65_536;
const MAX_STREAM = 256 * 1024;
const MAX_EVENTS = 4096;
const SPEECH_LEASE = '/api/core/speech/lease';
const SPEECH_ACTIVITY = '/api/core/speech/activity';
const LEASE_ID = /^[a-f0-9]{32}$/u;
const DESKTOP_PROACTIVE = 'desktop_proactive_v1';

/** @param {CoreProvider | null} provider */
export function coreReplyTimeoutMs(provider) {
  // Do not give a cold local model the remote provider's tighter deadline.
  return provider === 'ollama' ? 65_000 : 25_000;
}

/** @param {string} value */
function localOrigin(value) {
  if (!/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/u.test(value)) return;
  try {
    const url = new URL(value);
    if (url.port !== '0') return url.origin;
  } catch { /* Invalid port */ }
}

/** @param {Response} result @param {number} maxBytes */
async function readJson(result, maxBytes) {
  if (!result.ok) { await result.body?.cancel(); throw new CoreError(result.status); }
  const reader = result.body?.getReader();
  if (!reader) throw new CoreError(502);
  const decoder = new TextDecoder();
  let text = '', size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) throw new CoreError(502);
      text += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally { await reader.cancel().catch(() => {}); }
}

/** @param {unknown} raw @returns {SpeechGuidance | null} */
export function speechGuidance(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const { gap_ms: gap, speed_percent: speed } = /** @type {{gap_ms?: number, speed_percent?: number}} */ (raw);
  if ((gap !== 0 && gap !== 180 && gap !== 360) || (speed !== 92 && speed !== 100 && speed !== 108)) return null;
  return { gapMs: gap, speedPercent: speed };
}

/** @param {Response} result @param {AbortSignal} signal @param {(text: string) => void} preview */
async function readDialogueStream(result, signal, preview) {
  if (!result.ok) { void result.body?.cancel().catch(() => {}); throw new CoreError(result.status); }
  if (!/^application\/x-ndjson(?:\s*;|$)/iu.test(result.headers.get('content-type') ?? '')) {
    void result.body?.cancel().catch(() => {}); throw new CoreError(502);
  }
  const reader = result.body?.getReader();
  if (!reader) throw new CoreError(502);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const abortRead = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', abortRead, { once: true });
  let size = 0, events = 0, buffer = '', draft = '';
  try {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) throw new CoreError(502);
      size += chunk.value.byteLength;
      if (size > MAX_STREAM) throw new CoreError(502);
      buffer += decoder.decode(chunk.value, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        if (end > MAX_LINE || ++events > MAX_EVENTS) throw new CoreError(502);
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (!line) continue;
        const frame = JSON.parse(line);
        if (!frame || typeof frame.type !== 'string') throw new CoreError(502);
        if (frame.type === 'error') throw new DialogueReplyError('incomplete', 'uncertain');
        if (frame.type === 'complete') return frame.response;
        if (frame.type === 'text_delta') {
          if (typeof frame.delta !== 'string' || draft.length + frame.delta.length > MAX_REPLY) throw new CoreError(502);
          draft += frame.delta;
          preview(draft);
        }
      }
      if (buffer.length > MAX_LINE) throw new CoreError(502);
    }
  } finally {
    signal.removeEventListener('abort', abortRead);
    try { void reader.cancel().catch(() => {}); } catch { /* Request is already closed. */ }
    try { reader.releaseLock(); } catch { /* A cancelled stream can still be settling. */ }
  }
}

/**
 * Core calls are made from main, never from a renderer or a general IPC proxy.
 * @param {{baseUrl?: string, webUrl?: string, token?: string, testProvider?: 'mock' | 'ollama', fetcher?: typeof fetch}} [options]
 */
export function createAdaptiveCore({ baseUrl = '', webUrl = '', token = '', testProvider, fetcher = fetch } = {}) {
  const origin = localOrigin(baseUrl);
  if (!origin || !/^[A-Za-z0-9_-]{32,128}$/u.test(token)) return;
  const webOrigin = localOrigin(webUrl);
  if (testProvider !== undefined && testProvider !== 'mock' && testProvider !== 'ollama') return;
  /** @param {string} path @param {{method?: string, body?: object, signal?: AbortSignal, provider?: CoreProvider, instance?: string | null, preview?: (text:string)=>void, proactive?:boolean, empty?:boolean, lease?:string}} options */
  async function call(path, { method = 'GET', body, signal, provider, instance, preview, proactive = false, empty = false, lease } = {}) {
    const time = AbortSignal.timeout(method === 'POST' && path.startsWith('/api/dialogue') ? coreReplyTimeoutMs(provider ?? null) : 5_000);
    const operation = signal ? AbortSignal.any([signal, time]) : time;
    const result = await fetcher(`${origin}${path}`, {
      method, redirect: 'error', credentials: 'omit', signal: operation,
      headers: { authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }),
        ...(provider && { 'x-adaptive-expected-provider': provider }),
        ...(proactive && { 'x-adaptive-desktop-proactive': DESKTOP_PROACTIVE }),
        ...(lease && { 'x-adaptive-speech-lease': lease }),
        ...(instance && { 'x-adaptive-expected-instance': instance }) },
      ...(body && { body: JSON.stringify(body) }),
    });
    if (preview) return readDialogueStream(result, operation, preview);
    if (method !== 'DELETE' && !empty) return readJson(result, path === '/api/core/status' || proactive ? 4096 : 2_000_000);
    await result.body?.cancel();
    if (!result.ok || (empty && result.status !== 204)) throw new CoreError(result.status);
  }
  /** @param {unknown} provider @returns {provider is CoreProvider} */
  function allowsProvider(provider) {
    if (testProvider !== undefined) return provider === testProvider;
    return provider === 'mock' || provider === 'ollama' || provider === 'openai';
  }
  /** @param {AbortSignal} [signal] @returns {Promise<CoreBinding>} */
  async function inspect(signal) {
    const core = await call('/api/core/status', { signal });
    if (core?.protocol !== 1 || core?.client !== 'desktop') throw new CoreError(401);
    const health = await call('/api/health', { signal });
    if (health?.status !== 'ready' || !allowsProvider(health?.provider)) {
      throw new CoreError(503);
    }
    const instance = typeof core.instance === 'string' && INSTANCE.test(core.instance) ? core.instance : null;
    const capabilities = Array.isArray(core.capabilities) ? core.capabilities : [];
    return {
      provider: /** @type {CoreProvider} */ (health.provider), instance,
      streaming: instance !== null && capabilities.includes('desktop_dialogue_stream_v1'),
      pacing: instance !== null && capabilities.includes('desktop_turn_pacing_v1'),
      ...(instance !== null && capabilities.includes(DESKTOP_PROACTIVE) && capabilities.includes('shared_speech_lease_v1') && {
        proactive: /** @type {const} */ (true),
        ...(health.provider === 'openai' && health.proactive_model_configured === true && { proactiveModel: /** @type {const} */ (true) }),
      }),
    };
  }
  async function status() { return (await inspect()).provider; }

  /** Discover only the lane, without choosing a provider or making a model request.
   * @param {string|null} [expectedInstance] @param {AbortSignal} [signal] */
  async function inspectSpeech(expectedInstance = null, signal) {
    const core = await call('/api/core/status', { signal: AbortSignal.any([AbortSignal.timeout(1800), ...(signal ? [signal] : [])]) });
    if (core?.protocol !== 1 || core?.client !== 'desktop' || typeof core.instance !== 'string' ||
        !INSTANCE.test(core.instance) || !Array.isArray(core.capabilities) ||
        !core.capabilities.includes('shared_speech_lease_v1') ||
        (expectedInstance !== null && core.instance !== expectedInstance)) throw new CoreError(409);
    return /** @type {string} */ (core.instance);
  }

  /** @param {string} instance @param {'acquire'|'renew'|'release'|'activity'} op
   * @param {string} [value] @param {AbortSignal} [signal] */
  async function speechRequest(instance, op, value, signal) {
    if (!INSTANCE.test(instance) ||
        (op === 'acquire' && value !== 'manual' && value !== 'initiative') ||
        ((op === 'renew' || op === 'release') && (typeof value !== 'string' || !LEASE_ID.test(value)))) throw new CoreError(400);
    const deadline = AbortSignal.timeout(1400);
    const operation = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const body = op === 'acquire' ? { kind: value } : op === 'renew' ? { lease_id: value } : null;
    const response = await fetcher(`${origin}${op === 'activity' ? SPEECH_ACTIVITY : SPEECH_LEASE}`, {
      method: op === 'renew' ? 'PATCH' : op === 'release' ? 'DELETE' : 'POST', redirect: 'error', credentials: 'omit', signal: operation,
      headers: { authorization: `Bearer ${token}`, 'x-adaptive-expected-instance': instance,
        ...(body && { 'content-type': 'application/json' }), ...(op === 'release' && { 'x-adaptive-speech-lease': String(value) }) },
      ...(body && { body: JSON.stringify(body) }),
    });
    if (op === 'release' || op === 'activity') {
      await response.body?.cancel();
      if (response.status !== 204) throw new CoreError(response.status);
      return null;
    }
    const grant = await readJson(response, 512);
    if (response.status !== 200 || typeof grant?.lease_id !== 'string' || !LEASE_ID.test(grant.lease_id) ||
        (op === 'renew' && grant.lease_id !== value) || !Number.isSafeInteger(grant.ttl_ms) ||
        grant.ttl_ms < 1000 || grant.ttl_ms > 6000) throw new CoreError(502);
    return { leaseId: /** @type {string} */ (grant.lease_id), ttlMs: /** @type {number} */ (grant.ttl_ms) };
  }

  /** @param {string} instance */
  function speechLane(instance) {
    return Object.freeze({
      /** @param {'manual'|'initiative'} kind */
      acquire: async kind => /** @type {SpeechLeaseGrant} */ (await speechRequest(instance, 'acquire', kind)),
      /** @param {string} id @param {AbortSignal} signal */
      renew: async (id, signal) => /** @type {SpeechLeaseGrant} */ (await speechRequest(instance, 'renew', id, signal)),
      /** @param {string} id */
      release: id => speechRequest(instance, 'release', id),
      /** @param {AbortSignal} [signal] */
      activity: signal => speechRequest(instance, 'activity', undefined, signal),
    });
  }
  /** @param {CoreProvider|CoreBinding} selected @param {{initiative?:()=>InitiativeOptions|null}} [controls] */
  function session(selected, controls = {}) {
    const binding = typeof selected === 'string' ? null : selected;
    const provider = typeof selected === 'string' ? selected : selected.provider;
    if (!allowsProvider(provider)) throw new CoreError(503);
    const nextId = () => `desk-${randomUUID().replaceAll('-', '')}`;
    let id = nextId(), used = false;
    /** @param {string} retired */
    async function retire(retired) {
      const path = `/api/dialogue/sessions/${retired}`;
      await call(`${path}/active`, { method: 'DELETE', instance: binding?.instance }).catch(() => {});
      await call(path, { method: 'DELETE', instance: binding?.instance }).catch(() => {});
    }
    function reset() {
      const retired = id;
      id = nextId();
      if (used) void retire(retired);
      used = false;
    }
    /** @param {'offer'|'presentation'|'claim'|'delivery'|'cancel'} op @param {string} offer
     * @param {InitiativeOptions|null} options @param {AbortSignal} [signal] @param {string} [lease] */
    async function executeInitiative(op, offer, options, signal, lease) {
      if (!binding?.proactive || !binding.instance || !LEASE_ID.test(offer) || (op !== 'cancel' && !options) ||
          (op === 'delivery' && (typeof lease !== 'string' || !LEASE_ID.test(lease)))) throw new CoreError(409);
      const current = id;
      const empty = op === 'delivery' || op === 'cancel';
      const result = await call(`/api/proactive/${op}`, {
        method: 'POST', provider, instance: binding.instance, proactive: true, empty, signal, lease,
        body: { session_id: current, offer, ...(options && { options }) },
      });
      if (current !== id || signal?.aborted) throw new CoreError(409);
      return result;
    }
    return {
      reset,
      /** @param {string} offer @param {InitiativeOptions} options @param {AbortSignal} signal */
      async pollInitiative(offer, options, signal) {
        return initiativeDecision(await executeInitiative('offer', offer, options, signal));
      },
      /** @param {string} offer @param {InitiativeOptions} options @param {AbortSignal} signal */
      async presentInitiative(offer, options, signal) {
        const chosen = await executeInitiative('presentation', offer, options, signal);
        if (chosen?.presentation === 'prepared') return null;
        const label = initiativeLine(chosen?.label);
        return initiativeLine(chosen?.preview) ?? (label ? `「${label}」の続き、一緒に考えてみる？` : null);
      },
      /** @param {string} offer @param {InitiativeOptions} options @param {AbortSignal} signal */
      async claimInitiative(offer, options, signal) {
        const result = await executeInitiative('claim', offer, options, signal);
        const line = initiativeLine(result?.text);
        return line && result.delivery_token === offer ? { text: line, delivery: offer } : null;
      },
      /** @param {string} offer @param {InitiativeOptions} options @param {AbortSignal} signal @param {string} lease */
      async deliverInitiative(offer, options, signal, lease) { await executeInitiative('delivery', offer, options, signal, lease); },
      /** @param {string} offer */
      async cancelInitiative(offer) { await executeInitiative('cancel', offer, null); },
      /** @param {string} message @param {{signal: AbortSignal,onPreview?: (text:string)=>void}} context */
      async reply(message, { signal, onPreview = () => {} }) {
        const current = id;
        await Promise.resolve();
        signal.throwIfAborted();
        const cancelled = () => { if (id === current) reset(); else void retire(current); };
        let sent = false;
        try {
          if (binding) {
            let currentBinding;
            try { currentBinding = await inspect(signal); }
            catch { throw new DialogueReplyError('core-unavailable', 'not-sent'); }
            if (currentBinding.provider !== provider || currentBinding.instance !== binding.instance
              || currentBinding.streaming !== binding.streaming || currentBinding.pacing !== binding.pacing ||
              currentBinding.proactive !== binding.proactive || currentBinding.proactiveModel !== binding.proactiveModel) {
              throw new DialogueReplyError('core-reconnect', 'not-sent');
            }
          }
          signal.throwIfAborted();
          signal.addEventListener('abort', cancelled, { once: true });
          sent = true;
          used = true;
          const proactive = binding?.streaming && binding.proactive ? controls.initiative?.() : null;
          const response = await call(binding?.streaming ? '/api/dialogue/stream' : '/api/dialogue', {
            method: 'POST', signal, provider, instance: binding?.instance, ...(binding?.streaming && { preview: onPreview }),
            proactive: Boolean(proactive),
            body: {
              message, session_id: current, adaptive_context: true,
              ...(binding?.streaming && { response_style: 'concise' }),
              ...(binding?.pacing && { speech_cadence: true, speech_rate_adaptation: true }),
              ...(proactive && { proactive }),
          } });
          if (response?.provider !== provider || typeof response.reply !== 'string' ||
              !response.reply.trim() || response.reply.length > MAX_REPLY ||
              (binding?.streaming && response.session_id !== current)) throw new CoreError(502);
          const reaction = projectCoreReaction(response.performance, response.stage_direction);
          const speech = binding?.pacing ? speechGuidance(response.speech_guidance) : null;
          const initiative = proactive ? initiativeDecision(response.proactive) : null;
          return reaction || speech || initiative ? { text: response.reply, ...(reaction && { reaction }),
            ...(speech && { speech }), ...(initiative && { initiative }) } : response.reply;
        } catch (failure) {
          if (sent && id === current) reset();
          if (failure instanceof DialogueReplyError) throw failure;
          if (binding && failure instanceof CoreError && failure.status === 409) {
            throw new DialogueReplyError('core-reconnect', 'uncertain');
          }
          throw new DialogueReplyError('core-unavailable', sent ? 'uncertain' : 'not-sent');
        } finally { signal.removeEventListener('abort', cancelled); }
      },
    };
  }
  return {
    inspect, status, session, inspectSpeech, speechLane, managementConfigured: webOrigin !== undefined && webOrigin !== origin,
    async managementTarget() {
      if (!webOrigin || webOrigin === origin) throw new CoreError(503);
      const [desktop, web] = await Promise.all([
        call('/api/core/status'),
        fetcher(`${webOrigin}/api/core/status`, {
          method: 'GET', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(5000),
        }).then(result => readJson(result, 4096)),
      ]);
      if (desktop?.protocol !== 1 || desktop?.client !== 'desktop' || web?.protocol !== 1 || web?.client !== 'web'
          || typeof desktop.instance !== 'string'
          || !/^[a-f0-9]{32}$|^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(desktop.instance)
          || desktop.instance !== web.instance) throw new CoreError(503);
      return `${webOrigin}/#shared-memory`;
    },
    /** @param {string | null} [instance] */
    async list(instance) {
      const data = await call('/api/memories', { instance });
      if (!Array.isArray(data?.items)) throw new CoreError(502);
      return data.items.filter(isMemory).slice(0, 100).map(({ id, revision, content, enabled }) => ({
        id, revision, content, ...(typeof enabled === 'boolean' && { enabled }),
      }));
    },
    /** @param {unknown} input @param {string | null} memoryId @param {number | null} revision @param {string | null} [instance] */
    async save(input, memoryId, revision, instance) {
      if (typeof input !== 'string' || !input.trim() || input.length > 500) throw new CoreError(422);
      const body = { content: input.trim() };
      if (memoryId === null && revision === null) {
        await call('/api/memories', { method: 'POST', body: { ...body, kind: 'episodic' }, instance });
      } else {
        await call(memoryPath(memoryId, revision), { method: 'PATCH', body: { ...body, expected_revision: revision }, instance });
      }
    },
    /** @param {unknown} id @param {unknown} revision @param {unknown} content @param {unknown} enabled @param {string | null} [instance] */
    async setMemoryEnabled(id, revision, content, enabled, instance) {
      if (typeof enabled !== 'boolean' || typeof content !== 'string' || !content.trim() || content.length > 500) {
        throw new CoreError(422);
      }
      // The PATCH contract requires content. Send the unedited text from the expected revision.
      await call(memoryPath(id, revision), { method: 'PATCH', body: { content, enabled, expected_revision: revision }, instance });
    },
  };
}

export class CoreError extends Error {
  constructor(status) { super('Adaptive Core request failed'); this.status = status; }
}

/** @param {unknown} id @param {unknown} revision */
function memoryPath(id, revision) {
  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/u.test(id) || typeof revision !== 'number'
      || !Number.isSafeInteger(revision) || revision < 1) throw new CoreError(422);
  return `/api/memories/${id}`;
}

/** @param {unknown} value @returns {value is SharedMemory} */
function isMemory(value) {
  return !!value && typeof value === 'object' && 'id' in value && typeof value.id === 'string'
    && /^[a-f0-9]{32}$/u.test(value.id) && 'revision' in value && typeof value.revision === 'number'
    && Number.isSafeInteger(value.revision) && value.revision >= 1
    && 'content' in value && typeof value.content === 'string' && value.content.length <= 500;
}
