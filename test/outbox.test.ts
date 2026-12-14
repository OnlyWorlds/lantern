// The outbox and the feed against a scrappy fake keel that refuses what keel refuses:
// a stale If-Match (412 with `current`), a write without the PIN (401), an id that exists (409).
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map<string, string>();
Object.assign(globalThis, {
  window: globalThis,
  localStorage: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  },
});

const { openWorld, forgetSession, setBuildBehind } = await import('../src/world');
const { setPin } = await import('../src/pin');
const db = await import('../src/db');
type OutboxRowT = import('../src/db').OutboxRow;
const { HIDDEN_REFUSAL } = await import('../src/hidden');

type El = Record<string, unknown> & { id: string; type: string; change_seq: number };

class FakeKeel {
  els = new Map<string, El>();
  deleted: { id: string; type: string; seq: number }[] = [];
  seq = 0;
  /** How the next stale If-Match is answered: keel's own form by default; then once each, a 412 without `current`, or one of another code (a view that moved). */
  next412: 'whole' | 'no-current' | 'other-code' = 'whole';
  /** Run once, right after the next stale If-Match is answered (what happens between the 412 and the read). */
  after412: (() => void) | null = null;
  /** keel answers a read of a deleted element 410 (its tombstone); this fake says 404 unless told. */
  goneIs410 = false;
  pin = '1234';
  offline = false;
  calls: string[] = [];
  resyncOnce = false;
  /** Set: the key is a guest's, and this is its view epoch (bumped by a roster change, no change_seq). */
  epoch: number | null = null;
  /** Writes wait on this before answering (a send held in flight). */
  gate: Promise<void> | null = null;
  /** The next write is applied, then its answer is lost, and the network stays down. */
  dropAnswerOnce = false;
  /** Set: keel refuses this key on every route (revoked, or no longer known). */
  keyGone: 'key_revoked' | 'invalid_credentials' | null = null;
  /** The next write answers this error instead. */
  nextError: { status: number; code: string } | null = null;
  /** Set: this key may not create an element hidden (a member). */
  cannotHide = false;
  /** The world's house (keel's elements/charter.py): ids of Laws and Objects this key, below keeper, may not change or delete. */
  house = new Set<string>();
  /** Set: the account's PIN wall is locked for this many seconds (core/auth.py: checked before the PIN). */
  pinLocked: number | null = null;
  /** A walk from zero fails (a resync whose walk drops). */
  failZeroWalk = false;
  /** Runs once while a feed page is in flight, after the page was built (something landing mid-walk). */
  beforePage: (() => Promise<void>) | null = null;
  idem = new Map<string, string>();
  /** Every write's body as sent. */
  bodies: { method: string; path: string; body: Record<string, unknown> }[] = [];
  uploads = 0;
  /** keel refuses the picture's ticket (storage_full is a 403, quota_exceeded a 429). */
  refuseTicket: { status: number; code: string } | null = null;

  put(el: Omit<El, 'change_seq'>): El {
    const full = { ...el, change_seq: ++this.seq } as El;
    this.els.set(el.id, full);
    return full;
  }

  json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }

  err(status: number, code: string, extra: Record<string, unknown> = {}, param: string | null = null): Response {
    return this.json(status, { error: { code, message: code, type: 'x', param }, ...extra });
  }

  /** Set: the web host in front of keel refuses a write whose body matches, before keel sees it. */
  hostBlock: RegExp | null = null;
  /** keel's limit on one element (keel 656): a write whose body matches is refused in keel's shape. */
  overLimit: RegExp | null = null;
  /** keel's `limit` key on the over-limit refusal, and other words for its sentence (a keel that names the limit and rewords). */
  overLimitKey: string | null = null;
  overLimitWords: string | null = null;
  /** Set: the host refuses the feed's reads too. */
  hostBlockReads = false;
  /** The host's page title: its "Blocked" page, or another page of its own. */
  hostTitle = 'Blocked';

  /** The host's own answer: 403, text/html, no keel envelope, as the live host serves it. */
  hostPage(): Response {
    const html = `<!DOCTYPE html><html><head><title>${this.hostTitle}</title></head><body><h1>Sorry, you have been blocked</h1></body></html>`;
    return new Response(html, { status: 403, headers: { 'content-type': 'text/html; charset=UTF-8' } });
  }

  fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    if (this.offline) throw new TypeError('Failed to fetch');
    const url = new URL(String(input));
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = new Headers(init.headers);
    const path = url.pathname.replace('/api/v2', '').replace(/\/+$/, '');
    this.calls.push(`${method} ${path}`);
    if (this.hostBlock && method !== 'GET' && this.hostBlock.test(String(init.body ?? ''))) {
      if (this.gate) await this.gate;
      return this.hostPage();
    }
    if (this.hostBlockReads && method === 'GET' && path.startsWith('/changes')) return this.hostPage();
    if (this.overLimit && method !== 'GET' && this.overLimit.test(String(init.body ?? ''))) {
      // keel elements/weight.py and core/errors.py: 422 invalid_request, no param, the type in the sentence.
      const type = path.split('/')[1] ?? 'element';
      const message = this.overLimitWords ?? `This ${type} was not saved: an element holds at most 1 MB of text and links. Shorten a text, or split it over more than one element.`;
      return this.json(422, { error: { type: 'invalid_request', code: 'invalid_request', param: null, message, ...(this.overLimitKey ? { limit: this.overLimitKey } : {}) } });
    }
    // The media edge (its own host, the ticket is its pass) and, below, keel's ticket for it, as
    // test/online.test.ts fakes them.
    if (url.host === 'edge.test') {
      this.uploads++;
      return this.json(200, { url: `https://media.onlyworlds.com/w/${this.uploads}.webp`, key: `w/${this.uploads}.webp`, bytes: 1, type: 'image/webp', etag: 'x' });
    }
    // keel resolves the key before the PIN (core/auth.py): a revoked key is key_revoked, a key it
    // no longer knows (a removed member's, a deleted world's) invalid_credentials with no param.
    if (this.keyGone) return this.err(401, this.keyGone);
    // A PIN refusal names its header (param API-Pin).
    const sentPin = headers.get('API-Pin');
    // keel checks the PIN wall before the PIN itself: a locked account refuses the right PIN too, with
    // the lock's seconds as Retry-After (core/auth.py _check_walls, core/throttle.py). keel answers a
    // write with no PIN the same way; Lantern never writes without one, so only a sent PIN is played.
    if (sentPin && this.pinLocked !== null) {
      return new Response(JSON.stringify({ error: { code: 'rate_limited', type: 'rate_limited', message: 'Too many failed PIN attempts. Try again later.', param: null } }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'Retry-After': String(this.pinLocked) },
      });
    }
    if (sentPin && sentPin !== this.pin) return this.err(401, 'invalid_credentials', {}, 'API-Pin');
    if (method !== 'GET' && !sentPin) return this.err(401, 'invalid_credentials', {}, 'API-Pin');

    if (path === '/media/ticket' && this.refuseTicket) {
      const refusal = this.refuseTicket; // as keel decided when the ask arrived
      if (this.gate) await this.gate;
      return this.err(refusal.status, refusal.code);
    }
    if (path === '/media/ticket') return this.json(200, { ticket: 't', upload_url: 'https://edge.test/up', prefix: 'w/', max_bytes: 15e6, exp: 0 });
    if (path === '/world') return this.json(200, { id: 'w1', name: 'Fake world' });
    // keel's /me: who this key is (a PIN sent here is proven, as above).
    if (path === '/me') return this.json(200, { role: 'guest', character: null });
    if (path === '/changes') {
      // keel's head read: the world's current change_seq and view epoch, no bodies (core/changes.py).
      // A guest's cursors carry the view epoch: "<seq>:<id>:<epoch>" (keel 4b R2).
      const cur = (seq: number) => (this.epoch === null ? String(seq) : `${seq}:ffffffff:${this.epoch}`);
      if (url.searchParams.get('head') === 'true') return this.json(200, { head: this.seq, cursor: cur(this.seq), changes: [], has_more: false, epoch: this.epoch });
      if (this.failZeroWalk && !url.searchParams.get('since')) throw new TypeError('Failed to fetch');
      const sinceRaw = url.searchParams.get('since');
      const staleEpoch = this.epoch !== null && sinceRaw && sinceRaw.split(':')[2] !== String(this.epoch);
      if ((this.resyncOnce || staleEpoch) && sinceRaw) {
        this.resyncOnce = false;
        return this.err(409, 'resync_required');
      }
      const since = Number((sinceRaw ?? '0').split(':')[0]);
      const changes = [
        ...[...this.els.values()].filter((e) => e.change_seq > since).map((e) => ({ op: 'upsert', id: e.id, type: e.type, element: e, change_seq: e.change_seq })),
        ...this.deleted.filter((d) => d.seq > since).map((d) => ({ op: 'delete', id: d.id, type: d.type, change_seq: d.seq })),
      ].sort((a, b) => a.change_seq - b.change_seq);
      if (this.beforePage) {
        const run = this.beforePage;
        this.beforePage = null;
        await run(); // the page above was built before this ran: it carries the older state
      }
      // An empty page echoes the caller's own cursor, as keel does (core/changes.py): after a
      // rewind that cursor sits past the head.
      return this.json(200, { cursor: changes.length || !sinceRaw ? cur(this.seq) : sinceRaw, changes, has_more: false, head: this.seq, epoch: this.epoch });
    }
    const m = path.match(/^\/([a-z]+)\/?([^/]*)\/?$/);
    if (!m) return this.err(404, 'not_found');
    const [, type, id] = m;
    const sent = init.body ? JSON.parse(String(init.body)) : {};
    if (method !== 'GET') this.bodies.push({ method, path, body: sent });
    // keel's seal is read from a write, never kept as a field (folder format 0.3.29).
    const { left_out_seal: _seal, ...body } = sent;
    if (method !== 'GET') {
      if (this.gate) await this.gate;
      if (this.nextError) {
        const e = this.nextError;
        this.nextError = null;
        return this.err(e.status, e.code);
      }
      // keel: a create carrying hidden: true from a key that cannot hide (probed live).
      if (this.cannotHide && method === 'POST' && body.hidden === true) return this.err(403, 'hidden_not_allowed');
      // keel: a change or delete of the house by a key below keeper (elements/charter.py HOUSE_MESSAGE).
      // The house is Laws and Objects only (HOUSE_TYPES): a Character is never refused this way.
      if (this.house.has(id) && (type === 'law' || type === 'object') && (method === 'PATCH' || method === 'DELETE')) {
        const message = `Only the world's owner and co-builders change this element. Nothing was written. Ask one of them, or propose the change: POST /api/v2/${type}/${id}/proposals.`;
        return this.json(403, { error: { code: 'keeper_only', type: 'permission_error', message, param: 'id' } });
      }
    }
    const answer = (r: Response): Response => {
      if (method !== 'GET' && this.dropAnswerOnce) {
        this.dropAnswerOnce = false;
        this.offline = true;
        throw new TypeError('Failed to fetch');
      }
      return r;
    };
    if (method === 'POST') {
      const key = headers.get('Idempotency-Key');
      if (key && this.idem.has(key)) {
        if (this.idem.get(key) !== String(init.body)) return this.err(409, 'idempotency_error');
        return this.json(201, this.els.get(body.id));
      }
      if (key && !this.els.has(body.id)) this.idem.set(key, String(init.body));
      if (this.els.has(body.id)) return this.err(409, 'id_conflict');
      return answer(this.json(201, this.put({ ...body, type })));
    }
    if (method === 'GET') {
      const el = this.els.get(id);
      if (!el && this.goneIs410 && this.deleted.some((d) => d.id === id)) return this.err(410, 'gone');
      return el ? this.json(200, el) : this.err(404, 'not_found');
    }
    if (method === 'PATCH') {
      const el = this.els.get(id);
      if (!el) return this.err(404, 'not_found');
      const ifMatch = headers.get('If-Match');
      if (ifMatch !== null && Number(ifMatch.replace(/"/g, '')) !== el.change_seq) {
        const form = this.next412;
        this.next412 = 'whole';
        const after = this.after412;
        this.after412 = null;
        if (after) queueMicrotask(after);
        if (form === 'no-current') return this.err(412, 'precondition_failed');
        if (form === 'other-code') return this.err(412, 'view_changed', { reason: 'view' });
        return this.err(412, 'precondition_failed', { current: el });
      }
      return answer(this.json(200, this.put({ ...el, ...body })));
    }
    if (method === 'DELETE') {
      // keel: a tombstone, and the id scrubbed from every other element's links in the same
      // transaction (the SDK's delete doc; keel's _scrub_cross_type), each scrubbed one bumped.
      const el = this.els.get(id);
      if (!el) return this.err(404, 'not_found');
      this.els.delete(id);
      this.deleted.push({ id, type, seq: ++this.seq });
      for (const other of [...this.els.values()]) {
        let hit = false;
        const next: El = { ...other };
        for (const [k, v] of Object.entries(other)) {
          if (k === 'id') continue;
          if (v === id) (next[k] = null), (hit = true);
          else if (Array.isArray(v) && v.includes(id)) (next[k] = v.filter((x) => x !== id)), (hit = true);
        }
        if (hit) this.put(next);
      }
      return answer(new Response(null, { status: 204 }));
    }
    return this.err(405, 'method_not_allowed');
  };
}

let keel: FakeKeel;
let n = 0;

async function freshWorld(role?: 'owner' | 'collaborator') {
  const id = `w-${++n}`;
  await db.putWorldRecord({ id, name: 'Fake world', kind: 'online', apiKey: 'ow_w_' + 'a'.repeat(40), keyKind: 'write', addedAt: '', ...(role ? { role } : {}) });
  forgetSession(id);
  return openWorld(id);
}

beforeEach(async () => {
  keel = new FakeKeel();
  globalThis.fetch = keel.fetch as typeof fetch;
  store.clear();
  setBuildBehind(false);
  // keel's wrong-PIN wait is the account's: one test's lock is not the next one's.
  await db.kvSet('sendWait:lantern-pin-account', undefined);
});

describe('pull', () => {
  it('fetches the world from zero, then only what changed', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    keel.put({ id: 'b', type: 'location', name: 'Tharn' });
    const s = await freshWorld();
    await s.pull();
    expect(s.get('a')?.name).toBe('Ada');
    expect(s.rec.cursor).toBe('2');
    keel.put({ ...keel.els.get('a')!, name: 'Ada Vell' });
    keel.els.delete('b');
    keel.deleted.push({ id: 'b', type: 'location', seq: ++keel.seq });
    await s.pull();
    expect(s.get('a')?.name).toBe('Ada Vell');
    expect(s.get('b')).toBeUndefined();
    expect(keel.calls.filter((c) => c.startsWith('GET /changes')).length).toBe(2);
  });

  it('a session let go mid-walk writes nothing more: no pages, no cursor', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    const walk = s.pull();
    forgetSession(s.id); // the world opened under another key while the old key's walk was in flight
    await walk;
    expect(await db.allElements(s.id)).toEqual([]);
    expect((await db.getWorldRecord(s.id))?.cursor).toBeUndefined();
  });

  it('on resync_required drops the copy and walks from zero', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    keel.resyncOnce = true;
    await s.pull();
    expect(s.get('a')?.name).toBe('Ada');
    expect(s.status).toBe('idle');
  });

  it('the quiet poll: nothing new draws nothing; a reveal arrives and draws once; never a syncing banner', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    let draws = 0;
    const statuses: string[] = [];
    s.subscribe(() => {
      draws++;
      statuses.push(s.status);
    });
    keel.calls = [];
    await s.pull(true);
    expect(draws).toBe(0);
    // Nothing moved: one head read, no walk, and not the world's name and picture.
    expect(keel.calls).toEqual(['GET /changes']);
    keel.put({ id: 'r', type: 'narrative', name: 'A rusted sword' });
    keel.calls = [];
    await s.pull(true);
    expect(s.get('r')?.name).toBe('A rusted sword');
    expect(keel.calls).toEqual(['GET /changes', 'GET /changes']); // the head moved: the walk
    expect(draws).toBe(1);
    expect(statuses).not.toContain('syncing');
    // Losing signal is still said (a draw); coming back clears it (another).
    keel.offline = true;
    await s.pull(true);
    expect(s.status).toBe('offline');
    expect(draws).toBe(2);
    keel.offline = false;
    await s.pull(true);
    expect(s.status).toBe('idle');
    expect(draws).toBe(3);
  });

  it("a guest's view changing with no change in the world (a Character taken away) reaches the phone by the poll", async () => {
    keel.epoch = 1;
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    keel.put({ id: 'secret', type: 'narrative', name: 'What Ada knew' });
    const s = await freshWorld();
    await s.pull();
    expect(s.get('secret')).toBeDefined();
    // The owner takes the guest's Character: the element leaves the view, the head does not move.
    keel.els.delete('secret');
    keel.epoch = 2;
    await s.pull(true);
    expect(s.get('secret')).toBeUndefined();
    expect(s.status).toBe('idle');
    // Settled: the next poll is one head read again.
    keel.calls = [];
    await s.pull(true);
    expect(keel.calls).toEqual(['GET /changes']);
  });

  it('a world rewound behind the head this phone applied is read again from zero, by the poll and by a full read', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    keel.put({ id: 'b', type: 'character', name: 'Bren' });
    const s = await freshWorld();
    await s.pull();
    expect(s.get('b')).toBeDefined();
    // keel is restored to a backup from before Bren: the head goes back to 1.
    keel.els.delete('b');
    keel.seq = 1;
    await s.pull(true);
    expect(s.get('b')).toBeUndefined();
    expect(s.get('a')?.name).toBe('Ada');
    // Settled: the next poll is one head read again.
    keel.calls = [];
    await s.pull(true);
    expect(keel.calls).toEqual(['GET /changes']);
    // The same rewind met by a full read (on open): its walk ends behind the head applied.
    keel.put({ id: 'c', type: 'character', name: 'Cass' });
    await s.pull();
    expect(s.get('c')).toBeDefined();
    keel.els.delete('c');
    keel.seq = 1;
    await s.pull();
    expect(s.get('c')).toBeUndefined();
    expect(s.status).toBe('idle');
  });

  it('a send that settles while a fresh read walks keeps its answer through the swap', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    await s.edit('a', { name: 'Ada Vell' }); // waits for the PIN
    keel.resyncOnce = true;
    keel.beforePage = async () => {
      setPin(s.rec, keel.pin);
      await s.flush();
    };
    await s.pull();
    expect(keel.els.get('a')?.name).toBe('Ada Vell');
    expect(s.waitingCount()).toBe(0);
    expect(s.serverCopy('a')?.name).toBe('Ada Vell');
    expect(s.get('a')?.name).toBe('Ada Vell');
  });

  it('a change that arrives while an edit sheet is open is a conflict, never silently overwritten', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada', description: 'A smith.' });
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, keel.pin);
    // The player opens the description: the base is taken now.
    const atOpen = s.serverCopy('a');
    // The game master changes the same field; the poll brings it in while the sheet is open.
    keel.put({ ...keel.els.get('a')!, description: 'A smith, and a spy.' });
    await s.pull(true);
    expect(s.get('a')?.description).toBe('A smith, and a spy.');
    // The player saves what they typed over the old text.
    await s.edit('a', { description: 'A smith who sings.' }, atOpen);
    await s.flush();
    expect(keel.els.get('a')!.description).toBe('A smith, and a spy.');
    expect(s.outbox[0]?.state).toBe('needs-you');
  });

  it('a quiet poll before the first full read is a full read', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull(true);
    expect(s.get('a')?.name).toBe('Ada');
    // The world's own read went too (the quiet poll skips it once a copy exists).
    expect(keel.calls).toContain('GET /world');
  });

  it('offline: keeps what the phone has and says so', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    keel.offline = true;
    await s.pull();
    expect(s.status).toBe('offline');
    expect(s.get('a')?.name).toBe('Ada');
  });
});

describe('outbox', () => {
  it('one PIN for every world of your account; a world opened with a key keeps its own', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const mine = await freshWorld('owner');
    const alsoMine = await freshWorld('collaborator');
    const keyed = await freshWorld();
    setPin(mine.rec, keel.pin);
    expect(alsoMine.pinKnown()).toBe(true);
    expect(keyed.pinKnown()).toBe(false);
    await alsoMine.pull();
    await alsoMine.edit('a', { name: 'Ada Vell' });
    await alsoMine.flush();
    expect(alsoMine.needPin).toBe(false);
    expect(keel.els.get('a')?.name).toBe('Ada Vell');
    await keyed.pull();
    await keyed.edit('a', { name: 'Ada of the Key' });
    await keyed.flush();
    expect(keyed.needPin).toBe(true);
    expect(keel.els.get('a')?.name).toBe('Ada Vell');
  });

  it('an edit shows at once, waits for the PIN, then sends with If-Match', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    await s.edit('a', { name: 'Ada Vell' });
    await s.flush();
    expect(s.get('a')?.name).toBe('Ada Vell');
    expect(s.needPin).toBe(true);
    expect(s.waitingCount()).toBe(1);
    setPin(s.rec, '1234');
    await s.flush();
    expect(s.waitingCount()).toBe(0);
    expect(keel.els.get('a')?.name).toBe('Ada Vell');
    expect((await db.outboxRows(s.id)).length).toBe(0);
  });

  it('a picture added later shows at once from the phone, is uploaded, then set as image_url with If-Match', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    const photo = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/webp' });
    await s.edit('a', {}, s.serverCopy('a'), null, photo);
    expect(String(s.get('a')?.image_url)).toMatch(/^blob:/);
    expect(s.pending('a').has('image_url')).toBe(true);
    setPin(s.rec, '1234');
    await s.flush();
    expect(keel.uploads).toBe(1);
    expect(keel.els.get('a')?.image_url).toBe('https://media.onlyworlds.com/w/1.webp');
    expect(keel.els.get('a')?.name).toBe('Ada');
    expect(s.get('a')?.image_url).toBe('https://media.onlyworlds.com/w/1.webp');
    expect((await db.outboxRows(s.id)).length).toBe(0);
  });

  it('the newest picture wins: a photo replaces a removal still waiting, and a removal replaces a waiting photo', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada', image_url: 'https://media.onlyworlds.com/old.webp' });
    const s = await freshWorld();
    await s.pull();
    const photo = new Blob([new Uint8Array([1])], { type: 'image/webp' });
    await s.edit('a', { image_url: '' }, s.serverCopy('a'));
    await s.edit('a', {}, s.serverCopy('a'), null, photo);
    expect(s.outbox.length).toBe(1);
    expect('image_url' in s.outbox[0].values).toBe(false);
    expect(s.outbox[0].photo).toBe(photo);
    await s.edit('a', { image_url: '' }, s.serverCopy('a'));
    expect(s.outbox[0].photo).toBeUndefined();
    expect(s.get('a')?.image_url).toBe('');
    setPin(s.rec, '1234');
    await s.flush();
    expect(keel.uploads).toBe(0);
    expect(keel.els.get('a')?.image_url).toBe('');
  });

  it('a full picture store refuses the picture alone: other changes and a caught note still land', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    keel.put({ id: 'b', type: 'character', name: 'Bo' });
    const s = await freshWorld();
    await s.pull();
    keel.refuseTicket = { status: 403, code: 'storage_full' };
    const photo = new Blob([new Uint8Array([1])], { type: 'image/webp' });
    await s.edit('a', {}, s.serverCopy('a'), null, photo);
    await s.edit('b', { name: 'Bo Vell' });
    const caught = await s.create('narrative', { name: 'A page', supertype: 'Unsorted' }, photo);
    setPin(s.rec, '1234');
    await s.flush();
    expect(keel.els.get('b')?.name).toBe('Bo Vell');
    expect(keel.els.get(caught)?.name).toBe('A page');
    expect(keel.els.get(caught)?.image_url).toBeUndefined();
    const refused = s.outbox.filter((r) => r.state === 'refused');
    expect(refused.map((r) => r.id).sort()).toEqual(['a', caught].sort());
    expect(refused.every((r) => r.photo && /storage is full/.test(r.error ?? ''))).toBe(true);
    expect(s.outbox.filter((r) => r.state !== 'refused').length).toBe(0);
    // Room again: tried again, the picture lands on its own.
    keel.refuseTicket = null;
    for (const r of refused) await s.retryRefused(r);
    await s.flush();
    expect(keel.els.get('a')?.image_url).toMatch(/^https:\/\/media\.onlyworlds\.com\//);
    expect(keel.els.get(caught)?.image_url).toMatch(/^https:\/\/media\.onlyworlds\.com\//);
    expect(s.outbox.length).toBe(0);
  });

  it('two edits to one element while waiting become one row', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    await s.edit('a', { name: 'Ada Vell' });
    await s.edit('a', { age: 54 });
    expect(s.outbox.length).toBe(1);
    expect(s.outbox[0].values).toEqual({ name: 'Ada Vell', age: 54 });
  });

  it('412 on an untouched field: re-sends by itself on the new copy', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada', age: 50 });
    const s = await freshWorld();
    await s.pull();
    await s.edit('a', { name: 'Ada Vell' });
    keel.put({ ...keel.els.get('a')!, age: 51 }); // someone else, another field
    setPin(s.rec, '1234');
    await s.flush();
    expect(s.waitingCount()).toBe(0);
    expect(s.needsYouCount()).toBe(0);
    expect(keel.els.get('a')).toMatchObject({ name: 'Ada Vell', age: 51 });
  });

  it('412 on the same field: needs you, and keep-mine sends on the new copy', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    await s.edit('a', { name: 'Ada Vell' });
    keel.put({ ...keel.els.get('a')!, name: 'Ada of Tharn' });
    setPin(s.rec, '1234');
    await s.flush();
    expect(s.needsYouCount()).toBe(1);
    const row = s.outbox[0];
    expect(row.state).toBe('needs-you');
    expect(row.current?.name).toBe('Ada of Tharn');
    await s.resolve(row, ['name']);
    await s.flush();
    expect(keel.els.get('a')?.name).toBe('Ada Vell');
    expect(s.outbox.length).toBe(0);
  });

  it('412 on the same field: take-theirs drops the edit and keeps their copy', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    await s.edit('a', { name: 'Ada Vell' });
    keel.put({ ...keel.els.get('a')!, name: 'Ada of Tharn' });
    setPin(s.rec, '1234');
    await s.flush();
    await s.resolve(s.outbox[0], []);
    expect(s.outbox.length).toBe(0);
    expect(s.get('a')?.name).toBe('Ada of Tharn');
    expect(keel.els.get('a')?.name).toBe('Ada of Tharn');
  });

  it('412 without the current copy: the element is read again and the edit goes on it, never "Deleted elsewhere"', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada', age: 50 });
    const s = await freshWorld();
    await s.pull();
    await s.edit('a', { name: 'Ada Vell' });
    keel.put({ ...keel.els.get('a')!, age: 51 }); // someone else, another field
    keel.next412 = 'no-current';
    setPin(s.rec, '1234');
    await s.flush();
    expect(s.outbox.filter((r) => r.state === 'gone')).toEqual([]);
    expect(s.waitingCount()).toBe(0);
    expect(keel.els.get('a')).toMatchObject({ name: 'Ada Vell', age: 51 });
  });

  it('412 without the current copy on an element deleted since: gone, by the read\'s 410 (keel\'s tombstone)', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    await s.edit('a', { name: 'Ada Vell' });
    keel.put({ ...keel.els.get('a')!, name: 'Ada' });
    keel.next412 = 'no-current';
    keel.goneIs410 = true;
    keel.after412 = () => { keel.els.delete('a'); keel.deleted.push({ id: 'a', type: 'character', seq: ++keel.seq }); }; // deleted between the 412 and the read
    setPin(s.rec, '1234');
    await s.flush();
    expect(s.outbox[0]?.state).toBe('gone');
  });

  it('412 of another code (a view that moved): the element is read again and the edit goes on it, never refused', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada', age: 50 });
    const s = await freshWorld();
    await s.pull();
    await s.edit('a', { name: 'Ada Vell' });
    keel.put({ ...keel.els.get('a')!, age: 51 });
    keel.next412 = 'other-code';
    setPin(s.rec, '1234');
    await s.flush();
    expect(s.outbox.filter((r) => r.state === 'refused')).toEqual([]);
    expect(keel.els.get('a')).toMatchObject({ name: 'Ada Vell', age: 51 });
  });

  it("a link list's order is its value: another writer's reorder under an open edit is a conflict, never overwritten", async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada', friends: ['x', 'y'] });
    const s = await freshWorld();
    await s.pull();
    await s.edit('a', { friends: ['x', 'y', 'z'] });
    keel.put({ ...keel.els.get('a')!, friends: ['y', 'x'] });
    setPin(s.rec, '1234');
    await s.flush();
    expect(s.needsYouCount()).toBe(1);
    expect(keel.els.get('a')?.friends).toEqual(['y', 'x']);
  });

  it('a list held in its own order is sent and read back in that order (c, a, b)', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada', species: ['c', 'a', 'b'] });
    const s = await freshWorld();
    await s.pull();
    await s.edit('a', { species: ['c', 'a', 'b', 'd'] });
    setPin(s.rec, '1234');
    await s.flush();
    expect(s.needsYouCount()).toBe(0);
    expect(keel.els.get('a')?.species).toEqual(['c', 'a', 'b', 'd']);
  });

  it('a change of order alone is sent, and a stale base still resends it', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada', species: ['c', 'a', 'b'] });
    const s = await freshWorld();
    await s.pull();
    await s.edit('a', { species: ['a', 'b', 'c'] });
    keel.put({ ...keel.els.get('a')!, name: 'Ada Vell' });
    setPin(s.rec, '1234');
    await s.flush();
    expect(s.outbox.filter((r) => r.state === 'refused')).toEqual([]);
    expect(keel.els.get('a')?.species).toEqual(['a', 'b', 'c']);
  });

  it('a wrong PIN stops the outbox and asks again, once', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    await s.edit('a', { name: 'Ada Vell' });
    setPin(s.rec, '9999');
    await s.flush();
    expect(s.needPin).toBe(true);
    expect(s.waitingCount()).toBe(1);
    expect(keel.calls.filter((c) => c.startsWith('PATCH')).length).toBe(1);
  });

  it('no network: the change stays waiting and the screen says so', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    keel.offline = true;
    setPin(s.rec, '1234');
    await s.edit('a', { name: 'Ada Vell' });
    await s.flush();
    expect(s.waitingCount()).toBe(1);
    expect(s.status).toBe('offline');
    keel.offline = false;
    await s.flush();
    expect(s.waitingCount()).toBe(0);
  });

  it('a create made offline carries its own id and lands once', async () => {
    const s = await freshWorld();
    await s.pull();
    keel.offline = true;
    setPin(s.rec, '1234');
    const id = await s.create('narrative', { name: 'A page', supertype: 'Unsorted' });
    expect(s.get(id)?.supertype).toBe('Unsorted');
    keel.offline = false;
    await s.flush();
    expect(keel.els.get(id)?.name).toBe('A page');
    expect(s.outbox.length).toBe(0);
  });

  it('a create whose answer was lost (409 id_conflict) takes the server copy', async () => {
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.offline = true;
    const id = await s.create('narrative', { name: 'A page' });
    keel.offline = false;
    keel.put({ id, type: 'narrative', name: 'A page' }); // it reached the server before
    await s.flush();
    expect(s.outbox.length).toBe(0);
    expect(s.get(id)?.change_seq).toBeTypeOf('number');
  });

  it('a create sent again while keel still runs its first try (409 idempotency_in_flight) waits, never refuses', async () => {
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.offline = true;
    const id = await s.create('narrative', { name: 'A page' });
    await s.flush(); // the create's own flush, while offline
    keel.offline = false;
    keel.nextError = { status: 409, code: 'idempotency_in_flight' }; // keel's answer while the first is still running
    await s.flush();
    expect(s.outbox.length).toBe(1);
    expect(s.outbox[0].state).toBe('waiting');
    await s.flush();
    expect(s.outbox.length).toBe(0);
    expect(keel.els.get(id)?.name).toBe('A page');
  });

  it('deleted elsewhere: the edit offers keep-as-new', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    await s.edit('a', { name: 'Ada Vell' });
    keel.els.delete('a');
    setPin(s.rec, '1234');
    await s.flush();
    const row = s.outbox[0];
    expect(row.state).toBe('gone');
    await s.keepAsNew(row);
    await s.flush();
    const made = [...keel.els.values()].find((e) => e.name === 'Ada Vell');
    expect(made).toBeTruthy();
    expect(made!.id).not.toBe('a');
  });

  describe("keel's seal (left_out_seal, folder format 0.3.29)", () => {
    const patches = (id: string) => keel.bodies.filter((w) => w.method === 'PATCH' && w.path === `/character/${id}`).map((w) => w.body);
    /** Until the outbox's first row is on its way (held by `keel.gate`). */
    const inFlight = async (s: { outbox: OutboxRowT[] }) => {
      for (let i = 0; i < 200 && s.outbox[0]?.state !== 'sending'; i++) await new Promise((r) => setTimeout(r, 1));
    };
    /** The bodies in the order first sent, a resend after a 412 counted once. */
    const distinct = (bs: Record<string, unknown>[]) => bs.filter((b, i) => bs.findIndex((x) => JSON.stringify(x) === JSON.stringify(b)) === i);

    it('an edit sends the seal its sheet read as it opened; a copy with none sends none', async () => {
      keel.put({ id: 'a', type: 'character', name: 'Ada', left_out_seal: 'S1' });
      keel.put({ id: 'b', type: 'character', name: 'Bo' });
      const s = await freshWorld();
      await s.pull();
      await s.edit('a', { name: 'Ada Vell' }, s.serverCopy('a'), s.writeSeal('a', 'name'));
      await s.edit('b', { name: 'Bo Vell' }, s.serverCopy('b'), s.writeSeal('b', 'name'));
      setPin(s.rec, '1234');
      await s.flush();
      expect(patches('a')).toEqual([{ name: 'Ada Vell', left_out_seal: 'S1' }]);
      expect(patches('b')).toEqual([{ name: 'Bo Vell' }]);
    });

    it("writeSeal: the newest waiting row that holds the field gives its seal, else the copy's; a pair's two columns are one field", async () => {
      keel.put({ id: 'a', type: 'character', name: 'Ada', age: 50, left_out_seal: 'S1' });
      keel.put({ id: 'p', type: 'pin', name: 'P', element_type: 'location', element_id: 'l1', left_out_seal: 'P1' });
      keel.put({ id: 'c', type: 'character', name: 'Cass' });
      const s = await freshWorld();
      await s.pull();
      await s.edit('a', { name: 'Ada Vell' }, s.serverCopy('a'), s.writeSeal('a', 'name'));
      await s.edit('p', { element_id: null }, s.serverCopy('p'), s.writeSeal('p', 'element_id'));
      keel.put({ ...keel.els.get('a')!, age: 51, left_out_seal: 'S2' });
      keel.put({ ...keel.els.get('p')!, name: 'P2', left_out_seal: 'P2' });
      await s.pull();
      expect(s.serverCopy('a')?.left_out_seal).toBe('S2');
      expect(s.writeSeal('a', 'name')).toBe('S1');
      expect(s.writeSeal('a', 'age')).toBe('S2');
      expect(s.writeSeal('p', 'element_type')).toBe('P1');
      expect(s.writeSeal('p', 'name')).toBe('P2');
      expect(s.writeSeal('c', 'name')).toBeNull();
    });

    it('an edit under another seal never joins a waiting row: each row sends its own, a 412 keeping it', async () => {
      keel.put({ id: 'a', type: 'character', name: 'Ada', age: 50, left_out_seal: 'S1' });
      const s = await freshWorld();
      await s.pull();
      await s.edit('a', { name: 'Ada Vell' }, s.serverCopy('a'), s.writeSeal('a', 'name'));
      keel.put({ ...keel.els.get('a')!, age: 51, left_out_seal: 'S2' });
      await s.pull();
      await s.edit('a', { age: 52 }, s.serverCopy('a'), s.writeSeal('a', 'age'));
      expect(s.outbox.map((r) => r.seal)).toEqual(['S1', 'S2']);
      setPin(s.rec, '1234');
      await s.flush();
      const sent = patches('a');
      expect(sent.filter((b) => 'name' in b).every((b) => b.left_out_seal === 'S1')).toBe(true);
      expect(distinct(sent.filter((b) => 'age' in b))).toEqual([{ age: 52, left_out_seal: 'S2' }]);
      expect(keel.els.get('a')).toMatchObject({ name: 'Ada Vell', age: 52 });
      expect(s.outbox.length).toBe(0);
    });

    it('a fix joins the host-refused row under its seal; the fold stops at a row under another seal, which keeps its place', async () => {
      keel.put({ id: 'a', type: 'character', name: 'Ada', description: 'd', left_out_seal: 'S1' });
      const s = await freshWorld();
      await s.pull();
      setPin(s.rec, '1234');
      keel.hostBlock = /BAD/;
      await s.edit('a', { description: 'd BAD' }, s.serverCopy('a'), s.writeSeal('a', 'description'));
      await s.flush();
      expect(s.outbox[0]).toMatchObject({ state: 'refused', keepsText: true, seal: 'S1' });
      keel.put({ ...keel.els.get('a')!, name: 'Ada of Tharn', left_out_seal: 'S2' });
      await s.pull(true);
      await s.edit('a', { traits: ['t1'] }, s.serverCopy('a'), s.writeSeal('a', 'traits'));
      await s.flush();
      expect(s.outbox.map((r) => [r.state, r.seal])).toEqual([['refused', 'S1'], ['waiting', 'S2']]);
      await s.edit('a', { description: 'd fixed' }, s.serverCopy('a'), s.writeSeal('a', 'description'));
      await s.flush();
      // The fixed row goes first, under its own seal, then the later row under its own (each may be sent
      // again after keel's 412 on a copy its own earlier row moved).
      expect(distinct(patches('a'))).toEqual([
        { description: 'd fixed', left_out_seal: 'S1' },
        { traits: ['t1'], left_out_seal: 'S2' },
      ]);
      expect(s.outbox.length).toBe(0);
    });

    it("an edit under another seal strikes what it sends from the host-refused row, so a fixed refusal always goes", async () => {
      keel.put({ id: 'a', type: 'character', name: 'Ada', description: 'd', left_out_seal: 'S1' });
      const s = await freshWorld();
      await s.pull();
      setPin(s.rec, '1234');
      keel.hostBlock = /BAD/;
      await s.edit('a', { description: 'd BAD' }, s.serverCopy('a'), s.writeSeal('a', 'description'));
      await s.flush();
      keel.put({ ...keel.els.get('a')!, name: 'Ada of Tharn', left_out_seal: 'S2' });
      await s.pull(true);
      // Read under the newer copy's seal (a plan fixed then, or a sheet open since): never the refused row's.
      await s.edit('a', { description: 'd fixed' }, s.serverCopy('a'), 'S2');
      await s.flush();
      expect(s.outbox.length).toBe(0);
      expect(patches('a')).toEqual([{ description: 'd fixed', left_out_seal: 'S2' }]);
      expect(keel.els.get('a')?.description).toBe('d fixed');
    });

    it("Keep mine sends the row's own seal, never the 412 copy's", async () => {
      keel.put({ id: 'a', type: 'character', name: 'Ada', left_out_seal: 'S1' });
      const s = await freshWorld();
      await s.pull();
      await s.edit('a', { name: 'Ada Vell' }, s.serverCopy('a'), s.writeSeal('a', 'name'));
      keel.put({ ...keel.els.get('a')!, name: 'Ada of Tharn', left_out_seal: 'S2' });
      setPin(s.rec, '1234');
      await s.flush();
      const row = s.outbox[0];
      expect(row.state).toBe('needs-you');
      expect(row.current?.left_out_seal).toBe('S2');
      await s.resolve(row, ['name']);
      expect(row.seal).toBe('S1');
      await s.flush();
      expect(patches('a').at(-1)).toEqual({ name: 'Ada Vell', left_out_seal: 'S1' });
      expect(keel.els.get('a')?.name).toBe('Ada Vell');
    });

    it('a row the previous build saved (no seal key) sends none, whatever its base held', async () => {
      keel.put({ id: 'a', type: 'character', name: 'Ada', left_out_seal: 'S1' });
      const s = await freshWorld();
      await s.pull();
      const base = s.serverCopy('a')!;
      await db.putOutboxRow(s.id, { op: 'patch', id: 'a', type: 'character', base, values: { name: 'Ada Vell' }, state: 'waiting', createdAt: '2026-12-01T00:00:00Z' });
      forgetSession(s.id);
      const again = await openWorld(s.id);
      expect(again.writeSeal('a', 'name')).toBeNull();
      setPin(again.rec, '1234');
      await again.flush();
      expect(patches('a')).toEqual([{ name: 'Ada Vell' }]);
    });

    it('a seal that is not a string is none: a corrupt row sends none and gives none', async () => {
      keel.put({ id: 'a', type: 'character', name: 'Ada', left_out_seal: 'S1' });
      const s = await freshWorld();
      await s.pull();
      await db.putOutboxRow(s.id, { op: 'patch', id: 'a', type: 'character', base: s.serverCopy('a')!, seal: 42 as never, values: { name: 'Ada Vell' }, state: 'waiting', createdAt: '2026-12-01T00:00:00Z' });
      forgetSession(s.id);
      const again = await openWorld(s.id);
      expect(again.writeSeal('a', 'name')).toBeNull();
      setPin(again.rec, '1234');
      await again.flush();
      expect(patches('a')).toEqual([{ name: 'Ada Vell' }]);
    });

    it('a create sends no seal', async () => {
      const s = await freshWorld();
      await s.pull();
      const id = await s.create('character', { name: 'Wren' });
      expect(s.outbox.find((r) => r.id === id)?.seal).toBeNull();
      setPin(s.rec, '1234');
      await s.flush();
      const made = keel.bodies.find((w) => w.method === 'POST' && w.body.id === id);
      expect(made?.body).not.toHaveProperty('left_out_seal');
    });

    it('a resync after an unhide lands the walk\'s copy with its new seal, its stamp unmoved, and the next edit carries it', async () => {
      keel.epoch = 1;
      keel.put({ id: 'a', type: 'character', name: 'Ada', left_out_seal: 'S1' });
      const s = await freshWorld();
      await s.pull();
      expect(s.writeSeal('a', 'name')).toBe('S1');
      // The owner unhides a link: the view widens, the stamp stays, the old cursor is refused.
      keel.els.set('a', { ...keel.els.get('a')!, left_out_seal: 'S2' });
      keel.epoch = 2;
      await s.pull(true);
      expect(s.serverCopy('a')?.left_out_seal).toBe('S2');
      expect(s.writeSeal('a', 'name')).toBe('S2');
      await s.edit('a', { name: 'Ada Vell' }, s.serverCopy('a'), s.writeSeal('a', 'name'));
      setPin(s.rec, '1234');
      await s.flush();
      expect(patches('a')).toEqual([{ name: 'Ada Vell', left_out_seal: 'S2' }]);
    });

    it('an edit behind a waiting row keeps the copy it was drawn against: a change made elsewhere since is a card, never written over', async () => {
      keel.put({ id: 'a', type: 'character', name: 'Ada', description: 'd0', age: 50 });
      const s = await freshWorld();
      await s.pull();
      setPin(s.rec, '1234');
      // A sheet opened now, on description; an age edit goes out and is held in flight; the owner
      // rewrites description; then the sheet saves, behind the age row.
      const atOpen = s.serverCopy('a');
      let release = () => {};
      keel.gate = new Promise<void>((r) => (release = r));
      await s.edit('a', { age: 51 }, s.serverCopy('a'), s.writeSeal('a', 'age'));
      const sending = s.flush();
      await inFlight(s);
      keel.put({ ...keel.els.get('a')!, description: 'the owner wrote this' });
      await s.edit('a', { description: 'mine' }, atOpen, s.writeSeal('a', 'description'));
      expect(s.outbox.map((r) => [r.state, r.lateBase ?? false])).toEqual([['sending', false], ['waiting', false]]);
      keel.gate = null;
      release();
      await sending;
      await s.flush();
      expect(keel.els.get('a')).toMatchObject({ age: 51, description: 'the owner wrote this' });
      expect(s.outbox.map((r) => [r.state, Object.keys(r.values)])).toEqual([['needs-you', ['description']]]);
    });

    it("a sheet held open across this person's own landing saves with no card; another writer's change since is still one", async () => {
      keel.put({ id: 'a', type: 'character', name: 'Ada', description: 'd0' });
      const s = await freshWorld();
      await s.pull();
      setPin(s.rec, '1234');
      const atOpen = s.serverCopy('a');
      // Another sheet saves the same field and lands first.
      await s.edit('a', { description: 'first' }, s.serverCopy('a'), s.writeSeal('a', 'description'));
      await s.flush();
      expect(keel.els.get('a')?.description).toBe('first');
      await s.edit('a', { description: 'second' }, atOpen, s.writeSeal('a', 'description'));
      await s.flush();
      expect(keel.els.get('a')?.description).toBe('second');
      expect(s.outbox.length).toBe(0);
      // The same, with the owner rewriting the field after this person's landing: a card.
      const again = s.serverCopy('a');
      await s.edit('a', { description: 'third' }, s.serverCopy('a'), s.writeSeal('a', 'description'));
      await s.flush();
      keel.put({ ...keel.els.get('a')!, description: 'the owner wrote this' });
      await s.edit('a', { description: 'fourth' }, again, s.writeSeal('a', 'description'));
      await s.flush();
      expect(keel.els.get('a')?.description).toBe('the owner wrote this');
      expect(s.outbox.map((r) => r.state)).toEqual(['needs-you']);
    });

    it('a field drawn against an older copy never joins a row on a newer one: the change in between stays a card', async () => {
      keel.put({ id: 'a', type: 'character', name: 'Ada', description: 'd0', age: 50 });
      const s = await freshWorld();
      await s.pull();
      // A sort plan fixed now; the owner rewrites description; the phone reads it; an age edit waits.
      const planBase = s.serverCopy('a');
      keel.put({ ...keel.els.get('a')!, description: 'the owner wrote this' });
      await s.pull();
      await s.edit('a', { age: 51 }, s.serverCopy('a'), s.writeSeal('a', 'age'));
      // The plan runs: its description was drawn against the older copy.
      await s.edit('a', { description: 'd0, and more' }, planBase, s.writeSeal('a', 'description'));
      expect(s.outbox.length).toBe(2);
      setPin(s.rec, '1234');
      await s.flush();
      expect(keel.els.get('a')).toMatchObject({ age: 51, description: 'the owner wrote this' });
      expect(s.outbox.map((r) => [r.state, Object.keys(r.values)])).toEqual([['needs-you', ['description']]]);
    });

    it("this person's own earlier write never reads as a change made elsewhere: it is laid over the bases behind it as it lands", async () => {
      keel.put({ id: 'a', type: 'character', name: 'Ada', description: 'd0' });
      const s = await freshWorld();
      await s.pull();
      const atOpen = s.serverCopy('a');
      setPin(s.rec, '1234');
      // The first save is in flight when a second sheet, opened before it, saves the same field.
      let release = () => {};
      keel.gate = new Promise<void>((r) => (release = r));
      await s.edit('a', { description: 'first' }, atOpen, s.writeSeal('a', 'description'));
      const sending = s.flush();
      await inFlight(s);
      await s.edit('a', { description: 'second' }, atOpen, s.writeSeal('a', 'description'));
      expect(s.outbox.map((r) => [r.state, r.lateBase ?? false])).toEqual([['sending', false], ['waiting', false]]);
      keel.gate = null;
      release();
      await sending;
      await s.flush();
      expect(keel.els.get('a')?.description).toBe('second');
      expect(s.outbox.length).toBe(0);
    });

    it("backlinks never read a seal as a link, whatever its text", async () => {
      const B = '0190a000-0000-7000-8000-00000000000b';
      const A = '0190a000-0000-7000-8000-00000000000a';
      keel.put({ id: B, type: 'location', name: 'Tharn' });
      // keel's seal is opaque: a text that happens to read as an id is still no link.
      keel.put({ id: A, type: 'character', name: 'Ada', left_out_seal: B });
      const s = await freshWorld();
      await s.pull();
      expect(s.backlinks(B)).toEqual([]);
    });

    it("keep-as-new sends none of the old element's seal", async () => {
      keel.put({ id: 'a', type: 'character', name: 'Ada', left_out_seal: 'S1' });
      const s = await freshWorld();
      await s.pull();
      await s.edit('a', { name: 'Ada Vell' }, s.serverCopy('a'), s.writeSeal('a', 'name'));
      keel.els.delete('a');
      setPin(s.rec, '1234');
      await s.flush();
      await s.keepAsNew(s.outbox[0]);
      await s.flush();
      const create = keel.bodies.find((w) => w.method === 'POST' && w.body.name === 'Ada Vell');
      expect(create).toBeTruthy();
      expect(create!.body).not.toHaveProperty('left_out_seal');
    });

    it("keep-as-new strips keel's own keys by the list putting a world online strips", async () => {
      const { SERVER_FIELDS } = await import('@onlyworlds/sdk');
      keel.put({ id: 'a', type: 'character', name: 'Ada', created_at: 'c', updated_at: 'u', created_by: 'u1', changed_by: 'u2', changed_via: 'door', changed_client: 'tool', doors: ['mcp'], left_out_seal: 'S1', x_served_trimmed: true });
      const s = await freshWorld();
      await s.pull();
      await s.edit('a', { name: 'Ada Vell' }, s.serverCopy('a'), s.writeSeal('a', 'name'));
      keel.els.delete('a');
      setPin(s.rec, '1234');
      await s.flush();
      await s.keepAsNew(s.outbox[0]);
      await s.flush();
      const create = keel.bodies.find((w) => w.method === 'POST' && w.body.name === 'Ada Vell');
      expect(create).toBeTruthy();
      // keel's mark on a body it served in part goes too: keel refuses it on a write.
      for (const k of [...SERVER_FIELDS, 'left_out_seal', 'x_served_trimmed']) expect(create!.body, k).not.toHaveProperty(k);
    });
  });

  it("a hidden element's maker keeps it as new: it goes hidden, and a key that cannot hide is refused in words, the key still working (the hidden-elements gate, F4)", async () => {
    keel.put({ id: 'a', type: 'character', name: 'Wren', hidden: true });
    const s = await freshWorld();
    await s.pull();
    await s.edit('a', { name: 'Wren Vell' });
    keel.els.delete('a');
    setPin(s.rec, '1234');
    await s.flush();
    const row = s.outbox[0];
    expect(row.state).toBe('gone');
    keel.cannotHide = true;
    await s.keepAsNew(row);
    await s.flush();
    expect([...keel.els.values()].find((e) => e.name === 'Wren Vell')).toBeUndefined();
    expect(s.outbox[0]).toMatchObject({ op: 'create', state: 'refused', error: HIDDEN_REFUSAL });
    expect(s.status).not.toBe('error');
    keel.cannotHide = false;
    await s.retryRefused(s.outbox[0]);
    await s.flush();
    expect([...keel.els.values()].find((e) => e.name === 'Wren Vell')?.hidden).toBe(true);
  });

  it('holds while the build is behind', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    setBuildBehind(true);
    await s.edit('a', { name: 'Ada Vell' });
    await s.flush();
    expect(keel.calls.some((c) => c.startsWith('PATCH'))).toBe(false);
    setBuildBehind(false);
    await s.flush();
    expect(keel.els.get('a')?.name).toBe('Ada Vell');
  });

  it('a row caught mid-send goes back to waiting on reopen', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    await s.edit('a', { name: 'Ada Vell' });
    const row = (await db.outboxRows(s.id))[0];
    await db.putOutboxRow(s.id, { ...row, state: 'sending' });
    forgetSession(s.id);
    const s2 = await openWorld(s.id);
    expect(s2.outbox[0].state).toBe('waiting');
  });

  // ---------- the gate's findings, each a case ----------

  it('an edit made while its create is in flight follows it, and both land', async () => {
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    let release!: () => void;
    keel.gate = new Promise((r) => (release = r));
    const id = await s.create('narrative', { name: 'A page' });
    const flushing = s.flush();
    await new Promise((r) => setTimeout(r, 20));
    expect(s.outbox[0].state).toBe('sending');
    await s.edit(id, { description: 'Written while it was sending' });
    expect(s.outbox.length).toBe(2);
    expect(s.outbox[1].op).toBe('patch');
    keel.gate = null;
    release();
    await flushing;
    await s.flush();
    expect(keel.els.get(id)).toMatchObject({ name: 'A page', description: 'Written while it was sending' });
    expect(s.outbox.length).toBe(0);
  });

  it('an edit made while a patch is in flight is no conflict with itself', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    let release!: () => void;
    keel.gate = new Promise((r) => (release = r));
    await s.edit('a', { name: 'Ada Vell' });
    await new Promise((r) => setTimeout(r, 20));
    await s.edit('a', { name: 'Ada Vell of Tharn' });
    keel.gate = null;
    release();
    await s.flush();
    await s.flush();
    expect(s.needsYouCount()).toBe(0);
    expect(keel.els.get('a')?.name).toBe('Ada Vell of Tharn');
  });

  it('a patch that landed but lost its answer settles quietly on the re-send', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.dropAnswerOnce = true;
    await s.edit('a', { name: 'Ada Vell' });
    await s.flush();
    expect(s.waitingCount()).toBe(1);
    keel.offline = false;
    await s.flush();
    expect(keel.calls.filter((c) => c.startsWith('PATCH')).length).toBe(2);
    expect(s.needsYouCount()).toBe(0);
    expect(s.outbox.length).toBe(0);
    expect(s.get('a')?.name).toBe('Ada Vell');
  });

  it('a create that landed but lost its answer, then edited: the edit is sent as a patch', async () => {
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.dropAnswerOnce = true;
    const id = await s.create('narrative', { name: 'A page' });
    await s.flush();
    expect(s.outbox[0].state).toBe('waiting');
    await s.edit(id, { description: 'Added after' });
    expect(s.outbox.length).toBe(1); // merged into the waiting create
    keel.offline = false;
    await s.flush();
    expect(keel.calls.filter((c) => c.startsWith('PATCH')).length).toBe(1);
    expect(keel.els.get(id)).toMatchObject({ name: 'A page', description: 'Added after' });
    expect(s.outbox.length).toBe(0);
  });

  it('busy or a server fault: the row waits and nothing after it is sent', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    keel.put({ id: 'b', type: 'character', name: 'Bo' });
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    // 429 is keel's wait for the whole world: its own describe below.
    for (const status of [503, 502]) {
      keel.offline = true;
      await s.edit('a', { name: `Ada ${status}` });
      await s.edit('b', { name: `Bo ${status}` });
      await s.flush();
      keel.offline = false;
      keel.nextError = { status, code: 'x' };
      const before = keel.calls.filter((c) => c.startsWith('PATCH')).length;
      await s.flush();
      expect(s.outbox.filter((r) => r.state === 'refused').length).toBe(0);
      expect(keel.calls.filter((c) => c.startsWith('PATCH')).length - before).toBe(1);
      await s.flush();
      expect(s.outbox.length).toBe(0);
    }
  });

  it('a feed page older than a settled send does not put the old copy back', async () => {
    // The race: the feed carries another hand's edit (seq 2) while my send, re-sent on that copy,
    // settles at seq 3. Applying the page after the settle would put seq 2 back.
    keel.put({ id: 'a', type: 'character', name: 'Ada', age: 50 });
    const s = await freshWorld();
    await s.pull();
    const theirs = keel.put({ ...keel.els.get('a')!, age: 51 });
    setPin(s.rec, '1234');
    await s.edit('a', { name: 'Ada Vell' });
    await s.flush();
    expect(s.get('a')).toMatchObject({ name: 'Ada Vell', change_seq: 3 });
    keel.els.set('a', { ...theirs }); // the feed still answers with seq 2
    await s.pull();
    expect(s.get('a')).toMatchObject({ name: 'Ada Vell', change_seq: 3 });
  });

  it('a resync whose walk drops keeps the old copy whole', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    keel.put({ id: 'b', type: 'location', name: 'Tharn' });
    const s = await freshWorld();
    await s.pull();
    keel.resyncOnce = true;
    keel.failZeroWalk = true;
    await s.pull();
    expect(s.get('a')?.name).toBe('Ada');
    expect(s.get('b')?.name).toBe('Tharn');
    expect(s.status).toBe('offline');
  });
});

describe("keel's refusal of one change: that change only, in keel's words, never sent again by itself", () => {
  const patches = (id: string) => keel.calls.filter((c) => c === `PATCH /character/${id}` || c === `PATCH /law/${id}`).length;
  const HOUSE = "Only the world's owner and co-builders change this element. Nothing was written. Ask one of them, or propose the change.";

  it('keeper_only: the house element is refused in keel words, every other element goes, the key is fine', async () => {
    keel.put({ id: 'a', type: 'law', name: 'The charter' });
    keel.put({ id: 'b', type: 'character', name: 'Bo' });
    keel.house.add('a');
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.offline = true;
    await s.edit('a', { name: 'Ada Vell' });
    await s.edit('b', { name: 'Bo Vell' });
    await s.flush();
    keel.offline = false;
    await s.flush();
    expect(keel.els.get('b')?.name).toBe('Bo Vell');
    const row = s.outbox.find((r) => r.id === 'a');
    expect(row).toMatchObject({ state: 'refused', error: HOUSE });
    expect(s.keyRefused).toBe(false);
    expect(s.needPin).toBe(false);
    expect(s.pinKnown()).toBe(true);
    // The poll (a quiet pull, then a flush) and any later flush never send it again.
    const sent = patches('a');
    await s.pull(true);
    await s.flush();
    await s.flush();
    expect(patches('a')).toBe(sent);
    // A later change to another element still goes.
    await s.edit('b', { name: 'Bo Vellen' });
    await s.flush();
    expect(keel.els.get('b')?.name).toBe('Bo Vellen');
  });

  it('keeper_only on a delete: not deleted, said in keel words', async () => {
    keel.put({ id: 'a', type: 'object', name: 'The seal' });
    keel.house.add('a');
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    await s.remove('a');
    await s.flush();
    expect(s.outbox[0]).toMatchObject({ op: 'delete', state: 'refused', error: HOUSE });
    expect(keel.els.get('a')?.name).toBe('The seal');
  });

  it("the element's next edit takes the refused change's place: sent once, refused again if keel says so, never held behind it", async () => {
    keel.put({ id: 'a', type: 'law', name: 'The charter' });
    keel.house.add('a');
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    await s.edit('a', { name: 'The charter, amended' });
    await s.flush();
    expect(s.outbox).toHaveLength(1);
    expect(s.outbox[0].state).toBe('refused');
    // The person edits it again: the new act replaces the refused row and goes once.
    await s.edit('a', { description: 'Read at every gathering' });
    await s.flush();
    expect(patches('a')).toBe(2);
    expect(s.outbox).toHaveLength(1);
    expect(s.outbox[0]).toMatchObject({ state: 'refused', error: HOUSE, values: { description: 'Read at every gathering' } });
    expect((await db.outboxRows(s.id)).length).toBe(1);
    // Never again by itself.
    await s.pull(true);
    await s.flush();
    expect(patches('a')).toBe(2);
    // Once keel takes it (a keeper now), the next edit lands and nothing is left.
    keel.house.delete('a');
    await s.edit('a', { description: 'Read at the solstice' });
    await s.flush();
    expect(patches('a')).toBe(3);
    expect(keel.els.get('a')?.description).toBe('Read at the solstice');
    expect(s.outbox).toHaveLength(0);
    expect(await db.outboxRows(s.id)).toHaveLength(0);
  });

  it('a 403 code this build does not know takes the mildest reading: that one change refused', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    keel.put({ id: 'b', type: 'character', name: 'Bo' });
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.offline = true;
    await s.edit('a', { name: 'Ada Vell' });
    await s.edit('b', { name: 'Bo Vell' });
    await s.flush();
    keel.offline = false;
    keel.nextError = { status: 403, code: 'a_rule_not_yet_written' };
    await s.flush();
    expect(s.outbox.find((r) => r.id === 'a')).toMatchObject({ state: 'refused', error: 'a_rule_not_yet_written' });
    expect(keel.els.get('b')?.name).toBe('Bo Vell');
    expect(s.keyRefused).toBe(false);
    expect(s.statusText).not.toMatch(/can no longer write/);
    const sent = patches('a');
    await s.pull(true);
    await s.flush();
    expect(patches('a')).toBe(sent);
  });

  it("keel's sentence loses only the route it points a program at", async () => {
    const { oneChangeRefusalText } = await import('../src/world');
    expect(oneChangeRefusalText({ message: "Only the world's owner and co-builders change this element. Nothing was written. Ask one of them, or propose the change: POST /api/v2/law/0193/proposals." })).toBe(HOUSE);
    expect(oneChangeRefusalText({ message: "Only the world's owner and co-builders change this element. Nothing was written." })).toBe(
      "Only the world's owner and co-builders change this element. Nothing was written.",
    );
    expect(oneChangeRefusalText({ message: 'Read GET /api/v2/me first. Then try.' })).toBe('Then try.');
    expect(oneChangeRefusalText({ message: 'See /api/v2/docs for more. Nothing was written.' })).toBe('Nothing was written.');
    expect(oneChangeRefusalText({ message: '' })).toBe('OnlyWorlds refused this change.');
  });
});

describe("keel's wait (429): one wait for the world, honoured in full, kept through a reload", () => {
  const patches = () => keel.calls.filter((c) => c.startsWith('PATCH')).length;
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function lockedWorld(seconds: number) {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    keel.put({ id: 'b', type: 'character', name: 'Bo' });
    const s = await freshWorld('owner');
    await s.pull();
    setPin(s.rec, '1234');
    keel.offline = true;
    await s.edit('a', { name: 'Ada Vell' });
    await s.edit('b', { name: 'Bo Vell' });
    await s.flush();
    keel.offline = false;
    keel.pinLocked = seconds;
    return s;
  }

  it('the wrong-PIN lock (900 s) holds every send for its whole 900 s: flush, poll, a new save, a reload', async () => {
    const s = await lockedWorld(900);
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const t0 = Date.now();
    await s.flush();
    expect(patches()).toBe(1); // the one that met the lock
    expect(s.outbox.every((r) => r.state === 'waiting')).toBe(true);
    expect(s.pinKnown()).toBe(true); // a lock is not a wrong PIN
    expect(s.sendWait?.code).toBe('rate_limited');
    expect(s.sendWait!.until - t0).toBeGreaterThanOrEqual(899_000);
    expect(s.sendWait!.until - t0).toBeLessThanOrEqual(901_000);
    // The flush comes back by itself when the wait ends, not a minute in.
    const delays = timers.mock.calls.map((c) => Number(c[1] ?? 0));
    expect(Math.max(...delays)).toBeGreaterThanOrEqual(899_000);
    keel.pinLocked = null; // keel would now take it; the phone still waits as it was told
    await s.flush(); // Send now, Try again
    await s.pull(true);
    await s.flush(); // the poll
    await s.edit('b', { name: 'Bo Vellen' }); // a new save
    await s.flush();
    expect(patches()).toBe(1);
    // A reload: the session is made again from the app database, the wait with it.
    forgetSession(s.id);
    const again = await openWorld(s.id);
    expect(again.sendWait?.until).toBe(s.sendWait!.until);
    expect(again.waitRuns()).not.toBeNull();
    await again.flush();
    expect(patches()).toBe(1);
    // Past its end, everything goes.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(s.sendWait!.until + 1000);
    await again.flush();
    expect(keel.els.get('a')?.name).toBe('Ada Vell');
    expect(keel.els.get('b')?.name).toBe('Bo Vellen');
    expect(again.outbox.length).toBe(0);
    expect(again.waitRuns()).toBeNull();
  });

  it("a wait longer than keel ever asks is held to its 901 s; none said is a minute", async () => {
    const s = await lockedWorld(5000);
    const t0 = Date.now();
    await s.flush();
    expect(s.sendWait!.until - t0).toBeLessThanOrEqual(902_000);
    expect(s.sendWait!.until - t0).toBeGreaterThanOrEqual(900_000);

    keel.pinLocked = null;
    const t = await freshWorld(); // a world with its own PIN: the account's lock is not its own
    expect(t.waitRuns()).toBeNull();
    await t.pull();
    setPin(t.rec, '1234');
    keel.offline = true;
    await t.edit('a', { name: 'Ada again' });
    await t.flush();
    keel.offline = false;
    keel.nextError = { status: 429, code: 'too_many_requests' }; // the fake's err() sends no Retry-After
    const t1 = Date.now();
    await t.flush();
    expect(t.sendWait?.code).toBe('too_many_requests');
    expect(t.sendWait!.until - t1).toBeGreaterThanOrEqual(59_000);
    expect(t.sendWait!.until - t1).toBeLessThanOrEqual(61_000);
  });

  it("the wrong-PIN lock is the account's: another of its worlds sends nothing until it ends, a world with its own PIN goes on", async () => {
    const s = await lockedWorld(900);
    await s.flush();
    expect(patches()).toBe(1);
    keel.pinLocked = null;
    // Another world of the same account, its PIN the account's one.
    const other = await freshWorld('collaborator');
    await other.pull();
    keel.offline = true;
    await other.edit('a', { name: 'Ada elsewhere' });
    await other.flush();
    keel.offline = false;
    await other.flush();
    expect(patches()).toBe(1);
    expect(other.sendWait?.code).toBe('rate_limited');
    expect(other.sendWait?.until).toBe(s.sendWait!.until);
    // A world opened with someone else's key keeps its own PIN, and its own waits.
    const own = await freshWorld();
    await own.pull();
    setPin(own.rec, '1234');
    await own.edit('b', { name: 'Bo elsewhere' });
    await own.flush();
    expect(keel.els.get('b')?.name).toBe('Bo elsewhere');
  });

  it("a ten-digit key's reads carry the PIN: the poll's reads wait out the lock too", async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const id = `w-${++n}`;
    await db.putWorldRecord({ id, name: 'Old key world', kind: 'online', apiKey: '1234567890', keyKind: 'legacy', addedAt: '', role: 'owner' });
    forgetSession(id);
    const s = await openWorld(id);
    setPin(s.rec, '1234');
    await s.pull();
    keel.pinLocked = 900;
    await s.pull(true); // meets the lock
    expect(s.sendWait?.code).toBe('rate_limited');
    const reads = keel.calls.filter((c) => c.startsWith('GET')).length;
    keel.pinLocked = null;
    await s.pull(true);
    await s.pull(true);
    expect(keel.calls.filter((c) => c.startsWith('GET')).length).toBe(reads);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(s.sendWait!.until + 1000);
    await s.pull(true);
    expect(keel.calls.filter((c) => c.startsWith('GET')).length).toBeGreaterThan(reads);
  });

  it('a second session on the same world (another window) honours the wait the first one met', async () => {
    const s = await lockedWorld(300);
    await s.flush();
    keel.pinLocked = null;
    forgetSession(s.id);
    const other = await openWorld(s.id);
    other.sendWait = null; // as if loaded before the wait began
    await other.flush();
    expect(patches()).toBe(1);
    expect(other.sendWait?.until).toBe(s.sendWait!.until);
  });

  it('moving now waits too, and says until when', async () => {
    const s = await lockedWorld(900);
    await s.flush();
    keel.pinLocked = null;
    vi.stubGlobal('navigator', { onLine: true });
    const before = keel.calls.length;
    await expect(s.setNow(5)).rejects.toThrow(/too many wrong PINs\. Try again after \S.*\./);
    expect(keel.calls.length).toBe(before);
  });
});

// Delete: anyone who can change the world, after a warning.
describe('delete', () => {
  const sent = (m: string) => keel.calls.filter((c) => c.startsWith(m));

  it('leaves the screen at once, links to it too; sent, then gone from the store, and keel scrubs the links', async () => {
    keel.put({ id: 'b', type: 'location', name: 'Tharn' });
    keel.put({ id: 'a', type: 'character', name: 'Ada', location: 'b' });
    const s = await freshWorld();
    await s.pull();
    await s.remove('b');
    expect(s.get('b')).toBeUndefined();
    expect(s.get('a')?.location).toBeNull(); // hidden on the screen before anything is sent
    expect(sent('DELETE')).toEqual([]); // no PIN yet: it waits
    setPin(s.rec, '1234');
    await s.flush();
    expect(sent('DELETE')).toEqual(['DELETE /location/b']);
    expect(keel.els.has('b')).toBe(false);
    expect(s.outbox.length).toBe(0);
    expect((await db.allElements(s.id)).map((e) => e.id)).not.toContain('b');
    expect(s.get('a')?.location).toBeNull(); // still hidden until keel's copy arrives...
    await s.pull();
    expect(s.serverCopy('a')?.location).toBeNull(); // ...and keel's own copy has it scrubbed
  });

  it('a catch that never left the phone is dropped, and nothing is sent', async () => {
    const s = await freshWorld();
    await s.pull();
    const id = await s.create('character', { name: 'A mistake' }); // no PIN: never tried
    await s.edit(id, { description: 'and an edit on it' });
    await s.remove(id);
    expect(s.get(id)).toBeUndefined();
    expect(s.outbox.length).toBe(0);
    setPin(s.rec, '1234');
    await s.flush();
    expect(sent('POST')).toEqual([]);
    expect(sent('DELETE')).toEqual([]);
  });

  it('a create whose answer was lost may be on keel: it is sent, then deleted', async () => {
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.dropAnswerOnce = true;
    const id = await s.create('character', { name: 'Landed, answer lost' });
    await s.flush();
    expect(keel.els.has(id)).toBe(true); // it reached keel; the phone does not know
    await s.remove(id);
    keel.offline = false;
    await s.flush();
    expect(keel.els.has(id)).toBe(false);
    expect(sent('DELETE')).toEqual([`DELETE /character/${id}`]);
    expect(s.outbox.length).toBe(0);
  });

  it('waits offline and goes when signal comes back; edits waiting on it are let go', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    await s.edit('a', { name: 'Ada Vell' }); // waits on the PIN
    await s.remove('a');
    expect(s.outbox.map((r) => r.op)).toEqual(['delete']);
    keel.offline = true;
    setPin(s.rec, '1234');
    await s.flush();
    expect(s.outbox[0].state).toBe('waiting');
    expect(s.get('a')).toBeUndefined();
    keel.offline = false;
    await s.flush();
    expect(sent('PATCH')).toEqual([]);
    expect(keel.els.has('a')).toBe(false);
  });

  it('deleted elsewhere first: the 404 is the same outcome, and the row settles', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    keel.els.delete('a');
    setPin(s.rec, '1234');
    await s.remove('a');
    await s.flush();
    expect(s.outbox.length).toBe(0);
    expect(s.get('a')).toBeUndefined();
  });

  it('refused (not the author) comes back on the screen and says so', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.nextError = { status: 403, code: 'not_author' };
    await s.remove('a');
    await s.flush();
    expect(s.outbox[0]).toMatchObject({ op: 'delete', state: 'refused', name: 'Ada' });
    expect(s.get('a')?.name).toBe('Ada');
  });

  it('a world on this phone deletes in place and scrubs its own links', async () => {
    const id = `w-${++n}`;
    await db.putWorldRecord({ id, name: 'Phone world', kind: 'local', addedAt: '' });
    forgetSession(id);
    const s = await openWorld(id);
    const b = await s.create('location', { name: 'Tharn' });
    const a = await s.create('character', { name: 'Ada', location: b, friends: [b] });
    await s.remove(b);
    expect(s.get(b)).toBeUndefined();
    expect(s.serverCopy(a)?.location).toBeNull();
    expect((await db.allElements(id)).find((e) => e.id === a)?.location).toBeNull();
    expect((await db.allElements(id)).map((e) => e.id)).toEqual([a]);
    expect(s.rec.count).toBe(1);
    expect(keel.calls).toEqual([]);
  });
});

describe('a key keel no longer takes (as in Atlas)', () => {
  it('a revoked or unknown key on a send keeps the PIN, keeps the change, and never asks for a PIN', async () => {
    for (const code of ['key_revoked', 'invalid_credentials'] as const) {
      keel.put({ id: 'a', type: 'character', name: 'Ada' });
      const s = await freshWorld('owner');
      await s.pull();
      setPin(s.rec, '1234');
      keel.keyGone = code;
      await s.edit('a', { name: 'Ada Vell' });
      await s.flush();
      expect(s.keyRefused).toBe(true);
      expect(s.keyRefusal).toBe(code === 'key_revoked' ? 'key_revoked' : 'key_unknown');
      expect(s.needPin).toBe(false);
      expect(s.pinKnown()).toBe(true);
      expect(s.waitingCount()).toBe(1);
      expect(s.statusText).toMatch(code === 'key_revoked' ? /revoked/ : /no longer knows/);
      // Sending again asks nothing of keel while the key is dead.
      const before = keel.calls.length;
      await s.flush();
      expect(keel.calls.length).toBe(before);
      keel.keyGone = null;
    }
  });

  it('a wrong PIN is still the PIN: cleared and asked again (keel names API-Pin)', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld('owner');
    await s.pull();
    setPin(s.rec, '9999');
    await s.edit('a', { name: 'Ada Vell' });
    await s.flush();
    expect(s.keyRefused).toBe(false);
    expect(s.needPin).toBe(true);
    expect(s.pinKnown()).toBe(false);
  });

  it('a read refused for the key says the cause on the home', async () => {
    const s = await freshWorld('owner');
    keel.keyGone = 'invalid_credentials';
    await s.pull();
    expect(s.keyRefused).toBe(true);
    expect(s.keyRefusal).toBe('key_unknown');
    expect(s.statusText).toMatch(/deleted there, or you were removed from it/);
    keel.keyGone = null;
  });
});

describe("keel's limit on one element: the text stays on the screen, to shorten", () => {
  const LONG = 'A chronicle '.repeat(40);

  it("a refused edit is said in keel's words, stays on the screen, and a shorter text goes up", async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    keel.put({ id: 'b', type: 'character', name: 'Bo' });
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.overLimit = /A chronicle A chronicle/;
    await s.edit('a', { description: LONG });
    await s.edit('b', { name: 'Bo Vell' });
    await s.flush();
    expect(keel.els.get('b')?.name).toBe('Bo Vell');
    const row = s.outbox.find((r) => r.id === 'a');
    expect(row).toMatchObject({ state: 'refused', keepsText: true });
    expect(row?.error).toBe('This character was not saved: an element holds at most 1 MB of text and links. Shorten a text, or split it over more than one element. Nothing is lost: it waits on this phone.');
    expect(s.keyRefused).toBe(false);
    // The person's text is on the element's page, its field marked as not sent.
    expect(s.get('a')?.description).toBe(LONG);
    expect(s.pending('a').get('description')).toBe(row);
    const sent = keel.calls.filter((c) => c === 'PATCH /character/a').length;
    await s.flush();
    expect(keel.calls.filter((c) => c === 'PATCH /character/a').length).toBe(sent);
    await s.edit('a', { description: 'A chronicle, shortened' });
    await s.flush();
    expect(keel.els.get('a')?.description).toBe('A chronicle, shortened');
    expect(s.outbox.length).toBe(0);
  });

  it('a row an older build saved as hostRefused reads back as keepsText', async () => {
    await db.putOutboxRow('w-old-flag', { op: 'patch', id: 'a', type: 'character', values: { description: 'x' }, state: 'refused', error: 'e', hostRefused: true, createdAt: '2026-11-20T00:00:00Z' } as never);
    const [row] = await db.outboxRows('w-old-flag');
    expect(row.keepsText).toBe(true);
    expect('hostRefused' in row).toBe(false);
  });

  it("keel's limit key is read before its words: reworded, the change still stays on the screen", async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.overLimit = /A chronicle A chronicle/;
    keel.overLimitKey = 'element_link_ids';
    keel.overLimitWords = 'This character was not saved: it is too large.';
    await s.edit('a', { description: LONG });
    await s.flush();
    const row = s.outbox.find((r) => r.id === 'a');
    expect(row).toMatchObject({ state: 'refused', keepsText: true });
    expect(row?.error).toBe('This character was not saved: it is too large. Nothing is lost: it waits on this phone.');
    expect(s.get('a')?.description).toBe(LONG);
  });

  it('a refused create stays in its list; shortened, it lands with its own id', async () => {
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.overLimit = /A chronicle A chronicle/;
    const id = await s.create('narrative', { name: 'The long page', supertype: 'Unsorted', description: LONG });
    await s.flush();
    expect(keel.els.has(id)).toBe(false);
    expect(s.get(id)?.name).toBe('The long page');
    expect(s.refusedRow(id)?.keepsText).toBe(true);
    await s.edit(id, { description: 'A chronicle, in short' });
    await s.flush();
    expect(keel.els.get(id)).toMatchObject({ name: 'The long page', description: 'A chronicle, in short' });
    expect(s.outbox.length).toBe(0);
  });
});

describe("the web host's refusal: one write refused in the host's words, never the key", () => {
  const BAD = 'Runs `python -m http.server` at dusk';
  const patches = (id: string) => keel.calls.filter((c) => c === `PATCH /character/${id}`).length;

  it('a refused edit is said as the host, stays on the screen, and every other element still goes', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    keel.put({ id: 'b', type: 'character', name: 'Bo' });
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.hostBlock = /python -m/;
    await s.edit('a', { description: BAD });
    await s.edit('b', { name: 'Bo Vell' });
    await s.flush();
    expect(keel.els.get('b')?.name).toBe('Bo Vell');
    const row = s.outbox.find((r) => r.id === 'a');
    expect(row).toMatchObject({ state: 'refused', keepsText: true });
    expect(row?.error).toMatch(/^The web host in front of OnlyWorlds refused this change before it reached OnlyWorlds\. A command written between code marks/);
    expect(row?.error).toMatch(/Nothing is lost: it waits on this phone\.$/);
    expect(row?.error).not.toMatch(/key|PIN|sign/i);
    // The key, the PIN and the screen's status are untouched; the text stays on the screen.
    expect(s.keyRefused).toBe(false);
    expect(s.needPin).toBe(false);
    expect(s.pinKnown()).toBe(true);
    expect(s.status).not.toBe('error');
    expect(s.get('a')?.description).toBe(BAD);
    // Not sent again by itself.
    const sent = patches('a');
    await s.flush();
    await s.flush();
    expect(patches('a')).toBe(sent);
    // A changed text merges into it and goes up.
    await s.edit('a', { description: 'Runs a small server at dusk' });
    await s.flush();
    expect(keel.els.get('a')?.description).toBe('Runs a small server at dusk');
    expect(s.outbox.length).toBe(0);
  });

  it('a refused catch stays on the screen; changed, it lands with its own id', async () => {
    keel.put({ id: 'b', type: 'character', name: 'Bo' });
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.hostBlock = /python -m/;
    const id = await s.create('narrative', { name: 'A page', supertype: 'Unsorted', description: BAD });
    await s.edit('b', { name: 'Bo Vell' });
    await s.flush();
    expect(keel.els.get('b')?.name).toBe('Bo Vell');
    expect(keel.els.has(id)).toBe(false);
    expect(s.get(id)?.name).toBe('A page');
    expect(s.refusedRow(id)?.keepsText).toBe(true);
    await s.edit(id, { description: 'Runs a small server' });
    await s.flush();
    expect(keel.els.get(id)).toMatchObject({ name: 'A page', supertype: 'Unsorted', description: 'Runs a small server' });
    expect(s.outbox.length).toBe(0);
  });

  it('a host page that is not "Blocked" is still the host: said without the cause, nothing else stops', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    keel.put({ id: 'b', type: 'character', name: 'Bo' });
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.hostBlock = /python -m/;
    keel.hostTitle = 'Access denied';
    await s.edit('a', { description: BAD });
    await s.edit('b', { name: 'Bo Vell' });
    await s.flush();
    expect(keel.els.get('b')?.name).toBe('Bo Vell');
    const row = s.outbox.find((r) => r.id === 'a');
    expect(row?.error).toBe('The web host in front of OnlyWorlds refused this change before it reached OnlyWorlds. Nothing is lost: it waits on this phone.');
  });

  it("keel's own 403 for the key (permission_error) keeps its reading: the key only reads, and the outbox stops", async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    keel.put({ id: 'b', type: 'character', name: 'Bo' });
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.offline = true;
    await s.edit('a', { name: 'Ada Vell' });
    await s.edit('b', { name: 'Bo Vell' });
    await s.flush();
    keel.offline = false;
    keel.nextError = { status: 403, code: 'permission_error' };
    await s.flush();
    expect(s.keyRefused).toBe(true);
    expect(s.keyRefusal).toBe('read_only_key');
    expect(s.statusText).toMatch(/only reads/);
    expect(s.outbox.every((r) => r.state === 'waiting' && !r.keepsText)).toBe(true);
    expect(keel.els.get('b')?.name).toBe('Bo');
  });

  it('edits queued behind a refused send fold into it, so the next edit reaches it', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.hostBlock = /python -m/;
    let release!: () => void;
    keel.gate = new Promise((r) => (release = r));
    await s.edit('a', { description: BAD });
    await new Promise((r) => setTimeout(r, 20));
    await s.edit('a', { name: 'Ada Vell' }); // behind the one in flight
    expect(s.outbox.length).toBe(2);
    keel.gate = null;
    release();
    await s.flush();
    expect(s.outbox.length).toBe(1);
    expect(s.outbox[0]).toMatchObject({ state: 'refused', keepsText: true, values: { description: BAD, name: 'Ada Vell' } });
    await s.edit('a', { description: 'A small server' });
    await s.flush();
    expect(keel.els.get('a')).toMatchObject({ name: 'Ada Vell', description: 'A small server' });
    expect(s.outbox.length).toBe(0);
  });

  it('a picture refused on its own and the text refused by the host: the corrected edit still sends', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.hostBlock = /python -m/;
    keel.refuseTicket = { status: 403, code: 'storage_full' };
    const photo = new Blob([new Uint8Array([1])], { type: 'image/webp' });
    await s.edit('a', { description: BAD }, s.serverCopy('a'), null, photo);
    await s.flush();
    // The picture's own row sits behind the host's row.
    expect(s.outbox.map((r) => [r.state, !!r.keepsText, !!r.photo])).toEqual([['refused', true, false], ['refused', false, true]]);
    keel.refuseTicket = null;
    await s.edit('a', { description: 'A small server' });
    await s.flush();
    expect(keel.els.get('a')?.description).toBe('A small server');
    expect(s.outbox.map((r) => [r.state, !!r.photo])).toEqual([['refused', true]]);
  });

  it('a newer picture or a clear through the corrected edit takes out the older picture refused on its own', async () => {
    for (const newer of ['photo', 'clear'] as const) {
      keel = new FakeKeel();
      globalThis.fetch = keel.fetch as typeof fetch;
      keel.put({ id: 'a', type: 'character', name: 'Ada', image_url: 'https://media.onlyworlds.com/w/old.webp' });
      const s = await freshWorld();
      await s.pull();
      setPin(s.rec, '1234');
      keel.hostBlock = /python -m/;
      keel.refuseTicket = { status: 403, code: 'storage_full' };
      await s.edit('a', { description: BAD }, s.serverCopy('a'), null, new Blob([new Uint8Array([1])], { type: 'image/webp' }));
      await s.flush();
      keel.refuseTicket = null;
      if (newer === 'photo') await s.edit('a', { description: 'A small server' }, undefined, null, new Blob([new Uint8Array([2])], { type: 'image/webp' }));
      else await s.edit('a', { description: 'A small server', image_url: null });
      await s.flush();
      // No refused picture is left to be tried again after the newer one.
      expect(s.outbox.length).toBe(0);
      expect((await db.outboxRows(s.id)).length).toBe(0);
      expect(keel.els.get('a')?.image_url ?? null).toBe(newer === 'photo' ? 'https://media.onlyworlds.com/w/1.webp' : null);
    }
  });

  it('a picture refused on its own while a newer one waits behind it is let go, never set aside to land last', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.refuseTicket = { status: 403, code: 'storage_full' };
    let release!: () => void;
    keel.gate = new Promise((r) => (release = r));
    await s.edit('a', {}, s.serverCopy('a'), null, new Blob([new Uint8Array([1])], { type: 'image/webp' }));
    const flushing = s.flush();
    await new Promise((r) => setTimeout(r, 20));
    await s.edit('a', {}, undefined, null, new Blob([new Uint8Array([2])], { type: 'image/webp' })); // behind the one in flight
    keel.gate = null;
    keel.refuseTicket = null;
    release();
    await flushing;
    await s.flush();
    expect(s.outbox.filter((r) => r.state === 'refused').length).toBe(0);
    expect(s.outbox.length).toBe(0);
    expect(keel.els.get('a')?.image_url).toBe('https://media.onlyworlds.com/w/1.webp');
  });

  // Helpers for the interleavings below (the third gate's probes, taken whole).
  const settle = async (s: Awaited<ReturnType<typeof freshWorld>>) => {
    for (let i = 0; i < 4; i++) {
      await s.flush();
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  const tick = () => new Promise((r) => setTimeout(r, 20));
  const hold = () => {
    let release!: () => void;
    keel.gate = new Promise<void>((r) => (release = r));
    return () => {
      keel.gate = null;
      release();
    };
  };
  const picture = (b: number) => new Blob([new Uint8Array([b])], { type: 'image/webp' });

  it('a clear saved at any moment while a refused picture is set aside: the older picture never lands last', async () => {
    const bad: string[] = [];
    for (let k = 0; k < 12; k++) {
      keel = new FakeKeel();
      globalThis.fetch = keel.fetch as typeof fetch;
      keel.put({ id: 'a', type: 'character', name: 'Ada', image_url: 'https://media.onlyworlds.com/w/old.webp' });
      const s = await freshWorld();
      await s.pull();
      setPin(s.rec, '1234');
      keel.refuseTicket = { status: 403, code: 'storage_full' };
      const go = hold();
      await s.edit('a', {}, s.serverCopy('a'), picture(1));
      const f = s.flush();
      await tick();
      await s.edit('a', { description: 'd' }); // a waiting row behind the picture in flight
      go();
      for (let i = 0; i < k; i++) await new Promise((r) => setImmediate(r));
      await s.edit('a', { image_url: null });
      await f;
      await settle(s);
      keel.refuseTicket = null;
      for (const r of s.outbox.filter((x) => x.state === 'refused')) await s.retryRefused(r);
      await settle(s);
      const got = keel.els.get('a')?.image_url ?? null;
      if (got !== null) bad.push(`k=${k}: ${got}`);
    }
    expect(bad).toEqual([]);
  });

  it('a row an edit folded into the refused row while a flush was mid-loop is never sent after it', async () => {
    keel.put({ id: 'b', type: 'character', name: 'Bo' });
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.hostBlock = /python -m/;
    await s.edit('b', { description: BAD }, s.serverCopy('b'));
    await settle(s);
    await s.edit('a', { name: BAD }, s.serverCopy('a'));
    await settle(s);
    // A waiting row behind a's refused row (an edit saved while the refusal was being written).
    const behind: OutboxRowT = { op: 'patch', type: 'character', id: 'a', lateBase: true, values: { name: 'ok 20' }, state: 'waiting', createdAt: '' };
    behind.seq = await db.putOutboxRow(s.id, behind);
    s.outbox.push(behind);
    const go = hold();
    await s.edit('b', { description: 'fine' }); // b's row reopens; its flush sends it, held
    await tick();
    await s.edit('a', { name: 'ok 22' }); // folds the row behind into a's while that flush is mid-loop
    go();
    await settle(s);
    expect(keel.els.get('a')?.name).toBe('ok 22');
    expect(s.outbox.length).toBe(0);
  });

  it('a picture refused on its own with a delete queued behind it: let go, the delete lands, nothing stuck', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.refuseTicket = { status: 403, code: 'storage_full' };
    const go = hold();
    await s.edit('a', { description: 'x' }, s.serverCopy('a'), picture(1));
    const f = s.flush();
    await tick();
    await s.remove('a');
    go();
    await f;
    await settle(s);
    expect(keel.els.has('a')).toBe(false);
    expect(s.outbox.length).toBe(0);
  });

  it('an edit saved while the refusal is written is neither lost nor left behind, through a reload', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.hostBlock = /python -m/;
    let release!: () => void;
    keel.gate = new Promise((r) => (release = r));
    await s.edit('a', { description: BAD });
    await new Promise((r) => setTimeout(r, 20));
    await s.edit('a', { name: 'Ada Vell' }); // behind the one in flight
    const x = [...s.outbox].sort((p, q) => (p.seq ?? 0) - (q.seq ?? 0))[0];
    keel.gate = null;
    release();
    const flushing = s.flush();
    // The first moment the fold shows (the row behind read into it, or the refusal marked), before its writes land.
    let spins = 0;
    while (!(x.values.name === 'Ada Vell' || x.keepsText) && spins < 2000) {
      await new Promise((r) => setImmediate(r));
      spins++;
    }
    expect(spins).toBeLessThan(2000);
    await s.edit('a', { gender: 'she' });
    await flushing;
    await s.flush();
    expect(s.get('a')).toMatchObject({ name: 'Ada Vell', gender: 'she' });
    expect((await db.outboxRows(s.id)).length).toBe(s.outbox.length);
    forgetSession(s.id);
    const s2 = await openWorld(s.id);
    await s2.edit('a', { description: 'A small server' });
    await s2.flush();
    await s2.flush();
    expect(keel.els.get('a')).toMatchObject({ name: 'Ada Vell', gender: 'she', description: 'A small server' });
    expect(s2.outbox.length).toBe(0);
  });

  it('a delete queued behind a refused send lets it go, and the delete is sent', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.hostBlock = /python -m/;
    let release!: () => void;
    keel.gate = new Promise((r) => (release = r));
    await s.edit('a', { description: BAD });
    await new Promise((r) => setTimeout(r, 20));
    await s.remove('a');
    keel.gate = null;
    release();
    await s.flush();
    await s.flush();
    expect(keel.els.has('a')).toBe(false);
    expect(s.outbox.length).toBe(0);
  });

  it('a refused catch deleted: let go, and the delete settles on the 404', async () => {
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.hostBlock = /python -m/;
    const id = await s.create('narrative', { name: 'A page', supertype: 'Unsorted', description: BAD });
    await s.flush();
    expect(s.refusedRow(id)?.keepsText).toBe(true);
    await s.remove(id);
    await s.flush();
    expect(s.outbox.length).toBe(0);
    expect(s.get(id)).toBeUndefined();
  });

  it('Try again sends the same text once, on the press only; another refusal after it is not the host mark', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.hostBlock = /python -m/;
    await s.edit('a', { description: BAD });
    await s.flush();
    const row = s.outbox[0];
    const sent = patches('a');
    keel.hostBlock = null;
    keel.nextError = { status: 403, code: 'not_author' };
    await s.retryRefused(row);
    await s.flush();
    expect(patches('a')).toBe(sent + 1);
    expect(row).toMatchObject({ state: 'refused', error: 'You can change only what you made in this world' });
    expect(row.keepsText).toBeUndefined();
    expect(s.get('a')?.description).toBeUndefined();
  });

  it("a read the host refuses is not the key's: nothing stops asking", async () => {
    const s = await freshWorld('owner');
    keel.hostBlockReads = true;
    await s.pull();
    expect(s.keyRefused).toBe(false);
    expect(s.statusText).toMatch(/^The web host in front of OnlyWorlds refused a read of this world/);
    keel.hostBlockReads = false;
  });
});

describe('round three: a refused delete, the PIN proven during the wait, the reads of a ten-digit key, the words', () => {
  const HOUSE = "Only the world's owner and co-builders change this element. Nothing was written. Ask one of them, or propose the change.";
  const deletes = (id: string) => keel.calls.filter((c) => c === `DELETE /object/${id}`).length;
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('a delete after a refused delete is the new act: it takes its place, goes once, and says it was queued', async () => {
    keel.put({ id: 'o', type: 'object', name: 'The seal' });
    keel.house.add('o');
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    expect(await s.remove('o')).toBe(true);
    await s.flush();
    expect(s.outbox).toHaveLength(1);
    expect(s.outbox[0]).toMatchObject({ op: 'delete', state: 'refused', error: HOUSE });
    // Deleted again: the refused row gives way, the new delete goes once, and is refused again.
    expect(await s.remove('o')).toBe(true);
    await s.flush();
    expect(deletes('o')).toBe(2);
    expect(s.outbox).toHaveLength(1);
    expect(s.outbox[0]).toMatchObject({ op: 'delete', state: 'refused' });
    await s.pull(true);
    await s.flush();
    expect(deletes('o')).toBe(2);
    // Taken by keel now: the next delete lands.
    keel.house.delete('o');
    expect(await s.remove('o')).toBe(true);
    await s.flush();
    expect(keel.els.has('o')).toBe(false);
    expect(s.outbox).toHaveLength(0);
    // Nothing left to delete: said as nothing done.
    expect(await s.remove('o')).toBe(false);
  });

  it('an edit that takes the place of a refused change says so', async () => {
    keel.put({ id: 'a', type: 'law', name: 'The charter' });
    keel.house.add('a');
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    expect(await s.edit('a', { name: 'The charter, amended' })).toBe(false);
    await s.flush();
    expect(await s.edit('a', { name: 'The charter, read aloud' })).toBe(true);
  });

  it('a create keel refused is never replaced by an edit (its element never landed): the refused row stays whole', async () => {
    keel.cannotHide = true;
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    const id = await s.create('character', { name: 'Hidden one', hidden: true });
    await s.flush();
    expect(s.outbox[0]).toMatchObject({ op: 'create', state: 'refused' });
    await expect(s.edit(id, { name: 'Hidden two' })).rejects.toThrow(/not on this phone/);
    expect(s.outbox).toHaveLength(1);
    expect(s.outbox[0]).toMatchObject({ op: 'create', state: 'refused' });
    expect(await db.outboxRows(s.id)).toHaveLength(1);
  });

  it('a picture refused on its own keeps its own Try again: the next edit does not replace it', async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    keel.refuseTicket = { status: 403, code: 'storage_full' };
    await s.edit('a', { name: 'Ada Vell' }, s.serverCopy('a'), null, new Blob([new Uint8Array([1])], { type: 'image/webp' }));
    await s.flush();
    const lone = s.outbox.find((r) => r.state === 'refused' && r.photo);
    expect(lone).toBeTruthy();
    keel.refuseTicket = null;
    expect(await s.edit('a', { description: 'A cartographer' })).toBe(false);
    expect(s.outbox.includes(lone!)).toBe(true);
  });

  it("Let it go on a refused create takes the changes queued behind it: they have nothing to change", async () => {
    keel.cannotHide = true;
    const s = await freshWorld();
    await s.pull();
    setPin(s.rec, '1234');
    let release!: () => void;
    keel.gate = new Promise((r) => (release = r));
    const id = await s.create('character', { name: 'Hidden one', hidden: true });
    await new Promise((r) => setTimeout(r, 20)); // the create is on its way
    await s.edit(id, { description: 'Added while it went' });
    expect(s.outbox).toHaveLength(2);
    keel.gate = null;
    release();
    await s.flush();
    const create = s.outbox.find((r) => r.op === 'create')!;
    expect(create.state).toBe('refused');
    expect(s.waitingState()).toMatchObject({ waiting: 1, held: 1 });
    await s.drop(create);
    expect(s.outbox).toHaveLength(0);
    expect(await db.outboxRows(s.id)).toHaveLength(0);
  });

  it("the world's PIN sheet: during keel's wait nothing is sent; a 429 on its /me starts the wait; a PIN proven is kept", async () => {
    const { WaitSaid } = await import('../src/sendwait');
    const s = await freshWorld('owner');
    await s.pull();
    keel.pinLocked = 900;
    await expect(s.takeTypedPin('1234')).rejects.toBeInstanceOf(WaitSaid);
    expect(s.pinKnown()).toBe(false);
    expect(s.waitRuns()?.code).toBe('rate_limited');
    keel.pinLocked = null;
    const before = keel.calls.length;
    await expect(s.takeTypedPin('1234')).rejects.toThrow(/too many wrong PINs\. Try again after \S/);
    expect(keel.calls.length).toBe(before);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(s.sendWait!.until + 1000);
    await s.takeTypedPin('1234');
    expect(s.pinKnown()).toBe(true);
    expect(keel.calls.slice(before)).toEqual(['GET /me']);
  });

  it("the share sheet's PIN: during keel's wait nothing is sent and no seat is taken; a 429 on its /me starts the wait", async () => {
    const { readyPlayerShare } = await import('../src/account');
    const { WaitSaid } = await import('../src/sendwait');
    const id = `w-${++n}`;
    // A player holding a write key for their seat already (no seat to take): their PIN is the account's.
    await db.putWorldRecord({ id, name: 'Table world', kind: 'online', apiKey: 'ow_w_' + 'p'.repeat(40), keyKind: 'write', memberRole: 'guest', role: 'collaborator', characterId: 'c1', addedAt: '' });
    forgetSession(id);
    const s = await openWorld(id);
    keel.pinLocked = 600;
    await expect(readyPlayerShare(s, '1234')).rejects.toBeInstanceOf(WaitSaid);
    expect(s.waitRuns()?.code).toBe('rate_limited');
    keel.pinLocked = null;
    const before = keel.calls.length;
    await expect(readyPlayerShare(s, '1234')).rejects.toThrow(/too many wrong PINs\. Try again after \S/);
    expect(keel.calls.length).toBe(before);
    expect(s.pinKnown()).toBe(false);
  });

  it("the share sheet's first share during keel's wait takes no seat: nothing is asked of keel at all", async () => {
    const { readyPlayerShare } = await import('../src/account');
    const { WaitSaid, holdSends, waitScope } = await import('../src/sendwait');
    const id = `w-${++n}`;
    // A player with only a read key: the first share would take their seat (a mint on the account).
    await db.putWorldRecord({ id, name: 'Table world', kind: 'online', apiKey: 'ow_r_' + 'p'.repeat(40), keyKind: 'read', memberRole: 'guest', role: 'collaborator', characterId: 'c1', addedAt: '' });
    await db.kvSet('accountToken', 'ow_a_test');
    forgetSession(id);
    const s = await openWorld(id);
    await holdSends(waitScope(s.rec), { code: 'rate_limited', retryAfter: 600 });
    const before = keel.calls.length;
    await expect(readyPlayerShare(s, '1234')).rejects.toBeInstanceOf(WaitSaid);
    expect(keel.calls.length).toBe(before);
    await db.kvSet('accountToken', undefined);
  });

  it("a ten-digit key's reads (roster, public page, files, doors, a file link, who I am) hold during the wait", async () => {
    const { WaitSaid } = await import('../src/sendwait');
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const id = `w-${++n}`;
    await db.putWorldRecord({ id, name: 'Old key world', kind: 'online', apiKey: '1234567890', keyKind: 'legacy', addedAt: '', role: 'owner', publicPageOn: true, publicPageAt: 0 });
    forgetSession(id);
    const s = await openWorld(id);
    setPin(s.rec, '1234');
    await s.pull();
    keel.pinLocked = 900;
    await s.pull(true); // meets the lock
    expect(s.waitRuns()?.code).toBe('rate_limited');
    keel.pinLocked = null;
    vi.stubGlobal('navigator', { onLine: true });
    const before = keel.calls.length;
    expect(s.roster()).toBeNull();
    s.askPublicPage();
    expect(s.files('character', 'a')).toBeNull();
    expect(s.doors('character', 'a')).toBeNull();
    await expect(s.fileLink('character', 'a', 'f1')).rejects.toBeInstanceOf(WaitSaid);
    await s.learnWhoIAm();
    await new Promise((r) => setTimeout(r, 20));
    expect(keel.calls.slice(before)).toEqual([]);
    vi.unstubAllGlobals();
  });
});

describe('round four: Let it go takes only what it should, and a window already open honours a wait another started', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** A refused row and others, put in place as a session meets them (the outbox kept in the database too). */
  async function withRows(s: Awaited<ReturnType<typeof freshWorld>>, rows: OutboxRowT[]): Promise<OutboxRowT[]> {
    for (const r of rows) {
      r.seq = await db.putOutboxRow(s.id, r);
      s.outbox.push(r);
    }
    return rows;
  }
  const row = (o: Partial<OutboxRowT> & Pick<OutboxRowT, 'op' | 'id' | 'state'>): OutboxRowT =>
    ({ type: 'character', values: {}, createdAt: '', ...o }) as OutboxRowT;

  it("Let it go on a refused create leaves another element's changes alone", async () => {
    const s = await freshWorld();
    await s.pull();
    const [create, orphan, other] = await withRows(s, [
      row({ op: 'create', id: 'x', state: 'refused', values: { name: 'Never made' } }),
      row({ op: 'patch', id: 'x', state: 'waiting', values: { description: 'On it' }, lateBase: true }),
      row({ op: 'patch', id: 'y', state: 'waiting', values: { name: 'Someone else' }, lateBase: true }),
    ]);
    await s.drop(create);
    expect(s.outbox).toEqual([other]);
    expect((await db.outboxRows(s.id)).map((r) => r.seq)).toEqual([other.seq]);
    expect(s.outbox.includes(orphan)).toBe(false);
  });

  it('Let it go on a refused create whose element is in the copy keeps the changes queued behind it', async () => {
    keel.put({ id: 'x', type: 'character', name: 'Made after all' });
    const s = await freshWorld();
    await s.pull();
    const [create, edit] = await withRows(s, [
      row({ op: 'create', id: 'x', state: 'refused', values: { name: 'Made after all' } }),
      row({ op: 'patch', id: 'x', state: 'waiting', values: { description: 'Still mine' }, lateBase: true }),
    ]);
    await s.drop(create);
    expect(s.outbox).toEqual([edit]);
    expect(await db.outboxRows(s.id)).toHaveLength(1);
  });

  it('Let it go on a refused change that is not a create keeps the changes queued behind it', async () => {
    const s = await freshWorld();
    await s.pull();
    // The element is not in the copy yet (its create still waits), so only the create guard keeps the rest.
    const [create, refused, edit] = await withRows(s, [
      row({ op: 'create', id: 'x', state: 'waiting', values: { name: 'Ada' } }),
      row({ op: 'patch', id: 'x', state: 'refused', values: { name: 'Refused' }, lateBase: true }),
      row({ op: 'patch', id: 'x', state: 'waiting', values: { description: 'Behind it' }, lateBase: true }),
    ]);
    await s.drop(refused);
    expect(s.outbox).toEqual([create, edit]);
    expect(await db.outboxRows(s.id)).toHaveLength(2);
  });

  it('Let it go on a refused create leaves a change already on its way', async () => {
    const s = await freshWorld();
    await s.pull();
    const [create, sending] = await withRows(s, [
      row({ op: 'create', id: 'x', state: 'refused', values: { name: 'Never made' } }),
      row({ op: 'patch', id: 'x', state: 'sending', values: { description: 'In flight' }, lateBase: true }),
    ]);
    await s.drop(create);
    expect(s.outbox).toEqual([sending]);
    expect(await db.outboxRows(s.id)).toHaveLength(1);
  });

  async function legacyWorld(role?: 'owner') {
    const id = `w-${++n}`;
    await db.putWorldRecord({ id, name: 'Old key world', kind: 'online', apiKey: '1234567890', keyKind: 'legacy', addedAt: '', ...(role ? { role } : {}) });
    forgetSession(id);
    return openWorld(id);
  }

  it("a window already open honours the wait another window started: the roster, files and doors read nothing", async () => {
    keel.put({ id: 'a', type: 'character', name: 'Ada' });
    const { holdSends } = await import('../src/sendwait');
    const b = await legacyWorld('owner');
    setPin(b.rec, '1234');
    await b.pull();
    expect(b.waitRuns()).toBeNull();
    // Another window (or another of the account's worlds) meets keel's lock: kept for the account.
    await holdSends(b.waitScope, { code: 'rate_limited', retryAfter: 900 });
    expect(b.waitRuns()).toBeNull(); // this window has not seen it yet
    vi.stubGlobal('navigator', { onLine: true });
    const before = keel.calls.length;
    expect(b.roster()).toBeNull();
    expect(b.files('character', 'a')).toBeNull();
    expect(b.doors('character', 'a')).toBeNull();
    await new Promise((r) => setTimeout(r, 30));
    expect(keel.calls.slice(before)).toEqual([]);
    expect(b.waitRuns()?.code).toBe('rate_limited');
    // Past its end, the next calls ask (the reads were never spent).
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(b.sendWait!.until + 1000);
    b.roster();
    b.files('character', 'a');
    b.doors('character', 'a');
    await new Promise((r) => setTimeout(r, 30));
    expect(keel.calls.slice(before).sort()).toEqual(['GET /character/a', 'GET /character/a/files', 'GET /members'].sort());
  });

  it("a ten-digit key read through the public page holds during the wait and asks after it", async () => {
    const { holdSends } = await import('../src/sendwait');
    const s = await legacyWorld(); // no account role: a reader of the public page, its own PIN
    setPin(s.rec, '1234');
    await holdSends(s.waitScope, { code: 'rate_limited', retryAfter: 900 });
    vi.stubGlobal('navigator', { onLine: true });
    const before = keel.calls.length;
    s.askPublicPage();
    await new Promise((r) => setTimeout(r, 30));
    expect(keel.calls.slice(before)).toEqual([]);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(s.sendWait!.until + 1000);
    s.askPublicPage();
    await new Promise((r) => setTimeout(r, 30));
    expect(keel.calls.slice(before)).toEqual(['GET /world']);
  });

  it('who I am, held by the wait, is asked when the wait ends', async () => {
    const { holdSends } = await import('../src/sendwait');
    const s = await legacyWorld('owner');
    setPin(s.rec, '1234');
    await holdSends(s.waitScope, { code: 'rate_limited', retryAfter: 900 });
    const before = keel.calls.length;
    await s.learnWhoIAm();
    expect(keel.calls.slice(before)).toEqual([]);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(s.sendWait!.until + 1000);
    await s.pull(true); // the poll's read sees the wait end
    await new Promise((r) => setTimeout(r, 30));
    expect(keel.calls.slice(before)).toContain('GET /me');
  });
});
