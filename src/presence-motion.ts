import type { DialoguePresentation } from './dialogue-window';

type Phase = DialoguePresentation['phase'];
export type AttentionSide = 'left' | 'right';

// Head pitch, yaw, roll, chest pitch, and normalised gaze offsets (x, y).
export type PresencePose = [number, number, number, number, number, number];
export const REST: Readonly<PresencePose> = [0, 0, 0, 0, 0, 0];
const BLINK_BEATS = [3.6, 9.7, 14.3, 21.1];

export const PHASE_LIMIT_MS: Readonly<Record<Exclude<Phase, 'idle'>, number>> = {
  listening: 14_000,
  thinking: 150_000,
  responding: 2080,
  speaking: 180_000,
  settling: 440,
};

/** Compose small, bounded offsets. Desktop attention never supplies a world-space target. */
export function dialoguePose(phase: Phase, side: AttentionSide | null, mouthWeight: number): Readonly<PresencePose> {
  const direction = side === 'left' ? -1 : side === 'right' ? 1 : 0;
  switch (phase) {
    case 'listening': return [.027, direction * .14, direction * .028, .026, direction * .14, .035];
    case 'thinking': return [.081, direction * .074, direction * .031, .013, direction * .09, -.14];
    case 'responding': return [-.013, direction * .12, direction * .016, .037, direction * .12, .035];
    case 'speaking': return [-.02 + .025 * mouthWeight, direction * .12, direction * .015,
      .029 + .017 * mouthWeight, direction * .12, .038];
    default: return REST;
  }
}

// Long rests between small changes. Stagger the blink and posture rhythms so
// the same nod and blink do not repeat together on every idle cycle.
export function idlePose(seconds: number, pose: PresencePose): number {
  const drift = seconds % 47;
  const first = drift >= 8 && drift <= 10.8;
  const second = drift >= 23 && drift <= 26.6;
  const glance = drift >= 37 && drift <= 39.4;
  const pace = first ? (drift - 8) / 2.8 : second ? (drift - 23) / 3.6 : glance ? (drift - 37) / 2.4 : 0;
  const shift = Math.sin(Math.PI * pace) ** 2;
  const direction = first || glance ? 1 : -1;
  pose[0] = (glance ? .014 : -.012) * shift;
  pose[1] = direction * (glance ? .025 : .048) * shift;
  pose[2] = direction * (glance ? .009 : .024) * shift;
  pose[3] = .005 * Math.sin(seconds * 1.25) + (glance ? .009 : .021) * shift;
  pose[4] = direction * (glance ? .052 : .085) * shift;
  pose[5] = (glance ? -.065 : -.035) * shift;

  const clock = seconds % 24.3;
  for (const blink of BLINK_BEATS) {
    const beat = (clock - blink) / .18;
    if (beat > 0 && beat < 1) return Math.sin(Math.PI * beat);
  }
  return 0;
}
