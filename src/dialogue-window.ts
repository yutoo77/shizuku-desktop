import { BrowserWindow, ipcMain } from 'electron';
import type { IpcMainInvokeEvent, NativeImage, Rectangle } from 'electron';
import { setTimeout as pause } from 'node:timers/promises';
import { createDialogueSession } from './dialogue-session.mjs';
import { OPENAI_DIALOGUE } from './openai-reply.mjs';
import { createDialogueVoice } from './dialogue-voice.mjs';
import { createCoreSpeechTurn } from './core-voice-lane.mjs';
import { CoreError, coreReplyTimeoutMs, type CoreBinding, type SpeechGuidance, type createAdaptiveCore } from './adaptive-core.mjs';
import { DialogueReplyError } from './dialogue-error.mjs';
import type { DesktopReaction } from './core-performance.mjs';
import { INITIATIVE_OFF, initiativeOptions, type InitiativeDecision, type InitiativePrefs } from './desktop-initiative.mjs';

type Reply = (text: string, context: { signal: AbortSignal; history: unknown[] }) => Promise<string>;
export type DialogueConnection = { available: boolean; model: string; reply: Reply };
export type SpeechSynthesizer = (text: string, context: {
  signal: AbortSignal; guidance?: SpeechGuidance | null;
}) => Promise<Omit<import('./voice-playback.mjs').VoicePacket, 'id'>>;
type Options = {
  url: string; preload: string; icon: NativeImage;
  area: () => Rectangle; anchor: () => Rectangle; canOpen: () => boolean;
  canInitiate?: () => boolean;
  secure: (win: BrowserWindow) => void;
  getReply?: () => Reply | undefined;
  getAI?: () => DialogueConnection | undefined;
  adaptiveCore?: ReturnType<typeof createAdaptiveCore>;
  coreCoordinationRequired?: boolean;
  openMemorySettings?: (target: string) => Promise<void>;
  onReply?: (provider: import('./dialogue-session.mjs').DialogueProvider, reaction: DesktopReaction | null) => void;
  onCancelPresentation?: () => void;
  getSpeech?: () => SpeechSynthesizer;
  getSpeechStream?: () => ReturnType<typeof import('./voicevox-speech.mjs').createVoicevoxSpeech>['stream'];
  voiceMetrics?: boolean;
  onMouth?: (vowel: string | null, weight: number) => void;
};
type CoreSession = ReturnType<NonNullable<Options['adaptiveCore']>['session']>;
type InitiativeJob = { core: CoreSession; decision: InitiativeDecision; controller: AbortController;
  timer: ReturnType<typeof setTimeout> | null; deadline: number; tokens: Set<string>; started: boolean; speaking: boolean };

// Dialogue owns its own renderer and in-memory session. Its IPC never grants
// model-file access or desktop actions, and an old window cannot affect a new one.
export class DialogueWindowController {
  private win: BrowserWindow | null = null;
  private session: ReturnType<typeof createDialogueSession> | null = null;
  private provider: import('./dialogue-session.mjs').DialogueProvider = 'local-demo';
  private coreBinding: CoreBinding | null = null;
  private coreNeedsReconnect = false;
  private coreSession: ReturnType<NonNullable<Options['adaptiveCore']>['session']> | null = null;
  private switchVersion = 0;
  private connection: DialogueConnection | undefined;
  private voice: ReturnType<typeof createDialogueVoice> | null = null;
  private lastManualActivity = -Infinity;
  private activity: AbortController | null = null;
  private manualHeartbeat: ReturnType<typeof setInterval> | null = null;
  private confirmSilence: ((id: number) => boolean) | null = null;
  private initiativePrefs: InitiativePrefs = INITIATIVE_OFF;
  private initiativeJob: InitiativeJob | null = null;
  private initiativeText: string | null = null;
  private initiativeDisplayTimer: ReturnType<typeof setTimeout> | null = null;
  private lastManualAudio = -Infinity;
  private readonly channels = ['dialogue:state', 'dialogue:send', 'dialogue:provider', 'dialogue:cancel', 'dialogue:clear', 'dialogue:close', 'dialogue:voice', 'dialogue:voice-stop', 'dialogue:voice-state', 'dialogue:voice-permit', 'dialogue:voice-silent', 'dialogue:manual-activity', 'dialogue:initiative', 'dialogue:mouth', 'dialogue:memory-list', 'dialogue:memory-save', 'dialogue:memory-use', 'dialogue:memory-manage'];

  constructor(private readonly options: Options) {
    const requireOwner = (event: IpcMainInvokeEvent) => {
      if (!this.win || this.win.isDestroyed() || event.sender !== this.win.webContents
        || event.senderFrame !== this.win.webContents.mainFrame || event.senderFrame.url !== options.url) {
        throw new Error('Denied sender');
      }
    };
    ipcMain.handle('dialogue:state', event => { requireOwner(event); return this.snapshot(); });
    ipcMain.handle('dialogue:provider', async (event, provider: unknown) => {
      requireOwner(event);
      const win = this.win;
      if (!options.canOpen() || !win?.isVisible() || (provider !== 'local-demo' && provider !== 'openai' && provider !== 'adaptive-core')) return false;
      if (provider === 'openai' && !this.connection?.available) return false;
      const revision = ++this.switchVersion;
      if (provider === this.provider && provider !== 'adaptive-core') return true;
      let selectedCore: CoreBinding | null = null;
      if (provider === 'adaptive-core') {
        if (!options.adaptiveCore) return false;
        if (provider === this.provider && this.session?.snapshot().status === 'pending') return false;
        try { selectedCore = await options.adaptiveCore.inspect(); } catch { return false; }
        if (!options.canOpen() || revision !== this.switchVersion || this.win !== win || win.isDestroyed() || !win.isVisible()) return false;
      }
      this.interruptInitiative(false);
      this.initiativePrefs = INITIATIVE_OFF;
      this.voice?.stop();
      this.stopManualHeartbeat();
      this.options.onCancelPresentation?.();
      this.session?.dispose();
      this.coreSession?.reset();
      this.coreBinding = selectedCore;
      this.coreNeedsReconnect = false;
      this.coreSession = selectedCore ? options.adaptiveCore!.session(selectedCore, { initiative: () => this.currentInitiativeOptions() }) : null;
      this.provider = provider;
      this.session = this.createSession(win);
      win.webContents.send('dialogue:changed', this.snapshot());
      return true;
    });
    ipcMain.handle('dialogue:memory-list', async event => {
      requireOwner(event);
      const version = this.switchVersion;
      if (this.provider !== 'adaptive-core' || !options.canOpen() || !this.win?.isVisible()) return null;
      try {
        const items = await options.adaptiveCore!.list(this.coreBinding?.instance);
        return this.switchVersion === version && this.win?.isVisible() ? items : null;
      } catch { return null; }
    });
    ipcMain.handle('dialogue:memory-save', async (event, text: unknown, id: unknown, revision: unknown) => {
      requireOwner(event);
      if (this.provider !== 'adaptive-core' || !options.canOpen() || !this.win?.isVisible()
        || !(id === null || typeof id === 'string') || !(revision === null || typeof revision === 'number')) return 'error';
      if (this.coreNeedsReconnect) return 'error';
      try { await options.adaptiveCore!.save(text, id, revision, this.coreBinding?.instance); return 'saved'; }
      catch (failure) { return failure instanceof CoreError && (failure.status === 409 || failure.status === 404) ? 'conflict' : 'error'; }
    });
    ipcMain.handle('dialogue:memory-use', async (event, id: unknown, revision: unknown, content: unknown, enabled: unknown) => {
      requireOwner(event);
      if (this.provider !== 'adaptive-core' || !options.canOpen() || !this.win?.isVisible()) return 'error';
      if (this.coreNeedsReconnect) return 'error';
      try { await options.adaptiveCore!.setMemoryEnabled(id, revision, content, enabled, this.coreBinding?.instance); return 'saved'; }
      catch (failure) { return failure instanceof CoreError && (failure.status === 409 || failure.status === 404) ? 'conflict' : 'error'; }
    });
    ipcMain.handle('dialogue:memory-manage', async event => {
      requireOwner(event);
      const win = this.win; const version = this.switchVersion;
      if (this.provider !== 'adaptive-core' || !options.canOpen() || !win?.isVisible()
        || !options.openMemorySettings || !options.adaptiveCore?.managementConfigured) return false;
      try {
        const target = await options.adaptiveCore.managementTarget();
        if (version !== this.switchVersion || this.win !== win || win.isDestroyed() || !win.isVisible() || !options.canOpen()) return false;
        await options.openMemorySettings(target);
        return true;
      } catch { return false; }
    });
    ipcMain.handle('dialogue:send', (event, text: unknown) => {
      requireOwner(event);
      if (!options.canOpen() || !this.win?.isVisible() || typeof text !== 'string' ||
          (this.provider === 'adaptive-core' && this.coreNeedsReconnect)) return false;
      const accepted = this.session?.send(text) ?? false;
      if (accepted) { this.interruptInitiative(); this.options.onCancelPresentation?.(); this.markManualActivity(); }
      if (accepted && this.voice && ['synthesizing', 'ready', 'playing'].includes(this.voice.snapshot().status)) this.voice.stop();
      return accepted;
    });
    ipcMain.handle('dialogue:cancel', event => { requireOwner(event); this.interruptInitiative(); this.voice?.stop(); this.options.onCancelPresentation?.(); this.session?.cancel(); });
    ipcMain.handle('dialogue:clear', event => { requireOwner(event); this.interruptInitiative(); this.voice?.stop(); this.options.onCancelPresentation?.(); this.session?.clear(); this.coreSession?.reset(); });
    ipcMain.handle('dialogue:voice', (event, enabled: unknown) => {
      requireOwner(event);
      if (!options.canOpen() || !this.win?.isVisible() || typeof enabled !== 'boolean') return false;
      if (enabled && this.session?.snapshot().status === 'pending') return false;
      if (!enabled) this.interruptInitiative();
      return this.voice?.setEnabled(enabled) ?? false;
    });
    ipcMain.handle('dialogue:voice-stop', event => { requireOwner(event); this.interruptInitiative(); this.voice?.stop(); });
    ipcMain.handle('dialogue:manual-activity', event => { requireOwner(event); this.interruptInitiative(); this.markManualActivity(); });
    ipcMain.handle('dialogue:initiative', (event, kind: unknown, value: unknown) => {
      requireOwner(event);
      if ((kind !== 'display' && kind !== 'speak' && kind !== 'model') || typeof value !== 'boolean') return false;
      if (value && (!this.coreBinding?.proactive || this.coreNeedsReconnect || !this.win?.isFocused() ||
          (kind === 'model' && !this.coreBinding.proactiveModel) || (kind === 'speak' && !this.voice?.snapshot().enabled))) return false;
      if (this.initiativePrefs[kind] !== value) {
        this.initiativePrefs = { ...this.initiativePrefs, [kind]: value };
        this.interruptInitiative();
        this.emitInitiative();
      }
      return true;
    });
    ipcMain.handle('dialogue:voice-permit', (event, id: unknown) => {
      requireOwner(event);
      return typeof id === 'number' && Number.isSafeInteger(id) && this.win?.webContents.isAudioMuted() === false
        ? this.voice?.authorize(id) ?? 0 : 0;
    });
    ipcMain.handle('dialogue:voice-silent', (event, id: unknown) => {
      requireOwner(event);
      return typeof id === 'number' && Number.isSafeInteger(id) && this.confirmSilence?.(id) === true;
    });
    ipcMain.handle('dialogue:voice-state', (event, id: unknown, state: unknown) => {
      requireOwner(event);
      if (!options.canOpen() || !this.win?.isVisible() || !Number.isSafeInteger(id) || !['playing', 'ended', 'error'].includes(state as string)) return false;
      return this.voice?.report(id, state) ?? false;
    });
    ipcMain.handle('dialogue:mouth', (event, id: unknown, vowel: unknown, weight: unknown) => {
      requireOwner(event);
      if (!options.canOpen() || !this.win?.isVisible()) return false;
      return this.voice?.mouth(id, vowel, weight) ?? false;
    });
    ipcMain.handle('dialogue:close', event => {
      requireOwner(event);
      // Let invoke resolve before destroying the requesting renderer.
      const owner = this.win;
      setImmediate(() => { if (this.win === owner) this.close(); });
    });
  }

  window() { return this.win; }
  stopVoice() { this.interruptInitiative(); this.voice?.setEnabled(false); }
  snapshot() { return this.session ? this.decorate(this.session.snapshot()) : null; }

  private emitInitiative() {
    if (this.win && !this.win.isDestroyed() && this.session) this.win.webContents.send('dialogue:changed', this.snapshot());
  }

  private currentInitiativeOptions() {
    if (!this.coreBinding?.proactive || this.coreNeedsReconnect || this.provider !== 'adaptive-core' || !this.options.canOpen() ||
        !this.options.canInitiate?.() || !this.win || this.win.isDestroyed() || !this.win.isVisible() || !this.win.isFocused()) return null;
    return initiativeOptions(this.initiativePrefs, { voiceReady: this.voice?.snapshot().enabled === true,
      modelAllowed: this.coreBinding.proactiveModel === true });
  }

  private retireInitiative(job: InitiativeJob) {
    if (this.initiativeJob !== job) return;
    this.initiativeJob = null;
    if (job.timer !== null) clearTimeout(job.timer);
    job.controller.abort();
    const token = job.tokens.values().next().value;
    if (token) void job.core.cancelInitiative(token).catch(() => {});
  }

  interruptInitiative(emit = true) {
    if (this.initiativeJob) this.retireInitiative(this.initiativeJob);
    this.voice?.interruptInitiative();
    if (this.initiativeDisplayTimer !== null) clearTimeout(this.initiativeDisplayTimer);
    this.initiativeDisplayTimer = null;
    const shown = this.initiativeText !== null;
    this.initiativeText = null;
    if (emit && shown) this.emitInitiative();
  }

  private armInitiative(decision: InitiativeDecision) {
    const core = this.coreSession;
    if (!core || decision.action === 'wait') return;
    const tokens = new Set(decision.action === 'pending' ? [decision.plan] : [decision.display, decision.speech].filter(value => value !== null));
    if (!this.currentInitiativeOptions()) {
      const token = tokens.values().next().value;
      if (token) void core.cancelInitiative(token).catch(() => {});
      return;
    }
    this.interruptInitiative();
    const job: InitiativeJob = { core, decision, tokens, controller: new AbortController(), timer: null,
      deadline: performance.now() + 30_000, started: false, speaking: false };
    this.initiativeJob = job;
    this.scheduleInitiative();
  }

  private jobOptions(job: InitiativeJob) {
    if (job !== this.initiativeJob || job.core !== this.coreSession || job.controller.signal.aborted ||
        performance.now() >= job.deadline || this.session?.snapshot().status !== 'idle') return null;
    return this.currentInitiativeOptions();
  }

  private scheduleInitiative() {
    const job = this.initiativeJob;
    if (!job || job.started || job.timer !== null || this.voice?.snapshot().status !== 'idle') return;
    job.timer = setTimeout(() => {
      job.timer = null;
      if (this.voice?.snapshot().status !== 'idle') return; // The manual reply still owns playback.
      job.started = true;
      void this.runInitiative(job).catch(() => this.retireInitiative(job));
    }, 500);
  }

  private async runInitiative(job: InitiativeJob) {
    const signal = job.controller.signal;
    let decision = job.decision;
    for (let attempt = 0; decision.action === 'pending' && attempt < 12; attempt++) {
      const options = this.jobOptions(job);
      if (!options?.model_planning) break;
      const plan = decision.plan;
      decision = await job.core.pollInitiative(plan, options, signal);
      if (decision.action !== 'pending' || decision.plan !== plan) job.tokens.delete(plan);
      if (decision.action === 'pending') {
        job.tokens.add(decision.plan);
        await pause(decision.retryMs, undefined, { signal });
      } else if (decision.action === 'suggest') {
        if (decision.display) job.tokens.add(decision.display);
        if (decision.speech) job.tokens.add(decision.speech);
      }
    }
    if (decision.action !== 'suggest') { this.retireInitiative(job); return; }
    let options = this.jobOptions(job);
    if (decision.display && options?.display) {
      const text = await job.core.presentInitiative(decision.display, options, signal).catch(() => null);
      if (text && this.jobOptions(job)?.display) {
        job.tokens.delete(decision.display);
        this.initiativeText = text;
        this.emitInitiative();
        this.initiativeDisplayTimer = setTimeout(() => {
          this.initiativeDisplayTimer = null;
          this.initiativeText = null;
          this.emitInitiative();
        }, 9000);
      }
    }
    if (!decision.speech || !this.jobOptions(job)?.speak) { this.retireInitiative(job); return; }
    const wait = Math.ceil(Math.max(this.lastManualActivity, this.lastManualAudio) + 5580 - performance.now());
    if (wait > 0) await pause(wait, undefined, { signal });
    options = this.jobOptions(job);
    if (!options?.speak || !this.voice || this.voice.snapshot().status !== 'idle') { this.retireInitiative(job); return; }
    const candidate = await job.core.claimInitiative(decision.speech, options, signal);
    if (!candidate || !this.jobOptions(job)?.speak) { this.retireInitiative(job); return; }
    job.speaking = true;
    await this.voice.speak(candidate.text, null, 'initiative', {
      allowed: () => Boolean(this.jobOptions(job)?.speak),
      verify: async (voiceSignal, lease) => {
        const latest = this.jobOptions(job);
        if (!latest?.speak || !lease) return false;
        await job.core.deliverInitiative(candidate.delivery, latest, voiceSignal, lease);
        job.tokens.delete(candidate.delivery);
        return Boolean(this.jobOptions(job)?.speak);
      },
    });
    if (this.voice?.snapshot().status === 'idle') this.retireInitiative(job);
  }

  private markManualActivity() {
    const core = this.options.adaptiveCore, now = performance.now();
    if (!core || !this.win?.isVisible() || !this.options.canOpen() || this.activity || now - this.lastManualActivity < 2200) return;
    this.lastManualActivity = now;
    const current = new AbortController();
    this.activity = current;
    // The marker contains only activity — no input, pressed keys, history or user identity.
    void core.inspectSpeech(this.coreBinding?.instance ?? null, current.signal)
      .then(instance => core.speechLane(instance).activity(current.signal)).catch(() => {})
      .finally(() => { if (this.activity === current) this.activity = null; });
  }

  private stopManualHeartbeat() {
    if (this.manualHeartbeat !== null) clearInterval(this.manualHeartbeat);
    this.manualHeartbeat = null;
  }

  private sustainManualActivity(pending: boolean, win: BrowserWindow) {
    if (!pending) { this.stopManualHeartbeat(); return; }
    if (this.manualHeartbeat !== null || !this.options.adaptiveCore) return;
    this.markManualActivity();
    this.manualHeartbeat = setInterval(() => {
      if (this.win !== win || win.isDestroyed() || !win.isVisible() || !this.options.canOpen()) {
        this.stopManualHeartbeat(); return;
      }
      this.markManualActivity();
    }, 2300);
  }

  private decorate(snapshot: ReturnType<ReturnType<typeof createDialogueSession>['snapshot']>) {
    return { ...snapshot, voice: this.voice?.snapshot(), connection: {
      available: this.connection?.available ?? false,
      model: this.connection?.model ?? OPENAI_DIALOGUE.model,
      historyTurns: OPENAI_DIALOGUE.historyTurns, contextCharacters: OPENAI_DIALOGUE.contextCharacters,
      maxOutputTokens: OPENAI_DIALOGUE.maxOutputTokens,
    }, initiative: { available: this.coreBinding?.proactive === true && !this.coreNeedsReconnect,
      modelAvailable: this.coreBinding?.proactiveModel === true, ...this.initiativePrefs, text: this.initiativeText },
    core: { configured: Boolean(this.options.adaptiveCore), provider: this.coreBinding?.provider ?? null,
      connection: this.coreNeedsReconnect ? 'reconnect' : this.coreBinding?.streaming ? 'ready' : this.coreBinding ? 'legacy' : 'unchecked',
      streaming: Boolean(this.coreBinding?.streaming),
      coordinatedVoice: Boolean(this.options.adaptiveCore || this.options.coreCoordinationRequired),
      managementAvailable: Boolean(this.options.adaptiveCore?.managementConfigured && this.options.openMemorySettings) } };
  }

  private createSession(win: BrowserWindow) {
    const provider = this.provider;
    const session = createDialogueSession({
      provider,
      reply: provider === 'adaptive-core' ? this.coreSession?.reply
        : provider === 'openai' ? this.connection?.reply : this.options.getReply?.(),
      replyTimeoutMs: provider === 'adaptive-core' ? coreReplyTimeoutMs(this.coreBinding?.provider ?? null) + 11_000
        : provider === 'openai' ? OPENAI_DIALOGUE.replyTimeoutMs : undefined,
      onChange: snapshot => {
        if (this.win !== win || win.isDestroyed() || this.session !== session) return;
        this.sustainManualActivity(snapshot.status === 'pending', win);
        win.webContents.send('dialogue:changed', this.decorate(snapshot));
      },
      onFailure: failure => {
        if (this.session === session && provider === 'adaptive-core' && failure instanceof DialogueReplyError
            && (failure.code === 'core-unavailable' || failure.code === 'core-reconnect')) this.coreNeedsReconnect = true;
      },
      onCommitted: (text, reaction, speech, initiative) => {
        if (this.win !== win || win.isDestroyed() || !win.isVisible() || this.session !== session || !this.options.canOpen()) return;
        this.options.onReply?.(provider, reaction);
        if (initiative) this.armInitiative(initiative);
        void this.voice?.speak(text, speech);
      },
    });
    return session;
  }

  open() {
    if (!this.options.canOpen()) return;
    if (this.win && !this.win.isDestroyed()) {
      const area = this.options.area(), current = this.win.getBounds();
      const width = Math.min(current.width, area.width), height = Math.min(current.height, area.height);
      const x = Math.max(area.x, Math.min(current.x, area.x + area.width - width));
      const y = Math.max(area.y, Math.min(current.y, area.y + area.height - height));
      this.win.setBounds({ x, y, width, height });
      this.win.showInactive();
      return;
    }
    const area = this.options.area(), anchor = this.options.anchor();
    const width = Math.min(380, area.width), height = Math.min(420, area.height);
    const left = anchor.x - width - 12;
    const x = Math.max(area.x, Math.min(left >= area.x ? left : anchor.x + anchor.width + 12, area.x + area.width - width));
    const y = Math.max(area.y, Math.min(anchor.y + anchor.height - height, area.y + area.height - height));
    const win = new BrowserWindow({
      x, y, width, height, minWidth: Math.min(320, width), minHeight: Math.min(320, height),
      title: 'しずくとの会話', show: false, backgroundColor: '#f8fbff', icon: this.options.icon,
      autoHideMenuBar: true, maximizable: false, minimizable: false, fullscreenable: false,
      webPreferences: { preload: this.options.preload, nodeIntegration: false, contextIsolation: true, sandbox: true, spellcheck: false },
    });
    this.win = win;
    this.options.secure(win);
    win.webContents.setAudioMuted(true);
    this.lastManualActivity = -Infinity;
    const pendingSilence = new Map<number, (ok: boolean) => void>();
    this.confirmSilence = id => {
      if (this.win !== win || win.isDestroyed() || !win.webContents.isAudioMuted() || !pendingSilence.has(id)) return false;
      // Renderer already disconnected the source and acknowledged AudioContext.close().
      // Keep muted until Chromium also reports it has drained its audible state.
      const settleAfterDrain = () => {
        if (this.win !== win || win.isDestroyed() || !win.webContents.isAudioMuted() || !pendingSilence.has(id)) return;
        if (win.webContents.isCurrentlyAudible()) { setTimeout(settleAfterDrain, 80); return; }
        for (const [revision, settle] of pendingSilence) if (revision <= id) settle(true);
      };
      setTimeout(settleAfterDrain, 160);
      return true;
    };
    const voice = createDialogueVoice({
      synthesize: this.options.getSpeech?.(),
      stream: this.options.getSpeechStream?.(),
      metrics: this.options.voiceMetrics,
      getLease: this.options.adaptiveCore || this.options.coreCoordinationRequired ? async (signal, onLost) => {
        const core = this.options.adaptiveCore;
        if (!core) throw new Error('Speech coordination is unavailable');
        const instance = await core.inspectSpeech(this.coreBinding?.instance ?? null, signal);
        return createCoreSpeechTurn(core.speechLane(instance), { onLost });
      } : undefined,
      canPlay: () => this.win === win && !win.isDestroyed() && win.isVisible() && this.options.canOpen(),
      onChange: () => {
        if (voice.snapshot().status === 'error' && this.initiativeJob) this.retireInitiative(this.initiativeJob);
        if (this.win === win && !win.isDestroyed() && this.session) win.webContents.send('dialogue:changed', this.snapshot());
      },
      onAudio: packet => {
        if (!packet.initiative) this.lastManualAudio = performance.now();
        win.webContents.setAudioMuted(false);
        win.webContents.send('dialogue:speech', packet);
      },
      onStop: (id: number, confirm: boolean) => {
        if (win.isDestroyed()) return;
        win.webContents.setAudioMuted(true);
        const silence = confirm ? new Promise<boolean>(resolve => {
          const timer = setTimeout(() => pendingSilence.get(id)?.(false), 1300);
          pendingSilence.set(id, ok => { clearTimeout(timer); pendingSilence.delete(id); resolve(ok); });
        }) : undefined;
        win.webContents.send('dialogue:speech-stop', id, confirm);
        return silence;
      },
      onFinish: kind => {
        if (kind === 'manual') this.scheduleInitiative();
        else if (this.initiativeJob) this.retireInitiative(this.initiativeJob);
      },
      onMouth: (vowel: string | null, weight: number) => { this.options.onMouth?.(vowel, weight); },
    });
    this.voice = voice;
    this.provider = 'local-demo';
    this.initiativePrefs = INITIATIVE_OFF;
    this.lastManualAudio = -Infinity;
    this.connection = this.options.getAI?.();
    const session = this.createSession(win);
    this.session = session;
    const release = () => {
      voice.dispose();
      session.dispose();
      if (this.win === win) {
        this.interruptInitiative(false);
        this.stopManualHeartbeat();
        this.activity?.abort(); this.activity = null;
        this.confirmSilence = null;
        this.options.onCancelPresentation?.();
        this.session?.dispose();
        ++this.switchVersion;
        this.coreSession?.reset(); this.coreSession = null; this.coreBinding = null; this.coreNeedsReconnect = false;
        this.win = null; this.session = null; this.voice = null; this.provider = 'local-demo'; this.connection = undefined;
      }
    };
    win.on('close', release);
    win.on('closed', release);
    win.on('hide', () => { if (this.win === win) { this.interruptInitiative(); this.stopManualHeartbeat(); this.activity?.abort(); voice.setEnabled(false); } });
    win.on('blur', () => { if (this.win === win) this.interruptInitiative(); });
    // A stalled chat cannot process its own stop button. Close from main so
    // audio, outstanding replies and the renderer are released together.
    win.on('unresponsive', () => { if (this.win === win) this.close(); });
    win.webContents.on('render-process-gone', () => { if (this.win === win) this.close(); });
    // Reloading must not replay replies or retain an enabled audio session.
    win.webContents.on('did-start-navigation', (_event, url, _inPlace, mainFrame) => {
      if (mainFrame && this.win === win && url === this.options.url) {
        this.interruptInitiative(false);
        this.initiativePrefs = INITIATIVE_OFF;
        this.options.onCancelPresentation?.();
        this.voice?.setEnabled(false);
      }
    });
    win.once('ready-to-show', () => {
      if (this.win !== win || win.isDestroyed()) return;
      if (!this.options.canOpen()) { this.close(); return; }
      win.showInactive();
    });
    void win.loadURL(this.options.url).catch(() => { if (this.win === win) this.close(); });
  }

  close() {
    const win = this.win, session = this.session;
    this.options.onCancelPresentation?.();
    this.interruptInitiative(false);
    this.voice?.dispose(); this.voice = null;
    this.stopManualHeartbeat();
    this.activity?.abort(); this.activity = null;
    this.confirmSilence = null;
    this.win = null; this.session = null;
    this.provider = 'local-demo'; this.connection = undefined;
    ++this.switchVersion;
    session?.dispose();
    this.coreSession?.reset(); this.coreSession = null; this.coreBinding = null; this.coreNeedsReconnect = false;
    if (win && !win.isDestroyed()) win.destroy();
  }

  dispose() {
    this.close();
    for (const channel of this.channels) ipcMain.removeHandler(channel);
  }
}
