import { Avatar, type AvatarDiagnostics } from './avatar';
import type { AttentionSide } from './presence-motion';

declare global {
  interface Window {
    /** Read-only inspection surface for local acceptance checks; no IPC methods. */
    __diagnostics: AvatarDiagnostics;
  }
}

const canvas = document.getElementById('avatar');
let avatar: Avatar | null = null;
let disposed = false;
let revision = 0;
let loading = false;
let windowVisible = true;
let moveActive = false;
let moveRevision = 0;
let moveEnding = false;
let touchRevision: number | null = null;
let touchFrozen = false;
let directTouch = false;
let touchPress: { id: number; x: number; y: number; dragging: boolean } | null = null;
let pointerPlacing = false;
let pointerId: number | null = null;
let pendingCall: { revision: number; expires: number; facing?: AttentionSide } | null = null;
let pendingSeat: number | null = null;
const unsubscribers: Array<() => void> = [];

function trySeat(): void {
  const state = avatar?.diagnostics;
  if (pendingSeat === null || disposed || loading || !state?.loaded || !state.visible || state.contextLost || state.moving
    || state.changingPosture || state.changingFacing || state.posture !== 'sitting' || !state.seatAnchor) return;
  const request = pendingSeat;
  pendingSeat = null;
  window.companion.submitSeatAnchor(request, state.seatAnchor);
}

function publishAvailability(): void {
  if (disposed || !avatar) return;
  const { contextLost, loaded, error } = avatar.diagnostics;
  window.companion.ready({
    ok: !contextLost && !loading && loaded,
    loading,
    recovering: contextLost,
    error: error ?? (contextLost ? '描画の復旧を待っています。' : loading ? 'モデルを読み込んでいます。' : undefined),
  });
}

function onContextAvailabilityChanged(available: boolean): void {
  if (disposed) return;
  pendingCall = null;
  pendingSeat = null;
  if (!available) { cancelMoveMode(); cancelTouchMode(); }
  // A replacement model may still be parsing. Keep native actions unavailable
  // until that load's current revision completes, even if the GPU returns first.
  if (!available || !loading) publishAvailability();
}

function reportError(error: unknown): void {
  pendingCall = null;
  pendingSeat = null;
  cancelMoveMode();
  cancelTouchMode();
  const message = error instanceof Error ? error.message : 'モデルを表示できませんでした。';
  if (avatar) avatar.diagnostics.error = message;
  if (avatar) publishAvailability();
  else window.companion.ready({ ok: false, loading: false, error: message });
}

async function reload(): Promise<void> {
  pendingCall = null;
  pendingSeat = null;
  const current = ++revision;
  loading = true;
  cancelMoveMode();
  cancelTouchMode();
  avatar?.clear();
  publishAvailability();
  try {
    const [buffer, textureQuality] = await Promise.all([
      window.companion.getModel(), window.companion.getTextureQuality(),
    ]).catch(() => {
      // Electron's rejected-IPC wrapper is an implementation detail, not useful
      // recovery guidance in the tray or the small controls window.
      throw new Error('VRMを読めません。通知領域から選び直してください。');
    });
    if (disposed || current !== revision || !avatar) return;
    if (textureQuality !== 'original' && textureQuality !== 'compact') {
      throw new Error('画像の設定を確認できませんでした。アプリを再起動してください。');
    }
    if (!buffer) {
      avatar.clear();
      reportError(new Error('利用条件を確認したVRMを選んでください。'));
      return;
    }
    await avatar.load(buffer, textureQuality);
  } catch (error) {
    if (!disposed && current === revision) reportError(error);
  } finally {
    if (!disposed && current === revision) {
      loading = false;
      publishAvailability();
    }
  }
}

function updateVisibility(): void {
  if (!windowVisible) { pendingCall = null; pendingSeat = null; }
  if (!windowVisible || document.hidden) { cancelMoveMode(); cancelTouchMode(); }
  avatar?.setVisible(windowVisible && !document.hidden);
  tryStartCall();
  trySeat();
}

function tryStartCall(): void {
  if (!pendingCall) return;
  if (disposed || pendingCall.revision !== revision || Date.now() > pendingCall.expires) {
    pendingCall = null;
    return;
  }
  // Native showInactive and document.visibilitychange can arrive separately.
  // Retain only one brief request until the page is ready to draw it.
  if (!windowVisible || document.hidden || moveActive || touchFrozen || loading || !avatar?.diagnostics.loaded || avatar.diagnostics.contextLost) return;
  const facing = pendingCall.facing;
  pendingCall = null;
  avatar.call(facing);
}

function releasePointer(): void {
  const captured = pointerId;
  pointerId = null;
  document.body.classList.remove('move-dragging');
  if (captured !== null && canvas instanceof HTMLCanvasElement && canvas.hasPointerCapture(captured)) {
    canvas.releasePointerCapture(captured);
  }
}

function clearMoveMode(): void {
  moveActive = false;
  moveEnding = false;
  releasePointer();
  document.body.classList.remove('move-mode');
  avatar?.exitMoveMode();
}

function finishMove(kind: 'end' | 'cancel', event?: PointerEvent): void {
  if (!moveActive || moveEnding) return;
  moveEnding = true;
  releasePointer();
  const point = event ? { x: event.screenX, y: event.screenY } : undefined;
  if (kind === 'end') window.companion.movePointer(moveRevision, 'move', point);
  window.companion.movePointer(moveRevision, kind, point);
  // Keep the pose frozen until main has restored the ordinary transparent window.
}

function cancelMoveMode(): void {
  finishMove('cancel');
}

function cancelTouchMode(): void {
  if (touchRevision !== null) window.companion.cancelTouch(touchRevision);
}

function clearTouchMode(): void {
  const pressed = touchPress;
  touchRevision = null;
  touchPress = null;
  directTouch = false;
  document.body.classList.remove('touch-mode', 'touch-dragging');
  if (pressed?.dragging && canvas instanceof HTMLCanvasElement && canvas.hasPointerCapture(pressed.id)) {
    canvas.releasePointerCapture(pressed.id);
  }
  if (avatar) avatar.diagnostics.touchReady = false;
  if (touchFrozen && !moveActive && !pointerPlacing) avatar?.exitMoveMode();
  touchFrozen = false;
}

async function updateTouchMode(state: {active: boolean; revision: number; react?: boolean; direct?: boolean}): Promise<void> {
  if (disposed) return;
  if (!state.active) {
    if (state.revision !== touchRevision) return;
    clearTouchMode();
    if (state.react) avatar?.touch();
    tryStartCall();
    return;
  }
  touchRevision = state.revision;
  directTouch = state.direct === true;
  const ready = !loading && windowVisible && !document.hidden && avatar?.diagnostics.loaded
    && !avatar.diagnostics.contextLost && !avatar.diagnostics.quiet && !avatar.diagnostics.reducedMotion
    && !avatar.diagnostics.changingPosture && !avatar.diagnostics.changingFacing
    && avatar.diagnostics.dialoguePhase === 'idle' && !avatar.diagnostics.reacting
    && !moveActive && !pointerPlacing && pendingSeat === null;
  if (!ready || !avatar) { cancelTouchMode(); return; }
  try {
    touchFrozen = true;
    const shape = avatar.enterMoveMode();
    document.body.classList.add('touch-mode');
    const accepted = await window.companion.submitTouchShape(state.revision, shape);
    if (disposed || state.revision !== touchRevision) return;
    if (accepted) avatar.diagnostics.touchReady = true;
    else cancelTouchMode();
  } catch {
    if (!disposed && state.revision === touchRevision) cancelTouchMode();
  }
}

async function updateMoveMode(state: {active: boolean; revision: number}): Promise<void> {
  if (disposed || state.revision < moveRevision) return;
  if (state.revision === moveRevision && state.active === moveActive) return;
  clearMoveMode();
  moveRevision = state.revision;
  if (!state.active) return;
  pendingCall = null;
  pendingSeat = null;
  moveActive = true;
  const current = moveRevision;
  try {
    if (!avatar) throw new Error('しずくを準備できませんでした。');
    const shape = avatar.enterMoveMode();
    document.body.classList.add('move-mode');
    const accepted = await window.companion.submitMoveShape(current, shape);
    if (disposed || current !== moveRevision || !moveActive) return;
    if (!accepted) finishMove('cancel');
  } catch (error) {
    if (disposed || current !== moveRevision || !moveActive) return;
    if (avatar) avatar.diagnostics.error = error instanceof Error ? error.message : '移動を始められませんでした。';
    finishMove('cancel');
  }
}

function onPointerDown(event: PointerEvent): void {
  if (touchFrozen) {
    if (!touchPress?.dragging) {
      touchPress = event.isTrusted && event.isPrimary && event.button === 0
        ? { id: event.pointerId, x: event.screenX, y: event.screenY, dragging: false } : null;
    }
    return;
  }
  if (!moveActive || moveEnding || pointerId !== null || event.button !== 0 || !event.isPrimary) return;
  if (!(canvas instanceof HTMLCanvasElement)) return;
  event.preventDefault();
  pointerId = event.pointerId;
  try {
    canvas.setPointerCapture(pointerId);
    document.body.classList.add('move-dragging');
    window.companion.movePointer(moveRevision, 'start', { x: event.screenX, y: event.screenY });
  } catch {
    finishMove('cancel');
  }
}

function onPointerMove(event: PointerEvent): void {
  const pressed = touchPress;
  if (touchRevision !== null && pressed?.id === event.pointerId && event.isTrusted) {
    if (!(event.buttons & 1)) { if (pressed.dragging) cancelTouchMode(); touchPress = null; return; }
    const point = { x: event.screenX, y: event.screenY };
    if (!pressed.dragging && Math.hypot(point.x - pressed.x, point.y - pressed.y) > 6) {
      if (!directTouch || !(canvas instanceof HTMLCanvasElement)) { touchPress = null; return; }
      try { canvas.setPointerCapture(event.pointerId); }
      catch { cancelTouchMode(); touchPress = null; return; }
      pressed.dragging = true;
      document.body.classList.add('touch-dragging');
      window.companion.touchDrag(touchRevision, 'start', { x: pressed.x, y: pressed.y });
    }
    if (pressed.dragging) window.companion.touchDrag(touchRevision, 'move', point);
    return;
  }
  if (!moveActive || moveEnding || event.pointerId !== pointerId) return;
  if ((event.buttons & 1) === 0) {
    finishMove('end', event);
    return;
  }
  event.preventDefault();
  window.companion.movePointer(moveRevision, 'move', { x: event.screenX, y: event.screenY });
}

function onPointerUp(event: PointerEvent): void {
  if (touchRevision !== null && event.isTrusted && touchPress?.id === event.pointerId && touchPress.dragging) {
    touchPress = null;
    window.companion.touchDrag(touchRevision, 'end', { x: event.screenX, y: event.screenY });
    return;
  }
  if (event.pointerId === pointerId) finishMove('end', event);
}

function onPointerCancelled(event: PointerEvent): void {
  if (touchPress?.id === event.pointerId) {
    if (touchPress.dragging) cancelTouchMode();
    touchPress = null;
  }
  if (event.pointerId === pointerId) finishMove('cancel');
}

function onTouchClick(event: MouseEvent): void {
  const press = touchPress;
  touchPress = null;
  if (!touchFrozen || touchRevision === null || !event.isTrusted || event.button !== 0 || event.detail !== 1
    || !press || press.dragging || Math.hypot(event.screenX - press.x, event.screenY - press.y) > 6
    || !(canvas instanceof HTMLCanvasElement)) return;
  const bounds = canvas.getBoundingClientRect();
  window.companion.touchPointer(touchRevision, { x: event.clientX - bounds.left, y: event.clientY - bounds.top });
}

function onTouchContextMenu(event: MouseEvent): void {
  if (!touchFrozen || !directTouch || touchRevision === null || !event.isTrusted
    || event.button !== 2 || touchPress?.dragging || !(canvas instanceof HTMLCanvasElement)) return;
  event.preventDefault();
  const bounds = canvas.getBoundingClientRect();
  window.companion.touchMenu(touchRevision, { x: event.clientX - bounds.left, y: event.clientY - bounds.top });
}

function onWindowInterruption(): void {
  finishMove('cancel');
  cancelTouchMode();
}

try {
  if (!(canvas instanceof HTMLCanvasElement)) throw new Error('描画領域を準備できませんでした。');
  avatar = new Avatar(canvas, onContextAvailabilityChanged, trySeat);
  window.__diagnostics = avatar.diagnostics;
  unsubscribers.push(window.companion.onVisibility(visible => {
    windowVisible = visible;
    updateVisibility();
  }));
  unsubscribers.push(window.companion.onModelChanged(() => { void reload(); }));
  unsubscribers.push(window.companion.onPosture(posture => {
    if (disposed || avatar?.diagnostics.posture === posture) return;
    pendingCall = null;
    pendingSeat = null;
    cancelMoveMode();
    avatar?.setPosture(posture);
  }));
  unsubscribers.push(window.companion.onPresence(state => {
    if (disposed || (avatar?.diagnostics.facing === state.facing && avatar?.diagnostics.quiet === state.quiet)) return;
    pendingCall = null;
    pendingSeat = null;
    cancelMoveMode();
    if (state.quiet) cancelTouchMode();
    avatar?.setPresence(state.facing, state.quiet);
  }));
  unsubscribers.push(window.companion.onSeatRequest(request => {
    pendingSeat = request;
    if (request !== null) { pendingCall = null; trySeat(); }
  }));
  unsubscribers.push(window.companion.onCalled((expiresAt, facing) => {
    if (disposed || loading || !windowVisible || !avatar?.diagnostics.loaded || avatar.diagnostics.contextLost || !Number.isFinite(expiresAt)) return;
    pendingCall = { revision, expires: expiresAt, facing };
    tryStartCall();
  }));
  unsubscribers.push(window.companion.onDialoguePresentation(state => {
    pendingCall = null;
    if (state.phase === 'idle') { avatar?.setDialoguePresentation(state); return; }
    if (disposed || loading || !windowVisible || document.hidden || !avatar?.diagnostics.loaded
      || avatar.diagnostics.contextLost || moveActive || pendingSeat !== null) return;
    avatar.setDialoguePresentation(state);
  }));
  unsubscribers.push(window.companion.onPointerGaze(target => {
    avatar?.setPointerGaze(windowVisible && !document.hidden && !loading && !touchFrozen ? target : null);
  }));
  unsubscribers.push(window.companion.onTouchMode(state => { void updateTouchMode(state); }));
  unsubscribers.push(window.companion.onMouth(state => {
    if (disposed || loading || !windowVisible || document.hidden || !avatar?.diagnostics.loaded
      || avatar.diagnostics.contextLost || moveActive) {
      avatar?.setMouth(null, 0);
      return;
    }
    avatar.setMouth(state.vowel, state.weight);
  }));
  unsubscribers.push(window.companion.onMoveMode(state => { void updateMoveMode(state); }));
  unsubscribers.push(window.companion.onPointerPlacement(active => {
    pointerPlacing = active;
    document.body.classList.toggle('pointer-placement', active);
    try { if (active) avatar?.pauseForPlacement(); else avatar?.exitMoveMode(); }
    catch (error) { reportError(error); }
  }));
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerCancelled);
  canvas.addEventListener('click', onTouchClick);
  canvas.addEventListener('contextmenu', onTouchContextMenu);
  canvas.addEventListener('lostpointercapture', onPointerCancelled);
  window.addEventListener('blur', onWindowInterruption);
  window.addEventListener('resize', onWindowInterruption);
  document.addEventListener('visibilitychange', updateVisibility);
  updateVisibility();
  void reload();
} catch (error) {
  reportError(error);
}

window.addEventListener('beforeunload', () => {
  cancelMoveMode();
  cancelTouchMode();
  disposed = true;
  pendingCall = null;
  pendingSeat = null;
  avatar?.setVisible(false);
  clearMoveMode();
  clearTouchMode();
  revision += 1;
  for (const unsubscribe of unsubscribers) unsubscribe();
  document.removeEventListener('visibilitychange', updateVisibility);
  canvas?.removeEventListener('pointerdown', onPointerDown as EventListener);
  canvas?.removeEventListener('pointermove', onPointerMove as EventListener);
  canvas?.removeEventListener('pointerup', onPointerUp as EventListener);
  canvas?.removeEventListener('pointercancel', onPointerCancelled as EventListener);
  canvas?.removeEventListener('click', onTouchClick as EventListener);
  canvas?.removeEventListener('contextmenu', onTouchContextMenu as EventListener);
  canvas?.removeEventListener('lostpointercapture', onPointerCancelled as EventListener);
  window.removeEventListener('blur', onWindowInterruption);
  window.removeEventListener('resize', onWindowInterruption);
  avatar?.dispose();
}, { once: true });
