// What this phone keeps of a world beside its database: every `lantern-<what>-<world id>` in
// localStorage (the words not yet kept, a sort's answer, tonight, notes, the calendar…). Swept by
// the id's place in the name, not from a list: the list missed two that held a person's words.

const removed = new Set<string>();

/** Every one of the world's own keys gone, whatever they are for. */
export function forgetOnPhone(worldId: string): void {
  removed.add(worldId);
  try {
    const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i));
    for (const k of keys) if (k?.startsWith('lantern-') && k.endsWith(`-${worldId}`)) localStorage.removeItem(k);
  } catch {
    /* storage refused: there is nothing of the world in it */
  }
}

/** The world is on this phone again. */
export function onPhoneAgain(worldId: string): void {
  removed.delete(worldId);
}

/** Taken off this phone while something was still under way for it (a sort's answer, a run's step): nothing more is kept. */
export function takenOff(worldId: string): boolean {
  return removed.has(worldId);
}
