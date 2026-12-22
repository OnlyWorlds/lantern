// The phone's store: IndexedDB, one app database (the world list and settings) and one
// database per world (its elements as the API returned them, and the outbox).
import { onPhoneAgain } from './onphone';
import type { OwElement, OwKeyKind } from '@onlyworlds/sdk';

export type WorldKind = 'online' | 'local' | 'demo';

/** A put an earlier Lantern began: the account world made by the create, its key, and the bulk's key. */
export interface PendingOnlineV1 {
  serverId: string;
  key: string;
  bulkKey: string;
}

/** A put by keel's hand-over (src/online.ts). While it is held the phone copy is read only (`isPutting`). */
export interface PendingOnlineV2 {
  v: 2;
  /** The account the put runs under (its id, '' when unknown), and its name for the sentence that refuses another. */
  account: string;
  accountName?: string;
  route: 'handover' | 'create';
  /** The Idempotency-Key the hand-over or the create goes under, kept before the first send. */
  sendKey: string;
  /** A send went out and no answer came: the next send is its retry. */
  unanswered?: boolean;
  serverId?: string;
  key?: string;
  keyMint?: { id: string; tail: string };
  /** The body the last send carried, without its PIN: a retry after no answer sends it again, the PIN typed then put back in its place. */
  sentBody?: string;
  /** Whether that send carried a PIN. The PIN itself is never kept here (`heldWithoutPin`, src/pin.ts). */
  sentPin?: boolean;
  /** The phone copy's fingerprint when the put began: it must be the same before the copy goes. */
  copy?: string;
  /** The pictures' /bulk key, and the address each held picture got at the edge. */
  picturesKey: string;
  pictures?: Record<string, string>;
}

export interface WorldRecord {
  id: string;
  name: string;
  description?: string;
  image_url?: string;
  /** The world's now and its unit (keel's time_range_current, time_basic_unit): src/time.ts. */
  timeNow?: number;
  timeUnit?: string;
  /** The world's own words for the types (keel's `x_names`, the names profile), verbatim: src/schema.ts typeName. */
  names?: unknown;
  /** The World's own extension keys (`x_`, `atlas_`, `shadow_`: another tool's settings, the strand's
   * `x_strand`), verbatim as the file or keel gave them, so a copy carries them (folder spec §3.3).
   * Absent on a record from before. */
  extensions?: Record<string, unknown>;
  /** Who made this world's folder (folder spec §4.2): Lantern's own line for a world born here, a
   * file's own line kept verbatim for one opened from it, null when that file had none (written
   * once, by the maker: Lantern never claims a world it only saved). Absent on a record from before. */
  producer?: Record<string, unknown> | null;
  /** The site's public page for the world is on (keel's GET /world: `public_read` and `public_page.on`),
   * and when that was last answered: the OnlyWorlds mark's public face (src/waymark-for.ts). Absent
   * until a GET /world has answered. */
  publicPageOn?: boolean;
  publicPageAt?: number;
  kind: WorldKind;
  /** The world key (ow_w_, ow_r_ or a legacy 10-digit key). Absent for a world on this phone only. */
  apiKey?: string;
  keyKind?: OwKeyKind;
  /** keel's id for a key Lantern minted from the account, beside the key's last eight characters:
   * the id counts only while `apiKey` ends in `tail` (`mintedTokenId`, src/revoke.ts). Absent on a
   * pasted key and on records from before revoking was kept. */
  keyMint?: { id: string; tail: string };
  /** From the account list: owner, or collaborator with a member role. */
  role?: 'owner' | 'collaborator';
  memberRole?: 'co_builder' | 'contributor' | 'guest';
  /** The account role held aside while another account is signed in (`keepAccount`, src/account.ts):
   * whose it was, and the role, given back when that account signs in again. */
  heldBy?: string;
  heldRole?: 'owner' | 'collaborator';
  /** A player's own Character, from keel's /me (Skeld, 2026-10-12); null once asked and there is none. */
  characterId?: string | null;
  /** Joined with a player link, no account: a read key only, so nothing is ever shared from it. */
  playerSeat?: boolean;
  /** The game master's choice of which Collective is the party (Give it to the party), kept per world. */
  partyId?: string;
  count?: number;
  /** The /changes cursor: opaque, stored verbatim. */
  cursor?: string;
  /** The feed's head when the last walk finished: the quiet poll's "anything new?" compares with it. */
  appliedHead?: number | string;
  /** keel's view epoch (a guest's; null for everyone else) the last walk ran under (SDK changesAll's return);
   * unknown on an older copy, which costs its next poll one walk. */
  appliedEpoch?: number | null;
  lastSync?: string;
  /** Put it online, under way (src/online.ts): a retry repeats nothing. */
  pendingOnline?: PendingOnlineV1 | PendingOnlineV2;
  /** A world on this phone only: when a world file was last saved from it. */
  lastCopy?: string;
  addedAt: string;
}

export type OutboxState = 'waiting' | 'sending' | 'needs-you' | 'gone' | 'refused';

export interface OutboxRow {
  seq?: number;
  op: 'patch' | 'create' | 'delete';
  type: string;
  id: string;
  /** A delete: what the element was called, for Waiting to send (it is no longer on the screen). */
  name?: string;
  /**
   * A create: false until its first send starts. A create never tried has never reached keel, so a
   * delete can drop it with nothing sent; a row from before this flag (undefined) counts as tried.
   */
  tried?: boolean;
  /** The element as it was when the edit started (patch only): the base the conflict rule compares. */
  base?: OwElement;
  /**
   * The stamp of the copy the base was drawn from, kept only where it is newer than the base's own
   * stamp: a field drawn from a row ahead lowers that stamp (the If-Match sent) to the row ahead's,
   * while the base's other fields stay the newer copy's. A field joins the row only by this stamp.
   * Gone whenever the base is replaced whole by one copy.
   */
  drawnSeq?: number;
  /**
   * A delete: the element's edits it let go, kept whole (each with its key) until keel answers. A delete
   * keel refuses puts them back where they stood; one that lands takes them with it.
   */
  letGo?: OutboxRow[];
  /** The edit follows an unsettled row for the same element: its base is taken when it is sent. */
  lateBase?: boolean;
  /**
   * keel's seal (`left_out_seal`, folder format 0.3.29) of the copy this row's values were drawn from,
   * fixed when the row is made and never changed. `null`: none (a create, a copy with none); a row
   * without the key (saved by a build before the seal) reads as `null` and sends none.
   */
  seal?: string | null;
  /** The fields this edit sets. */
  values: Record<string, unknown>;
  idempotencyKey?: string;
  /** A queued photo, already converted and shrunk; uploaded before the write, then set as image_url. */
  photo?: Blob;
  state: OutboxState;
  /** needs-you: the server's copy when it refused (412). */
  current?: OwElement;
  error?: string;
  /**
   * refused for its text, so the text is the way out: the web host refused it before keel saw it
   * (`isHostRefusal`), or keel's limit on one element (1 MB of text and links, 5,000 links). Its
   * values stay on the screen, and the element's next edit merges into it and sends it again (a
   * changed text goes up). Saved as `hostRefused` before 2026-11-27: `outboxRows` reads it as this.
   */
  keepsText?: boolean;
  createdAt: string;
}

/**
 * The store refused a write, so nothing of that transaction was kept: `full` when the browser says the
 * phone's storage is full (QuotaExceededError), otherwise the browser aborted it for a reason of its
 * own. Its words are the caller's to choose (`errorText` and `storeWords` in ui.ts), never the browser's
 * "transaction aborted". A read's failure stays the browser's own error.
 */
export class StoreRefused extends Error {
  readonly full: boolean;
  readonly from: unknown;
  constructor(from: unknown) {
    const name = (from as { name?: unknown } | null)?.name;
    const said = from instanceof Error || from instanceof DOMException ? from.message : '';
    super(said || 'transaction aborted');
    this.name = 'StoreRefused';
    this.full = typeof name === 'string' && /quota/i.test(name);
    this.from = from;
  }
}

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.transaction?.mode === 'readwrite' ? new StoreRefused(r.error) : r.error);
  });
}

/**
 * A write transaction's end (every caller writes). Read at the abort, never at a request's error event,
 * which comes first while the transaction's error is still unset: the abort carries the request's error
 * (a quota a browser reports on the request keeps its name).
 */
function done(t: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onabort = () => reject(new StoreRefused(t.error));
  });
}

/**
 * `gone`: this connection closed because a newer build asked for a newer shape (another tab, or
 * the page after a reload). The caller forgets it, so the next use opens the new shape; without
 * this an old tab left open would block the upgrade (the security pass, F7).
 */
function open(name: string, version: number, upgrade: (db: IDBDatabase) => void, gone?: () => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(name, version);
    r.onupgradeneeded = () => upgrade(r.result);
    r.onsuccess = () => {
      const db = r.result;
      db.onversionchange = () => {
        db.close();
        gone?.();
      };
      resolve(db);
    };
    r.onerror = () => reject(r.error);
    r.onblocked = () => reject(new Error(`database ${name} is blocked by another tab`));
  });
}

// ---------- the app database ----------

let appDb: Promise<IDBDatabase> | null = null;
function app(): Promise<IDBDatabase> {
  appDb ??= open(
    'lantern',
    1,
    (db) => {
      db.createObjectStore('worlds', { keyPath: 'id' });
      db.createObjectStore('kv');
    },
    () => (appDb = null),
  ).catch((e) => {
    appDb = null; // a blocked or failed open is tried again next time, not cached
    throw e;
  });
  return appDb;
}

export async function listWorlds(): Promise<WorldRecord[]> {
  const db = await app();
  return req(db.transaction('worlds').objectStore('worlds').getAll() as IDBRequest<WorldRecord[]>);
}

export async function getWorldRecord(id: string): Promise<WorldRecord | undefined> {
  const db = await app();
  return req(db.transaction('worlds').objectStore('worlds').get(id) as IDBRequest<WorldRecord | undefined>);
}

export async function putWorldRecord(w: WorldRecord): Promise<void> {
  const db = await app();
  const t = db.transaction('worlds', 'readwrite');
  t.objectStore('worlds').put(w);
  await done(t);
  onPhoneAgain(w.id);
}

/**
 * Patch a world's record in one transaction. `when`: written only if the record as read there passes
 * (a compare-and-set); undefined back when nothing was written (no record, or `when` said no).
 */
export async function updateWorldRecord(id: string, patch: Partial<WorldRecord>, when?: (cur: WorldRecord) => boolean): Promise<WorldRecord | undefined> {
  const db = await app();
  const t = db.transaction('worlds', 'readwrite');
  const s = t.objectStore('worlds');
  const cur = (await req(s.get(id))) as WorldRecord | undefined;
  const write = !!cur && (!when || when(cur));
  if (write) s.put({ ...cur, ...patch });
  await done(t);
  return write ? { ...cur!, ...patch } : undefined;
}

/**
 * A world file's parts Lantern keeps but never reads, byte-exact for the next copy: its
 * `records/` (folder spec §4.5 rule 6: a tool that rewrites a folder copies records through
 * untouched) and its `media/` (OW-9: a rewriter passes the parts through).
 */
export interface RecordFile {
  path: string;
  data: Uint8Array;
}
const recordsKey = (id: string) => `records-${id}`;
const mediaKey = (id: string) => `media-${id}`;

export async function getRecords(worldId: string): Promise<RecordFile[]> {
  return (await kvGet<RecordFile[]>(recordsKey(worldId))) ?? [];
}

export async function putRecords(worldId: string, files: RecordFile[]): Promise<void> {
  await kvSet(recordsKey(worldId), files.length ? files : undefined);
}

export async function getMedia(worldId: string): Promise<RecordFile[]> {
  return (await kvGet<RecordFile[]>(mediaKey(worldId))) ?? [];
}

export async function putMedia(worldId: string, files: RecordFile[]): Promise<void> {
  await kvSet(mediaKey(worldId), files.length ? files : undefined);
}

export async function removeWorld(id: string): Promise<void> {
  const db = await app();
  const t = db.transaction(['worlds', 'kv'], 'readwrite');
  t.objectStore('worlds').delete(id);
  t.objectStore('kv').delete(recordsKey(id));
  t.objectStore('kv').delete(mediaKey(id));
  await done(t);
  worldDbs.get(id)?.then((d) => d.close());
  worldDbs.delete(id);
  await new Promise<void>((resolve) => {
    const r = indexedDB.deleteDatabase(worldDbName(id));
    r.onsuccess = r.onerror = r.onblocked = () => resolve();
  });
}

export async function kvGet<T>(key: string): Promise<T | undefined> {
  const db = await app();
  return req(db.transaction('kv').objectStore('kv').get(key) as IDBRequest<T | undefined>);
}

/** Every kv value whose key starts with `prefix`, in key order: a list kept one row per entry, so two
 * writers never lose each other's entry to a read-modify-write. */
export async function kvList<T>(prefix: string): Promise<T[]> {
  const db = await app();
  const range = IDBKeyRange.bound(prefix, `${prefix}￿`);
  return req(db.transaction('kv').objectStore('kv').getAll(range) as IDBRequest<T[]>);
}

export async function kvSet(key: string, value: unknown): Promise<void> {
  const db = await app();
  const t = db.transaction('kv', 'readwrite');
  if (value === undefined) t.objectStore('kv').delete(key);
  else t.objectStore('kv').put(value, key);
  await done(t);
}

// ---------- one database per world ----------

const worldDbs = new Map<string, Promise<IDBDatabase>>();
const worldDbName = (id: string) => `lantern-world-${id}`;

function world(id: string): Promise<IDBDatabase> {
  let p = worldDbs.get(id);
  if (!p) {
    p = open(
      worldDbName(id),
      1,
      (db) => {
        db.createObjectStore('elements', { keyPath: 'id' });
        db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true });
      },
      () => worldDbs.delete(id),
    ).catch((e) => {
      worldDbs.delete(id);
      throw e;
    });
    worldDbs.set(id, p);
  }
  return p;
}

export async function allElements(worldId: string): Promise<OwElement[]> {
  const db = await world(worldId);
  return req(db.transaction('elements').objectStore('elements').getAll() as IDBRequest<OwElement[]>);
}

/** Apply upserts and deletes in one transaction. */
export async function applyElements(worldId: string, puts: OwElement[], deletes: string[] = []): Promise<void> {
  if (!puts.length && !deletes.length) return;
  const db = await world(worldId);
  const t = db.transaction('elements', 'readwrite');
  const s = t.objectStore('elements');
  for (const el of puts) s.put(el);
  for (const id of deletes) s.delete(id);
  await done(t);
}

/** Every element replaced by `els`, in one transaction: refused, the store keeps what it held. */
export async function replaceElements(worldId: string, els: OwElement[]): Promise<void> {
  const db = await world(worldId);
  const t = db.transaction('elements', 'readwrite');
  const s = t.objectStore('elements');
  s.clear();
  for (const el of els) s.put(el);
  await done(t);
}

export async function clearElements(worldId: string): Promise<void> {
  const db = await world(worldId);
  const t = db.transaction('elements', 'readwrite');
  t.objectStore('elements').clear();
  await done(t);
}

export async function outboxRows(worldId: string): Promise<OutboxRow[]> {
  const db = await world(worldId);
  const rows = await req(db.transaction('outbox').objectStore('outbox').getAll() as IDBRequest<(OutboxRow & { hostRefused?: boolean })[]>);
  // A row saved before the flag's rename (2026-11-27) carries `hostRefused`: read as `keepsText`.
  for (const r of rows) {
    if (r.hostRefused) r.keepsText = true;
    delete r.hostRefused;
  }
  return rows;
}

export async function putOutboxRow(worldId: string, row: OutboxRow): Promise<number> {
  const db = await world(worldId);
  const t = db.transaction('outbox', 'readwrite');
  const key = await req(t.objectStore('outbox').put(row));
  await done(t);
  return key as number;
}

/** A row written and the rows merged into it removed, in one transaction: a crash keeps all or none. Its seq back. */
export async function putOutboxRowFolding(worldId: string, row: OutboxRow, folded: number[]): Promise<number> {
  const db = await world(worldId);
  const t = db.transaction('outbox', 'readwrite');
  const st = t.objectStore('outbox');
  const put = st.put(row);
  for (const seq of folded) st.delete(seq);
  await done(t);
  return put.result as number;
}

/** Rows written and other rows removed, in one transaction; each written row's seq back, in order. */
export async function putOutboxRowsFolding(worldId: string, rows: OutboxRow[], folded: number[]): Promise<number[]> {
  const db = await world(worldId);
  const t = db.transaction('outbox', 'readwrite');
  const st = t.objectStore('outbox');
  const puts = rows.map((r) => st.put(r));
  for (const seq of folded) st.delete(seq);
  await done(t);
  return puts.map((p) => p.result as number);
}

/**
 * Rows written again, in one transaction, each only while the store still holds its key: a row let go
 * meanwhile (a delete queued in an earlier transaction) is never written back.
 */
export async function putOutboxRowsStill(worldId: string, rows: OutboxRow[]): Promise<void> {
  const db = await world(worldId);
  const t = db.transaction('outbox', 'readwrite');
  const st = t.objectStore('outbox');
  for (const r of rows) {
    const there = st.getKey(r.seq!);
    there.onsuccess = () => {
      if (there.result !== undefined) st.put(r);
    };
  }
  await done(t);
}

export async function deleteOutboxRow(worldId: string, seq: number): Promise<void> {
  const db = await world(worldId);
  const t = db.transaction('outbox', 'readwrite');
  t.objectStore('outbox').delete(seq);
  await done(t);
}

/** A row leaves the outbox and the server's answer lands in the store, together (with `alsoGone`, rows let go with it). */
export async function settleOutboxRow(worldId: string, seq: number, el: OwElement | null, alsoGone: number[] = []): Promise<void> {
  const db = await world(worldId);
  const t = db.transaction(['outbox', 'elements'], 'readwrite');
  t.objectStore('outbox').delete(seq);
  for (const other of alsoGone) t.objectStore('outbox').delete(other);
  if (el) t.objectStore('elements').put(el);
  await done(t);
}

/** Ask the browser to keep this site's storage, and read back what it decided. */
export async function persistStorage(): Promise<boolean | null> {
  if (!navigator.storage?.persisted) return null;
  try {
    if (await navigator.storage.persisted()) return true;
    await navigator.storage.persist?.();
    return await navigator.storage.persisted();
  } catch {
    return null;
  }
}
