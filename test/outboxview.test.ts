// Waiting to send lists the outbox in the order it sends: a row still being written to the store (no key
// yet) is the newest, so it lists last, and a refused row of its element ahead of it holds it.
import { describe, expect, it } from 'vitest';
import type { OutboxRow } from '../src/db';

Object.assign(globalThis, { window: globalThis });
const { listed } = await import('../src/views/outbox');

const row = (seq: number | undefined, state: OutboxRow['state'], id = 'E1'): OutboxRow => ({ seq, op: 'patch', type: 'character', id, values: { description: String(seq) }, state, createdAt: '' });

describe('Waiting to send, in sending order', () => {
  it('lists a row still being written last, held by a refused row of its element', () => {
    const writing = row(undefined, 'waiting');
    const refused = row(1, 'refused');
    const other = row(2, 'waiting', 'E2');
    const { rows, refusedAhead } = listed([writing, other, refused]);
    expect(rows).toEqual([refused, other, writing]);
    expect(refusedAhead(writing)).toBe(true);
    expect(refusedAhead(other)).toBe(false);
  });
});
