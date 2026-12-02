import { createVoicePlayback } from './voice-playback.mjs';
import { recoveredDraftPlacement, submittedDraftOutcome } from './dialogue-draft.mjs';
import type { CoreProvider, SharedMemory } from './adaptive-core.mjs';
import type { DialogueProvider } from './dialogue-session.mjs';

type DialogueView = 'compact' | 'full';

interface DialogueSnapshot {
  status: 'idle' | 'pending' | 'error';
  messages: Array<{ id: string; role: 'user' | 'assistant'; text: string }>;
  error: string | null;
  delivery?: 'not-sent' | 'uncertain' | null;
  partial?: string | null;
  provider: DialogueProvider;
  inputLimit: number;
  connection: { available: boolean; model: string; historyTurns: number; contextCharacters: number; maxOutputTokens: number };
  voice: { enabled: boolean; status: 'idle' | 'synthesizing' | 'ready' | 'playing' | 'error'; error: string | null; id: number };
  initiative?: { available: boolean; modelAvailable: boolean; display: boolean; speak: boolean; model: boolean; text: string | null };
  core: { configured: boolean; provider: CoreProvider | null; managementAvailable: boolean;
    connection?: 'unchecked' | 'ready' | 'legacy' | 'reconnect'; streaming?: boolean; coordinatedVoice?: boolean };
}

interface DialogueBridge {
  getState(): Promise<DialogueSnapshot>;
  setLayout(view: DialogueView, contentHeight: number): Promise<boolean>;
  onChanged(callback: (snapshot: DialogueSnapshot) => void): () => void;
  send(text: string): Promise<boolean>;
  setProvider(provider: DialogueProvider): Promise<boolean>;
  listSharedMemories(): Promise<SharedMemory[] | null>;
  saveSharedMemory(text: string, id: string | null, revision: number | null): Promise<'saved' | 'conflict' | 'error'>;
  setSharedMemoryEnabled(id: string, revision: number, content: string, enabled: boolean): Promise<'saved' | 'conflict' | 'error'>;
  openSharedMemorySettings(): Promise<boolean>;
  cancel(): Promise<void>;
  clear(): Promise<void>;
  close(): Promise<void>;
  setVoice(enabled: boolean): Promise<boolean>;
  stopVoice(): Promise<void>;
  manualActivity(): Promise<void>;
  composerActivity(active: boolean): Promise<void>;
  setInitiative(kind: 'display' | 'speak' | 'model', enabled: boolean): Promise<boolean>;
  voicePermit(id: number): Promise<number>;
  voiceSilent(id: number): Promise<boolean>;
  reportVoice(id: number, state: string): Promise<boolean>;
  mouth(id: number, vowel: string | null, weight: number): Promise<boolean>;
  onSpeech(callback: (packet: import('./voice-playback.mjs').VoicePacket) => void): () => void;
  onSpeechStop(callback: (id: number, confirm: boolean) => void): () => void;
}

const bridge = (window as unknown as { dialogue: DialogueBridge }).dialogue;
const card = document.querySelector<HTMLElement>('#dialogue-card')!;
const viewButton = document.querySelector<HTMLButtonElement>('#dialogue-view')!;
const quickVoice = document.querySelector<HTMLButtonElement>('#quick-voice')!;
const captionToggle = document.querySelector<HTMLButtonElement>('#caption-toggle')!;
const compactCaption = document.querySelector<HTMLElement>('#compact-caption')!;
const conversation = document.querySelector<HTMLElement>('.conversation')!;
const messages = document.querySelector<HTMLElement>('#messages')!;
const partial = document.querySelector<HTMLElement>('#partial')!;
const input = document.querySelector<HTMLTextAreaElement>('#message')!;
const form = document.querySelector<HTMLFormElement>('#composer')!;
const send = document.querySelector<HTMLButtonElement>('#send')!;
const cancel = document.querySelector<HTMLButtonElement>('#cancel')!;
const clear = document.querySelector<HTMLButtonElement>('#clear')!;
const close = document.querySelector<HTMLButtonElement>('#close')!;
const error = document.querySelector<HTMLElement>('#error')!;
const pending = document.querySelector<HTMLElement>('#pending')!;
const recovery = document.querySelector<HTMLElement>('#recovery')!;
const reconnectCore = document.querySelector<HTMLButtonElement>('#core-reconnect')!;
const restoreDraft = document.querySelector<HTMLButtonElement>('#restore-draft')!;
const latest = document.querySelector<HTMLButtonElement>('#latest')!;
const empty = document.querySelector<HTMLElement>('#empty')!;
const options = document.querySelector<HTMLDetailsElement>('#options')!;
const provider = document.querySelector<HTMLSelectElement>('#provider')!;
const providerStatus = document.querySelector<HTMLElement>('#provider-status')!;
const openaiOption = document.querySelector<HTMLOptionElement>('#openai-option')!;
const coreOption = document.querySelector<HTMLOptionElement>('#core-option')!;
const shared = document.querySelector<HTMLDetailsElement>('#shared-memory')!;
const sharedLoad = document.querySelector<HTMLButtonElement>('#shared-memory-load')!;
const sharedSelect = document.querySelector<HTMLSelectElement>('#shared-memory-select')!;
const sharedText = document.querySelector<HTMLTextAreaElement>('#shared-memory-text')!;
const sharedSave = document.querySelector<HTMLButtonElement>('#shared-memory-save')!;
const sharedUse = document.querySelector<HTMLButtonElement>('#shared-memory-use')!;
const sharedManage = document.querySelector<HTMLButtonElement>('#shared-memory-manage')!;
const sharedStatus = document.querySelector<HTMLElement>('#shared-memory-status')!;
let sharedItems: SharedMemory[] = [];
let sharedBusy = false;
let sharedNeedsReload = false;
let sharedEpoch = 0;
const connectionHelp = document.querySelector<HTMLElement>('#connection-help')!;
const aiDetails = document.querySelector<HTMLElement>('#ai-details')!;
const aiLimits = document.querySelector<HTMLElement>('#ai-limits')!;
const transmission = document.querySelector<HTMLElement>('#transmission')!;
const voiceToggle = document.querySelector<HTMLInputElement>('#voice')!;
const voiceLane = document.querySelector<HTMLElement>('#voice-lane')!;
const initiativeSettings = document.querySelector<HTMLElement>('#initiative-options')!;
const initiativeModelRow = document.querySelector<HTMLElement>('#initiative-model-row')!;
const initiativeModelNote = document.querySelector<HTMLElement>('#initiative-model-note')!;
const initiativeLine = document.querySelector<HTMLElement>('#initiative-line')!;
const initiativeToggles = {
  display: document.querySelector<HTMLInputElement>('#initiative-display')!,
  speak: document.querySelector<HTMLInputElement>('#initiative-speak')!,
  model: document.querySelector<HTMLInputElement>('#initiative-model')!,
};
let voiceRevision = 0;
const playback = createVoicePlayback({
  permit: id => bridge.voicePermit(id),
  onMouth: (id: number, vowel: string | null, weight: number) => { void bridge.mouth(id, vowel, weight).catch(() => {}); },
  onState: (id: number, state: string) => { void bridge.reportVoice(id, state).catch(() => {}); },
});

let snapshot: DialogueSnapshot | null = null;
let requestVersion = 0;
let operationVersion = 0;
let draftVersion = 0;
let submitting = false;
let changing = false;
let composing = false;
let disposed = false;
let view: DialogueView = 'compact';
let layoutRequest = '';
let captionsEnabled = false;
let fallbackReplyId: string | null = null;
let historyScroll: number | null = null;
let operationError = '';
let renderedMessages: DialogueSnapshot['messages'] = [];
let scrollForSend = false;
let unreadReply = false;
let sendFocusController: AbortController | null = null;
type DraftReceipt = { source: string; provider: DialogueProvider; seen: Set<string>; clearedAt: number | null; dispatched: boolean };
let draftReceipt: DraftReceipt | null = null;
let recoveredDraft: string | null = null;

function preserveDraft(receipt: DraftReceipt): string {
  const placement = recoveredDraftPlacement(receipt, { input: input.value, version: draftVersion, composing });
  if (placement === 'restore') { input.value = receipt.source; ++draftVersion; }
  if (placement === 'keep-separately') {
    recoveredDraft = receipt.source;
    return '前の入力は戻せます。';
  }
  return '入力は残っています。';
}

function reconcileDraft(): void {
  const receipt = draftReceipt;
  if (!receipt?.dispatched || submitting || changing) return;
  const outcome = submittedDraftOutcome(snapshot, receipt);
  if (!outcome) return;
  draftReceipt = null;
  if (outcome === 'complete') return;
  const suffix = preserveDraft(receipt);
  operationError = outcome === 'not-sent' ? (snapshot?.error ?? '送信されませんでした。') + suffix
    : (snapshot?.error ? snapshot.error + ' ' : '') + '届いたか確認できません。' + suffix;
}

function nearLatest(): boolean {
  return conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 48;
}

function updateLatest(): void {
  if (view !== 'full') return;
  if (nearLatest()) unreadReply = false;
  latest.hidden = !unreadReply;
}

function updateCompactLayout(): void {
  if (disposed) return;
  const height = view === 'compact' ? Math.min(2000, Math.ceil(card.getBoundingClientRect().height)) : 0;
  // Page zoom can change the device scale without changing the CSS height.
  const key = `${view}:${height}:${window.devicePixelRatio}`;
  if (layoutRequest === key) return;
  layoutRequest = key;
  void bridge.setLayout(view, height).catch(() => {});
}

function setView(next: DialogueView): void {
  if (disposed || composing || view === next) return;
  if (next === 'compact') {
    historyScroll = nearLatest() ? null : conversation.scrollTop;
    options.open = false;
  }
  view = next;
  document.body.dataset.dialogueView = view;
  viewButton.textContent = next === 'full' ? '小さくする' : '会話を開く';
  viewButton.setAttribute('aria-expanded', String(next === 'full'));
  render();
  updateCompactLayout();
  if (next === 'full') {
    conversation.scrollTop = historyScroll ?? conversation.scrollHeight;
    updateLatest();
  }
}

function lastReply(): DialogueSnapshot['messages'][number] | undefined {
  const rows = snapshot?.messages ?? [];
  for (let index = rows.length - 1; index >= 0; index--) {
    if (rows[index].role === 'assistant') return rows[index];
  }
}

function renderCaption(waiting: boolean): void {
  if (view !== 'compact') return;
  const reply = lastReply();
  if (reply && snapshot?.voice?.status === 'error') fallbackReplyId = reply.id;
  const show = !!reply && !waiting && (!snapshot?.voice?.enabled || captionsEnabled || fallbackReplyId === reply.id);
  const text = show ? reply.text : '';
  if (compactCaption.textContent !== text) {
    compactCaption.textContent = text;
    compactCaption.scrollTop = 0;
  }
  compactCaption.hidden = !show;
  compactCaption.tabIndex = show && compactCaption.scrollHeight > compactCaption.clientHeight ? 0 : -1;
}

function render(): void {
  if (disposed) return;
  const waiting = submitting || snapshot?.status === 'pending';
  const speaking = !!snapshot?.voice && ['synthesizing', 'ready', 'playing'].includes(snapshot.voice.status);
  const limit = snapshot?.inputLimit ?? 1000;
  const isAI = snapshot?.provider === 'openai';
  const isCore = snapshot?.provider === 'adaptive-core';
  const coreAI = isCore && snapshot?.core.provider === 'openai';
  const disconnected = isCore && snapshot?.core.connection === 'reconnect';
  const coreBadge = disconnected ? 'Adaptive・再接続が必要' : coreAI ? 'Adaptive・OpenAI'
    : snapshot?.core.provider === 'ollama' ? 'Adaptive・Ollama（端末内）' : 'Adaptive・定型文';
  providerStatus.textContent = isCore ? coreBadge : isAI ? 'OpenAI・従量課金' : 'お試し・AI未接続';
  send.textContent = isAI || coreAI ? 'OpenAIへ送る' : '送る';
  transmission.hidden = !isAI && !coreAI;
  transmission.textContent = coreAI ? 'Adaptiveを通じて、会話と関連する共有記憶をOpenAIへ送ります（従量課金）。' : '入力と直近の会話をOpenAIへ送ります。';
  provider.disabled = !snapshot || changing || composing;
  if (!changing) provider.value = snapshot?.provider ?? 'local-demo';
  openaiOption.disabled = !snapshot?.connection?.available;
  coreOption.hidden = coreOption.disabled = !snapshot?.core.configured;
  shared.hidden = !isCore;
  if (!isCore && (shared.open || sharedItems.length || sharedText.value || sharedBusy)) {
    ++sharedEpoch;
    shared.open = false; sharedBusy = false; sharedNeedsReload = false;
    sharedItems = []; sharedSelect.length = 1; sharedText.value = ''; sharedStatus.textContent = '';
  }
  const memory = selectedMemory();
  sharedLoad.disabled = sharedManage.disabled = sharedText.disabled = sharedBusy || changing || disconnected;
  sharedSelect.disabled = sharedSave.disabled = sharedUse.disabled = sharedBusy || changing || disconnected || sharedNeedsReload;
  sharedSave.disabled ||= !sharedText.value.trim();
  sharedUse.disabled ||= sharedText.value !== memory?.content;
  sharedUse.hidden = typeof memory?.enabled !== 'boolean';
  sharedUse.textContent = memory?.enabled === false ? '利用を再開' : '利用を止める';
  sharedManage.hidden = !isCore || !snapshot?.core.managementAvailable;
  connectionHelp.textContent = isCore ? '会話履歴はこの窓だけ。承認した記憶だけをAdaptiveと共有します。'
    : isAI ? 'OpenAIへ送る操作をしたときだけ通信します。'
    : snapshot?.core.configured ? '「Adaptiveと共有」で、同じしずくの記憶を使えます。'
    : snapshot?.core.coordinatedVoice ? '共有Coreの設定を確認してね。お試しの文字対話は使えます。'
    : snapshot?.connection?.available ? 'OpenAIを選び、送信したときだけ通信します。'
    : '設定なしで、用意された短い返答を試せます。';
  aiDetails.hidden = !isAI;
  if (snapshot?.connection) {
    const config = snapshot.connection;
    aiLimits.textContent = `${config.model}。送信する履歴は完了した直近${config.historyTurns}往復・${config.contextCharacters}文字以内、返答は最大${config.maxOutputTokens}トークン（文字を分けた単位）です。送信ごとに料金がかかります。`;
  }
  input.disabled = changing;
  input.maxLength = limit;
  send.disabled = !snapshot || waiting || changing || disconnected || !input.value.trim() || input.value.length > limit;
  reconnectCore.hidden = !disconnected;
  reconnectCore.disabled = waiting || changing || composing;
  restoreDraft.hidden = recoveredDraft === null;
  restoreDraft.disabled = waiting || changing || composing;
  restoreDraft.textContent = input.value ? '前の入力に切り替える' : '前の入力を戻す';
  recovery.hidden = reconnectCore.hidden && restoreDraft.hidden;
  voiceToggle.checked = snapshot?.voice?.enabled ?? false;
  voiceToggle.disabled = !snapshot || submitting || changing || composing || (waiting && !voiceToggle.checked);
  quickVoice.disabled = voiceToggle.disabled;
  quickVoice.setAttribute('aria-pressed', String(voiceToggle.checked));
  captionToggle.hidden = !voiceToggle.checked;
  captionToggle.setAttribute('aria-pressed', String(captionsEnabled));
  viewButton.disabled = composing;
  renderCaption(waiting);
  voiceLane.hidden = !snapshot?.core.coordinatedVoice;
  const initiative = snapshot?.initiative;
  initiativeSettings.hidden = !initiative?.available;
  initiativeModelRow.hidden = !initiative?.modelAvailable;
  initiativeModelNote.hidden = !initiative?.modelAvailable;
  initiativeToggles.display.checked = initiative?.display === true;
  initiativeToggles.speak.checked = initiative?.speak === true;
  initiativeToggles.speak.disabled = !voiceToggle.checked && !initiative?.speak;
  initiativeToggles.model.checked = initiative?.model === true;
  initiativeLine.hidden = !initiative?.text;
  if (initiativeLine.textContent !== (initiative?.text ?? '')) initiativeLine.textContent = initiative?.text ?? '';
  cancel.hidden = !waiting && !speaking;
  cancel.disabled = changing;
  clear.disabled = !snapshot || changing;
  const interim = snapshot?.status === 'pending' && snapshot.provider === 'adaptive-core' ? (snapshot.partial ?? '') : '';
  const followInterim = nearLatest() || scrollForSend;
  if (partial.textContent !== interim) partial.textContent = interim;
  partial.hidden = interim.length === 0;
  if (interim && followInterim) conversation.scrollTop = conversation.scrollHeight;
  pending.textContent = waiting ? (interim ? '返事を受け取っています…' : '返事を待っています…')
    : speaking ? (snapshot?.voice.status === 'playing' ? '話しています…' : '声を準備しています…') : '';
  error.textContent = operationError || snapshot?.error || snapshot?.voice?.error || '';
  const next = snapshot?.messages ?? [];
  empty.hidden = next.length > 0;
  const unchanged = next.length === renderedMessages.length && renderedMessages.every((message, index) => {
    const candidate = next[index];
    return candidate?.id === message.id && candidate.role === message.role && candidate.text === message.text;
  });
  if (!unchanged) {
    if (scrollForSend) historyScroll = null;
    const followLatest = scrollForSend || (view === 'full' ? nearLatest() : historyScroll === null);
    const previousIds = new Set(renderedMessages.map(message => message.id));
    if (followLatest || next.length === 0) unreadReply = false;
    else if (next.some(message => message.role === 'assistant' && !previousIds.has(message.id))) unreadReply = true;
    const retained = new Set(next.map(message => message.id));
    const existing = new Map(Array.from(messages.children, child => {
      const bubble = child as HTMLParagraphElement;
      return [bubble.dataset.messageId!, bubble] as const;
    }));
    const viewportTop = conversation.getBoundingClientRect().top;
    // Keep the first surviving visible message in place when older history is
    // pruned. Reusing its node also preserves a user's text selection and avoids
    // announcing every retained reply as a new addition to the live region.
    const anchor = followLatest ? undefined : Array.from(existing.values()).find(bubble =>
      retained.has(bubble.dataset.messageId!) && bubble.getBoundingClientRect().bottom > viewportTop);
    const anchorTop = anchor?.getBoundingClientRect().top;
    for (const [id, bubble] of existing) if (!retained.has(id)) bubble.remove();
    for (const [index, message] of next.entries()) {
      const bubble = existing.get(message.id) ?? document.createElement('p');
      const label = `${message.role === 'user' ? 'あなた' : 'しずく'}：${message.text}`;
      if (bubble.getAttribute('aria-label') !== label) {
        bubble.className = `message ${message.role}`;
        bubble.dataset.messageId = message.id;
        bubble.setAttribute('aria-label', label);
        bubble.textContent = message.text;
      }
      const current = messages.children[index] ?? null;
      if (current !== bubble) messages.insertBefore(bubble, current);
    }
    if (followLatest) conversation.scrollTop = conversation.scrollHeight;
    else if (anchor && anchorTop !== undefined) conversation.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
    renderedMessages = next.map(message => ({ ...message }));
    scrollForSend = false;
  }
  updateLatest();
}

async function refresh(): Promise<void> {
  const version = ++requestVersion;
  try {
    const value = await bridge.getState();
    if (disposed || version !== requestVersion) return;
    snapshot = value;
  } catch {
    if (disposed || version !== requestVersion) return;
    operationError ||= '会話の状態を確認できませんでした。一度閉じて、もう一度呼んでね。';
  }
  reconcileDraft();
  render();
}

async function submit(): Promise<void> {
  const text = input.value.trim();
  if (!snapshot || submitting || changing || snapshot.status === 'pending' || !text || input.value.length > snapshot.inputLimit
      || (snapshot.provider === 'adaptive-core' && snapshot.core.connection === 'reconnect')) return;
  const version = ++operationVersion;
  const submittedDraft = draftVersion;
  const receipt: DraftReceipt = { source: input.value, provider: snapshot.provider,
    seen: new Set(snapshot.messages.map(row => row.id)), clearedAt: null, dispatched: false };
  draftReceipt = receipt;
  // Disabling the clicked send button can move focus to the document body.
  // Remember only that explicit click, and give it up if the user moves on.
  let returnToInput = document.hasFocus() && document.activeElement === send;
  sendFocusController?.abort();
  const focusController = new AbortController();
  sendFocusController = focusController;
  const cancelFocusReturn = () => { returnToInput = false; focusController.abort(); };
  const onFocusMoved = (event: FocusEvent) => {
    if (event.target !== send && event.target !== document.body && event.target !== document.documentElement) cancelFocusReturn();
  };
  const onPointerMoved = (event: PointerEvent) => { if (event.target !== send) cancelFocusReturn(); };
  document.addEventListener('focusin', onFocusMoved, { signal: focusController.signal });
  document.addEventListener('pointerdown', onPointerMoved, { signal: focusController.signal });
  window.addEventListener('blur', cancelFocusReturn, { signal: focusController.signal });
  submitting = true;
  operationError = '';
  scrollForSend = true;
  render();
  try {
    if (snapshot.voice?.enabled) {
      await bridge.stopVoice();
      if (disposed || version !== operationVersion) return;
      const ready = await playback.prepare();
      if (disposed || version !== operationVersion) { playback.stop(); return; }
      if (!ready) {
        await bridge.setVoice(false);
        if (disposed || version !== operationVersion) { playback.stop(); return; }
        operationError = '音声を準備できなかったので、今回は文字で返します。';
      }
    }
    if (disposed || version !== operationVersion) { playback.stop(); return; }
    receipt.dispatched = true;
    const accepted = await bridge.send(text);
    if (disposed || version !== operationVersion) return;
    if (accepted && submittedDraft === draftVersion && !composing) {
      input.value = '';
      receipt.clearedAt = ++draftVersion;
      if (returnToInput && !composing && document.hasFocus()
        && (document.activeElement === send || document.activeElement === document.body || document.activeElement === document.documentElement)) {
        input.focus({ preventScroll: true });
      }
    } else if (!accepted) {
      playback.stop();
      draftReceipt = null;
      operationError = '送信されませんでした。' + preserveDraft(receipt);
    }
  } catch {
    if (disposed || version !== operationVersion) return;
    playback.stop();
    operationError = (receipt.dispatched ? '届いたか確認できません。' : '送信されませんでした。') + preserveDraft(receipt);
    draftReceipt = null;
  } finally {
    focusController.abort();
    if (sendFocusController === focusController) sendFocusController = null;
    if (!disposed && version === operationVersion) {
      submitting = false;
      reconcileDraft();
      render();
      await refresh();
    }
  }
}

async function changeConversation(action: 'cancel' | 'clear'): Promise<void> {
  if (disposed || changing) return;
  sendFocusController?.abort(); sendFocusController = null;
  const version = ++operationVersion;
  requestVersion++;
  changing = true;
  submitting = false;
  operationError = '';
  playback.stop();
  if (action === 'cancel' && snapshot?.voice?.status !== 'idle') fallbackReplyId = lastReply()?.id ?? null;
  if (action === 'clear') {
    input.value = '';
    draftVersion++;
    recoveredDraft = null;
    draftReceipt = null;
    fallbackReplyId = null;
    historyScroll = null;
    options.open = false;
  }
  render();
  try {
    await bridge[action]();
  } catch {
    if (disposed || version !== operationVersion) return;
    operationError = action === 'clear' ? '会話を消せませんでした。一度閉じて、もう一度呼んでね。' : '中止できませんでした。会話の窓を閉じて止められます。';
  } finally {
    if (!disposed && version === operationVersion) {
      changing = false;
      await refresh();
    }
  }
}

async function closeConversation(): Promise<void> {
  if (disposed || close.disabled) return;
  sendFocusController?.abort(); sendFocusController = null;
  close.disabled = true;
  operationVersion++; requestVersion++; submitting = false;
  playback.stop();
  try {
    await bridge.close();
  } catch {
    if (disposed) return;
    close.disabled = false;
    operationError = '閉じられませんでした。窓の閉じるボタンから閉じてね。';
    render();
  }
}

async function changeProvider(value = provider.value): Promise<void> {
  if (disposed || changing || composing || (value !== 'local-demo' && value !== 'openai' && value !== 'adaptive-core')) return;
  const previous = snapshot?.provider;
  const keepDraft = value === 'adaptive-core' || previous === 'adaptive-core';
  sendFocusController?.abort(); sendFocusController = null;
  const version = ++operationVersion;
  requestVersion++;
  changing = true; submitting = false; operationError = '';
  playback.stop();
  render();
  try {
    const accepted = await bridge.setProvider(value);
    if (disposed || version !== operationVersion) return;
    if (accepted) {
      fallbackReplyId = null;
      historyScroll = null;
      if (!keepDraft && previous !== value) {
        input.value = ''; draftVersion++; recoveredDraft = null;
      } else if (draftReceipt && submittedDraftOutcome(snapshot, draftReceipt) !== 'complete') {
        preserveDraft(draftReceipt);
      }
      draftReceipt = null;
      if (previous === 'adaptive-core' && value === 'adaptive-core') {
        // Memory editors were loaded through the earlier connection; never
        // apply them to the new instance until explicitly read back.
        ++sharedEpoch; sharedBusy = false;
        if (sharedSelect.value || sharedItems.length) {
          sharedNeedsReload = true;
          sharedStatus.textContent = 'つなぎ直しました。記憶を読み込み直してね。';
        }
      }
    } else operationError = value === 'adaptive-core'
      ? 'つながりませんでした。Adaptiveの起動を確認してね。' : '切り替えられませんでした。接続設定を確認してね。';
  } catch {
    if (disposed || version !== operationVersion) return;
    operationError = '切り替えられませんでした。一度閉じて、もう一度呼んでね。';
  } finally {
    if (!disposed && version === operationVersion) {
      changing = false;
      await refresh();
    }
  }
}

async function changeVoice(enabled = voiceToggle.checked): Promise<void> {
  if (disposed || changing || composing) return;
  if (enabled && !snapshot?.voice.enabled) fallbackReplyId = lastReply()?.id ?? null;
  sendFocusController?.abort(); sendFocusController = null;
  const version = ++operationVersion;
  changing = true; operationError = '';
  if (!enabled) playback.stop();
  render();
  try {
    if (!await bridge.setVoice(enabled)) operationError = '声の設定を切り替えられませんでした。';
  } catch { if (!disposed) operationError = '声の設定を切り替えられませんでした。'; }
  finally {
    if (!disposed && version === operationVersion) { changing = false; await refresh(); }
  }
}

let lastComposerReport = -Infinity;
function reportComposer(active: boolean): void {
  if (disposed) return;
  const now = performance.now();
  if (active && (!document.hasFocus() || document.activeElement !== input || now - lastComposerReport < 800)) return;
  lastComposerReport = active ? now : -Infinity;
  void bridge.composerActivity(active).catch(() => {});
}

input.addEventListener('focus', () => reportComposer(true));
input.addEventListener('blur', () => reportComposer(false));
window.addEventListener('focus', () => reportComposer(true));
window.addEventListener('blur', () => reportComposer(false));
input.addEventListener('input', event => {
  draftVersion++; render();
  if (event.isTrusted) {
    reportComposer(true);
    if (snapshot?.core.coordinatedVoice) void bridge.manualActivity().catch(() => {});
  }
});
conversation.addEventListener('scroll', updateLatest, { passive: true });
window.addEventListener('resize', updateLatest);
window.addEventListener('resize', updateCompactLayout);
latest.addEventListener('click', () => {
  conversation.scrollTop = conversation.scrollHeight;
  if (document.hasFocus() && document.activeElement === latest) conversation.focus({ preventScroll: true });
  unreadReply = false;
  updateLatest();
});
input.addEventListener('compositionstart', event => { if (event.isTrusted) reportComposer(true); composing = true; render(); });
input.addEventListener('compositionend', () => { composing = false; render(); });
input.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || composing || event.keyCode === 229) return;
  event.preventDefault();
  void submit();
});
form.addEventListener('submit', event => {
  event.preventDefault();
  if (!composing) void submit();
});
cancel.addEventListener('click', () => { void changeConversation('cancel'); });
clear.addEventListener('click', () => { void changeConversation('clear'); });
close.addEventListener('click', () => { void closeConversation(); });
provider.addEventListener('change', () => { void changeProvider(); });
reconnectCore.addEventListener('click', () => { void changeProvider('adaptive-core'); });
restoreDraft.addEventListener('click', () => {
  if (recoveredDraft === null || restoreDraft.disabled) return;
  const current = input.value;
  input.value = recoveredDraft;
  recoveredDraft = current.trim() ? current : null;
  draftVersion++;
  if (document.hasFocus() && document.activeElement === restoreDraft) input.focus({ preventScroll: true });
  render();
});
voiceToggle.addEventListener('change', () => { void changeVoice(); });
quickVoice.addEventListener('click', () => { void changeVoice(!voiceToggle.checked); });
captionToggle.addEventListener('click', () => { captionsEnabled = !captionsEnabled; render(); });
viewButton.addEventListener('click', () => { setView(view === 'compact' ? 'full' : 'compact'); });
options.querySelector(':scope > summary')?.addEventListener('click', event => { if (composing) event.preventDefault(); });
options.addEventListener('toggle', () => { if (options.open) setView('full'); });
const layoutObserver = new ResizeObserver(updateCompactLayout);
layoutObserver.observe(card);
for (const kind of ['display', 'speak', 'model'] as const) {
  initiativeToggles[kind].addEventListener('change', event => {
    if (!event.isTrusted) return;
    void bridge.setInitiative(kind, initiativeToggles[kind].checked).finally(() => { void refresh(); }).catch(() => {});
  });
}
function selectedMemory(): SharedMemory | undefined {
  return sharedItems.find(row => row.id === sharedSelect.value);
}

function displayMemories(items: SharedMemory[]): boolean {
  const prior = selectedMemory();
  const updated = items.find(item => item.id === prior?.id);
  sharedItems = items;
  sharedSelect.length = 1;
  for (const item of items) sharedSelect.add(new Option(item.content.slice(0, 35) + (item.enabled === false ? '（利用停止中）' : ''), item.id));
  sharedSelect.value = updated?.id ?? '';
  if (prior && updated?.revision !== prior.revision) sharedText.value = updated?.content ?? '';
  sharedNeedsReload = false;
  return !!prior && !updated;
}

async function manageShared(run: (isCurrent: () => boolean) => Promise<void>, failure: string): Promise<void> {
  if (sharedBusy || changing || snapshot?.provider !== 'adaptive-core') return;
  const epoch = sharedEpoch;
  const isCurrent = () => !disposed && sharedEpoch === epoch && snapshot?.provider === 'adaptive-core';
  sharedBusy = true; render();
  try { await run(isCurrent); }
  catch { if (isCurrent()) sharedStatus.textContent = failure; }
  finally { if (isCurrent()) { sharedBusy = false; render(); } }
}

sharedLoad.addEventListener('click', () => void manageShared(async isCurrent => {
  const items = await bridge.listSharedMemories();
  if (!isCurrent()) return;
  if (!items) throw new Error('Shared list unavailable');
  sharedStatus.textContent = displayMemories(items) ? '選んだ記憶は見つかりませんでした。' : '読み込みました。';
}, '記憶を読み込めませんでした。'));
sharedSelect.addEventListener('change', () => {
  sharedText.value = selectedMemory()?.content ?? '';
  sharedStatus.textContent = '';
  render();
});
sharedText.addEventListener('input', render);

function markConflict(): void {
  sharedNeedsReload = true;
  sharedStatus.textContent = '別の場所で更新されています。記憶を読み込み直してね。';
}

sharedSave.addEventListener('click', () => void manageShared(async isCurrent => {
  if (sharedNeedsReload || !sharedText.value.trim()) return;
  const item = selectedMemory();
  const outcome = await bridge.saveSharedMemory(sharedText.value, item?.id ?? null, item?.revision ?? null);
  if (!isCurrent()) return;
  if (outcome === 'conflict') { markConflict(); return; }
  if (outcome !== 'saved') throw new Error('Shared save failed');
  sharedItems = []; sharedSelect.length = 1; sharedText.value = '';
  sharedStatus.textContent = '共有記憶に保存しました。';
}, '記憶を保存できませんでした。'));
sharedUse.addEventListener('click', () => void manageShared(async isCurrent => {
  const item = selectedMemory();
  if (sharedNeedsReload || typeof item?.enabled !== 'boolean' || sharedText.value !== item.content) return;
  const enabled = !item.enabled;
  const outcome = await bridge.setSharedMemoryEnabled(item.id, item.revision, item.content, enabled);
  if (!isCurrent()) return;
  if (outcome === 'conflict') { markConflict(); return; }
  if (outcome !== 'saved') throw new Error('Shared use update failed');
  // Do not reuse a stale revision if the write succeeded but the refresh failed.
  sharedNeedsReload = true;
  try {
    const items = await bridge.listSharedMemories();
    if (isCurrent() && items) displayMemories(items);
  } catch { /* Keep the write result, but require a fresh revision. */ }
  if (isCurrent()) sharedStatus.textContent = sharedNeedsReload ? '変更しました。記憶を読み込み直してね。'
    : enabled ? 'この記憶の利用を再開しました。' : 'この記憶の利用を止めました。';
}, '記憶の利用設定を変更できませんでした。'));
sharedManage.addEventListener('click', event => {
  if (!event.isTrusted || sharedManage.hidden) return;
  void manageShared(async isCurrent => {
    const opened = await bridge.openSharedMemorySettings();
    if (isCurrent()) sharedStatus.textContent = opened ? '' : '同じAdaptiveを開けません。CoreとWebの起動を確認してね。';
  }, '同じAdaptiveを開けません。CoreとWebの起動を確認してね。');
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.isComposing || composing || event.keyCode === 229) return;
  event.preventDefault();
  if (options.open) {
    const focusedSetting = options.contains(document.activeElement);
    options.open = false;
    if (focusedSetting && document.hasFocus()) options.querySelector<HTMLElement>(':scope > summary')?.focus({ preventScroll: true });
    return;
  }
  void closeConversation();
});

// showInactive must leave the user's current application focused. Wait for the
// first actual focus of this window before placing the caret in the composer.
window.addEventListener('focus', () => {
  if (document.activeElement === document.body || document.activeElement === document.documentElement) input.focus();
}, { once: true });

const unsubscribe = bridge.onChanged(value => {
  if (disposed) return;
  requestVersion++;
  snapshot = value;
  if (value.status === 'error' || value.voice?.status === 'error' || !value.voice?.enabled) playback.stop();
  reconcileDraft();
  render();
});
const unsubscribeSpeech = bridge.onSpeech(packet => {
  if (disposed || !Number.isSafeInteger(packet.id) || packet.id <= voiceRevision) return;
  voiceRevision = packet.id;
  if (changing || !snapshot?.voice?.enabled || snapshot.status === 'error') return;
  if (packet.initiative === true) {
    void playback.prepare().then(ready => {
      if (disposed || changing || voiceRevision !== packet.id || !snapshot?.voice?.enabled || !snapshot.initiative?.speak) return;
      if (!ready) { void bridge.reportVoice(packet.id, 'error').catch(() => {}); return; }
      return playback.play(packet);
    });
  } else void playback.play(packet);
});
const unsubscribeSpeechStop = bridge.onSpeechStop((id, confirm) => {
  if (disposed || !Number.isSafeInteger(id) || id < voiceRevision) return;
  voiceRevision = id;
  const silence = playback.stop();
  if (confirm === true) void silence.then(stopped => stopped && bridge.voiceSilent(id)).catch(() => {});
});
window.addEventListener('unload', () => {
  disposed = true;
  layoutObserver.disconnect();
  sendFocusController?.abort(); sendFocusController = null;
  requestVersion++;
  operationVersion++;
  unsubscribe();
  unsubscribeSpeech(); unsubscribeSpeechStop(); playback.dispose();
}, { once: true });
render();
void refresh();
