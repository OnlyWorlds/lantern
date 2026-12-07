// A generic pair (a Pin's element_type and element_id) is one link to keel: a conflict card shows a
// moved column with the other beside it, so "Yours" and "Changed elsewhere" each name the target.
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
