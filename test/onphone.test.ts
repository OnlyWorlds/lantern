import { beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetOnPhone, onPhoneAgain, takenOff } from '../src/onphone';

const A = '0f0f0f0f-0000-4000-8000-0000000000a1';
const B = '0f0f0f0f-0000-4000-8000-0000000000b2';

class Store {
  m = new Map<string, string>();
  get length() { return this.m.size; }
  key(i: number) { return [...this.m.keys()][i] ?? null; }
  removeItem(k: string) { this.m.delete(k); }
}

describe('what the phone keeps of a world', () => {
  let store: Store;
  beforeEach(() => {
    store = new Store();
    vi.stubGlobal('localStorage', store);
    onPhoneAgain(A);
  });

  it('goes whole, one list or another, and leaves the other worlds and the phone its own', () => {
    const gone = ['draft', 'sort', 'tonight', 'recent', 'given', 'notes', 'calendar', 'aids-shown', 'room-shown', 'pin', 'a-list-of-tomorrow'].map((w) => `lantern-${w}-${A}`);
    const kept = [`lantern-draft-${B}`, `lantern-pin-account`, 'lantern-theme', `another-${A}`];
    for (const k of [...gone, ...kept]) store.m.set(k, 'x');
    forgetOnPhone(A);
    expect([...store.m.keys()]).toEqual(kept);
  });

  it('knows a world taken off, until it is back', () => {
    expect(takenOff(A)).toBe(false);
    forgetOnPhone(A);
    expect(takenOff(A)).toBe(true);
    expect(takenOff(B)).toBe(false);
    onPhoneAgain(A);
    expect(takenOff(A)).toBe(false);
  });

  it('a phone that refuses its storage stops nothing', () => {
    vi.stubGlobal('localStorage', { get length(): number { throw new Error('refused'); } });
    expect(() => forgetOnPhone(A)).not.toThrow();
    expect(takenOff(A)).toBe(true);
  });
});
