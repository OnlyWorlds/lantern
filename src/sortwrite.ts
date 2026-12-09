// The morning after's write run: a fixed plan done step by step, the step kept after each, so a
// retry resumes where it stopped and nothing is made or appended twice (the sort gate). Its
// own module so the tests drive the loop the screen runs, not a copy of it (the merge gate).
import { SORTED, type Write } from './sortplan';
import type { WorldSession } from './world';
import { uuid7 } from './uuid7';
import { sealText } from './knownof';

/** The plan as it is fixed: each create gets its id and key now, kept with the plan, never at send time. */
export function fixPlan(writes: Write[]): Write[] {
  return writes.map((w) => (w.op === 'create' && !w.id ? { ...w, id: uuid7(), idempotencyKey: uuid7() } : w));
}

export interface WriteRun {
  plan: Write[];
  notes: string[];
  step?: number;
}

/** The element a write is for: an edit's id, or each create its own. */
const elementOf = (w: Write, i: number) => (w.op === 'create' ? `create:${w.id ?? i}` : w.id);

/** How many elements the plan writes (one element's writes split by seal count once). */
export function planElements(plan: Write[]): number {
  return new Set(plan.map(elementOf)).size;
}

/** The run's progress by element, the notes after: an element is done when its last write is. */
export function planProgress(plan: Write[], notes: string[], step: number): { done: number; total: number } {
  const last = new Map<string, number>();
  plan.forEach((w, i) => last.set(elementOf(w, i), i));
  const done = [...last.values()].filter((i) => i < step).length + Math.max(0, Math.min(step - plan.length, notes.length));
  return { done, total: last.size + notes.length };
}

/**
 * Runs `k` from its step to the end, calling `save` after each step. Returns how many planned elements
 * were found gone, and how many wait with a delete of them the person made (sent if keel refuses it).
 */
export async function runWrites(s: WorldSession, k: WriteRun, save: () => void): Promise<{ gone: number; held: number }> {
  const steps = k.plan.length + k.notes.length;
  const goneIds = new Set<string>();
  const heldIds = new Set<string>();
  while ((k.step ?? 0) < steps) {
    const i = k.step ?? 0;
    if (i < k.plan.length) {
      const w = k.plan[i];
      if (w.op === 'create') await s.create(w.type, w.values, undefined, w.id && w.idempotencyKey ? { id: w.id, idempotencyKey: w.idempotencyKey } : undefined);
      else {
        // Judged against keel's copy when the plan was fixed, so a change made since is a conflict.
        // The seal read as the plan was fixed; a plan an older build kept has none, and sends none.
        // Removed elsewhere since the plan was fixed: nothing left to add to; the rest goes on. Taken
        // off the screen by a delete still to be answered: the write waits with it.
        const r = await s.editOrHold(w.id, w.values, w.base ?? s.serverCopy(w.id), sealText(w.seal));
        if (r === 'gone') goneIds.add(w.id);
        else if (r === 'held') heldIds.add(w.id);
      }
    } else {
      // The notes are filed, not deleted: every written row points at its note.
      const id = k.notes[i - k.plan.length];
      await s.editOrHold(id, { supertype: SORTED }, s.serverCopy(id), s.writeSeal(id, 'supertype'));
    }
    k.step = i + 1;
    save();
  }
  return { gone: [...goneIds].filter((id) => !heldIds.has(id)).length, held: heldIds.size };
}
