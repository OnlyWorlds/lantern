// The outbox's memory and store when a Delete or a landing meets a store write still under way: a
// write held open at the store (the db module wrapped), against the seal fuzzer's fake keel.
import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';

type Gate = { when: (a: unknown[]) => boolean; after?: boolean; fail?: boolean; entered: () => void; wait: Promise<void> };
/** One held write at a time: the next outbox write the gate's test matches waits for its release. */
let held: Gate | null = null;
/**
 * Every outbox write this test matches is refused by the store, until it is cleared (a full phone);
 * an Error back is thrown instead (a failure that is not the store's refusal).
 */
let refusing: ((a: unknown[]) => boolean | Error) | null = null;

vi.mock('../src/db', async (orig) => {
  const real = (await orig()) as Record<string, (...a: unknown[]) => Promise<unknown>>;
  // A refusal as the store gives one: the db module's own StoreRefused, its words from the browser.
  const Refused = (real as unknown as { StoreRefused: new (from: unknown) => Error }).StoreRefused;
  const refused = () => new Refused(new Error('the store refused the write'));
  const wrap = (name: string) =>
    async (...a: unknown[]) => {
      const no = refusing?.([name, ...a]);
      if (no) throw no instanceof Error ? no : refused();
      const g = held;
      if (g && g.when([name, ...a])) {
        held = null;
        if (g.after) {
          // The write commits, and its answer (a new row's key) is held.
          const r = await real[name](...a);
          g.entered();
          await g.wait;
          return r;
        }
        g.entered();
        await g.wait;
        if (g.fail) throw refused();
      }
      return real[name](...a);
    };
  const out: Record<string, unknown> = { ...real };
  for (const name of Object.keys(real)) if (/Outbox/.test(name) && typeof real[name] === 'function') out[name] = wrap(name);
  return out;
});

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
const { openWorld, forgetSession } = await import('../src/world');
const { setPin } = await import('../src/pin');
const db = await import('../src/db');
const { planWrites } = await import('../src/sortplan');
const { fixPlan, runWrites } = await import('../src/sortwrite');
type Row = import('../src/db').OutboxRow;

/** Holds the next outbox write whose call (its function's name first) `when` matches. */
function hold(when: (a: unknown[]) => boolean, opts: { after?: boolean; fail?: boolean } = {}) {
  let entered!: () => void;
  let release!: () => void;
  const inside = new Promise<void>((r) => (entered = r));
  const wait = new Promise<void>((r) => (release = r));
  held = { when, entered, wait, ...opts };
  return { inside, release };
}

let n = 0;
/**
 * The owner's world, the phone's member a contributor. By keel's write rule the member made E1 (it may
 * change and delete it); `plays`: E1 is the Character it plays, the owner granting it may change it (it
 * may change it, never delete it).
 */
async function world(opts: { plays?: boolean } = {}) {
  const keel = new SealKeel();
  globalThis.fetch = keel.fetch as typeof fetch;
  for (const [id, type] of Object.entries({ A1: 'ability', A2: 'ability', T1: 'trait', T2: 'trait' })) keel.ownerPut({ id, type, name: id });
  keel.ownerPut({ id: 'E1', type: 'character', name: 'E1', description: 'd0', abilities: ['A1'], traits: ['T1'] });
  (opts.plays ? keel.played : keel.madeByPhone).add('E1');
  const id = `races-${++n}`;
  await db.putWorldRecord({ id, name: 'Fake world', kind: 'online', apiKey: 'ow_w_' + 'a'.repeat(40), keyKind: 'write', addedAt: '' } as never);
  forgetSession(id);
  const s = await openWorld(id);
  setPin(s.rec, keel.pin);
  await s.pull();
  return { s, id, keel };
}

/** Rows as [op, the fields they write], in the outbox's order. */
const shape = (rows: Row[]) => [...rows].sort((a, b) => (a.seq ?? Infinity) - (b.seq ?? Infinity)).map((r) => [r.op, Object.keys(r.values).join('+')]);

describe('Delete while an edit of the element is being written to the store', () => {
  it('queues the delete behind that edit, drops the earlier waiting edits with it, and nothing throws', async () => {
    const { s, id, keel } = await world();
    keel.offline = true;
    await s.edit('E1', { traits: ['T1', 'T2'] }, s.serverCopy('E1'), s.writeSeal('E1', 'traits'));
    // A description edit drawn under another seal is a row of its own; its store write has committed,
    // and its key has not come back yet.
    const g = hold(() => true, { after: true });
    const p = s.edit('E1', { description: 'mine' }, s.serverCopy('E1'), 'another-copy');
    await g.inside;
    await expect(s.remove('E1')).resolves.toBe(true);
    g.release();
    await p;
    expect(shape(s.outbox)).toEqual([['patch', 'description'], ['delete', '']]);
    expect(shape(await db.outboxRows(id))).toEqual([['patch', 'description'], ['delete', '']]);
    // A reload finds the same: nothing the delete let go comes back.
    forgetSession(id);
    const again = await openWorld(id);
    expect(shape(again.outbox)).toEqual([['patch', 'description'], ['delete', '']]);
    // With signal both go, in that order, and the element is gone at keel (a co-builder may delete it).
    keel.role = 'co_builder';
    setPin(again.rec, keel.pin);
    keel.offline = false;
    await again.flush();
    expect(again.outbox).toEqual([]);
    expect(keel.els.has('E1')).toBe(false);
  });

  it('never lets an unsent create go while an edit of it is being written: create, edit and delete all go', async () => {
    const { s } = await world();
    // No PIN: nothing is tried, so the create has never reached keel.
    setPin(s.rec, undefined);
    const made = await s.create('character', { name: 'New' });
    const g = hold(() => true, { after: true });
    const p = s.edit(made, { description: 'mine' }, undefined, 'another-copy');
    await g.inside;
    await expect(s.remove(made)).resolves.toBe(true);
    g.release();
    await p;
    expect(shape(s.outbox)).toEqual([['create', 'name'], ['patch', 'description'], ['delete', '']]);
  });

  it('lets the waiting edits go only once the delete is in the store', async () => {
    const { s, id, keel } = await world();
    keel.offline = true;
    await s.edit('E1', { traits: ['T1', 'T2'] }, s.serverCopy('E1'), s.writeSeal('E1', 'traits'));
    const g = hold(() => true, { fail: true });
    const p = s.remove('E1');
    await g.inside;
    g.release();
    await expect(p).rejects.toThrow('the store refused the write');
    expect(shape(s.outbox)).toEqual([['patch', 'traits']]);
    expect(shape(await db.outboxRows(id))).toEqual([['patch', 'traits']]);
  });
});

describe("Delete while a landing lays its fields over the rows behind it", () => {
  it('never writes back a row the delete let go', async () => {
    const { s, id, keel } = await world();
    // A co-builder: keel takes the delete.
    keel.role = 'co_builder';
    // The first PATCH is held at keel while two rows wait behind it.
    let releaseX!: () => void;
    const heldX = new Promise<void>((r) => (releaseX = r));
    let xIn!: () => void;
    const xInside = new Promise<void>((r) => (xIn = r));
    let holdNext = true;
    globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      if ((init.method ?? 'GET').toUpperCase() === 'PATCH' && holdNext) {
        holdNext = false;
        xIn();
        await heldX;
      }
      return keel.fetch(input, init);
    }) as typeof fetch;
    await s.edit('E1', { description: 'x' }, s.serverCopy('E1'), s.writeSeal('E1', 'description'));
    await xInside;
    await s.edit('E1', { traits: ['T1', 'T2'] }, s.serverCopy('E1'), s.writeSeal('E1', 'traits'));
    await s.edit('E1', { abilities: ['A1', 'A2'] }, s.serverCopy('E1'), 'another-copy');
    expect(shape(s.outbox)).toEqual([['patch', 'description'], ['patch', 'traits'], ['patch', 'abilities']]);
    // The landing's store write for the rows behind it is held; Delete is pressed meanwhile.
    const behind = s.outbox.find((r) => 'traits' in r.values)!;
    const g = hold((a) => a.some((x) => x === behind || (Array.isArray(x) && x.includes(behind))));
    releaseX();
    await g.inside;
    await expect(s.remove('E1')).resolves.toBe(true);
    g.release();
    await s.flush();
    expect(shape(await db.outboxRows(id)).filter(([op]) => op !== 'delete')).toEqual([]);
    // A reload finds no edit of the element ahead of its delete.
    forgetSession(id);
    const again = await openWorld(id);
    expect(shape(again.outbox).filter(([op]) => op !== 'delete')).toEqual([]);
  });

  it('lays the landing over every row still waiting behind it, in the store too', async () => {
    const { s, id, keel } = await world();
    let releaseX!: () => void;
    const heldX = new Promise<void>((r) => (releaseX = r));
    let xIn!: () => void;
    const xInside = new Promise<void>((r) => (xIn = r));
    let holdNext = true;
    globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      if ((init.method ?? 'GET').toUpperCase() === 'PATCH' && holdNext) {
        holdNext = false;
        xIn();
        await heldX;
      }
      return keel.fetch(input, init);
    }) as typeof fetch;
    await s.edit('E1', { description: 'x' }, s.serverCopy('E1'), s.writeSeal('E1', 'description'));
    await xInside;
    setPin(s.rec, undefined);
    await s.edit('E1', { traits: ['T1', 'T2'] }, s.serverCopy('E1'), s.writeSeal('E1', 'traits'));
    await s.edit('E1', { abilities: ['A1', 'A2'] }, s.serverCopy('E1'), 'another-copy');
    releaseX();
    await s.flush();
    const bases = (await db.outboxRows(id)).map((r) => (r.base as Record<string, unknown> | undefined)?.description);
    expect(bases).toEqual(['x', 'x']);
  });
});

describe('An edit the store refuses', () => {
  it('leaves the screen as it was, a redraw during the write notwithstanding', async () => {
    const { s, keel } = await world();
    keel.offline = true;
    const g = hold(() => true, { fail: true });
    const p = s.edit('E1', { description: 'mine' }, s.serverCopy('E1'), s.writeSeal('E1', 'description'));
    await g.inside;
    // Something else arrives meanwhile and the view is rebuilt, the new row laid over it.
    keel.offline = false;
    keel.ownerPut({ ...keel.els.get('A1')!, name: 'A1 renamed' });
    await s.pull(true);
    expect(s.get('E1')?.description).toBe('mine');
    g.release();
    await expect(p).rejects.toThrow('the store refused the write');
    expect(s.outbox).toEqual([]);
    expect(s.get('E1')?.description).toBe('d0');
  });
});

describe('A delete keel refuses (a member deletes only what it made)', () => {
  /** The PATCH bodies keel took for E1, in order. */
  const sentTo = (keel: InstanceType<typeof SealKeel>) => keel.sent.filter((x) => x.id === 'E1').map((x) => Object.keys(x.body).filter((k) => k !== 'left_out_seal').join('+'));

  it('puts back every edit it let go, in its place ahead of the delete, on the screen, each sent once', async () => {
    const { s, id, keel } = await world({ plays: true });
    keel.offline = true;
    await s.edit('E1', { traits: ['T1', 'T2'] }, s.serverCopy('E1'), s.writeSeal('E1', 'traits'));
    await s.edit('E1', { description: 'mine' }, s.serverCopy('E1'), 'another-copy');
    await expect(s.remove('E1')).resolves.toBe(true);
    expect(s.get('E1')).toBeUndefined();
    expect(shape(s.outbox)).toEqual([['delete', '']]);
    // keel answers 403 not_author: the element stays, and so do the edits.
    const before = s.outbox.map((r) => r.seq);
    keel.offline = false;
    await s.flush();
    await s.flush();
    expect(keel.els.has('E1')).toBe(true);
    expect(sentTo(keel)).toEqual(['traits', 'description']);
    expect(keel.els.get('E1')!.description).toBe('mine');
    expect(keel.els.get('E1')!.traits).toEqual(['T1', 'T2']);
    const del = s.outbox.find((r) => r.op === 'delete')!;
    expect(shape(s.outbox)).toEqual([['delete', '']]);
    expect(del.state).toBe('refused');
    expect(del.seq).toBe(before[0]);
    expect(del.error).toBe('You can delete only what you made in this world. Your changes to it are kept.');
    expect(s.get('E1')?.description).toBe('mine');
    // Let it go: the delete goes, the element and its changes stay.
    await s.drop(del);
    expect(s.outbox).toEqual([]);
    expect(await db.outboxRows(id)).toEqual([]);
    expect(sentTo(keel)).toEqual(['traits', 'description']);
  });

  it('keeps them across a reload while the delete waits, and puts them back in order when it is refused', async () => {
    const { s, id, keel } = await world({ plays: true });
    keel.offline = true;
    await s.edit('E1', { traits: ['T1', 'T2'] }, s.serverCopy('E1'), s.writeSeal('E1', 'traits'));
    await s.edit('E1', { description: 'mine' }, s.serverCopy('E1'), 'another-copy');
    await s.remove('E1');
    forgetSession(id);
    const again = await openWorld(id);
    expect(shape(again.outbox)).toEqual([['delete', '']]);
    expect(again.get('E1')).toBeUndefined();
    // No PIN: the refusal comes, nothing else is sent, and the edits are back ahead of the delete.
    keel.offline = false;
    setPin(again.rec, keel.pin);
    let first = true;
    globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const r = await keel.fetch(input, init);
      if ((init.method ?? 'GET').toUpperCase() === 'DELETE' && first) (first = false), setPin(again.rec, undefined);
      return r;
    }) as typeof fetch;
    await again.flush();
    expect(shape(again.outbox)).toEqual([['patch', 'traits'], ['patch', 'description'], ['delete', '']]);
    expect(shape(await db.outboxRows(id))).toEqual([['patch', 'traits'], ['patch', 'description'], ['delete', '']]);
    expect(again.get('E1')?.traits).toEqual(['T1', 'T2']);
    // A reload while it stands refused finds the same.
    forgetSession(id);
    const third = await openWorld(id);
    expect(shape(third.outbox)).toEqual([['patch', 'traits'], ['patch', 'description'], ['delete', '']]);
    setPin(third.rec, keel.pin);
    await third.flush();
    expect(keel.els.get('E1')!.description).toBe('mine');
  });

  it('puts them back with what a landing laid over them meanwhile', async () => {
    const { s, keel } = await world({ plays: true });
    let releaseX!: () => void;
    const heldX = new Promise<void>((r) => (releaseX = r));
    let xIn!: () => void;
    const xInside = new Promise<void>((r) => (xIn = r));
    let holdNext = true;
    globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      if ((init.method ?? 'GET').toUpperCase() === 'PATCH' && holdNext) {
        holdNext = false;
        xIn();
        await heldX;
      }
      return keel.fetch(input, init);
    }) as typeof fetch;
    await s.edit('E1', { description: 'x' }, s.serverCopy('E1'), s.writeSeal('E1', 'description'));
    await xInside;
    // A later description of the person's own, on the same copy, its own row (another seal).
    await s.edit('E1', { description: 'y' }, s.serverCopy('E1'), 'another-copy');
    // Delete pressed while X is sending: X stays, the later row is let go; then X lands.
    await s.remove('E1');
    releaseX();
    await s.flush();
    await s.flush();
    // The later row came back with X's "x" laid over its base: no card about this person's own text.
    expect(s.outbox.filter((r) => r.state === 'needs-you')).toEqual([]);
    expect(keel.els.get('E1')!.description).toBe('y');
  });

  it('a second Delete while the first is being written queues nothing more', async () => {
    const { s, id, keel } = await world({ plays: true });
    keel.offline = true;
    const g = hold(() => true, { after: true });
    const p = s.remove('E1');
    await g.inside;
    await expect(s.remove('E1')).resolves.toBe(false);
    g.release();
    await p;
    expect(shape(await db.outboxRows(id))).toEqual([['delete', '']]);
  });
});

describe('A row caught mid-send when the app closed, on a phone whose store refuses', () => {
  /**
   * An edit of E9 waiting, written to the store as 'sending' (the app closed while it was being sent),
   * and the session let go. E9 is these cases' own: an earlier case's send still under way reaches the
   * one global fetch, and so this keel, with E1.
   */
  async function caught() {
    const w = await world();
    w.keel.ownerPut({ id: 'E9', type: 'character', name: 'E9', description: 'd0' });
    w.keel.madeByPhone.add('E9');
    await w.s.pull();
    w.keel.offline = true;
    await w.s.edit('E9', { description: 'd1' }, w.s.serverCopy('E9'), w.s.writeSeal('E9', 'description'));
    await w.s.flush();
    forgetSession(w.id);
    await db.putOutboxRow(w.id, { ...w.s.outbox[0], state: 'sending' });
    w.keel.offline = false;
    return w;
  }

  it('opens the world with the row waiting, sends it, and the store keeps it until then', async () => {
    const { id, keel } = await caught();
    refusing = (a) => a[0] === 'putOutboxRow';
    try {
      const again = await openWorld(id);
      expect(again.outbox.map((r) => [r.op, r.state])).toEqual([['patch', 'waiting']]);
      expect((await db.outboxRows(id)).map((r) => r.state)).toEqual(['sending']);
      expect(again.get('E9')?.description).toBe('d1');
      // It is sent from here, once, and the store lets it go when it lands.
      await again.flush();
      expect(keel.sent.filter((b) => b.id === 'E9' && b.body.description === 'd1')).toHaveLength(1);
      expect(keel.els.get('E9')?.description).toBe('d1');
      expect(again.outbox).toEqual([]);
      expect(await db.outboxRows(id)).toEqual([]);
    } finally {
      refusing = null;
    }
  });

  it('still refuses to open on any other failure of that write', async () => {
    const { id } = await caught();
    refusing = (a) => (a[0] === 'putOutboxRow' ? new Error('database lantern-x is blocked by another tab') : false);
    try {
      await expect(openWorld(id)).rejects.toThrow('blocked by another tab');
    } finally {
      refusing = null;
    }
  });
});

describe('A refused delete whose put-back the store refused', () => {
  it('still holds the edits, and puts them back at the next load or on Let it go', async () => {
    const { s, id, keel } = await world({ plays: true });
    keel.offline = true;
    await s.edit('E1', { traits: ['T1', 'T2'] }, s.serverCopy('E1'), s.writeSeal('E1', 'traits'));
    await s.remove('E1');
    await s.flush();
    keel.offline = false;
    const g = hold((a) => a[0] === 'putOutboxRowsFolding' && Array.isArray(a[2]) && (a[2] as Row[]).some((r) => r.op === 'delete'), { fail: true });
    const p = s.flush();
    await g.inside;
    g.release();
    await expect(p).rejects.toThrow('the store refused the write');
    expect(shape(s.outbox)).toEqual([['delete', '']]);
    // A reload puts them back.
    forgetSession(id);
    const again = await openWorld(id);
    expect(shape(again.outbox)).toEqual([['patch', 'traits'], ['delete', '']]);
    expect(shape(await db.outboxRows(id))).toEqual([['patch', 'traits'], ['delete', '']]);
  });

  it('Let it go puts them back too', async () => {
    const { s, id, keel } = await world({ plays: true });
    keel.offline = true;
    await s.edit('E1', { traits: ['T1', 'T2'] }, s.serverCopy('E1'), s.writeSeal('E1', 'traits'));
    await s.remove('E1');
    await s.flush();
    keel.offline = false;
    const g = hold((a) => a[0] === 'putOutboxRowsFolding' && Array.isArray(a[2]) && (a[2] as Row[]).some((r) => r.op === 'delete'), { fail: true });
    const p = s.flush();
    await g.inside;
    g.release();
    await expect(p).rejects.toThrow('the store refused the write');
    setPin(s.rec, undefined);
    await s.drop(s.outbox.find((r) => r.op === 'delete')!);
    expect(shape(s.outbox)).toEqual([['patch', 'traits']]);
    expect(shape(await db.outboxRows(id))).toEqual([['patch', 'traits']]);
  });
});

describe('An edit of an element whose delete keel refused', () => {
  const sentE1 = (keel: InstanceType<typeof SealKeel>) => keel.sent.filter((x) => x.id === 'E1').map((x) => Object.keys(x.body).filter((k) => k !== 'left_out_seal').join('+'));
  const twoEditsThenDelete = async (s: Awaited<ReturnType<typeof world>>['s'], keel: InstanceType<typeof SealKeel>) => {
    keel.offline = true;
    await s.edit('E1', { traits: ['T1', 'T2'] }, s.serverCopy('E1'), s.writeSeal('E1', 'traits'));
    await s.edit('E1', { description: 'mine' }, s.serverCopy('E1'), 'another-copy');
    await s.remove('E1');
    await s.flush();
  };
  const putBackWrite = (a: unknown[]) => a[0] === 'putOutboxRowsFolding' && Array.isArray(a[2]) && (a[2] as Row[]).some((r) => r.op === 'delete' && r.state === 'refused');

  for (const redraw of [true, false]) {
    it(`never takes the edits the delete still holds (its put-back write failed${redraw ? ', a poll redrew' : ''})`, async () => {
      const { s, id, keel } = await world({ plays: true });
      await twoEditsThenDelete(s, keel);
      const g = hold(putBackWrite, { fail: true });
      keel.offline = false;
      const fl = s.flush().catch(() => undefined);
      await g.inside;
      g.release();
      await fl;
      if (redraw) await s.pull(true);
      // The refused delete still holds both; the element is on the screen again, as at keel.
      expect(s.get('E1')).toBeDefined();
      await s.edit('E1', { name: 'renamed' }, s.serverCopy('E1'), s.writeSeal('E1', 'name'));
      await s.flush();
      await s.flush();
      expect(sentE1(keel)).toEqual(['traits', 'description', 'name']);
      expect(keel.els.get('E1')).toMatchObject({ description: 'mine', traits: ['T1', 'T2'], name: 'renamed' });
      expect(await db.outboxRows(id)).toEqual([]);
    });
  }

  it('saved while the refusal is being written: the edits come back once, and no refused row comes back after a reload', async () => {
    const { s, id, keel } = await world({ plays: true });
    await twoEditsThenDelete(s, keel);
    const g = hold((a) => a[0] === 'putOutboxRow' && (a[2] as Row).op === 'delete' && (a[2] as Row).state === 'refused');
    keel.offline = false;
    const f = s.flush();
    await g.inside;
    const e = s.edit('E1', { name: 'renamed' }, s.serverCopy('E1'), s.writeSeal('E1', 'name'));
    g.release();
    await f;
    await e;
    await s.flush();
    await s.flush();
    expect(sentE1(keel)).toEqual(['traits', 'description', 'name']);
    expect(s.outbox).toEqual([]);
    forgetSession(id);
    const again = await openWorld(id);
    expect(again.outbox).toEqual([]);
  });
});

describe('An edit of an element a waiting delete took off the screen', () => {
  it('is refused before it changes anything: a refused change of the element stays', async () => {
    const { s, keel } = await world();
    // X is held at keel, then refused (403); the delete pressed meanwhile cannot reach keel.
    let releaseX!: () => void;
    const heldX = new Promise<void>((r) => (releaseX = r));
    let xIn!: () => void;
    const xInside = new Promise<void>((r) => (xIn = r));
    let first = true;
    globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const method = (init.method ?? 'GET').toUpperCase();
      if (method === 'PATCH' && first) {
        first = false;
        xIn();
        await heldX;
        return new Response(JSON.stringify({ error: { code: 'keeper_only', type: 'permission_denied', message: 'Only a keeper may change this.', param: null } }), { status: 403, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'DELETE') throw new TypeError('Failed to fetch');
      return keel.fetch(input, init);
    }) as typeof fetch;
    await s.edit('E1', { description: 'x' }, s.serverCopy('E1'), s.writeSeal('E1', 'description'));
    await xInside;
    await s.remove('E1');
    releaseX();
    await s.flush();
    expect(shape(s.outbox)).toEqual([['patch', 'description'], ['delete', '']]);
    expect(s.outbox[0].state).toBe('refused');
    await expect(s.edit('E1', { name: 'renamed' }, s.serverCopy('E1'), s.writeSeal('E1', 'name'))).rejects.toThrow('That element is not on this phone.');
    expect(shape(s.outbox)).toEqual([['patch', 'description'], ['delete', '']]);
  });
});

describe('Edits of an element while its refused delete puts back the edits it held', () => {
  const sentE1 = (keel: InstanceType<typeof SealKeel>) => keel.sent.filter((x) => x.id === 'E1').map((x) => Object.keys(x.body).filter((k) => k !== 'left_out_seal').join('+'));
  const putBackWrite = (a: unknown[]) => a[0] === 'putOutboxRowsFolding' && Array.isArray(a[2]) && (a[2] as Row[]).some((r) => r.op === 'delete' && r.state === 'refused');
  const rename = (s: Awaited<ReturnType<typeof world>>['s'], v: string) =>
    s.edit('E1', { name: v }, s.serverCopy('E1'), s.writeSeal('E1', 'name')).then(() => 'saved', (e) => `threw ${(e as Error).message}`);
  /** Two edits, a Delete keel refuses, and a put-back the store refused: the delete still holds both. */
  const refusedAndStillHolding = async () => {
    const w = await world({ plays: true });
    const { s, keel } = w;
    keel.offline = true;
    await s.edit('E1', { traits: ['T1', 'T2'] }, s.serverCopy('E1'), s.writeSeal('E1', 'traits'));
    await s.edit('E1', { description: 'mine' }, s.serverCopy('E1'), 'another-copy');
    await s.remove('E1');
    await s.flush();
    const g = hold(putBackWrite, { fail: true });
    keel.offline = false;
    const fl = s.flush().catch(() => undefined);
    await g.inside;
    g.release();
    await fl;
    keel.offline = true;
    return w;
  };
  /** A reload, then signal: what keel ends with. */
  const reloadAndSend = async (id: string, keel: InstanceType<typeof SealKeel>) => {
    forgetSession(id);
    const again = await openWorld(id);
    setPin(again.rec, keel.pin);
    keel.offline = false;
    await again.flush();
    await again.flush();
    return again;
  };

  it('two saves made during an edit\'s put-back land in the order they were made', async () => {
    const { s, id, keel } = await refusedAndStillHolding();
    // The first save's put-back commits and its answer is held; the second save comes meanwhile.
    const g = hold(putBackWrite, { after: true });
    const first = rename(s, 'first');
    await g.inside;
    const second = rename(s, 'second');
    g.release();
    expect(await first).toBe('saved');
    expect(await second).toBe('saved');
    const again = await reloadAndSend(id, keel);
    expect(again.outbox.filter((r) => r.op !== 'delete')).toEqual([]);
    expect(keel.els.get('E1')).toMatchObject({ description: 'mine', traits: ['T1', 'T2'], name: 'second' });
  });

  it('a save made during an edit\'s put-back whose write fails loses none of the held edits', async () => {
    const { s, id, keel } = await refusedAndStillHolding();
    const g = hold(putBackWrite, { fail: true });
    const first = rename(s, 'first');
    await g.inside;
    const second = rename(s, 'second');
    g.release();
    // The first save meets the store's refusal and says so; the second puts them back and is saved.
    expect(await first).toBe('threw the store refused the write');
    expect(await second).toBe('saved');
    await reloadAndSend(id, keel);
    expect(sentE1(keel)).toEqual(['traits', 'description', 'name']);
    expect(keel.els.get('E1')).toMatchObject({ description: 'mine', traits: ['T1', 'T2'], name: 'second' });
  });

  it("an edit saved during the flush's own put-back waits for it, then is saved behind the edits put back", async () => {
    const { s, id, keel } = await world({ plays: true });
    keel.offline = true;
    await s.edit('E1', { traits: ['T1', 'T2'] }, s.serverCopy('E1'), s.writeSeal('E1', 'traits'));
    await s.edit('E1', { description: 'mine' }, s.serverCopy('E1'), 'another-copy');
    await s.remove('E1');
    const g = hold(putBackWrite);
    keel.offline = false;
    const fl = s.flush();
    await g.inside;
    const r = rename(s, 'renamed');
    g.release();
    await fl;
    expect(await r).toBe('saved');
    await s.flush();
    await s.flush();
    expect(sentE1(keel)).toEqual(['traits', 'description', 'name']);
    expect(keel.els.get('E1')).toMatchObject({ description: 'mine', traits: ['T1', 'T2'], name: 'renamed' });
    forgetSession(id);
    const again = await openWorld(id);
    expect(again.outbox.filter((r) => r.op !== 'delete')).toEqual([]);
  });

  it('a Delete pressed while Let it go puts them back lets each go once', async () => {
    const { s, id, keel } = await refusedAndStillHolding();
    const del = s.outbox.find((r) => r.op === 'delete')!;
    const g = hold(putBackWrite);
    const dropped = s.drop(del);
    await g.inside;
    const removed = s.remove('E1');
    g.release();
    await dropped;
    await expect(removed).resolves.toBe(true);
    // The edits are held once, by the new delete; nothing else of the element is in the store.
    const rows = await db.outboxRows(id);
    expect(shape(rows)).toEqual([['delete', '']]);
    expect(rows[0].letGo?.map((r) => Object.keys(r.values).join('+'))).toEqual(['traits', 'description']);
    // keel refuses this delete too: each edit is sent once.
    await reloadAndSend(id, keel);
    expect(sentE1(keel)).toEqual(['traits', 'description']);
  });

  it('an edit and a Try again that both wait on a put-back the store refuses leave no delete holding them', async () => {
    const { s, id, keel } = await refusedAndStillHolding();
    const del = s.outbox.find((r) => r.op === 'delete')!;
    const g = hold(putBackWrite, { fail: true });
    const first = s.putBack(del).catch(() => undefined);
    await g.inside;
    const edited = rename(s, 'renamed');
    const retried = s.retryRefused(del).then(() => 'retried', (e) => `threw ${(e as Error).message}`);
    g.release();
    await first;
    const e = await edited;
    await retried;
    // Memory and store agree: no delete still holds an edit that is also in the outbox.
    const rows = await db.outboxRows(id);
    expect(rows.filter((r) => r.letGo?.length)).toEqual([]);
    expect(e).toBe('saved');
    const again = await reloadAndSend(id, keel);
    expect(again.outbox.filter((r) => r.letGo?.length)).toEqual([]);
    // Each held edit is sent once. The Try again resent the delete, and keel refused it again; the edit
    // saved after the Try again waits behind that refused delete, as any later row does.
    expect(sentE1(keel)).toEqual(['traits', 'description']);
    expect(shape(again.outbox)).toEqual([['delete', ''], ['patch', 'name']]);
    expect(again.outbox[0].state).toBe('refused');
  });

  it('a reload opens the world while the store refuses every put-back, the delete still holding them', async () => {
    const { id, keel } = await refusedAndStillHolding();
    refusing = putBackWrite;
    try {
      forgetSession(id);
      const again = await openWorld(id);
      const del = again.outbox.find((r) => r.op === 'delete')!;
      expect(shape(again.outbox)).toEqual([['delete', '']]);
      expect(del.state).toBe('refused');
      expect(del.letGo?.length).toBe(2);
      expect(again.get('E1')).toBeDefined();
    } finally {
      refusing = null;
    }
    // The store takes writes again: the next reload puts them back, and each is sent once.
    await reloadAndSend(id, keel);
    expect(sentE1(keel)).toEqual(['traits', 'description']);
  });

  it("a sort plan run while the refusal's put-back is written counts the element as deleting, never removed elsewhere", async () => {
    const { s, keel } = await world({ plays: true });
    keel.offline = true;
    await s.edit('E1', { traits: ['T1', 'T2'] }, s.serverCopy('E1'), s.writeSeal('E1', 'traits'));
    const row = { kind: 'add_to' as const, source_line: 'x', target: { id: 'E1', type: 'character', name: 'E1' }, field: 'description', op: 'append' as const, value: 'More.' };
    const p = planWrites([{ key: '0', row }], (x) => s.get(x), new Set(['E1']), { base: (x) => s.serverCopy(x), seal: (x, f) => s.writeSeal(x, f) });
    await s.remove('E1');
    const g = hold(putBackWrite);
    keel.offline = false;
    const fl = s.flush();
    await g.inside;
    const ran = await runWrites(s, { plan: fixPlan(p.writes), notes: [] }, () => {});
    g.release();
    await fl;
    expect(ran).toEqual({ gone: 0, deleting: 1 });
  });
});
