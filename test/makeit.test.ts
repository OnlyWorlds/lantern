// Make it from a note (views/makeit.ts), through the sheet's own submit on a stand-in page and a real
// (fake-indexeddb) store: the element is made once, whatever the store does to the note's filing after.
import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';

class FakeNode {
  children: FakeNode[] = [];
  parent: FakeNode | null = null;
  text = '';
  className = '';
  attrs: Record<string, string> = {};
  listeners: Record<string, ((e?: unknown) => unknown)[]> = {};
  isConnected = true;
  constructor(public tag: string) {}
  setAttribute(k: string, v: string) {
    this.attrs[k] = v;
  }
  addEventListener(k: string, fn: (e?: unknown) => unknown) {
    (this.listeners[k] ??= []).push(fn);
  }
  appendChild(c: FakeNode) {
    c.parent = this;
    this.children.push(c);
    return c;
  }
  replaceChildren(...cs: (FakeNode | string)[]) {
    this.children = [];
    for (const c of cs) if (c !== '') this.appendChild(typeof c === 'string' ? Object.assign(new FakeNode('#text'), { text: c }) : c);
  }
  set textContent(t: string) {
    this.children = [];
    this.text = t;
  }
  get textContent(): string {
    return this.text + this.children.map((c) => c.textContent).join('');
  }
  all(): FakeNode[] {
    return [this, ...this.children.flatMap((c) => c.all())];
  }
  async fire(k: string) {
    for (const fn of this.listeners[k] ?? []) await fn({ preventDefault() {} });
  }
}
const store = new Map<string, string>();
Object.assign(globalThis, {
  window: globalThis,
  Node: FakeNode,
  localStorage: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  },
  document: {
    createElement: (tag: string) => new FakeNode(tag),
    createElementNS: (_ns: string, tag: string) => new FakeNode(tag),
    createTextNode: (t: string) => Object.assign(new FakeNode('#text'), { text: t }),
    querySelector: () => null,
  },
});

let built: FakeNode[] = [];
const went: string[] = [];
const toasts: string[] = [];
let closed = 0;
vi.mock('../src/ui', async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return {
    ...real,
    sheet: (build: (close: () => void, hold: (on: boolean) => void) => FakeNode[]) => {
      built = build(() => void closed++, () => undefined);
      return () => undefined;
    },
    go: (h: string) => void went.push(h),
    toast: (t: string) => void toasts.push(t),
  };
});

const db = await import('../src/db');
const { SealKeel } = await import('./seal-keel');
const { openWorld, forgetSession } = await import('../src/world');
const { setPin } = await import('../src/pin');
const { makeFromNoteSheet } = await import('../src/views/makeit');
const realPut = IDBObjectStore.prototype.put;
/** The n-th outbox transaction (1-based) and those after it abort, as a browser does after the puts are queued. */
function refuseOutboxFrom(nth: number, until = Infinity) {
  let k = 0;
  const seen = new WeakSet<IDBTransaction>();
  IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...a: Parameters<IDBObjectStore['put']>) {
    const r = realPut.apply(this, a);
    const t = this.transaction;
    if (this.name === 'outbox' && !seen.has(t)) {
      seen.add(t);
      k++;
      if (k >= nth && k <= until) queueMicrotask(() => t.abort());
    }
    return r;
  };
}

let n = 0;
async function world() {
  const keel = new SealKeel();
  globalThis.fetch = keel.fetch as typeof fetch;
  keel.ownerPut({ id: 'N1', type: 'narrative', name: 'A note', supertype: 'Unsorted' });
  keel.madeByPhone.add('N1');
  const id = `mk-${++n}`;
  await db.putWorldRecord({ id, name: 'W', kind: 'online', apiKey: 'ow_w_' + 'a'.repeat(40), keyKind: 'write', addedAt: '' } as never);
  forgetSession(id);
  const s = await openWorld(id);
  setPin(s.rec, keel.pin);
  await s.pull();
  keel.offline = true;
  return { s, id, keel };
}
const nodes = () => built.flatMap((b) => b.all());
const form = () => nodes().find((x) => x.tag === 'form')!;
const errText = () => nodes().find((x) => x.className === 'error')!.textContent;
const creates = async (id: string) => (await db.outboxRows(id)).filter((r) => r.op === 'create').map((r) => r.type);
const filed = async (id: string) => (await db.outboxRows(id)).some((r) => r.id === 'N1' && r.values.supertype === 'Sorted');

describe('Make it an element, when the store refuses', () => {
  it("the note's filing refused: the element is made once, the sheet goes to it, and says the note stays", async () => {
    const { s, id } = await world();
    went.length = toasts.length = closed = 0;
    makeFromNoteSheet(s, s.get('N1')!);
    refuseOutboxFrom(2);
    await form().fire('submit');
    IDBObjectStore.prototype.put = realPut;
    expect(await creates(id)).toEqual(['character']);
    expect(await filed(id)).toBe(false);
    expect(closed).toBe(1);
    const made = (await db.outboxRows(id)).find((r) => r.op === 'create')!.id;
    expect(went).toEqual([`#/w/${id}/e/${made}?fill`]);
    expect(toasts).toEqual(['Made, but the note stays in Unsorted. This phone would not keep that just now, so it could not be finished. Try again.']);
  });

  it('the create refused: nothing is made, the sheet says so and stays, and a retry makes one', async () => {
    const { s, id } = await world();
    went.length = toasts.length = closed = 0;
    makeFromNoteSheet(s, s.get('N1')!);
    refuseOutboxFrom(1, 1);
    await form().fire('submit');
    IDBObjectStore.prototype.put = realPut;
    expect(await creates(id)).toEqual([]);
    expect(errText()).toBe('This phone would not keep that just now, so it could not be finished. Try again.');
    expect([closed, went.length]).toEqual([0, 0]);
    await form().fire('submit');
    expect(await creates(id)).toEqual(['character']);
    expect(await filed(id)).toBe(true);
    expect(closed).toBe(1);
  });
});
