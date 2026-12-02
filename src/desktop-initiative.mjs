/** @typedef {{display:boolean, speak:boolean, model:boolean}} InitiativePrefs */
/** @typedef {{enabled:boolean, display:boolean, speak:boolean, paused:boolean, model_planning:boolean, local_minute:number, quiet_start:number, quiet_end:number}} InitiativeOptions */
/** @typedef {{action:'wait'}|{action:'pending',plan:string,retryMs:number}|{action:'suggest',display:string|null,speech:string|null}} InitiativeDecision */

export const INITIATIVE_OFF = Object.freeze({ display: false, speak: false, model: false });
const TOKEN = /^[a-f0-9]{32}$/u;
const WAIT = /** @type {const} */ ({ action: 'wait' });

/** @param {InitiativePrefs} prefs @param {{voiceReady:boolean, modelAllowed:boolean, now?:Date}} state @returns {InitiativeOptions|null} */
export function initiativeOptions(prefs, { voiceReady, modelAllowed, now = new Date() }) {
  const speak = prefs.speak && voiceReady;
  const local = now.getHours() * 60 + now.getMinutes();
  if ((!prefs.display && !speak) || !Number.isInteger(local) || local < 8 * 60 || local >= 22 * 60) return null;
  return { enabled: true, display: prefs.display, speak, paused: false, model_planning: prefs.model && modelAllowed,
    local_minute: local, quiet_start: 22 * 60, quiet_end: 8 * 60 };
}

/** @param {unknown} value @returns {InitiativeDecision} */
export function initiativeDecision(value) {
  if (!value || typeof value !== 'object') return WAIT;
  const { action, plan_offer, display_offer, speech_offer, retry_after_ms } = /** @type {Record<string,unknown>} */ (value);
  if (action === 'pending' && typeof plan_offer === 'string' && TOKEN.test(plan_offer)) {
    return { action: 'pending', plan: plan_offer, retryMs: typeof retry_after_ms === 'number' && Number.isFinite(retry_after_ms)
      ? Math.min(4000, Math.max(1000, Math.round(retry_after_ms))) : 1000 };
  }
  if (action === 'suggest') {
    const display = typeof display_offer === 'string' && TOKEN.test(display_offer) ? display_offer : null;
    const speech = typeof speech_offer === 'string' && TOKEN.test(speech_offer) ? speech_offer : null;
    if (display || speech) return { action, display, speech };
  }
  return WAIT;
}

/** @param {unknown} value */
export function initiativeLine(value) {
  if (typeof value !== 'string' || value.trim() !== value || !value || Array.from(value).length > 160 ||
      /[\p{Cc}\p{Cf}<>]|https?:\/\//iu.test(value)) return null;
  return value;
}
