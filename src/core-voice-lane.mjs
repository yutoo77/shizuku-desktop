// Local deadlines are derived from request start, never from a server clock.
const HEADROOM_MS = 350;
const RENEW_MS = 1200;

/** @typedef {import('./adaptive-core.mjs').SpeechLeaseGrant} Grant */
/** @typedef {{acquire:(kind:'manual'|'initiative')=>Promise<Grant>,renew:(id:string,signal:AbortSignal)=>Promise<Grant>,release:(id:string)=>Promise<unknown>}} SpeechLane */

/** @param {SpeechLane} lane @param {{onLost:()=>void, clock?:()=>number, wallClock?:()=>number, schedule?:typeof setTimeout, cancel?:typeof clearTimeout}} options */
export function createCoreSpeechTurn(lane, { onLost, clock = () => performance.now(), wallClock = Date.now,
  schedule = setTimeout, cancel = clearTimeout }) {
  let leaseId = null, trusted = false, retired = false, started = false, silence = null, releasing = false;
  let limits = null, renewTimer = null, expiryTimer = null;
  const renewing = new AbortController();
  function remaining() {
    if (!trusted || !limits || retired) return 0;
    return Math.max(0, Math.floor(Math.min(limits.until - clock(), limits.wall - wallClock())));
  }
  function clearTimers() { cancel(renewTimer); cancel(expiryTimer); }
  function lose() {
    if (!trusted || retired) return;
    trusted = false;
    clearTimers();
    renewing.abort();
    onLost();
  }
  function releaseIfSilent() {
    if (!retired || !leaseId || !silence || releasing) return;
    releasing = true;
    const ownId = leaseId;
    void silence.then(confirmed => confirmed ? lane.release(ownId) : null).catch(() => {});
  }
  function arm(grant, began, wallBegan) {
    if (!grant || !/^[a-f0-9]{32}$/u.test(grant.leaseId) || !Number.isSafeInteger(grant.ttlMs) ||
        grant.ttlMs <= HEADROOM_MS || grant.ttlMs > 6000) return false;
    const next = { until: began + grant.ttlMs - HEADROOM_MS, wall: wallBegan + grant.ttlMs - HEADROOM_MS };
    const time = Math.floor(Math.min(next.until - clock(), next.wall - wallClock()));
    if (time <= 0) return false;
    limits = next;
    trusted = true;
    clearTimers();
    expiryTimer = schedule(lose, time);
    renewTimer = schedule(() => { void renew(); }, Math.min(RENEW_MS, Math.max(0, time - 50)));
    return true;
  }
  async function renew() {
    if (!remaining()) { lose(); return; }
    const began = clock(), wallBegan = wallClock();
    try {
      const grant = await lane.renew(leaseId, renewing.signal);
      if (retired) return;
      if (!remaining() || grant?.leaseId !== leaseId || !arm(grant, began, wallBegan)) lose();
    } catch { lose(); }
  }
  /** @param {'manual'|'initiative'} kind */
  async function acquire(kind) {
    if (retired || started) return false;
    started = true;
    const began = clock(), wallBegan = wallClock();
    const grant = await lane.acquire(kind);
    if (!grant || !/^[a-f0-9]{32}$/u.test(grant.leaseId)) return false;
    leaseId = grant.leaseId;
    if (retired) { releaseIfSilent(); return false; }
    return arm(grant, began, wallBegan);
  }
  /** Do not relinquish a slot merely because stop was requested.
   * @param {Promise<boolean>} confirmedSilent */
  function retire(confirmedSilent) {
    if (retired) return;
    retired = true;
    trusted = false;
    clearTimers();
    renewing.abort();
    silence = confirmedSilent;
    releaseIfSilent();
  }
  return Object.freeze({ acquire, remaining, retire, currentId: () => remaining() ? leaseId : null });
}
