import type { DialoguePresentation } from './dialogue-window';
import type { AttentionSide } from './presence-motion';
import type { PointerGaze } from './pointer-gaze';
declare global {
  interface Window {
    companion: {
      getModel(): Promise<ArrayBuffer | null>;
      getTextureQuality(): Promise<'original' | 'compact'>;
      ready(state: {ok: boolean; error?: string; recovering?: boolean; loading?: boolean}): void;
      onVisibility(callback: (visible: boolean) => void): () => void;
      onModelChanged(callback: () => void): () => void;
      onCalled(callback: (expiresAt: number, facing?: AttentionSide) => void): () => void;
      onDialoguePresentation(callback: (state: DialoguePresentation) => void): () => void;
      onPointerGaze(callback: (gaze: PointerGaze | null) => void): () => void;
      onTouchMode(callback: (state: { active: boolean; revision: number; react?: boolean; direct?: boolean }) => void): () => void;
      submitTouchShape(revision: number, rects: Array<{ x: number; y: number; width: number; height: number }>): Promise<boolean>;
      touchPointer(revision: number, point: { x: number; y: number }): void;
      touchDrag(revision: number, kind: 'start' | 'move' | 'end' | 'cancel', point?: { x: number; y: number }): void;
      touchMenu(revision: number, point: { x: number; y: number }): void;
      cancelTouch(revision: number): void;
      onMouth(callback: (state: {vowel: 'aa'|'ih'|'ou'|'ee'|'oh'|null; weight: number}) => void): () => void;
      onPosture(callback: (posture: 'standing' | 'sitting') => void): () => void;
      onPresence(callback: (state: { facing: 'left' | 'right'; quiet: boolean }) => void): () => void;
      onSeatRequest(callback: (revision: number | null) => void): () => void;
      submitSeatAnchor(revision: number, point: { x: number; y: number }): void;
      onStatusChanged(callback: () => void): () => void;
      onMoveMode(callback: (state: {active: boolean; revision: number}) => void): () => void;
      submitMoveShape(revision: number, rects: Array<{x: number; y: number; width: number; height: number}>): Promise<boolean>;
      onPointerPlacement(callback: (active: boolean) => void): () => void;
      movePointer(revision: number, kind: 'start'|'move'|'end'|'cancel', point?: {x: number; y: number}): void;
      action(action: 'show'|'hide'|'reset'|'call'|'touch-once'|'direct-interaction'|'choose-model'|'quit'|'left'|'right'|'up'|'down'|'move-mode'|'pointer-place'|'cancel-placement'|'size-small'|'size-standard'|'size-large'|'stand'|'sit'|'face-left'|'face-right'|'quiet'|'texture-original'|'texture-compact'|'seat-countdown'|'seat-here'|'save-favorite'|'restore-favorite'|'follow-window'|'follow-countdown'|'stop-following'): Promise<void>;
      getStatus(): Promise<{model: string; error: string; shortcuts: boolean; moving: boolean; pointerPlacing: boolean; placementEscape: boolean; loaded: boolean; scale: number; posture: 'standing' | 'sitting'; facing: 'left' | 'right'; quiet: boolean; directEnabled: boolean; textureQuality: 'original' | 'compact'; hasFavorite: boolean; seatCountdown: number; seating: boolean; placementMessage: string; following: boolean; followCountdown: number; followReady: boolean; followMessage: string}>;
    };
  }
}
