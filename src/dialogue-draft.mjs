/** The composer owns an unsent recovery copy; it never sends or persists it. */
/** @param {{provider:string,status:string,messages: Array<{id:string, role:string, text:string}>,delivery?:string|null}|null} snapshot
 * @param {{source:string,provider:string,seen:Set<string>}} draft */
export function submittedDraftOutcome(snapshot, draft) {
  if (!snapshot || snapshot.provider !== draft.provider || snapshot.status === 'pending') return null;
  const index = snapshot.messages.findIndex(row => row.role === 'user' && row.text === draft.source.trim() && !draft.seen.has(row.id));
  if (index < 0) return null;
  if (snapshot.messages[index + 1]?.role === 'assistant') return 'complete';
  // Old Core and unknown IPC outcomes must never be labeled unsent.
  return snapshot.status === 'error' && snapshot.delivery === 'not-sent' ? 'not-sent' : 'uncertain';
}

/** @param {{source:string,clearedAt:number|null}} draft
 * @param {{input:string,version:number,composing:boolean}} composer */
export function recoveredDraftPlacement(draft, composer) {
  if (!composer.composing && composer.input === draft.source) return 'present';
  if (!composer.composing && composer.input === '' && draft.clearedAt === composer.version) return 'restore';
  return 'keep-separately';
}
