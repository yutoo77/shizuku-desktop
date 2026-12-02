import { contextBridge, ipcRenderer } from 'electron';
import { isDesktopReaction } from './core-performance.mjs';
import type { DialoguePresentation } from './dialogue-window';
import type { AttentionSide } from './presence-motion';
import type { PointerGaze } from './pointer-gaze';
contextBridge.exposeInMainWorld('companion', {
  onPointerGaze: (callback: (gaze: PointerGaze | null) => void) => {
    const listener = (_event: unknown, gaze: { x?: unknown; y?: unknown } | null) => {
      if (gaze === null) { callback(null); return; }
      if (gaze && typeof gaze.x === 'number' && typeof gaze.y === 'number'
        && Math.abs(gaze.x) <= 1 && Math.abs(gaze.y) <= 1) callback({ x: gaze.x, y: gaze.y });
    };
    ipcRenderer.on('avatar:pointer-gaze', listener);
    return () => ipcRenderer.removeListener('avatar:pointer-gaze', listener);
  },
  onTouchMode: (callback: (state: { active: boolean; revision: number; react?: boolean; direct?: boolean }) => void) => {
    const listener = (_event: unknown, state: { active?: unknown; revision?: unknown; react?: unknown; direct?: unknown } | null) => {
      if (state && typeof state.active === 'boolean' && typeof state.revision === 'number'
        && Number.isSafeInteger(state.revision) && state.revision > 0) {
        callback({ active: state.active, revision: state.revision, react: !state.active && state.react === true,
          direct: state.active && state.direct === true });
      }
    };
    ipcRenderer.on('avatar:touch-mode', listener);
    return () => ipcRenderer.removeListener('avatar:touch-mode', listener);
  },
  submitTouchShape: (revision: number, rects: Array<{ x: number; y: number; width: number; height: number }>) => ipcRenderer.invoke('avatar:touch-shape', revision, rects),
  touchPointer: (revision: number, point: { x: number; y: number }) => ipcRenderer.send('avatar:touch-pointer', revision, point),
  touchDrag: (revision: number, kind: 'start' | 'move' | 'end' | 'cancel', point?: { x: number; y: number }) =>
    ipcRenderer.send('avatar:touch-drag', revision, kind, point),
  touchMenu: (revision: number, point: { x: number; y: number }) => ipcRenderer.send('avatar:touch-menu', revision, point),
  cancelTouch: (revision: number) => ipcRenderer.send('avatar:touch-cancel', revision),
  onMouth: (callback: (state: {vowel: 'aa'|'ih'|'ou'|'ee'|'oh'|null; weight: number}) => void) => {
    const listener = (_event: unknown, state: {vowel?: unknown; weight?: unknown} | null) => {
      if (!state || typeof state.weight !== 'number' || !Number.isFinite(state.weight) || state.weight < 0 || state.weight > 1) return;
      const vowel = state.vowel;
      if (vowel !== null && vowel !== 'aa' && vowel !== 'ih' && vowel !== 'ou' && vowel !== 'ee' && vowel !== 'oh') return;
      callback({ vowel, weight: vowel === null ? 0 : state.weight });
    };
    ipcRenderer.on('avatar:mouth', listener);
    return () => ipcRenderer.removeListener('avatar:mouth', listener);
  },
  onPresence: (callback: (state: { facing: 'left' | 'right'; quiet: boolean }) => void) => {
    const listener = (_event: unknown, state: { facing?: unknown; quiet?: unknown } | null) => {
      if (state && (state.facing === 'left' || state.facing === 'right') && typeof state.quiet === 'boolean') callback({ facing: state.facing, quiet: state.quiet });
    };
    ipcRenderer.on('avatar:presence', listener);
    return () => ipcRenderer.removeListener('avatar:presence', listener);
  },
  onSeatRequest: (callback: (revision: number | null) => void) => {
    const listener = (_event: unknown, revision: unknown) => {
      if (revision === null || (typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0)) callback(revision);
    };
    ipcRenderer.on('avatar:seat-request', listener);
    return () => ipcRenderer.removeListener('avatar:seat-request', listener);
  },
  submitSeatAnchor: (revision: number, point: { x: number; y: number }) => ipcRenderer.send('avatar:seat-anchor', revision, point),
  onPosture: (callback: (posture: 'standing' | 'sitting') => void) => {
    const listener = (_event: unknown, posture: unknown) => {
      if (posture === 'standing' || posture === 'sitting') callback(posture);
    };
    ipcRenderer.on('avatar:posture', listener);
    return () => ipcRenderer.removeListener('avatar:posture', listener);
  },
  getModel: () => ipcRenderer.invoke('model:read'),
  getTextureQuality: () => ipcRenderer.invoke('model:quality'),
  onCalled: (callback: (expiresAt: number, facing?: AttentionSide) => void) => {
    const listener = (_event: unknown, expiresAt: unknown, facing: unknown) => {
      if (typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt - Date.now() <= 1200) {
        callback(expiresAt, facing === 'left' || facing === 'right' ? facing : undefined);
      }
    };
    ipcRenderer.on('avatar:called', listener);
    return () => ipcRenderer.removeListener('avatar:called', listener);
  },
  onDialoguePresentation: (callback: (state: DialoguePresentation) => void) => {
    const listener = (_event: unknown, state: {phase?: unknown; reaction?: unknown; facing?: unknown; expires?: unknown} | null) => {
      if (!state || typeof state.expires !== 'number' || !Number.isFinite(state.expires)) return;
      const { phase, facing, expires } = state;
      if (phase === 'idle') { callback({ phase, reaction: null, expires }); return; }
      if (phase !== 'listening' && phase !== 'thinking' && phase !== 'responding' && phase !== 'speaking' && phase !== 'settling') return;
      const remaining = expires - Date.now();
      if (remaining <= 0 || remaining > 600) return;
      const reaction = (phase === 'responding' || phase === 'speaking') && isDesktopReaction(state.reaction) ? state.reaction : null;
      callback({ phase, reaction, expires, ...(facing === 'left' || facing === 'right' ? { facing } : {}) });
    };
    ipcRenderer.on('avatar:dialogue-presentation', listener);
    return () => ipcRenderer.removeListener('avatar:dialogue-presentation', listener);
  },
  onMoveMode: (callback: (state: {active: boolean; revision: number}) => void) => {
    const listener = (_event: unknown, state: {active: boolean; revision: number}) => callback(state);
    ipcRenderer.on('avatar:move-mode', listener);
    return () => ipcRenderer.removeListener('avatar:move-mode', listener);
  },
  submitMoveShape: (revision: number, rects: Array<{x: number; y: number; width: number; height: number}>) => ipcRenderer.invoke('avatar:move-shape', revision, rects),
  onPointerPlacement: (callback: (active: boolean) => void) => {
    const listener = (_event: unknown, active: boolean) => callback(active);
    ipcRenderer.on('avatar:pointer-placement', listener);
    return () => ipcRenderer.removeListener('avatar:pointer-placement', listener);
  },
  movePointer: (revision: number, kind: 'start'|'move'|'end'|'cancel', point?: {x: number; y: number}) => ipcRenderer.send('avatar:move-pointer', revision, kind, point),
  ready: (state: {ok: boolean; error?: string; recovering?: boolean; loading?: boolean}) => ipcRenderer.send('avatar:ready', state),
  onVisibility: (callback: (visible: boolean) => void) => {
    const listener = (_event: unknown, visible: boolean) => callback(visible);
    ipcRenderer.on('avatar:visibility', listener);
    return () => ipcRenderer.removeListener('avatar:visibility', listener);
  },
  onModelChanged: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on('model:changed', listener);
    return () => ipcRenderer.removeListener('model:changed', listener);
  },
  onStatusChanged: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on('controls:changed', listener);
    return () => ipcRenderer.removeListener('controls:changed', listener);
  },
  action: (action: string) => ipcRenderer.invoke('controls:action', action),
  getStatus: () => ipcRenderer.invoke('controls:status'),
});
