// The morning after's write run: a fixed plan done step by step, the step kept after each, so a
// retry resumes where it stopped and nothing is made or appended twice (the sort gate). Its
// own module so the tests drive the loop the screen runs, not a copy of it (the merge gate).
import { SORTED, type Write } from './sortplan';
import type { WorldSession } from './world';
import { uuid7 } from './uuid7';
import { sealText } from './knownof';
import { plural } from './dom';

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
 * A delete of the element is in this phone's outbox and may be why it is off the screen, not gone at
 * keel: one waiting or being sent, or one keel refused that still holds the edits it let go (its put-back
 * under way or still to come).
 */
const deleteWaits = (s: WorldSession, id: string) => s.outbox.some((r) => r.id === id && r.op === 'delete' && (r.state !== 'refused' || !!r.letGo?.length));

/**
 * Runs `k` from its step to the end, calling `save` after each step. Returns how many planned elements
 * were found gone (removed elsewhere), and how many were off the screen because a delete of them waits
 * on this phone; nothing is written to either.
 */
export async function runWrites(s: WorldSession, k: WriteRun, save: () => void): Promise<{ gone: number; deleting: number }> {
  const steps = k.plan.length + k.notes.length;
  const goneIds = new Set<string>();
  const deletingIds = new Set<string>();
  while ((k.step ?? 0) < steps) {
    const i = k.step ?? 0;
    if (i < k.plan.length) {
      const w = k.plan[i];
      if (w.op === 'create') await s.create(w.type, w.values, undefined, w.id && w.idempotencyKey ? { id: w.id, idempotencyKey: w.idempotencyKey } : undefined);
      // Removed elsewhere since the plan was fixed, or deleted on this phone and waiting to send: nothing
      // left to add to; the rest goes on.
      else if (!s.get(w.id)) (deleteWaits(s, w.id) ? deletingIds : goneIds).add(w.id);
      // Judged against keel's copy when the plan was fixed, so a change made since is a conflict.
      // The seal read as the plan was fixed; a plan an older build kept has none, and sends none.
      else await s.edit(w.id, w.values, w.base ?? s.serverCopy(w.id), sealText(w.seal));
    } else {
      // The notes are filed, not deleted: every written row points at its note.
      const id = k.notes[i - k.plan.length];
      if (s.get(id)) await s.edit(id, { supertype: SORTED }, s.serverCopy(id), s.writeSeal(id, 'supertype'));
    }
    k.step = i + 1;
    save();
  }
  return { gone: goneIds.size, deleting: deletingIds.size };
}

/**
 * What the run says when it ends, by element (one element's writes split by seal are one change): the
 * changes written, the elements whose delete waits on this phone, the ones removed elsewhere.
 */
export function writtenWords(elements: number, gone: number, deleting: number): string {
  const done = elements - gone - deleting;
  return (
    (done ? `${plural(done, 'change')} written. ` : '') +
    (deleting
      ? deleting === 1
        ? '1 element waits to be deleted on this phone, so nothing was added to it. '
        : `${deleting.toLocaleString('en')} elements wait to be deleted on this phone, so nothing was added to them. `
      : '') +
    (gone ? `${plural(gone, 'element')} had been removed elsewhere, so nothing was added to it. ` : '') +
    'The notes are filed as Sorted.'
  );
}
