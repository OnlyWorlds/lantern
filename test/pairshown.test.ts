// The conflict card's line for a Pin's pair: the target named beside the type, on both sides.
import { describe, expect, it } from 'vitest';
import { cardRows, pairShown, pairSides } from '../src/pairshown';

const names: Record<string, string> = { L2: 'Tharn', L3: 'The Hollow' };
const name = (id: string) => names[id] ?? 'Unnamed';

describe('pairShown', () => {
  it('a moved type is shown with the target it lands on, and the target that moved with it', () => {
    // Yours: the person's copy with their type; Changed elsewhere: the 412's copy, its target moved.
    expect(pairShown('element_type', { element_type: 'character', element_id: 'L2' }, name)).toBe('Tharn (character)');
    expect(pairShown('element_type', { element_type: 'location', element_id: 'L3' }, name)).toBe('The Hollow (location)');
  });
  it('a target the copy left out (served "" and null) says so', () => {
    expect(pairShown('element_id', { element_type: '', element_id: null }, name)).toBe('no target (no type)');
  });
  it('any other field is not a pair', () => {
    expect(pairShown('abilities', { abilities: ['A1'] }, name)).toBeUndefined();
  });
});

describe('pairSides: the card says what Keep mine lands', () => {
  it("a type written alone lands on keel's stored target, never the target the row's copy held", () => {
    // The row's copy held The Hollow; the owner moved the Pin to Tharn since. Keep mine sends the type
    // alone, so keel keeps Tharn: Yours names Tharn with the person's type.
    const sides = pairSides('element_type', { element_type: 'character' }, { element_type: 'location', element_id: 'L2' }, name);
    expect(sides).toEqual({ yours: 'Tharn (character)', theirs: 'Tharn (location)' });
  });
  it('a target written alone lands with the stored type', () => {
    expect(pairSides('element_id', { element_id: 'L3' }, { element_type: 'character', element_id: 'L2' }, name)).toEqual({ yours: 'The Hollow (character)', theirs: 'Tharn (character)' });
  });
  it("both columns written: both are the row's own", () => {
    expect(pairSides('element_id', { element_type: 'location', element_id: 'L3' }, { element_type: 'character', element_id: 'L2' }, name)?.yours).toBe('The Hollow (location)');
  });
  it('any other field: none', () => {
    expect(pairSides('abilities', { abilities: ['A1'] }, { abilities: ['A2'] }, name)).toBeUndefined();
  });
});

describe('cardRows: one card row for a pair', () => {
  it("both columns moved draw one row, under the first; other fields keep theirs", () => {
    expect(cardRows(['name', 'element_type', 'element_id', 'description'])).toEqual(['name', 'element_type', 'description']);
    expect(cardRows(['element_id'])).toEqual(['element_id']);
  });
});
