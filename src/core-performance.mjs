const GESTURES = Object.freeze(/** @type {const} */ (['none', 'small_nod', 'head_tilt', 'soft_bounce']));
const EXPRESSIONS = Object.freeze(/** @type {const} */ (['none', 'happy', 'relaxed']));
const EMOTIONS = Object.freeze(['neutral', 'happy', 'gentle', 'curious', 'cautious', 'confused']);
const SCENES = Object.freeze(['general', 'casual', 'consultation', 'learning', 'development']);
const INTENTS = Object.freeze(['neutral', 'greeting', 'celebrate', 'surprise', 'reflection', 'empathy',
  'serious', 'agreement', 'explanation', 'curiosity', 'humor']);
const DELIVERIES = Object.freeze(['steady', 'warm', 'subdued', 'animated']);
export const CORE_REACTION_MS = 1640;

/** @typedef {{gesture: typeof GESTURES[number], face: typeof EXPRESSIONS[number], motion: number, expression: number}} DesktopReaction */

/** @param {unknown} value */
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
/** @param {unknown} value @param {number} maximum */
const bounded = (value, maximum) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= maximum;
/** @param {unknown} value */
const scale = value => value === 'less' ? .67 : value === 'more' ? 1.15 : 1;

/** Project finalized Core data into one local, cue-only reaction; never send policy IDs or raw Core data to a renderer.
 * @param {unknown} performance
 * @param {unknown} direction
 * @returns {DesktopReaction | null}
 */
export function projectCoreReaction(performance, direction = null) {
  if (!object(performance) || !EMOTIONS.includes(performance.emotion)
      || !GESTURES.includes(performance.gesture) || !bounded(performance.intensity, 1)) return null;
  if (direction != null && (!object(direction) || !SCENES.includes(direction.scene) || !INTENTS.includes(direction.intent)
      || !bounded(direction.intensity, .72) || (direction.delivery != null && !DELIVERIES.includes(direction.delivery)))) return null;
  const intensity = Math.min(performance.intensity, direction?.intensity ?? .72);
  const policy = direction?.policy;
  const subdued = performance.emotion === 'cautious' || direction?.scene === 'consultation'
    || direction?.intent === 'serious' || direction?.delivery === 'subdued';
  let gesture = performance.gesture;
  if ((subdued && gesture !== 'small_nod') || (policy?.frequency === 'less' && gesture === 'soft_bounce')) gesture = 'none';
  const face = performance.emotion === 'gentle' || (subdued && performance.emotion === 'happy') ? 'relaxed'
    : performance.emotion === 'happy' ? 'happy' : 'none';
  const motion = gesture === 'none' ? 0
    : Math.min(.72, intensity * scale(policy?.motion) * (subdued ? .61 : 1));
  const expression = face === 'none' ? 0
    : Math.min(.28, intensity * .31 * scale(policy?.expression) * (subdued ? .64 : 1));
  return motion > 0 || expression > 0 ? { gesture, face, motion, expression } : null;
}

/** @param {unknown} value @returns {value is DesktopReaction} */
export function isDesktopReaction(value) {
  return object(value) && GESTURES.includes(value.gesture) && EXPRESSIONS.includes(value.face)
    && bounded(value.motion, .72) && bounded(value.expression, .28)
    && (value.gesture === 'none') === (value.motion === 0)
    && (value.face === 'none') === (value.expression === 0)
    && (value.motion > 0 || value.expression > 0);
}

/** @param {DesktopReaction} cue @param {number} elapsedMs */
export function sampleCoreReaction(cue, elapsedMs) {
  const progress = Number.isFinite(elapsedMs) ? Math.min(1, Math.max(0, elapsedMs / CORE_REACTION_MS)) : 1;
  if (progress === 0 || progress === 1) return { progress, done: progress === 1, nod: 0, turn: 0, tilt: 0, chest: 0, expression: 0 };
  const presence = Math.sin(Math.PI * progress) ** 2;
  const beat = Math.min(1, Math.max(0, (progress - .10) / .57));
  const nod = beat > 0 && beat < 1 ? Math.sin(Math.PI * beat) ** 2 : 0;
  const motion = cue.motion;
  return {
    progress, done: false,
    nod: cue.gesture === 'small_nod' ? .096 * nod * motion : cue.gesture === 'soft_bounce' ? -.045 * presence * motion : 0,
    tilt: cue.gesture === 'head_tilt' ? -.093 * presence * motion : 0,
    turn: cue.gesture === 'head_tilt' ? .039 * presence * motion : 0,
    chest: cue.gesture === 'soft_bounce' ? .056 * presence * motion : 0,
    expression: cue.expression * presence,
  };
}
