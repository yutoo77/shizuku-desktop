export const VOICEVOX_SPEECH = Object.freeze({
  endpoint: 'http://127.0.0.1:50021',
  speaker: 14,
  maxTextCharacters: 1000,
  maxQueryBytes: 256 * 1024,
  maxAudioBytes: 8 * 1024 * 1024,
  maxDurationSeconds: 90,
  maxMoras: 1000,
  timeoutMs: 30000,
  speedScale: 0.96,
  pitchScale: -0.01,
  intonationScale: 0.94,
  outputSamplingRate: 24000,
  outputStereo: false,
});

const MESSAGES = Object.freeze({
  'invalid-text': '読み上げる文章は1〜1000文字にしてください。',
  unavailable: 'VOICEVOXに接続できませんでした。起動しているか確認してください。',
  timeout: '音声の準備に時間がかかったため、中止しました。',
  'invalid-response': 'VOICEVOXの音声を読み込めませんでした。',
});

export class VoicevoxSpeechError extends Error {
  constructor(code) {
    const safeCode = Object.hasOwn(MESSAGES, code) ? code : 'unavailable';
    super(MESSAGES[safeCode]);
    this.name = 'VoicevoxSpeechError';
    this.code = safeCode;
    Object.freeze(this);
  }
}

const VOWELS = new Set(['a', 'i', 'u', 'e', 'o', 'A', 'I', 'U', 'E', 'O', 'N', 'cl', 'pau']);
const CONSONANTS = new Set('b by ch d dy f g gw gy h hy j k kw ky m my n ny p py r ry s sh t ts ty v w y z'.split(' '));
/** @type {Readonly<Record<string, 'aa' | 'ih' | 'ou' | 'ee' | 'oh'>>} */
const VISEMES = Object.freeze({ a: 'aa', i: 'ih', u: 'ou', e: 'ee', o: 'oh' });
const invalid = () => new VoicevoxSpeechError('invalid-response');
const abortError = () => new DOMException('The operation was aborted.', 'AbortError');
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = (value, maximum) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= maximum;

function discardBody(body) {
  try { void body?.cancel().catch(() => {}); } catch { /* Already locked or closed. */ }
}

async function boundedBytes(response, maximum, signal, aborted) {
  const declared = response.headers.get('content-length');
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > maximum)) throw invalid();
  if (!response.body || typeof response.body.getReader !== 'function') throw invalid();
  const reader = response.body.getReader();
  // Grow a byte buffer rather than retaining an unbounded number of tiny chunks.
  let bytes = new Uint8Array(Math.min(maximum, 64 * 1024));
  let size = 0;
  let complete = false;
  try {
    for (;;) {
      if (signal.aborted) throw abortError();
      const part = await Promise.race([reader.read(), aborted]);
      if (signal.aborted) throw abortError();
      if (part.done) break;
      if (!(part.value instanceof Uint8Array) || size + part.value.byteLength > maximum) throw invalid();
      const needed = size + part.value.byteLength;
      if (needed > bytes.byteLength) {
        const grown = new Uint8Array(Math.min(maximum, Math.max(needed, bytes.byteLength * 2)));
        grown.set(bytes.subarray(0, size));
        bytes = grown;
      }
      bytes.set(part.value, size);
      size = needed;
    }
    complete = true;
    return bytes.slice(0, size);
  } finally {
    if (!complete) {
      try { void reader.cancel().catch(() => {}); } catch { /* Do not wait on an untrusted stream. */ }
    }
    try { reader.releaseLock(); } catch { /* A canceled read can still be settling. */ }
  }
}

function validatedQuery(value, speedPercent = 100) {
  if (!record(value) || !Array.isArray(value.accent_phrases) || value.accent_phrases.length > VOICEVOX_SPEECH.maxMoras ||
      !finite(value.prePhonemeLength, 5) || !finite(value.postPhonemeLength, 5)) throw invalid();
  let count = 0;
  const mora = (item, pause = false) => {
    if (!record(item) || ++count > VOICEVOX_SPEECH.maxMoras || typeof item.text !== 'string' || item.text.length > 32 ||
        !VOWELS.has(item.vowel) || (pause && item.vowel !== 'pau') || !finite(item.vowel_length, 5) || !finite(item.pitch, 20)) throw invalid();
    const consonant = item.consonant ?? null;
    const consonantLength = item.consonant_length ?? null;
    if (consonant === null ? consonantLength !== null : !CONSONANTS.has(consonant) || !finite(consonantLength, 5)) throw invalid();
    if (pause && consonant !== null) throw invalid();
    return { text: item.text, consonant, consonant_length: consonantLength, vowel: item.vowel, vowel_length: item.vowel_length, pitch: item.pitch };
  };
  const phrases = value.accent_phrases.map(phrase => {
    if (!record(phrase) || !Array.isArray(phrase.moras) || !phrase.moras.length || phrase.moras.length > VOICEVOX_SPEECH.maxMoras ||
        !Number.isInteger(phrase.accent) || phrase.accent < 1 || phrase.accent > phrase.moras.length ||
        (phrase.is_interrogative !== undefined && typeof phrase.is_interrogative !== 'boolean')) throw invalid();
    return {
      moras: phrase.moras.map(item => mora(item)), accent: phrase.accent,
      pause_mora: phrase.pause_mora == null ? null : mora(phrase.pause_mora, true),
      is_interrogative: phrase.is_interrogative ?? false,
    };
  });
  // Only validated phonemes and these fixed settings return to the local engine.
  // Pause controls are normalized; no upstream URL, metadata or extension is forwarded.
  const query = {
    accent_phrases: phrases,
    speedScale: Math.round(VOICEVOX_SPEECH.speedScale * speedPercent * 100) / 10000,
    pitchScale: VOICEVOX_SPEECH.pitchScale,
    intonationScale: VOICEVOX_SPEECH.intonationScale, volumeScale: 1,
    prePhonemeLength: value.prePhonemeLength, postPhonemeLength: value.postPhonemeLength,
    pauseLength: null, pauseLengthScale: 1,
    outputSamplingRate: VOICEVOX_SPEECH.outputSamplingRate, outputStereo: VOICEVOX_SPEECH.outputStereo,
  };
  const cues = [];
  let cursor = query.prePhonemeLength / query.speedScale;
  for (const phrase of phrases) {
    for (const item of [...phrase.moras, ...(phrase.pause_mora ? [phrase.pause_mora] : [])]) {
      cursor += (item.consonant_length ?? 0) / query.speedScale;
      const end = cursor + item.vowel_length / query.speedScale;
      const vowel = VISEMES[item.vowel.toLowerCase()];
      if (vowel && end > cursor) cues.push({ start: cursor, end, vowel });
      cursor = end;
    }
  }
  const duration = cursor + query.postPhonemeLength / query.speedScale;
  if (!Number.isFinite(duration) || duration <= 0 || duration > VOICEVOX_SPEECH.maxDurationSeconds) throw invalid();
  return { query, cues, duration };
}

function wavPCM(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fourcc = offset => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (bytes.byteLength < 44 || fourcc(0) !== 'RIFF' || fourcc(8) !== 'WAVE' || view.getUint32(4, true) + 8 !== bytes.byteLength) throw invalid();
  let offset = 12;
  let format = false;
  let dataBytes = 0;
  let dataStart = 0;
  let chunks = 0;
  while (offset < bytes.byteLength) {
    if (++chunks > 256 || offset + 8 > bytes.byteLength) throw invalid();
    const kind = fourcc(offset);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + size;
    const paddedEnd = end + size % 2;
    if (paddedEnd > bytes.byteLength) throw invalid();
    if (kind === 'fmt ') {
      if (format || (size !== 16 && size !== 18) || (size === 18 && view.getUint16(start + 16, true) !== 0) ||
          view.getUint16(start, true) !== 1 || view.getUint16(start + 2, true) !== 1 ||
          view.getUint32(start + 4, true) !== 24000 || view.getUint32(start + 8, true) !== 48000 ||
          view.getUint16(start + 12, true) !== 2 || view.getUint16(start + 14, true) !== 16) throw invalid();
      format = true;
    } else if (kind === 'data') {
      if (!format || dataBytes !== 0 || size === 0 || size % 2 !== 0) throw invalid();
      dataBytes = size;
      dataStart = start;
    }
    offset = paddedEnd;
  }
  const duration = dataBytes / 48000;
  if (!format || duration <= 0 || duration > VOICEVOX_SPEECH.maxDurationSeconds) throw invalid();
  return { duration, pcm: bytes.subarray(dataStart, dataStart + dataBytes) };
}

// Only explicit closed sentences, never inferred token spans. Leave code and
// longer replies on the original one-synthesis path rather than breaking text.
function speechSegments(text, gapMs, pipeline) {
  if ((!pipeline && gapMs === 0) || text.includes('```') || (pipeline && /`|https?:\/\//iu.test(text))) return [text];
  const parts = [...new Intl.Segmenter('ja', { granularity: 'sentence' }).segment(text)]
    .map(part => part.segment.trim()).filter(Boolean);
  if (parts.length < 2 || parts.length > 4 || !(pipeline ? parts : parts.slice(0, -1))
    .every(part => /[。！？!?][」』）】"”]*$/u.test(part))) return [text];
  // Japanese sentence segmentation can break after punctuation inside a quote
  // or parenthesis, even before the rest of the main clause. Keep these intact.
  if (pipeline && (!parts.every(balancedSpeechPunctuation) || parts.slice(0, -1).some(part => /[」』）】"”]$/u.test(part)))) return [text];
  return parts;
}

const speechPunctuation = new Map([['「', '」'], ['『', '』'], ['（', '）'], ['(', ')'], ['【', '】'], ['［', '］'], ['[', ']'], ['“', '”'], ['《', '》'], ['〈', '〉']]);
const closingSpeechPunctuation = new Set(speechPunctuation.values());
function balancedSpeechPunctuation(text) {
  const stack = [];
  for (const char of text) {
    if (char === '"') { if (stack.at(-1) === char) stack.pop(); else stack.push(char); }
    else if (speechPunctuation.has(char)) stack.push(speechPunctuation.get(char));
    else if (closingSpeechPunctuation.has(char) && stack.pop() !== char) return false;
  }
  return stack.length === 0;
}

function joinSpeech(segments, gapMs) {
  if (segments.length === 1) return { audio: segments[0].audio, duration: segments[0].duration, cues: segments[0].cues };
  const bytesPerSecond = VOICEVOX_SPEECH.outputSamplingRate * 2;
  const gap = gapMs * bytesPerSecond / 1000;
  const payloadSize = segments.reduce((total, segment) => total + segment.pcm.byteLength, 0) + gap * (segments.length - 1);
  const duration = payloadSize / bytesPerSecond;
  if (duration > VOICEVOX_SPEECH.maxDurationSeconds || payloadSize + 44 > VOICEVOX_SPEECH.maxAudioBytes) throw invalid();
  const output = new Uint8Array(44 + payloadSize);
  const header = new DataView(output.buffer);
  const writeTag = (offset, tag) => output.set([...tag].map(letter => letter.charCodeAt(0)), offset);
  writeTag(0, 'RIFF'); header.setUint32(4, output.byteLength - 8, true); writeTag(8, 'WAVE');
  writeTag(12, 'fmt '); header.setUint32(16, 16, true); header.setUint16(20, 1, true); header.setUint16(22, 1, true);
  header.setUint32(24, VOICEVOX_SPEECH.outputSamplingRate, true); header.setUint32(28, bytesPerSecond, true);
  header.setUint16(32, 2, true); header.setUint16(34, 16, true);
  writeTag(36, 'data'); header.setUint32(40, payloadSize, true);
  let offset = 44;
  const cues = segments.flatMap(segment => {
    const start = (offset - 44) / bytesPerSecond;
    output.set(segment.pcm, offset);
    offset += segment.pcm.byteLength + gap;
    return segment.cues.map(cue => ({ start: start + cue.start, end: start + cue.end, vowel: cue.vowel }));
  });
  return { audio: output.buffer, duration, cues };
}

/** @typedef {{signal?: AbortSignal, guidance?: import('./adaptive-core.mjs').SpeechGuidance | null, onTiming?:(phase:string, segment:number)=>void}} SpeechContext */

/** Main-process only; constructing this adapter performs no discovery or startup. */
export function createVoicevoxSpeech({ fetchImpl = globalThis.fetch, timeoutMs = VOICEVOX_SPEECH.timeoutMs } = {}) {
  const deadline = Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= VOICEVOX_SPEECH.timeoutMs ? timeoutMs : VOICEVOX_SPEECH.timeoutMs;
  /** @param {string} text @param {SpeechContext} context @param {boolean} pipeline */
  async function* render(text, { signal, guidance, onTiming }, pipeline) {
    if (typeof text !== 'string' || !text.trim() || text.length > VOICEVOX_SPEECH.maxTextCharacters) throw new VoicevoxSpeechError('invalid-text');
    if (signal?.aborted) throw abortError();
    const controller = new AbortController();
    let timedOut = false;
    let rejectAbort;
    const aborted = new Promise((resolve, reject) => { rejectAbort = reject; });
    // A paused iterator has no pending reader when the caller cancels.
    void aborted.catch(() => {});
    const onInternalAbort = () => rejectAbort(abortError());
    controller.signal.addEventListener('abort', onInternalAbort, { once: true });
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    let timeout;
    let remaining = deadline;
    const mark = (phase, index) => { try { onTiming?.(phase, index); } catch { /* Diagnostics must not alter speech. */ } };
    async function request(url, body, maximum) {
      let response;
      try {
        if (controller.signal.aborted) throw abortError();
        const pending = Promise.resolve().then(() => {
          if (controller.signal.aborted) throw abortError();
          return fetchImpl(url, {
            method: 'POST', redirect: 'error', signal: controller.signal,
            ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body }),
          });
        }).then(value => {
          if (controller.signal.aborted) { discardBody(value?.body); throw abortError(); }
          return value;
        });
        response = await Promise.race([pending, aborted]);
        if (!response.ok || response.redirected) throw new VoicevoxSpeechError(response.status >= 500 ? 'unavailable' : 'invalid-response');
        return await boundedBytes(response, maximum, controller.signal, aborted);
      } finally { discardBody(response?.body); }
    }
    const gapMs = guidance?.gapMs === 180 || guidance?.gapMs === 360 ? guidance.gapMs : 0;
    const speed = guidance?.speedPercent === 92 || guidance?.speedPercent === 108 ? guidance.speedPercent : 100;
    async function oneSegment(line, index, remainingMoras) {
      const queryURL = new URL('/audio_query', VOICEVOX_SPEECH.endpoint);
      queryURL.searchParams.set('speaker', String(VOICEVOX_SPEECH.speaker));
      queryURL.searchParams.set('text', line);
      mark('audio_query_start', index);
      const bytes = await request(queryURL.href, undefined, VOICEVOX_SPEECH.maxQueryBytes);
      let value;
      try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
      catch { throw invalid(); }
      const timing = validatedQuery(value, speed);
      const moras = timing.query.accent_phrases.reduce((sum, phrase) => sum + phrase.moras.length + Number(!!phrase.pause_mora), 0);
      if (moras > remainingMoras) throw invalid();
      mark('audio_query_validated', index);
      // Disable the engine's extra question-ending mora, absent from audio_query.
      const synthesisURL = `${VOICEVOX_SPEECH.endpoint}/synthesis?speaker=${VOICEVOX_SPEECH.speaker}&enable_interrogative_upspeak=false`;
      mark('synthesis_start', index);
      const audio = await request(synthesisURL, JSON.stringify(timing.query), VOICEVOX_SPEECH.maxAudioBytes);
      mark('wav_received', index);
      const { duration, pcm } = wavPCM(audio);
      if (controller.signal.aborted) throw abortError();
      const scale = duration / timing.duration;
      mark('wav_validated', index);
      return {
        audio: audio.buffer, pcm,
        cues: timing.cues.map(cue => ({ start: cue.start * scale, end: Math.min(duration, cue.end * scale), vowel: cue.vowel })),
        duration, moras,
      };
    }
    try {
      const parts = speechSegments(text.trim(), gapMs, pipeline);
      mark('segments_planned', parts.length);
      let bytes = 0, duration = 0, moras = 0;
      for (let index = 0; index < parts.length; index += 1) {
        if (controller.signal.aborted) throw abortError();
        if (remaining <= 0) throw new VoicevoxSpeechError('timeout');
        const start = performance.now();
        timeout = setTimeout(() => { timedOut = true; controller.abort(); }, remaining);
        const segment = await oneSegment(parts[index], index, VOICEVOX_SPEECH.maxMoras - moras);
        clearTimeout(timeout);
        // Count active synthesis only; the consumer may pause pulling while speech plays.
        remaining -= performance.now() - start;
        if (remaining <= 0) throw new VoicevoxSpeechError('timeout');
        bytes += segment.audio.byteLength;
        duration += segment.duration + (index > 0 ? gapMs / 1000 : 0);
        moras += segment.moras;
        if (bytes > VOICEVOX_SPEECH.maxAudioBytes || duration > VOICEVOX_SPEECH.maxDurationSeconds) throw invalid();
        yield { ...segment, hasNext: index + 1 < parts.length, gapMs: index === 0 ? 0 : gapMs };
      }
    } catch (error) {
      if (signal?.aborted) throw abortError();
      if (timedOut) throw new VoicevoxSpeechError('timeout');
      if (error instanceof VoicevoxSpeechError) throw error;
      throw new VoicevoxSpeechError('unavailable');
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
      controller.signal.removeEventListener('abort', onInternalAbort);
      controller.abort();
    }
  }
  return Object.freeze({
    /** @param {string} text @param {SpeechContext} [context] */
    async synthesize(text, context = {}) {
      const parts = [];
      for await (const segment of render(text, context, false)) parts.push(segment);
      const gapMs = context.guidance?.gapMs === 180 || context.guidance?.gapMs === 360 ? context.guidance.gapMs : 0;
      return joinSpeech(parts, gapMs);
    },
    /** @param {string} text @param {SpeechContext} [context] */
    async *stream(text, context = {}) {
      for await (const { audio, cues, duration, hasNext, gapMs } of render(text, context, true)) {
        yield { audio, cues, duration, hasNext, gapMs };
      }
    },
  });
}
