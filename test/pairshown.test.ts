// The conflict card's line for a Pin's pair: the target named beside the type, on both sides.
import { describe, expect, it } from 'vitest';
import { pairShown } from '../src/pairshown';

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
