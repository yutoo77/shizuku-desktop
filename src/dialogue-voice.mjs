// Main-process voice lifetime. Only completed session replies reach the local
// engine; renderer IPC cannot choose text, a speaker or a network destination.
/** @typedef {Omit<import('./voice-playback.mjs').VoicePacket,'id'>} AudioPacket */
/** @typedef {AudioPacket & {hasNext:boolean,gapMs:number}} SpeechSegment */
/** @typedef {{signal:AbortSignal,guidance?:import('./adaptive-core.mjs').SpeechGuidance|null,onTiming?:(phase:string,segment:number)=>void}} SynthesisContext */
/** @typedef {ReturnType<typeof import('./core-voice-lane.mjs').createCoreSpeechTurn>} CoreSpeechTurn */
/** @typedef {'started'|'finished'|'stopped'|'failed'} PlaybackEvent */
const PREPARE_ERROR = '声の準備が間に合いませんでした。文字で読んでね。';
const PLAY_ERROR = '音声を再生できませんでした。次の送信で再度試せます。';
const COORDINATION_ERROR = '音声を見送りました。別の画面の発話やCoreの接続を確認してね。';

/** @param {{synthesize?:(text:string,context:SynthesisContext)=>Promise<AudioPacket>,stream?:(text:string,context:SynthesisContext)=>AsyncGenerator<SpeechSegment>,getLease?:(signal:AbortSignal,onLost:()=>void)=>Promise<CoreSpeechTurn>,metrics?:boolean,canPlay?:()=>boolean,onChange?:(state:unknown)=>void,onAudio?:(packet:import('./voice-playback.mjs').VoicePacket)=>void,onStop?:(id:number,confirm:boolean)=>void|Promise<boolean>,onFinish?:(kind:'manual'|'initiative')=>void,onMouth?:(vowel:string|null,weight:number)=>void,onPlayback?:(kind:'manual'|'initiative',event:PlaybackEvent)=>void}} options */
export function createDialogueVoice({ synthesize, stream, getLease, metrics = false, canPlay = () => true, onChange = () => {}, onAudio = () => {}, onStop = () => {}, onFinish = () => {}, onMouth = () => {}, onPlayback }) {
  let enabled = false, disposed = false, revision = 0, active = null;
  let status = 'idle', error = null, timing = [];
  const snapshot = () => ({ enabled, status, error, id: revision, ...(metrics && { timing: timing.slice() }) });
  const emit = () => { if (!disposed) onChange(snapshot()); };
  const owns = operation => !disposed && active === operation;
  function mark(operation, phase, segment = operation.index) {
    if (metrics && owns(operation) && timing.length < 48) timing.push({ phase, segment, ms: Math.round((performance.now() - operation.started) * 10) / 10 });
  }
  function retireIterator(operation) {
    operation.controller.abort();
    void operation.iterator?.return().catch(() => {});
  }
  /** @param {'manual'|'initiative'} kind @param {PlaybackEvent} event */
  function notifyPlayback(kind, event) {
    try { onPlayback?.(kind, event); } catch { /* The avatar does not own playback or its release. */ }
  }
  /** @param {Exclude<PlaybackEvent,'started'>} reason */
  function endOperation(reason) {
    const previous = active;
    active = null;
    if (previous) {
      clearTimeout(previous.loadTimer); clearTimeout(previous.playTimer); clearTimeout(previous.gapTimer);
      previous.queued = null;
      retireIterator(previous);
    }
    status = 'idle'; error = null;
    const dispatched = Boolean(previous?.lease && previous.dispatched);
    let silence;
    try { silence = onStop(++revision, dispatched); } catch { /* An unreachable renderer cannot confirm silence. */ }
    previous?.lease?.retire(dispatched ? Promise.resolve(silence).then(value => value === true) : Promise.resolve(true));
    onMouth(null, 0);
    if (previous) notifyPlayback(previous.kind, reason);
    emit();
  }
  function stop() { endOperation('stopped'); }
  function fail(operation, message) {
    if (!owns(operation)) return;
    mark(operation, 'failed');
    endOperation('failed'); error = message; status = 'error'; emit();
  }
  function setEnabled(value) {
    if (disposed || typeof value !== 'boolean') return false;
    if (enabled === value) return true;
    if (!value) stop();
    enabled = value; error = null; emit(); return true;
  }
  function synthesisFailed(operation, message) {
    if (!owns(operation) || operation.failed) return;
    operation.failed = message;
    retireIterator(operation);
    // A queued or playing fragment is committed text. Let it finish; preserve
    // the rest of the reply as text if a later synthesis fails.
    if (!operation.current) fail(operation, message);
  }
  async function dispatch(operation) {
    if (!owns(operation) || operation.current || !operation.queued || operation.dispatching) return;
    if (!canPlay()) { stop(); return; }
    operation.dispatching = true;
    if (getLease && !operation.lease) {
      try {
        const turn = await getLease(operation.controller.signal, () => fail(operation, COORDINATION_ERROR));
        if (!owns(operation)) { turn.retire(Promise.resolve(true)); return; }
        operation.lease = turn;
        if (!await turn.acquire(operation.kind)) { fail(operation, COORDINATION_ERROR); return; }
      } catch { fail(operation, COORDINATION_ERROR); return; }
    }
    if (!owns(operation)) return;
    if (!canPlay() || !operation.allowed()) { stop(); return; }
    if (operation.lease && !operation.lease.remaining()) { fail(operation, COORDINATION_ERROR); return; }
    operation.dispatching = false;
    const { hasNext, gapMs, ...packet } = operation.queued;
    operation.queued = null;
    const current = { id: ++revision, hasNext, duration: packet.duration, index: operation.index++ };
    operation.current = current;
    mark(operation, 'packet_sent', current.index);
    status = 'ready'; emit();
    operation.playTimer = setTimeout(() => fail(operation, PLAY_ERROR), 5000);
    operation.dispatched = true;
    try {
      onAudio({ ...packet, id: current.id, ...(hasNext && { retainContext: true }), ...(operation.lease && { coordinated: true }),
        ...(operation.kind === 'initiative' && { initiative: true }) });
    } catch { fail(operation, PLAY_ERROR); return; }
    if (owns(operation) && hasNext) void pull(operation);
  }
  function advance(operation) {
    if (!owns(operation) || operation.current || !operation.queued) return;
    // The next synthesis can run entirely during playback. Wait only for the
    // remaining approved pause, not another full pause after slow synthesis.
    const elapsed = operation.endedAt === null ? 0 : performance.now() - operation.endedAt;
    const wait = operation.queued.gapMs - elapsed;
    if (wait > 0) operation.gapTimer = setTimeout(() => { void dispatch(operation); }, Math.ceil(wait));
    else void dispatch(operation);
  }
  async function pull(operation) {
    operation.loadTimer = setTimeout(() => synthesisFailed(operation, PREPARE_ERROR), 35000);
    try {
      const next = await operation.iterator.next();
      if (!owns(operation) || operation.failed) return;
      clearTimeout(operation.loadTimer);
      if (next.done) throw new Error('Missing audio segment');
      operation.queued = next.value;
      advance(operation);
    } catch {
      clearTimeout(operation.loadTimer);
      synthesisFailed(operation, operation.synthesisError);
    }
  }
  /** @param {string} text @param {import('./adaptive-core.mjs').SpeechGuidance|null} [guidance] @param {'manual'|'initiative'} [kind]
   * @param {{allowed:()=>boolean,verify:(signal:AbortSignal,lease:string|null)=>Promise<boolean>}} [initiative] */
  async function speak(text, guidance = null, kind = 'manual', initiative) {
    if (disposed || !enabled || (kind === 'initiative' && (!initiative || !getLease || !synthesize || !initiative.allowed()))) return;
    if (active) stop();
    const operation = {
      controller: new AbortController(), iterator: null, current: null, queued: null, lease: null,
      dispatching: false, dispatched: false, kind,
      allowed: kind === 'initiative' ? initiative.allowed : () => true,
      verify: kind === 'initiative' ? initiative.verify : null,
      verification: null, verified: false,
      loadTimer: null, playTimer: null, gapTimer: null, started: performance.now(),
      endedAt: null, index: 0, lastMouth: -Infinity, failed: null,
      synthesisError: typeof text === 'string' && text.length > 1000
        ? '長い返答は読み上げません。1000文字以内の返答に対応しています。'
        : '声を出せませんでした。VOICEVOXの起動と冥鳴ひまりの音声を確認してね。',
    };
    active = operation; timing = []; status = 'synthesizing'; error = null;
    mark(operation, 'committed_reply'); emit();
    const context = {
      signal: operation.controller.signal, ...(guidance && { guidance }),
      ...(metrics && { onTiming: (phase, segment) => mark(operation, phase, segment) }),
    };
    async function* single() { yield { ...await synthesize(text, context), hasNext: false, gapMs: 0 }; }
    try {
      // A one-use offer authorizes exactly one bounded audio source. A manual
      // reply still uses the sentence pipeline and its approved cadence.
      operation.iterator = stream && kind === 'manual' ? stream(text, context) : single();
      await pull(operation);
    } catch { synthesisFailed(operation, operation.synthesisError); }
  }
  function permit(id) {
    if (!active || active.current?.id !== id || !canPlay() || !active.allowed() || (active.verify && !active.verified)) return 0;
    return active.lease?.remaining() ?? 0;
  }
  async function authorize(id) {
    const operation = active;
    if (!operation || operation.current?.id !== id || !canPlay() || !operation.allowed() || !operation.lease?.remaining()) return 0;
    if (!operation.verify || operation.verified) return permit(id);
    operation.verification ??= operation.verify(operation.controller.signal, operation.lease.currentId()).catch(() => false);
    const validated = await operation.verification;
    if (!owns(operation) || operation.current?.id !== id) return 0;
    if (!validated || !canPlay() || !operation.allowed() || !operation.lease.remaining()) {
      fail(operation, COORDINATION_ERROR); return 0;
    }
    operation.verified = true;
    return permit(id);
  }
  function interruptInitiative() { if (active?.kind === 'initiative') stop(); }
  function report(id, state) {
    const operation = active;
    const current = operation?.current;
    if (disposed || !current || id !== current.id) return false;
    if (operation.lease && !operation.lease.remaining()) { fail(operation, COORDINATION_ERROR); return false; }
    if (state === 'playing' && status === 'ready') {
      clearTimeout(operation.playTimer);
      mark(operation, 'playing_ack', current.index);
      status = 'playing';
      operation.playTimer = setTimeout(() => fail(operation, '読み上げを終了しました。'), Math.ceil(current.duration * 1000) + 2000);
      if (current.index === 0) notifyPlayback(operation.kind, 'started');
      emit(); return true;
    }
    if (state === 'ended' && status === 'playing') {
      clearTimeout(operation.playTimer);
      mark(operation, 'ended_ack', current.index);
      if (!current.hasNext) { endOperation('finished'); onFinish(operation.kind); return true; }
      operation.current = null; operation.endedAt = performance.now();
      if (operation.failed) { fail(operation, operation.failed); return true; }
      onMouth(null, 0);
      status = 'synthesizing'; emit();
      advance(operation);
      return true;
    }
    if (state === 'error') { fail(operation, PLAY_ERROR); return true; }
    return false;
  }
  function mouth(id, vowel, weight) {
    if (disposed || !active || status !== 'playing' || id !== active.current?.id || (active.lease && !active.lease.remaining()) ||
      (vowel !== null && !['aa', 'ih', 'ou', 'ee', 'oh'].includes(vowel)) ||
      typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0 || weight > 1) return false;
    const now = performance.now();
    if (now - active.lastMouth < 35) return false;
    active.lastMouth = now;
    onMouth(vowel, vowel === null ? 0 : weight); return true;
  }
  function dispose() { if (disposed) return; stop(); enabled = false; disposed = true; }
  return { snapshot, setEnabled, speak, stop, report, permit, authorize, interruptInitiative, mouth, dispose };
}
