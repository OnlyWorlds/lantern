import { describe, expect, it } from 'vitest';
import type { OwElement } from '@onlyworlds/sdk';
import { movedFields } from '../src/world';

// OnlyWorlds keeps each element of a multi-link once and drops a repeat on write. A send of
// mine that landed with its answer lost comes back on the retry's 412 as `current` with the repeat gone:
// that is my own edit landed, never a conflict.
type Row = Parameters<typeof movedFields>[0];
const row = (base: Record<string, unknown>, values: Record<string, unknown>) => ({ base, values }) as unknown as Row;
const el = (o: Record<string, unknown>) => ({ id: 'e', type: 'narrative', ...o }) as unknown as OwElement;

describe('movedFields: a multi-link compared place by place, a repeat kept once', () => {
  it('another writer reordered the list: it moved (c, a, b against a, b, c)', () => {
    expect(movedFields(row({ species: ['c', 'a', 'b'] }, { species: ['c', 'a', 'b', 'd'] }), el({ species: ['a', 'b', 'c'] }))).toEqual(['species']);
  });

  it('the same ids in the same order: nothing moved', () => {
    expect(movedFields(row({ species: ['c', 'a', 'b'] }, { species: ['c', 'a', 'b', 'd'] }), el({ species: ['c', 'a', 'b'] }))).toEqual([]);
  });

  it('a repeat dropped in its first place is the same list; one dropped elsewhere moved the order', () => {
    expect(movedFields(row({ species: ['c', 'a', 'c', 'b'] }, { species: ['d'] }), el({ species: ['c', 'a', 'b'] }))).toEqual([]);
    expect(movedFields(row({ species: ['c', 'a', 'c', 'b'] }, { species: ['d'] }), el({ species: ['a', 'c', 'b'] }))).toEqual(['species']);
  });

  it('my send landed, its repeat dropped by keel: no field moved', () => {
    expect(movedFields(row({ characters: ['a', 'a', 'c'] }, { characters: ['a', 'a', 'b', 'c'] }), el({ characters: ['a', 'b', 'c'] }))).toEqual([]);
  });

  it('the base held a repeat and keel served it once, nothing else changed: no field moved', () => {
    expect(movedFields(row({ characters: ['a', 'a'] }, { characters: ['a', 'a', 'b'] }), el({ characters: ['a'] }))).toEqual([]);
  });

  it('someone else changed the list: it moved (the control)', () => {
    expect(movedFields(row({ characters: ['a'] }, { characters: ['a', 'b'] }), el({ characters: ['a', 'z'] }))).toEqual(['characters']);
  });
});

describe("movedFields: a Pin's pair is one link", () => {
  it('a type written alone moved when its target moved elsewhere', () => {
    const base = { element_type: 'location', element_id: 'l2' };
    expect(movedFields(row(base, { element_type: 'character' }), el({ element_type: 'location', element_id: 'l3' }))).toEqual(['element_type']);
    expect(movedFields(row(base, { element_id: 'l4' }), el({ element_type: 'character', element_id: 'l2' }))).toEqual(['element_id']);
  });

  it('nothing of the pair moved elsewhere: no conflict', () => {
    const base = { element_type: 'location', element_id: 'l2' };
    expect(movedFields(row(base, { element_type: 'character' }), el({ ...base, name: 'moved' }))).toEqual([]);
  });

  it('both columns written and only the target moved: the pair moved as one, both columns', () => {
    const base = { element_type: 'location', element_id: 'l1' };
    expect(movedFields(row(base, { element_type: 'character', element_id: 'c1' }), el({ element_type: 'location', element_id: 'l2' }))).toEqual(['element_type', 'element_id']);
  });

  it('both columns written and only the type moved: the pair moved as one', () => {
    const base = { element_type: 'location', element_id: 'l1' };
    expect(movedFields(row(base, { element_type: 'character', element_id: 'c1' }), el({ element_type: 'ability', element_id: 'l1' }))).toEqual(['element_type', 'element_id']);
  });

  it('the pair already holds what the row writes: no conflict', () => {
    const base = { element_type: 'location', element_id: 'l1' };
    expect(movedFields(row(base, { element_type: 'character', element_id: 'c1' }), el({ element_type: 'character', element_id: 'c1' }))).toEqual([]);
  });
});
