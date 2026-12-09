// A refused row's Try again and Let it go: a failure (the store refusing the write) is said to the person
// as a save's is, in a toast with the error's words, never swallowed. A small stand-in for the page, so
// the card's own buttons are pressed.
import { describe, expect, it } from 'vitest';
import type { OutboxRow } from '../src/db';

class FakeNode {
  children: FakeNode[] = [];
  parent: FakeNode | null = null;
  text = '';
  className = '';
  attrs: Record<string, string> = {};
  listeners: Record<string, (() => void)[]> = {};
  constructor(public tag: string) {}
  setAttribute(k: string, v: string) {
    this.attrs[k] = v;
  }
  addEventListener(k: string, fn: () => void) {
    (this.listeners[k] ??= []).push(fn);
  }
  appendChild(c: FakeNode) {
    c.parent = this;
    this.children.push(c);
    return c;
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  get textContent(): string {
    return this.text + this.children.map((c) => c.textContent).join('');
  }
  all(): FakeNode[] {
    return [this, ...this.children.flatMap((c) => c.all())];
  }
  click() {
    for (const fn of this.listeners.click ?? []) fn();
  }
}
const body = new FakeNode('body');
Object.assign(globalThis, {
  window: globalThis,
  Node: FakeNode,
  document: {
    body,
    createElement: (tag: string) => new FakeNode(tag),
    createTextNode: (t: string) => Object.assign(new FakeNode('#text'), { text: t }),
    querySelector: (sel: string) => (sel === '.toast' ? body.all().find((n) => n.className === 'toast') ?? null : null),
  },
});

const { refusedCard } = await import('../src/views/outbox');

const row: OutboxRow = { seq: 2, op: 'delete', type: 'character', id: 'E1', name: 'E1', values: {}, state: 'refused', error: 'You can delete only what you made in this world.', createdAt: '' };
const refusing = {
  get: () => undefined,
  retryRefused: () => Promise.reject(new Error('the store refused the write')),
  drop: () => Promise.reject(new Error('the store refused the write')),
};
const { StoreRefused } = await import('../src/db');
const full = new StoreRefused(new DOMException('The quota has been exceeded.', 'QuotaExceededError'));
const storeFull = {
  get: () => undefined,
  retryRefused: () => Promise.reject(full),
  drop: () => Promise.reject(full),
};
const press = async (label: string, s: object = refusing) => {
  body.children = [];
  const card = refusedCard(s as never, row) as unknown as FakeNode;
  card.all().find((n) => n.tag === 'button' && n.textContent === label)!.click();
  await new Promise((r) => setTimeout(r, 0));
  return body.all().find((n) => n.className === 'toast')?.textContent;
};

describe("A refused row's buttons when the store refuses", () => {
  it('Try again says the failure', async () => {
    expect(await press('Try again')).toBe('the store refused the write');
  });

  it('Let it go says the failure', async () => {
    expect(await press('Let it go')).toBe('the store refused the write');
  });

  it("a full phone is said in words a person can act on, the row and its edits kept: both buttons", async () => {
    const said = "This phone's storage is full. Nothing is lost: free some space on the phone, then try again.";
    expect(await press('Try again', storeFull)).toBe(said);
    expect(await press('Let it go', storeFull)).toBe(said);
  });
});
