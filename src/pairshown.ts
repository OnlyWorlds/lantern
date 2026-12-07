// A generic pair (a Pin's element_type and element_id) is one link to keel: a conflict card shows a
// moved column with the other beside it, so "Yours" and "Changed elsewhere" each name the target.
// "Yours" is what Keep mine lands: it sends the row's values against keel's stored pair, so a column
// the row did not write is the stored one, never the one the row's own copy held.
import { isEmptyValue } from './schema';

const PAIR_COLUMNS: Record<string, readonly [string, string]> = {
  element_type: ['element_type', 'element_id'],
  element_id: ['element_type', 'element_id'],
};

/** The pair as a card line, "<target's name> (<type>)", or undefined for a field that is not a pair's. */
export function pairShown(field: string, el: Record<string, unknown>, name: (id: string) => string): string | undefined {
  const pair = PAIR_COLUMNS[field];
  if (!pair) return undefined;
  const [t, i] = pair;
  const kind = isEmptyValue(el[t]) ? 'no type' : String(el[t]);
  const target = isEmptyValue(el[i]) ? 'no target' : name(String(el[i]));
  return `${target} (${kind})`;
}

/** A card's rows for the moved fields: a pair's two columns are one row, under the first met. */
export function cardRows(moved: readonly string[]): string[] {
  return moved.filter((f, i) => {
    const pair = PAIR_COLUMNS[f];
    return !pair || !moved.slice(0, i).some((g) => pair.includes(g));
  });
}

/** A conflict card's two lines for a moved pair column, or undefined for a field that is not a pair's. */
export function pairSides(field: string, values: Record<string, unknown>, current: Record<string, unknown>, name: (id: string) => string): { yours: string; theirs: string } | undefined {
  const yours = pairShown(field, { ...current, ...values }, name);
  const theirs = pairShown(field, current, name);
  return yours === undefined || theirs === undefined ? undefined : { yours, theirs };
}
