// The rows a world's strand draws on its home, from the SDK's reading (schema-dist profiles/strand.md).
// A strand of three names what it begins with, a Character and a Location, each with how it belongs to the
// ones above it; the older strand of five keeps its own words. Which slot is filled, and by which tie, is
// the SDK's answer alone.
import type { OwStrand, OwStrandSlot, OwStrandTie } from '@onlyworlds/sdk';
import { fieldLabel, typeName } from './schema';

export type StrandSlot = 'narrative' | 'event' | 'location' | 'character' | 'now';

export interface StrandRow {
  slot: StrandSlot;
  type: OwStrandSlot['type'];
  id: string;
  name: string;
  /** What it is in the strand, and for a strand of three how it belongs: "Character · takes the lead". */
  words: string;
}

/** The strand of five, in the story's order, each with Atlas's word for it (Atlas's `SLOT_WORD`). */
const FIVE: ReadonlyArray<readonly [StrandSlot, string]> = [
  ['narrative', 'Story'],
  ['event', 'Happening'],
  ['location', 'Where it happened'],
  ['character', 'Hero'],
  ['now', 'Where the hero is now'],
];

/** The strand of three, in Atlas's order: what it begins with, the Character, the Location. */
const THREE: readonly StrandSlot[] = ['narrative', 'event', 'character', 'location'];

const named = (f: { name: string }): string => f.name.trim() || 'Unnamed';

/** A tie as the later of its two rows says it (Atlas's `tieWords`). `from` and `to` are the two slots it joins. */
function tieWords(tie: OwStrandTie, from: OwStrandSlot, to: OwStrandSlot, row: StrandSlot): string {
  if (row === 'character') {
    switch (tie.field) {
      case 'protagonist': return 'takes the lead';
      case 'antagonist': return 'is the antagonist';
      case 'narrator': return 'is the narrator';
      case 'characters': return from.type === 'event' ? 'was involved' : 'plays a part';
    }
  } else {
    switch (tie.field) {
      case 'location': return `${named(from)} is here now`;
      case 'birthplace': return `${named(from)} was born here`;
      case 'founders': return `${named(to)} founded it`;
      case 'locations': return `${named(from)} takes place here`;
    }
  }
  // A link the profile gained since: shown as it stands.
  return `${fieldLabel(tie.field)}: ${named(from)}, ${named(to)}`;
}

/** The strand's filled slots as rows; none for a world with no strand. */
export function strandRows(strand: OwStrand): StrandRow[] {
  if (!strand.ties) {
    return FIVE.flatMap(([slot, word]) => {
      const f = strand[slot];
      if (!f) return [];
      return [{ slot, type: f.type, id: f.id, name: named(f), words: slot === 'now' && strand.same ? `${word}, the same place` : word }];
    });
  }
  const filled = THREE.flatMap((slot) => {
    const f = strand[slot];
    return f ? [{ slot, f }] : [];
  });
  const at = (id: string): number => filled.findIndex((x) => x.f.id === id);
  return filled.map(({ slot, f }, i) => {
    const ties = strand.ties!.filter((t) => at(t.from) >= 0 && at(t.to) >= 0 && Math.max(at(t.from), at(t.to)) === i)
      .map((t) => tieWords(t, filled[at(t.from)].f, filled[at(t.to)].f, slot));
    return { slot, type: f.type, id: f.id, name: named(f), words: [typeName(f.type, { start: true }), ties.join(', ')].filter(Boolean).join(' · ') };
  });
}
