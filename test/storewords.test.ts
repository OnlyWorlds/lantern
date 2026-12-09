// A write the phone's store refuses (a full phone, or the browser aborting it) reaches the person in a
// sentence they can act on, never the browser's own "transaction aborted": the store's StoreRefused,
// read through both of its ways out (a request's error, a transaction's abort); the acts that commit
// before a write the store then refuses, each said as what happened; and the words. Refusals are made
// at IDBObjectStore.put on a real (fake-indexeddb) store, so the real req() and done() run.
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';

const kv = new Map<string, string>();
Object.assign(globalThis, {
  window: globalThis,
  localStorage: {
    getItem: (k: string) => kv.get(k) ?? null,
    setItem: (k: string, v: string) => void kv.set(k, v),
    removeItem: (k: string) => void kv.delete(k),
  },
});

const db = await import('../src/db');
const { errorText, storeWords } = await import('../src/ui');
const { SealKeel } = await import('./seal-keel');
const { openWorld, forgetSession } = await import('../src/world');
const { setPin } = await import('../src/pin');
const { whyNot } = await import('../src/online');

const quota = () => new DOMException('The quota has been exceeded.', 'QuotaExceededError');

const realPut = IDBObjectStore.prototype.put;
const realGet = IDBObjectStore.prototype.get;
/**
 * Puts into the named store (any store without one) abort their transaction, as a browser does when the
 * write does not fit: after the transaction's puts are queued, never mid-loop.
 */
function refuse(storeName?: string, opts: { full?: boolean } = {}) {
  const seen = new WeakSet<IDBTransaction>();
  IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...a: Parameters<IDBObjectStore['put']>) {
    const r = realPut.apply(this, a);
    const t = this.transaction;
    if ((!storeName || this.name === storeName) && !seen.has(t)) {
      seen.add(t);
      queueMicrotask(() => {
        // A full phone: the abort carries the browser's quota error.
        if (opts.full) Object.defineProperty(t, 'error', { get: quota, set: () => undefined, configurable: true });
        t.abort();
      });
    }
    return r;
  };
}
const allow = () => {
  IDBObjectStore.prototype.put = realPut;
};
afterEach(() => {
  IDBObjectStore.prototype.put = realPut;
  IDBObjectStore.prototype.get = realGet;
});

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
    return 'resolved';
  } catch (e) {
    return e;
  }
}

let n = 0;
/** An online world on the fake keel, E1 the phone's member's own, pulled. */
async function online() {
  const keel = new SealKeel();
  globalThis.fetch = keel.fetch as typeof fetch;
  keel.ownerPut({ id: 'E1', type: 'character', name: 'E1', description: 'd0' });
  keel.ownerPut({ id: 'E2', type: 'character', name: 'E2', description: 'x0' });
  keel.madeByPhone.add('E1');
  const id = `sw-online-${++n}`;
  await db.putWorldRecord({ id, name: 'Fake world', kind: 'online', apiKey: 'ow_w_' + 'a'.repeat(40), keyKind: 'write', addedAt: '' } as never);
  forgetSession(id);
  const s = await openWorld(id);
  setPin(s.rec, keel.pin);
  await s.pull();
  return { s, id, keel };
}

describe("The store's refusal of a write", () => {
  it('is a StoreRefused, full only when the browser names the quota', () => {
    expect(new db.StoreRefused(quota()).full).toBe(true);
    expect(new db.StoreRefused(new DOMException('aborted', 'AbortError')).full).toBe(false);
    const bare = new db.StoreRefused(null);
    expect([bare.full, bare.message]).toEqual([false, 'transaction aborted']);
  });

  it("a transaction's abort (a world's record) rejects as one, and nothing of it is kept", async () => {
    refuse();
    const p = db.putWorldRecord({ id: 'sw-1', name: 'W', kind: 'local', addedAt: '' } as never);
    await expect(p).rejects.toBeInstanceOf(db.StoreRefused);
    allow();
    expect(await db.getWorldRecord('sw-1')).toBeUndefined();
  });

  it("a request's error inside a write (an outbox row) rejects as one", async () => {
    refuse();
    const row = { op: 'patch', type: 'character', id: 'E1', values: { name: 'x' }, state: 'waiting', createdAt: '' } as db.OutboxRow;
    await expect(db.putOutboxRow('sw-2', row)).rejects.toBeInstanceOf(db.StoreRefused);
    allow();
    expect(await db.outboxRows('sw-2')).toEqual([]);
  });

  it("a request's own error keeps its name through the transaction's end (a quota a browser reports on the request)", async () => {
    await db.putWorldRecord({ id: 'sw-name', name: 'W', kind: 'online', addedAt: '' } as never);
    // A put that fails at its request (add on a key that is there): the request's error comes before
    // the abort, while the transaction's error is still unset.
    const realAdd = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, v: unknown, k?: IDBValidKey) {
      return realAdd.call(this, v, k);
    };
    const e = (await caught(db.putWorldRecord({ id: 'sw-name', name: 'W2', kind: 'online', addedAt: '' } as never))) as InstanceType<typeof db.StoreRefused>;
    allow();
    expect(e).toBeInstanceOf(db.StoreRefused);
    expect((e.from as { name?: string } | null)?.name).toBe('ConstraintError');
  });

  it("a read keeps the browser's own error", async () => {
    await db.putWorldRecord({ id: 'sw-3', name: 'W', kind: 'local', addedAt: '' } as never);
    // The request fails as a browser's does, through its error event, so req() reads it.
    IDBObjectStore.prototype.get = function (this: IDBObjectStore) {
      const r = { transaction: this.transaction, error: null as DOMException | null, onerror: null as null | (() => void), onsuccess: null };
      queueMicrotask(() => {
        r.error = new DOMException('closing', 'InvalidStateError');
        r.onerror?.();
      });
      return r as unknown as IDBRequest;
    };
    const e = await caught(db.getWorldRecord('sw-3'));
    expect(e).not.toBeInstanceOf(db.StoreRefused);
    expect((e as DOMException).name).toBe('InvalidStateError');
  });
});

describe('An act that has committed before a write the store refuses', () => {
  it("a phone-only world's create: the element is made, and the count (a cache) failing says nothing", async () => {
    await db.putWorldRecord({ id: 'sw-local', name: 'L', kind: 'local', addedAt: '' } as never);
    const s = await openWorld('sw-local');
    refuse('worlds');
    const id = await s.create('character', { name: 'Kept' });
    allow();
    expect((await db.allElements('sw-local')).map((x) => x.name)).toEqual(['Kept']);
    expect(s.get(id)?.name).toBe('Kept');
    // The next change writes the count again.
    await s.create('character', { name: 'Also' });
    expect((await db.getWorldRecord('sw-local'))?.count).toBe(2);
  });

  it("the count's own failure that is not the store's refusal still fails the act", async () => {
    await db.putWorldRecord({ id: 'sw-local3', name: 'L', kind: 'local', addedAt: '' } as never);
    const s = await openWorld('sw-local3');
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...a: Parameters<IDBObjectStore['put']>) {
      if (this.name === 'worlds') throw new Error('not a refusal');
      return realPut.apply(this, a);
    };
    await expect(s.create('character', { name: 'X' })).rejects.toThrow('not a refusal');
  });

  it("a phone-only world's delete: the element goes, and nothing is said", async () => {
    await db.putWorldRecord({ id: 'sw-local2', name: 'L', kind: 'local', addedAt: '' } as never);
    const s = await openWorld('sw-local2');
    const id = await s.create('character', { name: 'Gone' });
    refuse('worlds');
    await expect(s.remove(id)).resolves.toBe(true);
    allow();
    expect(await db.allElements('sw-local2')).toEqual([]);
    expect(s.get(id)).toBeUndefined();
  });

  it('keel took the row, the store refused its settle: the line says the storage, the row waits and lands once', async () => {
    const { s, keel } = await online();
    await s.flush();
    keel.offline = true;
    await s.edit('E1', { description: 'd8' }, s.serverCopy('E1'), s.writeSeal('E1', 'description'));
    await s.flush();
    keel.offline = false;
    refuse('elements');
    await s.flush().catch(() => undefined);
    allow();
    expect(keel.els.get('E1')?.description).toBe('d8');
    expect([s.status, s.statusText]).toEqual(['error', 'This phone would not keep a change just now, so sending stopped. Your changes wait on this phone; try again.']);
    expect(s.outbox.map((r) => r.state)).toEqual(['waiting']);
    // Sent again with room: it settles, and the description lands once.
    await s.flush();
    expect(s.outbox).toEqual([]);
    expect(s.get('E1')?.description).toBe('d8');
    expect(keel.els.get('E1')?.description).toBe('d8');
  });
});

describe('A full phone, every store refusing', () => {
  it('a settle: the line says the storage is full, the row waits, and it lands once with room', async () => {
    const { s, keel } = await online();
    await s.flush();
    keel.offline = true;
    await s.edit('E1', { description: 'd9' }, s.serverCopy('E1'), s.writeSeal('E1', 'description'));
    await s.flush();
    keel.offline = false;
    refuse(undefined, { full: true });
    await s.flush().catch(() => undefined);
    allow();
    expect([s.status, s.statusText]).toEqual(['error', "This phone's storage is full, so sending stopped. Your changes wait on this phone: free some space, then try again."]);
    expect(s.outbox.map((r) => r.state)).toEqual(['waiting']);
    await s.flush();
    expect(s.outbox).toEqual([]);
    expect(keel.els.get('E1')?.description).toBe('d9');
  });

  it('a pull: the line says the storage is full', async () => {
    const { s, keel } = await online();
    keel.ownerPut({ id: 'E3', type: 'character', name: 'E3' });
    refuse(undefined, { full: true });
    await s.pull().catch(() => undefined);
    allow();
    expect([s.status, s.statusText]).toEqual(['error', "This phone's storage is full, so the newest copy was not kept. Free some space; until then, what this phone has is shown."]);
    expect(s.elements().map((e) => e.id).sort()).toEqual(['E1', 'E2']);
  });
});

describe('A read that comes back and cannot be kept', () => {
  it("an ordinary pull: the line says so, and what this phone had stays, in memory and the store", async () => {
    const { s, id, keel } = await online();
    keel.ownerPut({ id: 'E3', type: 'character', name: 'E3' });
    refuse('elements');
    await s.pull().catch(() => undefined);
    allow();
    expect([s.status, s.statusText]).toEqual(['error', 'This phone would not keep the newest copy just now. What this phone has is shown; try again.']);
    expect(s.elements().map((e) => e.id).sort()).toEqual(['E1', 'E2']);
    expect((await db.allElements(id)).map((e) => e.id).sort()).toEqual(['E1', 'E2']);
  });

  it('a pull from zero (the resync): the store keeps its old copy whole, and the next open shows it', async () => {
    const { s, id } = await online();
    refuse('elements');
    await (s as unknown as { doPull(full: boolean): Promise<void> }).doPull(true).catch(() => undefined);
    allow();
    expect((await db.allElements(id)).map((e) => e.id).sort()).toEqual(['E1', 'E2']);
    forgetSession(id);
    const again = await openWorld(id);
    expect(again.elements().map((e) => e.id).sort()).toEqual(['E1', 'E2']);
  });
});

describe('Its words', () => {
  it('a save says it could not be finished, and what to do', () => {
    expect(errorText(new db.StoreRefused(quota()))).toBe("This phone's storage is full, so that could not be finished. Free some space, then try again.");
    expect(errorText(new db.StoreRefused(null))).toBe('This phone would not keep that just now, so it could not be finished. Try again.');
  });

  it("a refused row's button says nothing is lost", () => {
    expect(storeWords(new db.StoreRefused(quota()), true)).toBe("This phone's storage is full. Nothing is lost: free some space on the phone, then try again.");
    expect(storeWords(new db.StoreRefused(null), true)).toBe('This phone would not keep that just now. Nothing is lost: try again.');
  });

  it("Put it online's sentences name the storage", () => {
    expect(whyNot(new db.StoreRefused(quota()))).toBe("this phone's storage is full: free some space first");
    expect(whyNot(new db.StoreRefused(null))).toBe('this phone would not keep it just now');
    expect(whyNot(new Error('keel said no'))).toBe('keel said no');
  });

  it("never the browser's own words, and no dash", () => {
    for (const e of [new db.StoreRefused(quota()), new db.StoreRefused(null)]) {
      for (const t of [errorText(e), storeWords(e, true), whyNot(e)]) {
        expect(t).not.toMatch(/transaction aborted|quota has been exceeded|—/);
      }
    }
  });
});
