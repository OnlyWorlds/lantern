// A write the phone's store refuses (a full phone, or the browser aborting it) reaches the person in a
// sentence they can act on, never the browser's own "transaction aborted": the store's StoreRefused,
// read through both of its ways out (a request's error, a transaction's abort), and its words per path.
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import * as db from '../src/db';
import { errorText, storeWords } from '../src/ui';

const quota = () => new DOMException('The quota has been exceeded.', 'QuotaExceededError');

const realPut = IDBObjectStore.prototype.put;
/** Every put aborts its transaction, as a browser does when the write does not fit. */
function refuseWrites() {
  IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...a: Parameters<IDBObjectStore['put']>) {
    const r = realPut.apply(this, a);
    this.transaction.abort();
    return r;
  };
}
afterEach(() => {
  IDBObjectStore.prototype.put = realPut;
});

describe("The store's refusal of a write", () => {
  it('is a StoreRefused, full only when the browser names the quota', () => {
    expect(new db.StoreRefused(quota()).full).toBe(true);
    expect(new db.StoreRefused(new DOMException('aborted', 'AbortError')).full).toBe(false);
    const bare = new db.StoreRefused(null);
    expect([bare.full, bare.message]).toEqual([false, 'transaction aborted']);
  });

  it("a transaction's abort (a world's record) rejects as one", async () => {
    refuseWrites();
    const p = db.putWorldRecord({ id: 'sw-1', name: 'W', kind: 'local', addedAt: '' } as never);
    await expect(p).rejects.toBeInstanceOf(db.StoreRefused);
    IDBObjectStore.prototype.put = realPut;
    expect(await db.getWorldRecord('sw-1')).toBeUndefined();
  });

  it("a request's error inside a write (an outbox row) rejects as one", async () => {
    refuseWrites();
    const row = { op: 'patch', type: 'character', id: 'E1', values: { name: 'x' }, state: 'waiting', createdAt: '' } as db.OutboxRow;
    const p = db.putOutboxRow('sw-2', row);
    await expect(p).rejects.toBeInstanceOf(db.StoreRefused);
    IDBObjectStore.prototype.put = realPut;
    expect(await db.outboxRows('sw-2')).toEqual([]);
  });

  it('a read keeps the browser\'s own error', async () => {
    const realGet = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (this: IDBObjectStore) {
      throw new DOMException('closing', 'InvalidStateError');
    };
    try {
      await expect(db.getWorldRecord('sw-3')).rejects.toSatisfy((e: unknown) => !(e instanceof db.StoreRefused));
    } finally {
      IDBObjectStore.prototype.get = realGet;
    }
  });
});

describe('A read that comes back and cannot be kept', () => {
  it("says so on the world's line, and what this phone had stays", async () => {
    const store = new Map<string, string>();
    Object.assign(globalThis, {
      window: globalThis,
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
    });
    const { SealKeel } = await import('./seal-keel');
    const { openWorld } = await import('../src/world');
    const { setPin } = await import('../src/pin');
    const keel = new SealKeel();
    globalThis.fetch = keel.fetch as typeof fetch;
    keel.ownerPut({ id: 'E1', type: 'character', name: 'E1', description: 'd0' });
    await db.putWorldRecord({ id: 'sw-pull', name: 'Fake world', kind: 'online', apiKey: 'ow_w_' + 'a'.repeat(40), keyKind: 'write', addedAt: '' } as never);
    const s = await openWorld('sw-pull');
    setPin(s.rec, keel.pin);
    await s.pull();
    expect(s.get('E1')?.description).toBe('d0');
    keel.ownerPut({ id: 'E2', type: 'character', name: 'E2' });
    refuseWrites();
    await s.pull().catch(() => undefined);
    IDBObjectStore.prototype.put = realPut;
    expect([s.status, s.statusText]).toEqual(['error', "This phone's storage refused the newest copy. What this phone has is shown; try again."]);
    expect(s.get('E1')?.description).toBe('d0');
  });
});

describe('Put it online, when the store refuses a write on the way', () => {
  it('says the storage in its sentence, never the browser', async () => {
    const { whyNot } = await import('../src/online');
    expect(whyNot(new db.StoreRefused(quota()))).toBe("this phone's storage is full: free some space first");
    expect(whyNot(new db.StoreRefused(null))).toBe("this phone's storage refused the write");
    expect(whyNot(new Error('keel said no'))).toBe('keel said no');
  });
});

describe('Its words', () => {
  it('a save says it was not saved on the phone, and what to do', () => {
    expect(errorText(new db.StoreRefused(quota()))).toBe("This phone's storage is full, so this was not saved on the phone. Free some space, then try again.");
    expect(errorText(new db.StoreRefused(null))).toBe("This phone's storage refused the write, so this was not saved on the phone. Try again.");
  });

  it("a refused row's button says nothing is lost", () => {
    expect(storeWords(new db.StoreRefused(quota()), true)).toBe("This phone's storage is full. Nothing is lost: free some space on the phone, then try again.");
    expect(storeWords(new db.StoreRefused(null), true)).toBe("This phone's storage refused the write. Nothing is lost: try again.");
  });

  it("never the browser's own words, and no dash", () => {
    for (const e of [new db.StoreRefused(quota()), new db.StoreRefused(null)]) {
      for (const t of [errorText(e), storeWords(e, true)]) {
        expect(t).not.toMatch(/transaction aborted|quota has been exceeded|—/);
      }
    }
  });
});
