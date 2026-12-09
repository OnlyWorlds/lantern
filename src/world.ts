// One open world: its elements in memory, the outbox laid over them, and the two directions of
// sync. The store holds the server's truth; what the screen shows is that truth with every
// waiting edit laid on top, so "waiting to send" is always computed, never remembered.
import {
  OwNetworkError,
  OwPreconditionFailedError,
  OwV2Client,
  OwApiError,
  detectKeyKind,
  isDemoKey,
  buildWorldIndex,
  type OwWorldIndex,
  kindCanWrite,
  type OwElement,
  type OwMember,
  strandOf,
  type OwStrand,
} from '@onlyworlds/sdk';
import * as db from './db';
import type { OutboxRow, WorldRecord } from './db';
import { uuid7 } from './uuid7';
import { isEmptyValue, withoutLinksTo } from './schema';
import { kindFault, kindFaultWords } from './kinds';
import { pinFor, setPin } from './pin';
import { keyRefusalOf, keyRefusalText, type KeyRefusal } from './keyrefusal';
import { hostRefusalText, isHostRefusal } from './hostrefusal';
import { holdSends, holdsSends, MAX_WAIT_S, readWait, tryAfterText, WaitSaid, waitScope, type SendWait, type WaitingState, type WaitScope } from './sendwait';
import { calendarOf, clockFrom } from './time';
import { chooseCalendar, chosenCalendar } from './calendarpick';
import { fromWire, isKnownOf, KNOWN_OF_REFUSAL, LEFT_OUT_SEAL, NOT_SENT, sealOf, sealText } from './knownof';
import { isRoomElement, roomShown, setRoomShown } from './room';
import { aidsShown, isReadingAid, readAids, setAidsShown, type AidsRead } from './aids';
import { isProposed } from './review';
import { HIDDEN_REFUSAL, handOnElements, withHiddenForCreate } from './hidden';
import { publicPageOnFrom, publicPageStale, readerOf } from './waymark-for';
import { worldExtensionsOf } from './worldfile';
import { readCovers, type DoorRead } from './doortrail';
import type { SendSituation } from './sheetwords';
import type { CalendarConfig, OwFileRow } from '@onlyworlds/sdk';

export const API_BASE = 'https://www.onlyworlds.com/api/v2';
/** Lantern's name on every write (keel's X-OW-Client, sent by the SDK's `client` option since 4.56.0). */
export const LANTERN_CLIENT_NAME = 'lantern';
/** keel's not_author, in Lantern's words. */
export const NOT_AUTHOR_REFUSAL = 'You can change only what you made in this world';
/** keel's not_author on a delete: a member below co-builder deletes only what it made (a Character it plays included). */
export const NOT_AUTHOR_DELETE_REFUSAL = 'You can delete only what you made in this world.';
/** Said after a refused delete's reason when the changes it had let go are back. */
export const KEPT_AFTER_REFUSED_DELETE = 'Your changes to it are kept.';

/**
 * keel's own words for a refusal of one change. A route it points a program at (keeper_only's "propose
 * the change: POST /api/v2/<type>/<id>/proposals") is cut: a phone cannot follow it.
 */
export function oneChangeRefusalText(e: { message?: string }): string {
  const said = (e.message ?? '')
    .replace(/:\s*(?:GET|POST|PUT|PATCH|DELETE)\s+\/\S*?\.?(?=\s|$)/g, '.')
    .split(/(?<=\.)\s+/)
    .filter((part) => !/\/api\//.test(part))
    .join(' ')
    .trim();
  return said || 'OnlyWorlds refused this change.';
}

/** A read keel's wait held: never sent, asked again later. */
const HELD = Symbol('held');

/** A change whose element id (or type) OnlyWorlds cannot take as an address: refused, never waiting. */
export const PATH_REFUSAL = 'OnlyWorlds cannot take this element: its id is not one it can address.';

export type SyncStatus = 'idle' | 'syncing' | 'offline' | 'error';

/** Set while the running build is older than the one on the server: the outbox holds (Boss, 2026-10-11). */
let buildBehind = false;
export function setBuildBehind(v: boolean): void {
  buildBehind = v;
}

function sameValue(a: unknown, b: unknown): boolean {
  const norm = (v: unknown) => {
    if (isEmptyValue(v)) return null;
    // A multi-link is a set: order and a repeat say nothing (OnlyWorlds keeps each element of a multi-link once).
    if (Array.isArray(v)) return [...new Set(v.map(String))].sort();
    return v;
  };
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

/** A generic pair's columns (keel's generic_pairs): a seal names the id, a write of the type alone keeps the pair. */
const PAIR_PARTNER: Record<string, string> = { element_type: 'element_id', element_id: 'element_type' };

/** How many of this person's own landings a session keeps per element, for rows made later on older copies. */
const OWN_LANDED_KEPT = 20;

/** A row's place in the outbox: one still being written has no key yet and is the newest. */
export const seqOf = (r: OutboxRow): number => r.seq ?? Number.MAX_SAFE_INTEGER;

/**
 * The stamp of the copy a row's base was drawn from: what a field joining the row is judged by. A field
 * drawn from a row ahead lowers the base's own stamp (the If-Match sent) below it.
 */
const drawnSeqOf = (r: OutboxRow): number => r.drawnSeq ?? Number(r.base?.change_seq ?? 0);

/** The same, a base taken late (at the send) or none counting as the newest copy. */
const drawnOrLate = (r: OutboxRow): number => (r.lateBase || !r.base ? Number.POSITIVE_INFINITY : drawnSeqOf(r));

/** A row's base replaced whole by one copy: its If-Match stamp and its drawn stamp are that copy's. */
function rebase(row: OutboxRow, el: OwElement): void {
  row.base = el;
  delete row.drawnSeq;
}

/** A row writes the field: its value, its pair partner (one link to keel), or a picture for `image_url`. */
function rowHolds(r: OutboxRow, field: string): boolean {
  const partner = PAIR_PARTNER[field];
  return field in r.values || (!!partner && partner in r.values) || (field === 'image_url' && !!r.photo);
}

/** The 412 rule: the server's copy moved, but did it move on a field this edit touches? */
export function movedFields(row: OutboxRow, current: OwElement): string[] {
  const base = (row.base ?? {}) as Record<string, unknown>;
  // A field that already holds my value is no conflict (my send landed, its answer was lost).
  // A generic pair is one link to keel (its type alone sent keeps or moves the pair whole), so it is
  // judged as one: when either column moved and the pair does not already hold what the row writes,
  // every column the row writes is moved, and the card asks once for the pair.
  const pairCols = Object.keys(row.values).filter((f) => PAIR_PARTNER[f]);
  const pairMoved =
    pairCols.length > 0 &&
    [...new Set(pairCols.flatMap((f) => [f, PAIR_PARTNER[f]]))].some((f) => !sameValue(base[f], current[f])) &&
    pairCols.some((f) => !sameValue(row.values[f], current[f]));
  return Object.keys(row.values).filter((f) => (PAIR_PARTNER[f] ? pairMoved : !sameValue(base[f], current[f]) && !sameValue(row.values[f], current[f])));
}

const sessions = new Map<string, Promise<WorldSession>>();


/** keel's head is a change_seq; one below the head this phone applied means a rewind. */
export function headBehind(head: unknown, applied: unknown): boolean {
  const h = Number(head);
  const a = Number(applied);
  return head != null && applied != null && Number.isFinite(h) && Number.isFinite(a) && h < a;
}

/**
 * Whether this phone can change the world: one on this phone, or a write key (not the demo). A
 * player never does, whatever their key: a player's write key is only for sharing a note.
 */
/** A put online under way (src/online.ts): the phone copy holds still until it is finished or started over. */
export function putHolds(rec: WorldRecord): boolean {
  return rec.kind === 'local' && (rec.pendingOnline as { v?: number } | undefined)?.v === 2;
}

export function recordCanWrite(rec: WorldRecord): boolean {
  if (rec.kind === 'local') return !putHolds(rec);
  if (rec.kind === 'demo' || !rec.apiKey || isDemoKey(rec.apiKey)) return false;
  if (rec.memberRole === 'guest') return false;
  return kindCanWrite(rec.keyKind ?? detectKeyKind(rec.apiKey));
}

export function openWorld(id: string): Promise<WorldSession> {
  let p = sessions.get(id);
  if (!p) {
    p = WorldSession.load(id);
    sessions.set(id, p);
    p.catch(() => sessions.delete(id));
  }
  return p;
}

// A forgotten session may still have a read or a send in flight. Each forget bumps the world's
// generation, and a session from an older one writes nothing more: after a world is opened under
// another key, the old key's walk must not put its pages or its cursor back.
const generations = new Map<string, number>();
const RETIRED = new Error('retired');

export function forgetSession(id: string): void {
  sessions.delete(id);
  generations.set(id, (generations.get(id) ?? 0) + 1);
}

export class WorldSession {
  rec: WorldRecord;
  private readonly generation: number;
  /** Let go (forgetSession): what it was doing ends without writing. */
  get retired(): boolean {
    return (generations.get(this.rec.id) ?? 0) !== this.generation;
  }
  /** The server's truth (or, for a world on this phone only, the only truth). */
  private truth = new Map<string, OwElement>();

  /** Is this copy at least as new as the one held? (change_seq is last-write order.) */
  private isNewer(el: OwElement): boolean {
    const held = this.truth.get(el.id);
    return !held || (el.change_seq ?? 0) >= (held.change_seq ?? 0);
  }

  /**
   * A row leaves the outbox with the server's answer, which lands only if it is the newer copy. `wrote`:
   * the answer is this write's own result, so a pair column the row did not send is its effect too; a
   * copy keel already held (a 412's, every value already there) is not, and its other column may be
   * another writer's.
   */
  private async settle(row: OutboxRow, answer: OwElement, wrote = true): Promise<void> {
    // Every copy keel hands back is the wire too: a stub is kept as a stub here as on the walk (the stub gate, G2).
    const el = fromWire({ ...answer, type: answer.type || row.type });
    const take = this.isNewer(el);
    await db.settleOutboxRow(this.id, row.seq!, take ? el : null);
    this.outbox = this.outbox.filter((r) => r !== row);
    if (take) {
      this.truth.set(el.id, el);
      this.settledDuringWalk?.add(el.id);
    }
    // The rows behind it keep the copy their values were drawn against: this row's fields, as they
    // landed, are laid over those bases, so their 412 judges only what changed elsewhere since (this
    // person's own earlier write never reads as someone else's).
    const written = new Set([...Object.keys(row.values), ...(row.photo ? ['image_url'] : [])]);
    if (wrote) for (const f of [...written]) if (PAIR_PARTNER[f]) written.add(PAIR_PARTNER[f]);
    // Kept for a row made later from a copy drawn before this landing (a sheet held open across it, a
    // sort plan fixed before it): `edit()` lays these fields over that base too.
    const landed: Record<string, unknown> = {};
    for (const f of written) landed[f] = (el as Record<string, unknown>)[f];
    const log = [...(this.ownLanded.get(row.id) ?? []), { seq: Number(el.change_seq ?? 0), values: landed }];
    this.ownLanded.set(row.id, log.slice(-OWN_LANDED_KEPT));
    // Laid over in memory first, then the rows still in the outbox written in one transaction, each only
    // while the store holds it: a row a delete let go meanwhile is never written back.
    const behind = this.outbox.filter((r) => r.id === row.id && !!r.base && !r.lateBase && seqOf(r) > seqOf(row));
    // The edits a waiting delete let go are laid over too: a delete keel refuses puts them back as they
    // would have been.
    const holders = this.outbox.filter((r) => r.id === row.id && r.op === 'delete' && !!r.letGo?.length);
    for (const r of holders.flatMap((d) => d.letGo!)) {
      if (!r.base || r.lateBase || seqOf(r) < seqOf(row)) continue;
      const laid: Record<string, unknown> = { ...r.base };
      for (const f of written) laid[f] = (el as Record<string, unknown>)[f];
      r.base = laid as OwElement;
    }
    // A delete being written, or whose put-back is being written, is written again once that write is done.
    for (const d of holders) if (this.writing.has(d) || this.backing.has(d)) this.rewrite.add(d);
    for (const r of behind) {
      const laid: Record<string, unknown> = { ...r.base };
      for (const f of written) laid[f] = (el as Record<string, unknown>)[f];
      r.base = laid as OwElement;
      if (this.writing.has(r)) this.rewrite.add(r);
    }
    const keyed = [...behind, ...holders].filter((r) => !this.writing.has(r) && !this.backing.has(r));
    if (keyed.length) await db.putOutboxRowsStill(this.id, keyed);
  }
  /** Deleted from this phone this session: their links stay hidden until keel's scrubbed copies arrive. */
  private deletedHere = new Set<string>();
  /** Rows `edit()` has put in the outbox and is still writing to the store (no key yet). */
  private writing = new Set<OutboxRow>();
  /**
   * Refused deletes whose held edits are being put back: the delete keeps holding them until the store
   * has the put-back, so memory changes only once it has committed.
   */
  private backing = new Map<OutboxRow, Promise<void>>();
  /** Deletes `remove()` is writing to the store (no key yet), each with the end of that write. */
  private deleting = new Map<OutboxRow, Promise<void>>();
  /** Rows changed in memory while being written: written again once the store has given the key. */
  private rewrite = new Set<OutboxRow>();
  /** This person's own writes as they landed, per element, newest last (keel's stamp, the fields written). */
  private ownLanded = new Map<string, { seq: number; values: Record<string, unknown> }[]>();
  /** Ids whose send settled while a fresh read was walking; the swap keeps their answers. */
  private settledDuringWalk: Set<string> | null = null;
  outbox: OutboxRow[] = [];
  /** What the screen shows: truth with the outbox laid on top. */
  view = new Map<string, OwElement>();
  status: SyncStatus = 'idle';
  statusText = '';
  needPin = false;
  private listeners = new Set<() => void>();
  private backlinkCache: Map<string, string[]> | null = null;
  private calendarCache: CalendarConfig | null | undefined = undefined;
  /** The World's `x_calendar` the cached calendar was worked out under. */
  private calendarNamed: unknown = undefined;
  private lookupCache: OwWorldIndex<OwElement> | null = null;
  private handOnCache: OwWorldIndex<OwElement> | null = null;
  private aidsCache: AidsRead | null = null;
  private strandCache: { mark: string; read: OwStrand } | null = null;
  private pulling: Promise<void> | null = null;
  private flushChain: Promise<void> = Promise.resolve();
  private queuedFlush: Promise<void> | null = null;
  private retryTimer: number | undefined;

  private constructor(rec: WorldRecord) {
    this.rec = rec;
    this.generation = generations.get(rec.id) ?? 0;
  }

  static async load(id: string): Promise<WorldSession> {
    const rec = await db.getWorldRecord(id);
    if (!rec) throw new Error('This world is not on this phone.');
    const s = new WorldSession(rec);
    for (const el of await db.allElements(id)) s.truth.set(el.id, el);
    s.outbox = await db.outboxRows(id);
    // keel's wait outlives a reload: the time it ends is kept, never a timer.
    s.sendWait = await readWait(waitScope(rec));
    // A row caught mid-send when the app closed goes back to waiting: a create carries its
    // Idempotency-Key and a patch its If-Match, so sending it again is safe.
    for (const r of s.outbox) {
      if (r.state === 'sending') {
        r.state = 'waiting';
        await db.putOutboxRow(id, r);
      }
    }
    // A delete keel refused whose edits were not yet put back (the app closed between the two writes).
    for (const r of [...s.outbox]) if (r.op === 'delete' && r.state === 'refused') await s.putBack(r);
    s.rebuild();
    return s;
  }

  get id(): string {
    return this.rec.id;
  }

  get isLocal(): boolean {
    return this.rec.kind === 'local';
  }

  get canWrite(): boolean {
    return recordCanWrite(this.rec);
  }

  /**
   * Before a write: refused when read only here. A world on this phone reads its record again first, since
   * another tab or the installed app may have begun putting it online since this session loaded it (a put
   * under way holds the copy still, src/online.ts).
   */
  private async mayWrite(): Promise<void> {
    if (!this.canWrite) throw new Error('This world is read-only here.');
    if (this.isLocal) {
      const now = await db.getWorldRecord(this.id);
      if (now && putHolds(now)) {
        this.rec = now;
        this.emit();
        throw new Error('This world is read-only here while it is being put online.');
      }
    }
  }

  /** A world this key only reads (a player's, a lent read key), not the demo: notes stay on the phone. */
  get takesNotes(): boolean {
    return !this.canWrite && this.rec.kind !== 'demo' && !putHolds(this.rec);
  }

  private rosterRows: OwMember[] | null = null;
  private rosterAsked = false;

  /**
   * The world's roster (keel's GET /members on the world's own key), for the quiet agent mark
   * (#347): it names an agent seat. Asked once per session, only when a page needs a name and the
   * phone has signal; a refusal stays quiet (the mark says "an agent" without the name).
   */
  roster(): OwMember[] | null {
    if (!this.rosterAsked && !this.isLocal && this.rec.kind !== 'demo' && this.rec.apiKey && navigator.onLine && !this.readsHeld()) {
      this.rosterAsked = true;
      this.readHeldNow()
        .then((held) => (held ? Promise.reject(HELD) : this.client(false).members()))
        .then(
          (rows) => {
            if (this.retired) return;
            this.rosterRows = rows;
            this.emit();
          },
          // Held by keel's wait: asked again on the next call once it ends.
          (e) => void (e === HELD && (this.rosterAsked = false)),
        );
    }
    return this.rosterRows;
  }

  private publicPageAsked = false;

  /**
   * The site's public page switch, for the OnlyWorlds mark's public face (src/waymark-for.ts): asked
   * once a session, only for a reader who sees the world through that page, when the record's answer
   * is missing or older than five minutes and the phone has signal. A redraw only when it changed; a
   * failed read changes nothing (the last answer stands, offline-first).
   */
  askPublicPage(): void {
    if (this.publicPageAsked || this.rec.kind !== 'online' || !this.rec.apiKey || !navigator.onLine || this.readsHeld()) return;
    if (readerOf(this.rec) !== 'public' || !publicPageStale(this.rec)) return;
    // A full read under way asks GET /world itself and writes the answer: the ask is kept for later.
    if (this.status === 'syncing') return;
    this.publicPageAsked = true;
    this.readHeldNow()
      .then((held) => (held ? Promise.reject(HELD) : this.client(false).getWorld()))
      .then(
      async (meta) => {
        if (this.retired) return;
        const on = publicPageOnFrom(meta as unknown as Record<string, unknown>);
        const was = this.rec.publicPageOn;
        const rec = await db.updateWorldRecord(this.id, { publicPageOn: on, publicPageAt: Date.now() });
        if (rec && !this.retired) {
          this.rec = rec;
          if (was !== on) this.emit();
        }
      },
      // Held by keel's wait: asked again on the next call once it ends.
      (e) => void (e === HELD && (this.publicPageAsked = false)),
    );
  }

  private fileSlots = new Map<string, { rows: OwFileRow[] | null; readAt: number; asking: boolean }>();

  /**
   * The files keel holds on an element (the SDK's listFiles on the world's own key),
   * for its page. Files are never in the phone's copy or /changes: asked when the page shows with
   * signal, kept for the session, asked again once a minute old; a redraw only when the list moved.
   * A refusal (an element keel does not hold yet) or no signal stays quiet: no list.
   */
  files(type: string, id: string, now: number = Date.now()): OwFileRow[] | null {
    // A stub's files are keel's 404: not asked.
    if (this.isLocal || !this.rec.apiKey || this.isStub(id)) return null;
    let slot = this.fileSlots.get(id);
    if (!slot) {
      slot = { rows: null, readAt: 0, asking: false };
      this.fileSlots.set(id, slot);
    }
    const s = slot;
    if (!s.asking && navigator.onLine && !this.readsHeld() && (s.readAt === 0 || now - s.readAt > 60_000)) {
      s.asking = true;
      let held = false;
      this.readHeldNow()
        .then((h) => {
          held = h;
          return h ? Promise.reject(HELD) : this.client(false).listFiles(type, id);
        })
        .then(
          (rows) => {
            if (this.retired) return;
            const moved = JSON.stringify(rows) !== JSON.stringify(s.rows);
            s.rows = rows;
            if (moved) this.emit();
          },
          () => {},
        )
        .finally(() => {
          // A read keel's wait held was never asked: asked again on the next call once it ends.
          if (!held) s.readAt = Date.now();
          s.asking = false;
        });
    }
    return s.rows;
  }

  private doorSlots = new Map<string, { read: DoorRead | null; readAt: number; asking: boolean; askedFor: unknown }>();

  /**
   * keel's door record on an element (the trail, src/doortrail.ts), read from the element itself:
   * keel serves `doors` on a read and never in /changes, so the copy a pull brings has none. Asked
   * as files are, when the page shows with signal, kept for the session, asked again once a minute
   * old or once the copy has moved past the read (`copyUpdated`, asked once per copy); a redraw only
   * when the answer moved. Not asked while the element's create still waits (keel's 404). A
   * refusal or no signal: none. keel serves `doors` to every member, guests included.
   */
  doors(type: string, id: string, copyUpdated?: unknown, now: number = Date.now()): DoorRead | null {
    if (this.isLocal || !this.rec.apiKey || this.isStub(id)) return null;
    if (this.outbox.some((r) => r.id === id && r.op === 'create')) return null;
    let slot = this.doorSlots.get(id);
    if (!slot) {
      slot = { read: null, readAt: 0, asking: false, askedFor: undefined };
      this.doorSlots.set(id, slot);
    }
    const s = slot;
    const stale = s.readAt === 0 || now - s.readAt > 60_000;
    const passed = s.read !== null && !readCovers(s.read, copyUpdated) && s.askedFor !== copyUpdated;
    if (!s.asking && navigator.onLine && !this.readsHeld() && (stale || passed)) {
      s.asking = true;
      s.askedFor = copyUpdated;
      let held = false;
      this.readHeldNow()
        .then((h) => {
          held = h;
          return h ? Promise.reject(HELD) : this.client(false).get(type, id);
        })
        .then(
          (el) => {
            if (this.retired) return;
            const body = el as Record<string, unknown>;
            const d = body.doors;
            const read: DoorRead = {
              doors: d && typeof d === 'object' && !Array.isArray(d) ? (d as Record<string, unknown>) : null,
              updated_at: typeof body.updated_at === 'string' ? body.updated_at : null,
              changed_client: typeof body.changed_client === 'string' ? body.changed_client : null,
              changed_via: typeof body.changed_via === 'string' ? body.changed_via : null,
            };
            const moved = JSON.stringify(read) !== JSON.stringify(s.read);
            s.read = read;
            if (moved) this.emit();
          },
          () => {},
        )
        .finally(() => {
          // A read keel's wait held was never asked: asked again on the next call once it ends.
          if (held) s.askedFor = undefined;
          else s.readAt = Date.now();
          s.asking = false;
        });
    }
    return s.read;
  }

  /** A link to one file, asked for at the tap and used at once: the link is the credential, never kept. */
  async fileLink(type: string, id: string, fileId: string): Promise<string> {
    if (this.readsCarryPin) {
      const wait = await this.currentWait();
      if (wait) throw new WaitSaid(tryAfterText(wait));
    }
    const d = await this.client(false).fileDownloadLink(type, id, fileId);
    if (typeof d.url !== 'string' || !/^https:\/\//.test(d.url)) throw new Error('no file address');
    return d.url;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /**
   * Who this key is in the world (keel's GET /me with the world's own key, Skeld, 2026-10-12), asked
   * on each launch: a player's own Character (the owner may give one later), and the member role
   * for a world opened with a key.
   */
  async learnWhoIAm(): Promise<void> {
    if (this.isLocal || this.rec.kind === 'demo' || !this.rec.apiKey) return;
    if (await this.readHeldNow()) {
      // Asked again when the wait ends (currentWait sees it end: the poll's read of a ten-digit key).
      this.whoAfterWait = true;
      return;
    }
    try {
      const me = await this.client(false).me();
      // The SDK types the role as open (a new one may come); Lantern knows these three.
      const role = me.role === 'guest' ? 'guest' : me.role === 'co_builder' ? 'co_builder' : me.role === 'contributor' ? 'contributor' : undefined;
      const rec = await db.updateWorldRecord(this.id, {
        characterId: role === 'guest' && typeof me.character === 'string' ? me.character : null,
        // A world from the account list keeps the list's role; one opened with a key takes keel's.
        ...(this.rec.role ? {} : { memberRole: role }),
      });
      if (rec) {
        this.rec = rec;
        this.emit();
      }
    } catch {
      /* no signal, or an older keel: asked again on the next open */
    }
  }

  /** A player (a guest of the world), on any key. */
  get isPlayer(): boolean {
    return this.rec.memberRole === 'guest' && this.rec.kind === 'online';
  }

  /** A player's key that can send a shared note (a member write key; a read key cannot). */
  get playerCanSend(): boolean {
    const key = this.rec.apiKey;
    return this.isPlayer && !!key && kindCanWrite(this.rec.keyKind ?? detectKeyKind(key));
  }

  /**
   * A player's write key for the same membership, taken for their first shared note (Titus,
   * 2026-10-14). The same membership sees the same world, so the copy and the feed's cursor stay.
   * The key is the signed-in account's membership, so the PIN asked is that account's (a world
   * opened with a key had no account role until now).
   */
  async takePlayerKey(apiKey: string, keyMint: WorldRecord['keyMint'], fromKey: string | undefined): Promise<boolean> {
    // Only over the key the mint started from: a world removed meanwhile, or a key another tab put
    // in, is not overwritten, and the caller takes back what it made. The old key's mint goes with
    // it: an id counts only beside the key it came with.
    const rec = await db.updateWorldRecord(
      this.id,
      { apiKey, keyKind: detectKeyKind(apiKey), keyMint, role: this.rec.role ?? 'collaborator' },
      (cur) => cur.apiKey === fromKey,
    );
    if (!rec) return false;
    this.rec = rec;
    this.emit();
    return true;
  }

  /**
   * A player's note shared with the party: a Narrative from the player's key, through
   * the outbox like any change, so a note shared without signal goes when there is some. keel
   * fills in `narrator` (the player's own Character) and refuses any Collective theirs is not in.
   */
  async shareNote(values: Record<string, unknown>, id: string): Promise<string> {
    if (!this.playerCanSend) throw new Error('This key cannot share notes.');
    return this.queueCreate('narrative', values, undefined, undefined, id);
  }

  /** A refused row for an element, still in the outbox (said where the element is shown). */
  refusedRow(id: string): OutboxRow | undefined {
    return this.outbox.find((r) => r.id === id && r.state === 'refused');
  }

  /** Which Collective is the party, kept for this world on this phone. */
  async rememberParty(partyId: string): Promise<void> {
    const rec = await db.updateWorldRecord(this.id, { partyId });
    if (rec) this.rec = rec;
  }

  /** Re-render whoever is watching (an app-wide change, such as a newer build). */
  touch(): void {
    this.emit();
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  // ---------- reading the overlay ----------

  private rebuild(): void {
    this.view = new Map(this.truth);
    const gone = new Set(this.deletedHere);
    for (const row of [...this.outbox].sort((a, b) => seqOf(a) - seqOf(b))) {
      // A row the web host refused stays on the screen: the person's own text, to change and send again.
      if (row.state === 'refused' && !row.keepsText) continue;
      if (row.op === 'delete') {
        gone.add(row.id);
        continue;
      }
      const cur = this.view.get(row.id) ?? ({ id: row.id, type: row.type, name: '' } as OwElement);
      const next = { ...cur, ...row.values, type: row.type, id: row.id };
      // A photo waiting to be uploaded shows as itself, from the phone.
      if (row.photo) next.image_url = photoUrl(row.photo);
      this.view.set(row.id, next);
    }
    // A delete waiting to send (or sent, until keel's scrubbed copies arrive) leaves the screen
    // whole: the element goes, and so do the links to it, as keel removes them.
    for (const id of gone) this.view.delete(id);
    if (gone.size) {
      for (const [id, el] of this.view) {
        const scrubbed = withoutLinksTo(el, gone);
        if (scrubbed) this.view.set(id, scrubbed);
      }
    }
    this.backlinkCache = null;
    this.calendarCache = undefined;
    this.lookupCache = null;
    this.handOnCache = null;
    this.aidsCache = null;
    this.strandCache = null;
  }

  /** Kael's lookup index (SDK buildWorldIndex) over what the lists show (the room and the reading aids left out unless shown), built on first ask. */
  lookupIndex(): OwWorldIndex<OwElement> {
    this.lookupCache ??= buildWorldIndex(this.lore());
    return this.lookupCache;
  }

  /**
   * The index what is handed to keel's AI is written from: without hidden or proposed elements, so a
   * kept element's links to one say only that a linked element is not present, never its name
   * (folder spec §4.8; Atlas 1.86.0's published page leaves the same names out).
   */
  handOnIndex(): OwWorldIndex<OwElement> {
    this.handOnCache ??= buildWorldIndex(handOnElements(this.lore(), (id) => this.view.get(id)));
    return this.handOnCache;
  }

  get(id: string): OwElement | undefined {
    return this.view.get(id);
  }

  /** keel's "known of" stub (src/knownof.ts): shown, never changed, deleted or sent from here. */
  isStub(id: string): boolean {
    return isKnownOf(this.truth.get(id)) || isKnownOf(this.view.get(id));
  }

  elements(): OwElement[] {
    return [...this.view.values()];
  }

  /**
   * The world as its lists read it: without the parlor's room (src/room.ts) and without the reading aids
   * (src/aids.ts), each unless this phone chose to show it. `elements()` stays whole for links, maps, the
   * party, the home's door and a page opened by its id.
   */
  lore(): OwElement[] {
    const all = this.elements();
    if (roomShown(this.id) && aidsShown(this.id)) return all;
    return all.filter(this.inLore());
  }

  /**
   * The lists' rule as a test: the room by its switch, the aids by theirs. `withAids` is an aid's own page and
   * picker, which read the aids whatever their switch (the Guide names the Domains) and the room still by its own.
   */
  inLore(withAids = false): (e: OwElement) => boolean {
    const room = roomShown(this.id);
    const aids = withAids || aidsShown(this.id);
    return (e) => (room || !isRoomElement(e)) && (aids || !isReadingAid(e));
  }

  /** The world's reading aids: the SDK's packet (the home's door) and how many it holds, by kind. */
  aids(): AidsRead {
    this.aidsCache ??= readAids(this.elements());
    return this.aidsCache;
  }

  /**
   * The world's strand (schema-dist profiles/strand.md): the SDK's `strandOf` over the phone's copy at the owner
   * rung (as the aids), the mark the World's `x_strand` keel served or the world file carried. Null when the world
   * has no mark or its story is not in the copy. Kept until the elements or the mark change.
   */
  strand(): OwStrand | null {
    const mark = this.rec.extensions?.x_strand;
    if (mark === undefined || mark === null) return null;
    const key = JSON.stringify(mark);
    if (this.strandCache?.mark !== key) {
      // Only the bodies the answer can name (Atlas's `strandBodies`): the story, the marked happening and place,
      // the story's hero and the hero's place. At the owner rung the reading over them is the reading over the copy.
      const bodies = new Map<string, OwElement>();
      const take = (id: unknown): OwElement | undefined => {
        const el = typeof id === 'string' ? this.view.get(id) : undefined;
        if (el) bodies.set(el.id, el);
        return el;
      };
      const m = mark && typeof mark === 'object' ? (mark as Record<string, unknown>) : {};
      const story = take(m.narrative);
      take(m.event);
      take(m.location);
      const hero = story ? take((story as Record<string, unknown>).protagonist) : undefined;
      if (hero) take((hero as Record<string, unknown>).location);
      this.strandCache = { mark: key, read: strandOf({ elements: [...bodies.values()], x_strand: mark }, { rung: 'owner' }) };
    }
    return this.strandCache.read.narrative ? this.strandCache.read : null;
  }

  /** Shows or hides the reading aids in the lists; the lookup is rebuilt. */
  showAids(on: boolean): boolean {
    const kept = setAidsShown(this.id, on);
    this.lookupCache = null;
    this.handOnCache = null;
    this.emit();
    return kept;
  }

  /** How many of the room's elements the world holds, shown or not. */
  roomCount(): number {
    let n = 0;
    for (const e of this.view.values()) if (isRoomElement(e)) n++;
    return n;
  }

  /** Shows or hides the room in the lists; the lookup is rebuilt (the backlinks hold the whole world and filter as read). */
  showRoom(on: boolean): boolean {
    const kept = setRoomShown(this.id, on);
    this.lookupCache = null;
    this.handOnCache = null;
    this.emit();
    return kept;
  }

  /** A type's elements as its list reads them; `withAids` brings the aids in (an aid's own link picker). */
  ofType(type: string, withAids = false): OwElement[] {
    return (withAids ? this.elements().filter(this.inLore(true)) : this.lore())
      .filter((e) => e.type === type)
      .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'en', { sensitivity: 'base' }));
  }

  /** What the world holds, by type: a proposed element is not yet the world's own (src/review.ts). */
  counts(): Map<string, number> {
    const m = new Map<string, number>();
    for (const e of this.lore()) if (!isProposed(e)) m.set(e.type, (m.get(e.type) ?? 0) + 1);
    return m;
  }

  /** The proposed elements in view, by type: their tiles stay reachable, and the home says how many. */
  proposedCounts(): Map<string, number> {
    const m = new Map<string, number>();
    for (const e of this.lore()) if (isProposed(e)) m.set(e.type, (m.get(e.type) ?? 0) + 1);
    return m;
  }

  /** The fields of an element that are waiting to send, and the state of the row holding them. */
  pending(id: string): Map<string, OutboxRow> {
    const m = new Map<string, OutboxRow>();
    for (const row of this.outbox) {
      // A row the web host refused is on the screen, so its fields say "not sent" (and the page why).
      if (row.id !== id || (row.state === 'refused' && !row.keepsText)) continue;
      for (const f of Object.keys(row.values)) m.set(f, row);
      if (row.photo) m.set('image_url', row);
      if (row.op === 'create') m.set('*', row);
    }
    return m;
  }

  /** The world's calendar (src/time.ts `calendarOf`), worked out once per change. */
  calendar(): CalendarConfig | null {
    // The World's x_calendar rides the record, which a GET /world can replace at any poll.
    const named = this.rec.extensions?.x_calendar;
    if (this.calendarCache === undefined || this.calendarNamed !== named) {
      this.calendarCache = calendarOf(this.rec.extensions, this.view.values(), chosenCalendar(this.id));
      this.calendarNamed = named;
    }
    return this.calendarCache;
  }

  /** Which calendar this world's dates are in on this phone (`null`: the numbers). */
  pickCalendar(id: string | null): void {
    chooseCalendar(this.id, id);
    this.calendarCache = undefined;
    this.emit();
  }

  /**
   * Elements whose link fields point at this one, as the lists read the world (the room and the aids out
   * unless shown); `withAids` brings the aids in (an aid's own page: the Guide is what links to a Domain).
   */
  backlinks(id: string, withAids = false): string[] {
    if (!this.backlinkCache) {
      const m = new Map<string, string[]>();
      for (const el of this.elements()) {
        for (const [k, v] of Object.entries(el)) {
          // keel's seal is opaque text, never a link, whatever it reads as.
          if (k === 'id' || k === 'created_by' || k === LEFT_OUT_SEAL) continue;
          const ids = Array.isArray(v) ? v : typeof v === 'string' && v.length === 36 && v[8] === '-' ? [v] : [];
          for (const t of ids) {
            if (typeof t !== 'string' || t === el.id) continue;
            const list = m.get(t);
            if (list) {
              if (!list.includes(el.id)) list.push(el.id);
            } else m.set(t, [el.id]);
          }
        }
      }
      this.backlinkCache = m;
    }
    const all = this.backlinkCache.get(id) ?? [];
    const keep = this.inLore(withAids);
    return all.filter((x) => {
      const e = this.view.get(x);
      return !!e && keep(e);
    });
  }

  waitingCount(): number {
    return this.outbox.filter((r) => r.state === 'waiting' || r.state === 'sending').length;
  }

  needsYouCount(): number {
    return this.outbox.filter((r) => r.state === 'needs-you' || r.state === 'gone' || r.state === 'refused').length;
  }

  /** A PIN is held for this world now (one entered on another of your worlds counts). */
  pinKnown(): boolean {
    return !!pinFor(this.rec);
  }

  /**
   * Who may move the world's now from this phone: keel lets the owner change a world's own settings,
   * and a co-builder change its now alone (live in keel 36b3010, Skeld, 2026-10-14); a
   * contributor or a guest gets 403 owner_only. A key with no account role may be the owner's own:
   * it is let try, and keel's answer is said.
   */
  get canMoveNow(): boolean {
    if (this.isLocal) return this.canWrite;
    if (!this.canWrite) return false;
    // The member role, from the account list or learned from /me for a key.
    if (this.rec.memberRole) return this.rec.memberRole === 'co_builder';
    return this.rec.role !== 'collaborator';
  }

  /**
   * Move the world's now (Before now; Titus, 2026-10-13). A world setting, not an element: it
   * goes at once with the PIN, never through the outbox, so it needs signal; a world on this
   * phone only keeps it here. The caller asks for the PIN first when none is held.
   */
  async setNow(n: number): Promise<void> {
    if (!Number.isInteger(n)) throw new Error('A whole number, please.');
    if (this.isLocal) await this.mayWrite();
    if (!this.isLocal) {
      if (!navigator.onLine) throw new Error('Moving now needs signal. Try again when you have it.');
      const wait = await this.currentWait();
      if (wait) throw new Error(tryAfterText(wait));
      try {
        const meta = await this.client(true).patchWorld({ time_range_current: n });
        const k = clockFrom(meta as unknown as Record<string, unknown>);
        n = k.now ?? n;
        if (k.unit) this.rec = { ...this.rec, timeUnit: k.unit };
      } catch (e) {
        if (e instanceof OwApiError && e.isOwnerOnly) throw new Error("Only the world's owner or a co-builder can move its now.");
        if (e instanceof OwApiError && holdsSends(e)) throw new Error(tryAfterText(await this.startWait(e)));
        if (e instanceof OwApiError && e.status === 401) {
          // A wrong PIN: cleared, never retried (keel throttles wrong PINs).
          setPin(this.rec, undefined);
          throw new Error('That PIN was not right. Enter it again and try once more.');
        }
        throw e;
      }
    }
    const rec = await db.updateWorldRecord(this.id, { timeNow: n, timeUnit: this.rec.timeUnit });
    if (rec) this.rec = rec;
    this.emit();
  }

  // ---------- the client ----------

  /** A ten-digit key (not the demo's) sends the PIN on its reads too (the SDK's OwKeyKind 'legacy'). */
  get readsCarryPin(): boolean {
    const key = this.rec.apiKey;
    return !!key && !isDemoKey(key) && (this.rec.keyKind ?? detectKeyKind(key)) === 'legacy';
  }

  /** A ten-digit key's reads carry the PIN: they hold while keel's wait runs (asked again after it). The
   * wait this window knows, at once; `readHeldNow` reads the stored one too, before the read goes. */
  private readsHeld(): boolean {
    return this.readsCarryPin && !!this.waitRuns();
  }

  /** The stored wait, read just before a ten-digit key's read goes: a wait another window or another of
   * the account's worlds started holds it too. */
  private async readHeldNow(): Promise<boolean> {
    return this.readsCarryPin && !!(await this.currentWait());
  }

  private client(withPin: boolean): OwV2Client {
    if (!this.rec.apiKey) throw new Error('This world has no key.');
    // A ten-digit key (not the demo's) needs the PIN to read a private world too (the SDK's
    // OwKeyKind 'legacy'): without it every read came back 401 and the home said "This key no
    // longer opens the world" (a live write walk). Prefixed keys read without one.
    const pin = withPin || this.readsCarryPin ? pinFor(this.rec) : undefined;
    return new OwV2Client({ apiKey: this.rec.apiKey, apiPin: pin, baseUrl: API_BASE, client: LANTERN_CLIENT_NAME });
  }

  // ---------- pulling ----------

  /**
   * quiet: the poll while the app is open (a reveal reaching a player at the table). It says
   * nothing while it looks, skips the world's name and picture, and redraws only on a change.
   */
  pull(quiet = false): Promise<void> {
    if (this.isLocal || !this.rec.apiKey) return Promise.resolve();
    // A quiet poll before the first full read has nothing to be quiet about: the full read goes.
    this.pulling ??= this.doPull(false, quiet && !!this.rec.cursor).finally(() => {
      this.pulling = null;
    });
    return this.pulling;
  }

  private async doPull(resynced = false, quiet = false): Promise<void> {
    // A ten-digit key's reads carry the PIN: they wait out keel's wait as the sends do.
    if (this.readsCarryPin && (await this.currentWait())) return;
    const before = { status: this.status, text: this.statusText };
    if (!quiet) {
      this.status = 'syncing';
      this.statusText = this.rec.cursor ? 'Checking for changes' : 'Fetching the world';
      this.emit();
    }
    let changed = !quiet;
    // Reads need no PIN (keel checks one if sent, and a wrong one would fail the read).
    const c = this.client(false);
    try {
      if (!quiet) {
        const meta = await c.getWorld();
        const rec = await db.updateWorldRecord(this.id, {
          name: meta.name,
          description: typeof meta.description === 'string' ? meta.description : undefined,
          image_url: typeof meta.image_url === 'string' ? meta.image_url : undefined,
          ...(() => {
            const k = clockFrom(meta as unknown as Record<string, unknown>);
            return { timeNow: k.now, timeUnit: k.unit };
          })(),
          // The world's own words: keel's are the truth for a world it holds.
          names: (meta as unknown as Record<string, unknown>).x_names,
          // Every World extension key keel served this reader (the strand's by its rule 1), for a copy.
          extensions: worldExtensionsOf(meta),
          // The site's public page, for the OnlyWorlds mark's public face (src/waymark-for.ts).
          publicPageOn: publicPageOnFrom(meta as unknown as Record<string, unknown>),
          publicPageAt: Date.now(),
        });
        if (rec) this.rec = rec;
      }

      // The quiet poll asks first whether anything moved: keel's head read is an index lookup,
      // no bodies (Skeld, 2026-10-12). Compared with the head this phone last APPLIED, so a missed
      // poll never drops a change; a head behind it (a rewind) walks, and the walk's end reads again.
      if (quiet && !resynced && this.rec.appliedHead !== undefined) {
        const tip = await c.changesHead();
        // A guest's view can change with no change in the world (a Character given or taken, a
        // role, the membership gone): keel moves the view's epoch, not the head, and says it beside
        // the head (Skeld, 2026-10-12). A different one, or one not yet known, walks; a stale view's
        // walk meets resync_required.
        const sameView = this.rec.appliedEpoch !== undefined && tip.epoch === this.rec.appliedEpoch;
        if (String(tip.head) === String(this.rec.appliedHead) && sameView) {
          this.status = 'idle';
          this.statusText = '';
          if (this.status !== before.status || this.statusText !== before.text) {
            this.rebuild();
            this.emit();
          }
          return;
        }
      }

      const gen = c.changesAll(resynced ? undefined : this.rec.cursor);
      let puts: OwElement[] = [];
      let dels: string[] = [];
      let seen = 0;
      // After resync_required the walk goes into a fresh copy, swapped in only when it completes:
      // a walk that fails halfway leaves the old copy standing, not half a world.
      const fresh = resynced ? new Map<string, OwElement>() : null;
      if (fresh) this.settledDuringWalk = new Set();
      const flushBatch = async () => {
        if (fresh) {
          for (const el of puts) fresh.set(el.id, el);
          for (const id of dels) fresh.delete(id);
        } else {
          // A page fetched before a send settled must not put back the older copy.
          puts = puts.filter((el) => this.isNewer(el));
          if (this.retired) throw RETIRED;
          await db.applyElements(this.id, puts, dels);
          if (quiet) for (const el of puts) if (!this.truth.has(el.id)) this.arrived.push(el);
          for (const el of puts) this.truth.set(el.id, el);
          for (const id of dels) this.truth.delete(id);
        }
        puts = [];
        dels = [];
      };
      for (;;) {
        const r = await gen.next();
        if (r.done) {
          // A rewound world (restored from a backup): the walk from a cursor past the head brought
          // nothing and ends at a head behind the one applied, so read it again from zero (keel's word).
          if (!fresh && headBehind(r.value.head, this.rec.appliedHead)) return this.doPull(true);
          await flushBatch();
          if (fresh) {
            // A send that settled while this walk ran is newer than the page that carried its element
            // Only those: after a rewind every older copy has the higher change_seq.
            for (const id of this.settledDuringWalk ?? []) {
              const held = this.truth.get(id);
              const page = fresh.get(id);
              if (held && (!page || (held.change_seq ?? 0) >= (page.change_seq ?? 0))) fresh.set(id, held);
            }
            this.settledDuringWalk = null;
            if (this.retired) throw RETIRED;
            await db.clearElements(this.id);
            await db.applyElements(this.id, [...fresh.values()]);
            this.truth = fresh;
          }
          if (this.retired) throw RETIRED;
          const rec2 = await db.updateWorldRecord(this.id, {
            cursor: r.value.cursor,
            appliedHead: r.value.head,
            appliedEpoch: r.value.epoch,
            lastSync: new Date().toISOString(),
            count: this.truth.size,
          });
          if (rec2) this.rec = rec2;
          break;
        }
        const ch = r.value;
        // A stub (keel's known of) is kept as a stub, trimmed here where the wire becomes the copy.
        // Its stamp does not move with its shape, so a cursor walk never brings the change: keel
        // says it with a view reset, whose walk from zero replaces the copy (below).
        if (ch.op === 'upsert') {
          const el = fromWire({ ...ch.element, type: ch.type, id: ch.id });
          // The feed serves no `doors`: the echo of a write this copy already holds keel's answer for
          // keeps that answer's door record (the same write, so the same record; the S523 gate's S1).
          const held = this.truth.get(ch.id);
          if (!('doors' in el) && held && 'doors' in held && held.change_seq === el.change_seq) (el as Record<string, unknown>).doors = held.doors;
          puts.push(el);
        } else dels.push(ch.id);
        seen++;
        changed = true;
        if (puts.length + dels.length >= 500) {
          await flushBatch();
          this.statusText = `Fetching the world · ${seen.toLocaleString('en')}`;
          this.emit();
        }
      }
      this.status = 'idle';
      this.keyRefused = false;
      this.keyRefusal = null;
      this.statusText = '';
    } catch (e) {
      this.settledDuringWalk = null;
      // Let go mid-walk (the world was opened under another key): it ends here, writing nothing.
      if (e === RETIRED) return;
      if (e instanceof OwApiError && e.isResyncRequired && !resynced) {
        // What this key may see changed: walk from zero and replace the copy (not merge into it).
        return this.doPull(true);
      }
      if (this.readsCarryPin && holdsSends(e)) await this.startWait(e as OwApiError);
      this.setError(e);
    }
    // A quiet poll that found nothing new and changed no status draws nothing.
    if (!changed && this.status === before.status && this.statusText === before.text) return;
    this.rebuild();
    this.emit();
  }

  /** Elements new to this phone that a quiet poll brought in; the app takes them to say so. */
  arrived: OwElement[] = [];

  /** The last read or send was refused for the key itself (401/403): the poll and the outbox stop asking until a full pull. */
  keyRefused = false;
  /** Why, when keel said (`keyRefusalOf`); null for a refusal it did not name. */
  keyRefusal: KeyRefusal | null = null;

  private setError(e: unknown): void {
    // The web host's refusal is not the key's: nothing stops asking for it.
    this.keyRefused = e instanceof OwApiError && (e.status === 401 || e.status === 403) && !isHostRefusal(e);
    this.keyRefusal = this.keyRefused ? keyRefusalOf(e) : null;
    if (isHostRefusal(e)) {
      this.status = 'error';
      this.statusText = hostRefusalText(e, 'a read of this world', 'What this phone has is shown.');
    } else if (e instanceof OwNetworkError || (e instanceof TypeError && /fetch|network/i.test(e.message))) {
      this.status = 'offline';
      this.statusText = 'No connection: showing what this phone has';
    } else if (e instanceof OwApiError) {
      this.status = 'error';
      this.statusText = e.status === 401 || e.status === 403 ? keyRefusalText(this.keyRefusal) : e.message;
    } else {
      this.status = 'error';
      this.statusText = e instanceof Error ? e.message : String(e);
    }
  }

  // ---------- writing ----------

  /** The server's copy of an element as this phone last read it (no outbox laid on top). */
  serverCopy(id: string): OwElement | undefined {
    return this.truth.get(id);
  }

  /**
   * The seal (keel's `left_out_seal`) an edit of `field` is drawn under: the seal of the newest row the
   * view lays over that holds the field (a generic pair's two columns count as one field), since the
   * value shown came from that row's copy; for a field no such row holds, the copy's. Read
   * synchronously, beside the values a sheet or a plan draws, never across an await.
   */
  writeSeal(id: string, field: string): string | null {
    let newest: OutboxRow | undefined;
    for (const r of this.outbox) {
      if (r.id !== id || r.op === 'delete' || (r.state === 'refused' && !r.keepsText)) continue;
      if (rowHolds(r, field) && (!newest || seqOf(r) > seqOf(newest))) newest = r;
    }
    if (newest) return sealText(newest.seal);
    return sealOf(this.truth.get(id)) ?? null;
  }

  /**
   * An edit: saved to the outbox first, shown at once, sent when it can be. `baseAtOpen` is the
   * server's copy when the user started the edit: a change that arrived since then is a conflict
   * for the 412 rule to judge, never a silent base. `seal` is `writeSeal`, read when the sheet
   * opened or the plan was fixed, and fixed on the row it makes.
   */
  /** Returns true when it took the place of a change OnlyWorlds refused (the screens say so). */
  async edit(id: string, values: Record<string, unknown>, baseAtOpen: OwElement | undefined, seal: string | null, photo?: Blob): Promise<boolean> {
    await this.mayWrite();
    // A stub's empties are not its values (a world file can bring one into a world you can write).
    if (this.isStub(id)) throw new Error(KNOWN_OF_REFUSAL);
    if (this.isLocal) {
      const cur = this.truth.get(id) ?? ({ id, type: values.type as string, name: '' } as OwElement);
      const next = { ...cur, ...values, updated_at: new Date().toISOString() } as OwElement;
      if (photo) next.image_url = await blobToDataUrl(photo);
      await db.applyElements(this.id, [next]);
      this.truth.set(id, next);
      this.rebuild();
      this.emit();
      return false;
    }
    // A delete keel refused that still holds the edits it let go (its put-back write failed, is still to
    // come, or is under way): they come back first, so this edit never takes their place. One already
    // being put back is waited for, and put back again here if its write failed; saves made while it is
    // written all wait on it, so they go on in the order they were made. Then an element not on
    // the screen (a delete waiting) takes no edit: refused before anything changes, in memory or the store.
    for (const d of this.outbox.filter((r) => r.id === id && r.op === 'delete' && r.state === 'refused' && !!r.letGo?.length)) {
      await this.backing.get(d)?.catch(() => undefined);
      if (d.letGo?.length && this.outbox.includes(d)) await this.putBack(d);
    }
    if (!this.view.get(id)) throw new Error('That element is not on this phone.');
    // The element's row the web host refused, wherever it sits: this edit merges into it and sends it
    // again, with any edits queued behind it folded in first (all in memory before any await, so an
    // edit saved meanwhile meets one consistent outbox). The edit joins a row only when the row holds
    // the seal the sheet or the plan read beside its values, since a row sends one seal with all of them.
    const sealNow = sealText(seal);
    const same = (r: OutboxRow) => sealText(r.seal) === sealNow;
    const hostAny = this.outbox.find((r) => r.id === id && r.state === 'refused' && r.keepsText);
    const hostRow = hostAny && same(hostAny) ? hostAny : undefined;
    const taken = hostRow ? this.foldBehind(hostRow) : [];
    // This edit's own picture is the newest: an older picture refused on its own goes with it, or its
    // Try again would land it after this one.
    if (hostRow && (photo || 'image_url' in values)) {
      const pics = this.outbox.filter((r) => r.id === id && isLonePicture(r));
      taken.push(...pics);
      this.outbox = this.outbox.filter((r) => !pics.includes(r));
    }
    // A change keel refused for this element (keeper_only, not_author, a rule this build does not know):
    // this edit is the person's new act and takes its place, sent once, refused again if keel says so.
    // Left in place it would hold every later change to the element behind it, for good. (A create keel
    // refused is not on the screen, and a picture refused on its own keeps its own Try again.)
    const replaced = hostRow
      ? []
      : this.outbox.filter((r) => r.id === id && r.state === 'refused' && !r.keepsText && r.op !== 'create' && !isLonePicture(r) && !(r.op === 'delete' && r.letGo?.length));
    if (replaced.length) {
      this.outbox = this.outbox.filter((r) => !replaced.includes(r));
      taken.push(...replaced);
    }
    const puts: OutboxRow[] = [];
    let rest: Record<string, unknown> = values;
    let restPhoto = photo;
    if (hostAny) {
      // On every edit of the element, whatever its seal: a field that a row after the host-refused row
      // will hold (a later row holds it, or this edit sends it past the host row) is struck from the
      // host row, since that later row overwrites it anyway, so a fixed refusal always goes. The host
      // row then takes only the edit's fields no later row holds, and only when its seal is the edit's;
      // a field it does not hold itself only when the copy its base was drawn from is no newer than the
      // edit's (or a change made elsewhere in between would go out unseen on its base): any other field
      // is a row of its own behind it. A host row the strike leaves empty goes; one the strike or the
      // edit changed is sent again.
      const host = hostAny;
      const later = this.outbox.filter((r) => r.id === id && r !== host && seqOf(r) > seqOf(host));
      const heldLater = new Set(later.flatMap((r) => [...Object.keys(r.values), ...(r.photo ? ['image_url'] : [])]));
      const mine: Record<string, unknown> = {};
      rest = {};
      const takes = (f: string) => !heldLater.has(f) && (rowHolds(host, f) || !baseAtOpen || drawnOrLate(host) <= Number(baseAtOpen.change_seq ?? 0));
      for (const [f, v] of Object.entries(values)) (hostRow && takes(f) ? mine : rest)[f] = v;
      const minePhoto = photo && hostRow && takes('image_url') ? photo : undefined;
      restPhoto = photo && !minePhoto ? photo : undefined;
      const past = new Set([...heldLater, ...Object.keys(rest), ...(restPhoto ? ['image_url'] : [])]);
      let changed = false;
      for (const f of Object.keys(host.values)) {
        if (past.has(f)) {
          delete host.values[f];
          changed = true;
        }
      }
      if (host.photo && past.has('image_url')) {
        delete host.photo;
        changed = true;
      }
      if (Object.keys(mine).length || minePhoto) {
        mergeInto(host, mine, minePhoto);
        changed = true;
      }
      if (changed) {
        host.state = 'waiting';
        host.error = undefined;
        host.keepsText = undefined;
      }
      if (host.op === 'patch' && !Object.keys(host.values).length && !host.photo) {
        this.outbox = this.outbox.filter((r) => r !== host);
        taken.push(host);
      } else if (changed) puts.push(host);
    }
    let made: OutboxRow | undefined;
    if (Object.keys(rest).length || restPhoto) {
      // Otherwise only the element's last row takes an edit, and only while it waits and holds the
      // same seal: an older row put back to waiting (a 412 retry) must never carry a newer value ahead
      // of rows behind it. And a field the row does not hold joins it only when the copy the row's base
      // was drawn from is no newer than the copy the edit was drawn against (a base taken late counts as
      // newest), or a change made elsewhere in between would be written over unseen. That is the drawn
      // copy's stamp, never the If-Match stamp a field drawn from a row ahead lowered.
      const last = this.lastRowFor(id);
      const editFields = [...Object.keys(rest), ...(restPhoto ? ['image_url'] : [])];
      const baseFits = (r: OutboxRow) =>
        !baseAtOpen || editFields.every((f) => rowHolds(r, f)) || (!r.lateBase && !!r.base && drawnSeqOf(r) <= (baseAtOpen.change_seq ?? 0));
      if (last && last !== hostAny && last.state === 'waiting' && !this.writing.has(last) && same(last) && baseFits(last)) {
        mergeInto(last, rest, restPhoto);
        puts.push(last);
      } else {
        const el = this.view.get(id);
        if (!el) throw new Error('That element is not on this phone.');
        made = this.newRow(id, el.type, rest, restPhoto, baseAtOpen, sealNow, this.outbox.filter((r) => r.id === id));
        puts.push(made);
      }
    }
    // The new row is in the outbox before the store write (all in memory before any await): a row
    // ahead that lands meanwhile lays its fields over its base. Until the store gives it its key it is
    // never sent, joined or folded, and a change laid over it meanwhile is written again after.
    if (made) {
      this.outbox.push(made);
      this.writing.add(made);
    }
    // The rows written and the rows folded, replaced or emptied, in one transaction.
    try {
      const seqs = await db.putOutboxRowsFolding(this.id, puts, taken.map((r) => r.seq!));
      if (made) made.seq = seqs[puts.indexOf(made)];
    } catch (e) {
      // The new row goes, and the screen with it: a redraw during the write laid it over the view.
      if (made) {
        this.outbox = this.outbox.filter((r) => r !== made);
        this.rewrite.delete(made);
        this.rebuild();
        this.emit();
      }
      throw e;
    } finally {
      if (made) this.writing.delete(made);
    }
    if (made && this.rewrite.delete(made)) await db.putOutboxRow(this.id, made);
    this.rebuild();
    this.emit();
    void this.flush();
    return replaced.length > 0;
  }

  /**
   * An edit's own row, made to follow `ahead` (the element's rows it will stand behind). A row for this
   * element still in the outbox (being sent, a create not landed, a conflict): this edit follows it. Its
   * base stays the copy its values were drawn against (a sheet's open, a plan's fixing), so a change made
   * elsewhere since is the 412 rule's to judge, never written over; the rows ahead lay their own fields
   * over it as they land (`settle`). A field the view drew from a row ahead was drawn against that row's
   * copy, so its base is that row's base for it (the copy may hold a change made elsewhere that the view
   * never showed). Only with no such copy, a create or delete ahead, or a row ahead holding the field with
   * no base yet, is its base the server's copy at the moment it is sent.
   */
  private newRow(id: string, type: string, rest: Record<string, unknown>, restPhoto: Blob | undefined, baseAtOpen: OwElement | undefined, sealNow: string | null, ahead: OutboxRow[]): OutboxRow {
    const editFields = [...Object.keys(rest), ...(restPhoto ? ['image_url'] : [])];
    const holder = (f: string) => [...ahead].reverse().find((r) => rowHolds(r, f));
    const late = ahead.length > 0 && (!baseAtOpen || ahead.some((r) => r.op !== 'patch') || editFields.some((f) => { const h = holder(f); return !!h && (!h.base || !!h.lateBase); }));
    let base = late ? undefined : baseAtOpen ?? this.truth.get(id);
    const drawnSeq = Number(base?.change_seq ?? 0);
    if (base && ahead.length) {
      const laid: Record<string, unknown> = { ...base };
      for (const f of editFields) {
        const h = holder(f);
        if (!h?.base) continue;
        for (const g of [f, PAIR_PARTNER[f]].filter(Boolean)) laid[g] = (h.base as Record<string, unknown>)[g];
        // The base is no newer than the oldest copy a field of it came from, so keel's 412 lets the
        // rule judge it.
        laid.change_seq = Math.min(Number(laid.change_seq ?? 0), Number(h.base.change_seq ?? 0));
      }
      base = laid as OwElement;
    }
    // This person's own writes that landed after the copy the edit was drawn against are theirs, never
    // a change made elsewhere: their fields (a pair's both columns) are laid over the base as a landing
    // lays them over the rows behind it, the stamp kept. A field the view drew from a row ahead keeps
    // that row's base.
    const drawnAt = Number(baseAtOpen?.change_seq ?? 0);
    const own = base ? (this.ownLanded.get(id) ?? []).filter((e) => e.seq > drawnAt) : [];
    if (base && own.length) {
      const laid: Record<string, unknown> = { ...base };
      const fromAhead = new Set(editFields.filter((f) => holder(f)).flatMap((f) => [f, PAIR_PARTNER[f]].filter(Boolean)));
      for (const e of own) for (const [f, v] of Object.entries(e.values)) if (!fromAhead.has(f)) laid[f] = v;
      base = laid as OwElement;
    }
    return {
      op: ahead.length || base ? 'patch' : 'create',
      type,
      id,
      base,
      // The drawn copy's stamp, kept beside a base stamp a field from a row ahead lowered.
      drawnSeq: base && Number(base.change_seq ?? 0) !== drawnSeq ? drawnSeq : undefined,
      lateBase: late || undefined,
      seal: sealNow,
      values: rest,
      photo: restPhoto,
      state: 'waiting',
      createdAt: new Date().toISOString(),
    };
  }

  /**
   * A sort plan's write. An element a waiting delete took off the screen keeps the write with the edits
   * that delete let go ('held'): put back with them if keel refuses the delete, gone with them when it
   * lands. Any other element on this phone takes it as an edit ('written'); one not on it at all was
   * removed elsewhere ('gone').
   */
  async editOrHold(id: string, values: Record<string, unknown>, baseAtOpen: OwElement | undefined, seal: string | null): Promise<'written' | 'held' | 'gone'> {
    for (;;) {
      const d = this.outbox.find((r) => r.id === id && r.op === 'delete' && r.state !== 'refused');
      if (!d || this.isLocal) break;
      // Not while keel is answering it, or while the store has not yet given it its key: that comes first.
      if (d.state === 'sending') {
        await this.flushChain;
        continue;
      }
      const keying = this.deleting.get(d);
      if (keying) {
        await keying;
        continue;
      }
      await this.holdWith(d, values, baseAtOpen, seal);
      return 'held';
    }
    const refused = this.outbox.some((r) => r.id === id && r.op === 'delete' && r.state === 'refused' && !!r.letGo?.length);
    if (!refused && !this.view.get(id)) return 'gone';
    await this.edit(id, values, baseAtOpen, seal);
    return 'written';
  }

  /**
   * The write held with a waiting delete, behind the edits it let go, made as the edit would have been
   * had it come before the Delete. Written into the delete's row first, then memory. It has no key until
   * a put-back gives it one (`putBackNow`).
   */
  private async holdWith(d: OutboxRow, values: Record<string, unknown>, baseAtOpen: OwElement | undefined, seal: string | null): Promise<void> {
    await this.mayWrite();
    const held = d.letGo ?? [];
    const ahead = [...this.outbox.filter((r) => r.id === d.id && r !== d), ...held];
    const made = this.newRow(d.id, d.type, { ...values }, undefined, baseAtOpen, sealText(seal), ahead);
    // Never sent while the store takes it; a landing meanwhile lays over what it holds in memory, written
    // again after.
    this.writing.add(d);
    try {
      await db.putOutboxRowsStill(this.id, [{ ...d, letGo: [...held, made] }]);
    } finally {
      this.writing.delete(d);
    }
    d.letGo = [...(d.letGo ?? []), made];
    if (this.rewrite.delete(d)) await db.putOutboxRowsStill(this.id, [d]);
    void this.flush();
  }

  /**
   * A new element, with an id made on the phone so it can be linked to before it is sent. `fixed`:
   * an id and key minted earlier (a sort's plan); an element or a waiting row that already has the
   * id is that create done before, so nothing is made twice.
   */
  async create(type: string, values: Record<string, unknown>, photo?: Blob, fixed?: { id: string; idempotencyKey: string }): Promise<string> {
    await this.mayWrite();
    if (fixed && (this.truth.has(fixed.id) || this.outbox.some((r) => r.id === fixed.id))) return fixed.id;
    const id = fixed?.id ?? uuid7();
    if (this.isLocal) {
      const now = new Date().toISOString();
      const el = { ...values, id, type, created_at: now, updated_at: now } as OwElement;
      if (photo) el.image_url = await blobToDataUrl(photo);
      await db.applyElements(this.id, [el]);
      this.truth.set(id, el);
      const rec = await db.updateWorldRecord(this.id, { count: this.truth.size });
      if (rec) this.rec = rec;
      this.rebuild();
      this.emit();
      return id;
    }
    return this.queueCreate(type, values, photo, fixed, id);
  }

  /** A create as an outbox row, sent in order when there is signal. */
  private async queueCreate(type: string, values: Record<string, unknown>, photo?: Blob, fixed?: { id: string; idempotencyKey: string }, id = fixed?.id ?? uuid7()): Promise<string> {
    const row: OutboxRow = {
      op: 'create',
      type,
      id,
      values,
      idempotencyKey: fixed?.idempotencyKey ?? uuid7(),
      // A create sends no seal (keel ignores one); every row this build makes carries the key.
      seal: null,
      photo,
      state: 'waiting',
      tried: false,
      createdAt: new Date().toISOString(),
    };
    row.seq = await db.putOutboxRow(this.id, row);
    this.outbox.push(row);
    this.rebuild();
    this.emit();
    void this.flush();
    return id;
  }

  /**
   * Delete an element (Titus, 2026-10-14: anyone who can change the world, after a warning).
   * keel removes the links to it in the same transaction; a world on this phone removes them here.
   * Online it is a row like any change: hidden at once, sent in order behind anything already in
   * flight for it. A catch that never left the phone is simply dropped, and nothing is sent.
   */
  /** Delete an element: done here or queued to send (true), or nothing to delete (false). */
  async remove(id: string): Promise<boolean> {
    await this.mayWrite();
    // A put-back under way for the element ends first: the edits it moves are then either in the outbox
    // or still held by its delete, never both, and this delete lets them go once.
    for (const d of this.outbox.filter((r) => r.id === id && this.backing.has(r))) await this.backing.get(d)?.catch(() => undefined);
    const el = this.view.get(id);
    if (!el) return false;
    if (this.isStub(id)) throw new Error(KNOWN_OF_REFUSAL);
    if (this.isLocal) {
      const gone = new Set([id]);
      const now = new Date().toISOString();
      const referrers: OwElement[] = [];
      for (const other of this.truth.values()) {
        const scrubbed = other.id === id ? null : withoutLinksTo(other, gone);
        if (scrubbed) referrers.push({ ...scrubbed, updated_at: now });
      }
      await db.applyElements(this.id, referrers, [id]);
      this.truth.delete(id);
      for (const r of referrers) this.truth.set(r.id, r);
      const rec = await db.updateWorldRecord(this.id, { count: this.truth.size });
      if (rec) this.rec = rec;
      this.rebuild();
      this.emit();
      return true;
    }
    // A delete already on its way (being written included: the element has left the screen). One keel
    // refused is let go below, and this delete is the person's new act: sent once, refused again if keel
    // says so.
    if (this.outbox.some((r) => r.id === id && r.op === 'delete' && r.state !== 'refused')) return true;
    const rows = this.outbox.filter((r) => r.id === id);
    const create = rows.find((r) => r.op === 'create');
    // A row edit() is still writing to the store has no key yet: it stays, and the delete follows it
    // (its key is the older), so a create with one is never let go unsent either.
    const writing = rows.some((r) => this.writing.has(r));
    // Rows not in flight are moot once it is deleted: let them go. One sending stays, and the delete follows it.
    // Never on keel: a create never tried. (A create keel refused is not on the screen, so it has no
    // Delete; Waiting to send lets it go.)
    const settledFirst = !!create && create.tried === false && create.state === 'waiting' && !writing;
    // A create that may have reached keel is sent, then deleted. One the web host refused is let go and
    // the delete sent: keel answers 404 if it never made it, and deletes it if an earlier send did.
    const drop = rows.filter((r) => r.state !== 'sending' && !this.writing.has(r) && !(r === create && !settledFirst && !r.keepsText));
    // Never left the phone: gone with nothing sent.
    const nothingSent = settledFirst && drop.length === rows.length;
    const row: OutboxRow = {
      op: 'delete',
      type: el.type,
      id,
      name: typeof el.name === 'string' ? el.name : undefined,
      seal: null,
      values: {},
      state: 'waiting',
      createdAt: new Date().toISOString(),
    };
    // The edits let go travel inside the delete row until keel answers: a delete keel refuses puts them
    // back where they stood (`putBack`), one that lands takes them with it. A delete refused before and
    // let go here hands on what it held.
    if (!nothingSent) row.letGo = drop.flatMap((r) => (r.op === 'delete' ? r.letGo ?? [] : [r]));
    // In memory before the store write: the rows leave the outbox (none is sent or joined meanwhile), and
    // the delete is in it as a row being written (never sent before its key, a landing meanwhile lays
    // over what it holds), the element off the screen at once. Back as they were if the store refuses.
    this.outbox = this.outbox.filter((r) => !drop.includes(r));
    if (!nothingSent) {
      this.outbox.push(row);
      this.writing.add(row);
    }
    this.rebuild();
    this.emit();
    // A sort plan's write for the element waits until the store has given the delete its key (`editOrHold`).
    let keyed!: () => void;
    if (!nothingSent) this.deleting.set(row, new Promise<void>((r) => (keyed = r)));
    try {
      const seqs = await db.putOutboxRowsFolding(this.id, nothingSent ? [] : [row], drop.map((r) => r.seq!));
      if (!nothingSent) row.seq = seqs[0];
    } catch (e) {
      this.outbox = [...this.outbox.filter((r) => r !== row), ...drop];
      this.rewrite.delete(row);
      this.rebuild();
      this.emit();
      throw e;
    } finally {
      this.writing.delete(row);
      if (!nothingSent) {
        this.deleting.delete(row);
        keyed();
      }
    }
    if (!nothingSent && this.rewrite.delete(row)) await db.putOutboxRow(this.id, row);
    this.rebuild();
    this.emit();
    if (!nothingSent) void this.flush();
    return true;
  }

  /**
   * A delete keel refused (the element stays at keel): the edits it let go come back to the outbox, each
   * under its own key so in its place ahead of the delete, with whatever a landing laid over them
   * meanwhile, in one transaction with the delete row that held them.
   */
  async putBack(row: OutboxRow): Promise<void> {
    // One put-back at a time for a delete: a second call waits for the first.
    const under = this.backing.get(row);
    if (under) return under;
    if (!row.letGo?.length) return;
    const p = this.putBackNow(row);
    this.backing.set(row, p);
    try {
      await p;
    } finally {
      this.backing.delete(row);
    }
  }

  /**
   * The put-back's one store write, then memory: until it commits the delete still holds the edits, so
   * an edit saved meanwhile waits for it (`edit()`), and a failed write leaves memory as it was. A held
   * write with no key yet (a sort plan's, `holdWith`) takes a new one, and the delete moves behind it
   * under a new key of its own, so every edit put back stands ahead of the delete.
   */
  private async putBackNow(row: OutboxRow): Promise<void> {
    const back = [...row.letGo!];
    const error = row.error;
    const words = error ? `${error} ${KEPT_AFTER_REFUSED_DELETE}` : error;
    const moves = back.some((r) => r.seq === undefined);
    const stored: OutboxRow = { ...row };
    if (error) stored.error = words;
    delete stored.letGo;
    if (moves) delete stored.seq;
    let seqs: number[];
    try {
      seqs = await db.putOutboxRowsFolding(this.id, [...back, stored], moves ? [row.seq!] : []);
    } catch (e) {
      // The store kept the delete holding them, put back at the next try or reload. A landing that laid
      // its fields over them meanwhile is written into the delete's copy.
      if (this.rewrite.delete(row)) await db.putOutboxRowsStill(this.id, [row]).catch(() => undefined);
      // The element is on the screen again all the same: the delete was refused, keel holds it.
      this.rebuild();
      this.emit();
      throw e;
    }
    back.forEach((r, i) => {
      if (r.seq === undefined) r.seq = seqs[i];
    });
    if (moves) row.seq = seqs[back.length];
    delete row.letGo;
    if (error) row.error = words;
    this.outbox.push(...back.filter((r) => !this.outbox.includes(r)));
    // A landing laid its fields over them while the write was under way: written again.
    if (this.rewrite.delete(row)) await db.putOutboxRowsStill(this.id, back);
    this.rebuild();
    this.emit();
    void this.flush();
  }

  /** A delete keel answered (or had already done): the element leaves this phone's copy. */
  private async settleDelete(row: OutboxRow): Promise<void> {
    await db.settleOutboxRow(this.id, row.seq!, null);
    this.outbox = this.outbox.filter((r) => r !== row);
    this.deletedHere.add(row.id);
    this.truth.delete(row.id);
    await db.applyElements(this.id, [], [row.id]);
  }

  /**
   * Flushes run one at a time, in a chain. A flush asked for while one runs is never swallowed:
   * it queues one more run after it (and every request until that run starts shares it).
   */
  flush(): Promise<void> {
    if (this.isLocal) return Promise.resolve();
    if (this.queuedFlush) return this.queuedFlush;
    const run = this.flushChain.then(() => {
      this.queuedFlush = null;
      return this.doFlush();
    });
    this.queuedFlush = run;
    this.flushChain = run.catch(() => undefined);
    return run;
  }

  private async doFlush(): Promise<void> {
    if (buildBehind || this.retired) return;
    const rows = this.outbox.filter((r) => r.state === 'waiting').sort((a, b) => seqOf(a) - seqOf(b));
    if (!rows.length) return;
    // keel asked for a wait (429): nothing goes before it ends, whoever asked for this flush (the poll,
    // a new save, Send now, Try again). The flush comes back by itself when it ends.
    const wait = await this.currentWait();
    if (wait) {
      this.retryLater(wait.until - Date.now());
      return;
    }
    // A key keel no longer takes: sending again changes nothing until a new key is in place.
    if (this.keyRefused && (this.keyRefusal === 'key_revoked' || this.keyRefusal === 'key_unknown')) {
      this.emit();
      return;
    }
    if (!pinFor(this.rec)) {
      this.needPin = true;
      this.emit();
      return;
    }
    this.needPin = false;
    const c = this.client(true);
    // Per element, in order: a row waits while an earlier row for the same element is unsettled.
    const blocked = new Set<string>();
    for (const row of [...this.outbox].sort((a, b) => seqOf(a) - seqOf(b))) {
      if (buildBehind) break;
      // Gone while an earlier send ran: settled, or folded into another row by an edit (never sent twice).
      if (!this.outbox.includes(row)) continue;
      if (row.state !== 'waiting' || blocked.has(row.id) || this.writing.has(row)) {
        blocked.add(row.id);
        continue;
      }
      const stop = await this.send(c, row);
      // A delete keel refused: the edits it let go come back (send() changed its state).
      if (row.op === 'delete' && (row.state as OutboxRow['state']) === 'refused') await this.putBack(row);
      if (stop) break;
      if (this.outbox.includes(row)) blocked.add(row.id);
    }
    this.rebuild();
    this.emit();
  }

  /** Send one row; true when the whole outbox should stop (no network, auth, busy). */
  private async send(c: OwV2Client, row: OutboxRow, attempt = 0): Promise<boolean> {
    if (row.lateBase) {
      const base = this.truth.get(row.id);
      if (!base) return false; // what it follows has not landed: it waits
      rebase(row, base);
      row.lateBase = undefined;
      await db.putOutboxRow(this.id, row);
    }
    // From here the create may reach keel: a delete can no longer drop it unsent.
    if (row.tried === false) {
      row.tried = true;
      await db.putOutboxRow(this.id, row);
    }
    // A change queued while the element was whole, which keel has since narrowed to a stub (a view
    // reset): never sent onto it (the stub gate, G5). A create's own element is never a stub.
    if (row.op !== 'create' && this.isStub(row.id)) {
      row.state = 'refused';
      row.error = KNOWN_OF_REFUSAL;
      await db.putOutboxRow(this.id, row);
      return false;
    }
    row.state = 'sending';
    this.emit();
    try {
      if (row.op === 'delete') {
        await c.delete(row.type, row.id);
        await this.settleDelete(row);
        return false;
      }
      if (row.photo) {
        let up: Awaited<ReturnType<OwV2Client['uploadImage']>> | undefined;
        try {
          up = await c.uploadImage(row.photo);
        } catch (e) {
          // A refusal about pictures is about the picture alone: it is set aside with its reason and
          // every other change keeps going (a full store once froze the whole outbox).
          const why = e instanceof OwApiError ? PICTURE_REFUSED[e.code ?? ''] : undefined;
          if (!why) throw e;
          // The picture alone becomes the refused row (tried again on its own, its base taken then);
          // the rest of this row (a caught note, an edit) still goes now. Unless it is moot (a newer
          // picture, a clear or a delete waits behind it): split off, it would take a newer place than
          // those and land last. Asked again after the write, with no await between the answer and
          // the push, since an edit saved meanwhile can be the newer picture.
          if (!this.pictureSuperseded(row)) {
            const photoRow: OutboxRow = {
              op: 'patch',
              type: row.type,
              id: row.id,
              lateBase: true,
              // A picture split off keeps its row's seal.
              seal: sealText(row.seal),
              values: {},
              photo: row.photo,
              state: 'refused',
              error: why,
              createdAt: new Date().toISOString(),
            };
            photoRow.seq = await db.putOutboxRow(this.id, photoRow);
            if (this.pictureSuperseded(row)) await db.settleOutboxRow(this.id, photoRow.seq, null);
            else this.outbox.push(photoRow);
          }
          delete row.photo;
          await db.putOutboxRow(this.id, { ...row, state: 'waiting' });
          if (row.op === 'patch' && !Object.keys(row.values).length) {
            await db.settleOutboxRow(this.id, row.seq!, null);
            this.outbox = this.outbox.filter((r) => r !== row);
            return false;
          }
        }
        if (up) {
          row.values = { ...row.values, image_url: up.url };
          delete row.photo;
          await db.putOutboxRow(this.id, { ...row, state: 'waiting' });
        }
      }
      // A value of the wrong kind: the SDK refuses it before sending (4.220) with a TypeError the catch
      // below would read as no network, so the row is refused here, in words, and every other element goes on.
      const fault = kindFault(row.type, row.values);
      if (fault) {
        row.state = 'refused';
        row.error = `Its ${kindFaultWords(fault)} Change it on its page.`;
        await db.putOutboxRow(this.id, row);
        return false;
      }
      let el: OwElement;
      if (row.op === 'create') {
        el = await c.create(row.type, { ...row.values, id: row.id }, { idempotencyKey: row.idempotencyKey });
      } else {
        // The seal of the copy this edit was made on goes with it; a 412's new base never replaces it.
        const seal = sealText(row.seal);
        const body = seal ? { ...row.values, [LEFT_OUT_SEAL]: seal } : row.values;
        el = await c.patch(row.type, row.id, body, { ifMatch: row.base?.change_seq });
      }
      await this.settle(row, el);
      return false;
    } catch (e) {
      return this.onSendError(c, row, e, attempt);
    }
  }

  private async onSendError(c: OwV2Client, row: OutboxRow, e: unknown, attempt: number): Promise<boolean> {
    const keep = async (state: OutboxRow['state'], error?: string) => {
      row.state = state;
      row.error = error;
      await db.putOutboxRow(this.id, row);
    };
    // A stale If-Match: keel's own 412 carries the element as it is now. One that does not (no
    // `current`, or another code, as a view that moved) says only that this copy is old, never that
    // the element is gone: it is read again, and only that read's 404 or 410 says Deleted elsewhere.
    if (row.op === 'patch' && (e instanceof OwPreconditionFailedError || (e instanceof OwApiError && e.status === 412))) {
      let current = e instanceof OwPreconditionFailedError && e.current
        ? fromWire({ ...(e.current as OwElement), type: (e.current as OwElement).type || row.type })
        : null;
      if (!current) {
        try {
          current = fromWire({ ...(await c.get(row.type, row.id)), type: row.type } as OwElement);
        } catch (read) {
          if (read instanceof OwApiError && (read.status === 404 || read.status === 410)) {
            await keep('gone', 'Deleted elsewhere');
            return false;
          }
          return this.onSendError(c, row, read, attempt);
        }
      }
      if (Object.keys(row.values).every((f) => sameValue(row.values[f], current[f]))) {
        // Nothing of this row's is sent: only its own columns are this person's, never a pair partner
        // keel's copy holds (another writer may have moved it).
        await this.settle(row, current, false);
        return false;
      }
      const moved = movedFields(row, current);
      if (!moved.length && attempt < 3) {
        // The element moved, but not on anything this edit touches: send again on the new copy.
        rebase(row, current);
        await keep('waiting');
        return this.send(c, row, attempt + 1);
      }
      row.current = current;
      await keep('needs-you');
      return false;
    }
    if (e instanceof OwApiError) {
      // Already gone (deleted elsewhere, or this delete landed and its answer was lost): done.
      if (e.status === 404 && row.op === 'delete') {
        await this.settleDelete(row);
        return false;
      }
      if (e.status === 404 && row.op === 'patch') {
        await keep('gone', 'Deleted elsewhere');
        return false;
      }
      if (isHostRefusal(e)) {
        // The web host refused this one write before keel saw it: never the key, the PIN or the
        // account. This row is refused in the host's words and every other element goes on; it is
        // not sent again by itself (the same text meets the same refusal), only on a changed text or
        // Try again.
        return this.keepRefused(row, hostRefusalText(e, row.op === 'delete' ? 'this delete' : 'this change', 'Nothing is lost: it waits on this phone.'));
      }
      if (row.op !== 'delete' && isOverElementLimit(e)) {
        // keel's limit on one element (1 MB of text and links, 5,000 links): the way out is the
        // person's own text, shortened or split, so it stays on the screen as the host's refusal does.
        return this.keepRefused(row, `${e.message} Nothing is lost: it waits on this phone.`);
      }
      if (row.op === 'create' && (e.isIdConflict || e.isIdempotencyConflict) && attempt < 3) {
        // The create reached the server before (its answer was lost). Edits merged into the row
        // since then are not on the server: send them as a patch on the server's copy.
        try {
          const server = fromWire({ ...(await c.get(row.type, row.id)), type: row.type } as OwElement);
          const differs = Object.keys(row.values).filter((f) => !sameValue(row.values[f], server[f]));
          if (!differs.length) {
            await this.settle(row, server);
            return false;
          }
          if (this.isNewer(server)) {
            this.truth.set(server.id, server);
            await db.applyElements(this.id, [server]);
          }
          row.op = 'patch';
          rebase(row, server);
          row.values = Object.fromEntries(differs.map((f) => [f, row.values[f]]));
          delete row.idempotencyKey;
          await keep('waiting');
          return this.send(c, row, attempt + 1);
        } catch {
          /* fall through to refused */
        }
      }
      if (e.status === 401 && /^ticket_/.test(e.code ?? '')) {
        // The media edge's ticket expired or was used: a new one on the next try, the PIN is fine.
        await keep('waiting');
        this.retryLater(2000);
        return true;
      }
      const refusal = keyRefusalOf(e);
      if (e.status === 401 && (refusal === 'key_revoked' || refusal === 'key_unknown')) {
        // The key died, not the PIN (Atlas #198's twin): the PIN is kept, the change waits, and
        // the home says why and offers a new key in place.
        this.keyRefused = true;
        this.keyRefusal = refusal;
        this.status = 'error';
        this.statusText = keyRefusalText(refusal);
        await keep('waiting');
        return true;
      }
      if (e.status === 401) {
        // A wrong PIN: stop and ask again; keel throttles wrong PINs, so never loop.
        setPin(this.rec, undefined);
        this.needPin = true;
        await keep('waiting');
        return true;
      }
      if (e.status === 403 && e.code === 'guest_not_supported') {
        // A player's note with no Character of theirs to tell it: only the owner can
        // fix that, so this row is refused and the key keeps working (sending again changes nothing).
        await keep('refused', 'You have no Character in this world to tell it. Ask your game master for one.');
        return false;
      }
      if (e.status === 403 && e.code === 'hidden_not_allowed') {
        // keel takes a hidden create only from the owner or a co-builder: this row is
        // refused, the key keeps working, and sending again changes nothing.
        await keep('refused', HIDDEN_REFUSAL);
        return false;
      }
      if (e.status === 403 && refusal === 'read_only_key') {
        // keel's code for the key itself (a read key on a write): the change waits, the outbox stops,
        // and the home offers a new key in place.
        this.keyRefused = true;
        this.keyRefusal = refusal;
        this.status = 'error';
        this.statusText = keyRefusalText(refusal);
        await keep('waiting');
        return true;
      }
      if (e.status === 403) {
        // Any other code refuses this one change (keeper_only: the world's house is its keepers'; a code
        // this build does not know yet reads the same, the mildest reading). Said in keel's words, never
        // sent again by itself; every other element goes on.
        await keep('refused', e.isNotAuthor ? (row.op === 'delete' ? NOT_AUTHOR_DELETE_REFUSAL : NOT_AUTHOR_REFUSAL) : oneChangeRefusalText(e));
        return false;
      }
      if (holdsSends(e)) {
        // keel's wait (429: wrong PINs, or too many requests) is the world's: kept, honoured in full.
        await keep('waiting');
        await this.startWait(e);
        return true;
      }
      if (e.isBusy || e.status === 429 || e.status >= 500 || (e.status === 409 && e.code === 'upload_pending') || e.isIdempotencyInFlight) {
        // Busy, throttled (a wrong-PIN throttle included) or a server fault: wait, never refuse.
        // A create sent again while keel still runs its first try (a lost answer on bad signal)
        // is 409 idempotency_in_flight (D105; SDK 4.27): the same wait, keel says 1 s.
        await keep('waiting');
        this.retryLater((e.retryAfter ?? (e.status === 429 ? 60 : e.isIdempotencyInFlight ? 1 : 10)) * 1000);
        return true;
      }
      if (this.isPlayer && row.op === 'create' && row.type === 'narrative' && e.code === 'invalid_link') {
        // keel: a group the player's Character is not in answers as a missing link (400 invalid_link,
        // its field in param). By keel's code: any other refusal (a note past keel's limit on one
        // element is a 422 invalid_request) says its own sentence below.
        await keep('refused', 'Your Character is not in that group now. Ask your game master.');
        return false;
      }
      await keep('refused', e.isNotAuthor ? NOT_AUTHOR_REFUSAL : e.message);
      return false;
    }
    // The SDK refuses a body carrying a stub's flag before sending (4.40): a refusal, never "no
    // network", or the row would wait for signal forever.
    if (e instanceof TypeError && /known_of/.test(e.message)) {
      await keep('refused', KNOWN_OF_REFUSAL);
      return false;
    }
    // The SDK refuses a type or id that is not one path segment before sending (4.123.3): the same,
    // or a world file's odd id would hold the outbox on "No connection" for good.
    if (e instanceof TypeError && /is not one path segment/.test(e.message)) {
      await keep('refused', PATH_REFUSAL);
      return false;
    }
    // No network (or a fetch that never answered): wait for the browser to say online.
    await keep('waiting');
    this.status = 'offline';
    this.statusText = 'No connection: your changes wait on this phone';
    return true;
  }

  /** The element's newest outbox row. */
  private lastRowFor(id: string): OutboxRow | undefined {
    let last: OutboxRow | undefined;
    for (const r of this.outbox) if (r.id === id && (!last || seqOf(r) > seqOf(last))) last = r;
    return last;
  }

  /** A newer picture, a clear or a delete waits behind `row` for its element: `row`'s own picture is moot. */
  private pictureSuperseded(row: OutboxRow): boolean {
    return this.outbox.some(
      (r) => r !== row && r.id === row.id && seqOf(r) > seqOf(row) && (r.photo || 'image_url' in r.values || (r.op === 'delete' && r.state === 'waiting')),
    );
  }

  /**
   * Fold the waiting edits queued behind `row` for its element into it, oldest first so the newest
   * wins, and take them out of the outbox. Synchronous: the caller writes `row` and removes the rows
   * returned in one transaction (`db.putOutboxRowFolding`). A newer picture also takes out a picture refused on its own between them (the newest
   * picture wins, as in edit()), so an older picture can never land after it.
   */
  private foldBehind(row: OutboxRow): OutboxRow[] {
    const after = this.outbox.filter((r) => r !== row && r.id === row.id && seqOf(r) > seqOf(row)).sort((a, b) => seqOf(a) - seqOf(b));
    const taken: OutboxRow[] = [];
    for (const r of after) {
      // A row still being written has no key to fold by: the fold stops there, and every row after it keeps its place.
      if (this.writing.has(r)) break;
      if (r.op !== 'patch' || r.state !== 'waiting') continue;
      // An edit made on another copy keeps its own seal, and every row after it keeps its place.
      if (sealText(r.seal) !== sealText(row.seal)) break;
      // So does one drawn from an older copy than the row's base: folded in, it would go out on that newer
      // base, over a change made elsewhere that its sheet never showed.
      if (!r.lateBase && r.base && drawnSeqOf(r) < drawnOrLate(row)) break;
      if (r.photo || 'image_url' in r.values) {
        for (const p of after) if (seqOf(p) < seqOf(r) && isLonePicture(p) && !taken.includes(p)) taken.push(p);
      }
      mergeInto(row, r.values, r.photo);
      taken.push(r);
    }
    this.outbox = this.outbox.filter((r) => !taken.includes(r));
    return taken;
  }

  /**
   * A row refused for its text (`keepsText`: the web host's refusal, keel's limit on one element),
   * refused in `error`'s words. A delete queued behind it makes it moot: it is let go and the delete
   * goes. Edits queued behind it fold into it (newest wins), and the element's next edit finds it
   * (edit()). A delete refused is refused like any other (nothing to show, nothing to fix). Every
   * change in memory happens before the first await; the merged row and the removal of the rows
   * folded into it are one transaction.
   */
  private async keepRefused(row: OutboxRow, error: string): Promise<boolean> {
    if (row.op !== 'delete' && this.outbox.some((r) => r !== row && r.id === row.id && seqOf(r) > seqOf(row) && r.op === 'delete' && r.state === 'waiting')) {
      this.outbox = this.outbox.filter((r) => r !== row);
      await db.settleOutboxRow(this.id, row.seq!, null);
      return false;
    }
    const taken = row.op === 'delete' ? [] : this.foldBehind(row);
    if (row.op !== 'delete') row.keepsText = true;
    row.state = 'refused';
    row.error = error;
    await db.putOutboxRowFolding(this.id, row, taken.map((r) => r.seq!));
    return false;
  }

  private retryLater(ms: number): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = window.setTimeout(() => void this.flush(), Math.min(Math.max(ms, 1000), (MAX_WAIT_S + 1) * 1000));
  }

  /**
   * A typed PIN proven on /me before it is kept: since SDK 4.59 a world key's other reads send no PIN, so
   * a world read let a wrong one through to fail at the write. keel's wait holds it like any PIN: during
   * it nothing is sent, and a 429 starts it; both throw `WaitSaid` with the words to show. Any other
   * refusal is thrown as keel's.
   */
  async provePin(typed: string): Promise<void> {
    await this.throwIfWaiting();
    try {
      await new OwV2Client({ apiKey: this.rec.apiKey!, apiPin: typed, baseUrl: API_BASE, client: LANTERN_CLIENT_NAME }).me();
    } catch (ex) {
      if (ex instanceof OwApiError && holdsSends(ex)) throw new WaitSaid(tryAfterText(await this.startWait(ex)));
      throw ex;
    }
  }

  /** The world's PIN sheet: the typed PIN proven (`provePin`) and kept, so the waiting changes can go. */
  async takeTypedPin(typed: string): Promise<void> {
    await this.provePin(typed);
    setPin(this.rec, typed);
    this.needPin = false;
  }

  /** Before a send the person asked for that carries a PIN: `WaitSaid` while keel's wait runs. */
  async throwIfWaiting(): Promise<void> {
    const wait = await this.currentWait();
    if (wait) throw new WaitSaid(tryAfterText(wait));
  }

  /** Where a change saved now stands, for the sheets' words (src/sheetwords.ts). */
  sendSituation(): SendSituation {
    return { local: this.isLocal, online: navigator.onLine, wait: this.waitRuns(), pinKnown: this.pinKnown() };
  }

  /** What the outbox and the home say about the waiting changes (src/sendwait.ts waitingLine, homeWaitLine). */
  waitingState(): WaitingState {
    const refused = this.outbox.filter((r) => r.state === 'refused');
    const waiting = this.outbox.filter((r) => r.state === 'waiting' || r.state === 'sending');
    const held = waiting.filter((r) => refused.some((q) => q.id === r.id && seqOf(q) < seqOf(r))).length;
    return { waiting: waiting.length, held, wait: this.waitRuns(), pinKnown: this.pinKnown(), askPin: this.needPin && !this.pinKnown() && waiting.length > 0 };
  }

  /** keel's wait for this world while it runs (another window or another of the account's worlds may have started it); null once it ended. */
  sendWait: SendWait | null = null;

  /** Where this world's waits are kept: its own, and its PIN holder's (src/sendwait.ts). */
  get waitScope(): WaitScope {
    return waitScope(this.rec);
  }

  /** The wait while it runs by the clock, for the screens; null once its time has passed. */
  waitRuns(): SendWait | null {
    return this.sendWait && this.sendWait.until > Date.now() ? this.sendWait : null;
  }

  /** The wait as kept, read again; the screen is redrawn when it starts or ends. */
  async currentWait(): Promise<SendWait | null> {
    const w = await readWait(this.waitScope);
    if (w?.until !== this.sendWait?.until) {
      this.sendWait = w;
      this.emit();
    }
    if (!w && this.whoAfterWait) {
      this.whoAfterWait = false;
      void this.learnWhoIAm();
    }
    return w;
  }

  /** `learnWhoIAm` was held by keel's wait: asked when it ends. */
  private whoAfterWait = false;

  /** keel answered 429: the world's sends wait the time it asked for (up to its 15 minutes). */
  async startWait(e: OwApiError): Promise<SendWait> {
    this.sendWait = await holdSends(this.waitScope, e);
    this.retryLater(this.sendWait.until - Date.now());
    this.emit();
    return this.sendWait;
  }

  /** The conflict screen's answer: per field, mine or theirs. */
  async resolve(row: OutboxRow, keepMine: string[]): Promise<void> {
    const current = row.current;
    if (!current) return;
    const values: Record<string, unknown> = {};
    const moved = new Set(movedFields(row, current));
    // A moved pair is one choice: Yours on either column keeps every column the row writes, and the
    // column it does not write goes as the card showed it (keel's), so the pair lands whole as shown;
    // Changed elsewhere sends none of it.
    const pairCols = Object.keys(row.values).filter((f) => PAIR_PARTNER[f] && moved.has(f));
    const keepPair = pairCols.some((f) => keepMine.includes(f));
    for (const f of Object.keys(row.values)) {
      if (pairCols.includes(f)) {
        if (keepPair) values[f] = row.values[f];
      } else if (!moved.has(f) || keepMine.includes(f)) values[f] = row.values[f];
    }
    if (keepPair) {
      for (const f of pairCols) {
        const p = PAIR_PARTNER[f];
        if (!(p in values) && !isEmptyValue(current[p])) values[p] = current[p];
      }
    }
    if (!Object.keys(values).length) {
      await this.drop(row, current);
      return;
    }
    row.values = values;
    rebase(row, current);
    row.current = undefined;
    row.state = 'waiting';
    row.error = undefined;
    await db.putOutboxRow(this.id, row);
    if (this.isNewer(current)) {
      this.truth.set(current.id, current);
      await db.applyElements(this.id, [current]);
    }
    this.rebuild();
    this.emit();
    void this.flush();
  }

  /** Drop an edit (take theirs, or let a refused change go). */
  async drop(row: OutboxRow, theirs?: OwElement): Promise<void> {
    // Let go of a refused delete: the element stays, and so do the edits it held.
    if (row.op === 'delete') await this.putBack(row);
    const take = theirs && this.isNewer(theirs) ? { ...theirs, type: theirs.type || row.type } : null;
    // A create keel refused never made the element: the changes queued behind it have nothing to change,
    // so they go with it (left, they would wait for good).
    const orphans = row.op === 'create' && row.state === 'refused' && !this.truth.has(row.id)
      ? this.outbox.filter((r) => r !== row && r.id === row.id && r.state !== 'sending')
      : [];
    await db.settleOutboxRow(this.id, row.seq!, take, orphans.map((r) => r.seq!));
    if (take) this.truth.set(take.id, take);
    this.outbox = this.outbox.filter((r) => r !== row && !orphans.includes(r));
    this.rebuild();
    this.emit();
  }

  /** Deleted elsewhere: keep my edit as a new element. */
  async keepAsNew(row: OutboxRow): Promise<void> {
    const base = row.base ?? ({} as OwElement);
    const values: Record<string, unknown> = {};
    for (const [k, v] of Object.entries({ ...base, ...row.values })) {
      // keel's own record of the old element (who wrote it, through which door) is not the new one's, so
      // the new element goes up without it: the list putting a world online strips too, the seal and the
      // served-in-part mark included.
      if (k === 'id' || NOT_SENT.includes(k)) continue;
      if (!isEmptyValue(v)) values[k] = v;
    }
    await this.drop(row);
    this.truth.delete(row.id);
    await db.applyElements(this.id, [], [row.id]);
    // A hidden element's maker keeps it hidden as a new element (the hidden-elements gate's F4): the mark as keel takes it.
    await this.create(row.type, withHiddenForCreate(values));
  }

  async retryRefused(row: OutboxRow): Promise<void> {
    // A refused delete whose put-back is under way: resent once that write is done, never holding again
    // the edits the write has put back.
    await this.backing.get(row)?.catch(() => undefined);
    row.state = 'waiting';
    row.error = undefined;
    row.keepsText = undefined;
    await db.putOutboxRow(this.id, row);
    this.rebuild();
    this.emit();
    void this.flush();
  }
}

/**
 * keel's limit on one element (keel 656): a 422 `invalid_request` naming no field, its sentence
 * "This <type> was not saved: an element holds at most ...". By the sentence until keel gives the
 * limit a code of its own, the way Atlas reads it.
 */
function isOverElementLimit(e: OwApiError): boolean {
  // keel names which limit in the envelope's `limit`, read by the SDK's helpers; the sentence is the
  // fallback for a server that does not send it.
  if (e.isElementTooLarge || e.isElementTooManyLinks) return true;
  return e.status === 422 && !e.param && /an element holds at most/i.test(e.message);
}

/** A picture keel or the media edge refused on its own (a full store, the day's limit): its own row, nothing else in it. */
function isLonePicture(r: OutboxRow): boolean {
  return r.state === 'refused' && !r.keepsText && !!r.photo && !Object.keys(r.values).length;
}

/**
 * An edit's values merged into an outbox row. The newest picture wins: a photo replaces a picture set
 * or cleared before it, and the reverse (sent as image_url once the photo is uploaded, send()).
 */
function mergeInto(row: OutboxRow, values: Record<string, unknown>, photo?: Blob): void {
  row.values = { ...row.values, ...values };
  if (photo) {
    row.photo = photo;
    delete row.values.image_url;
  } else if ('image_url' in values) delete row.photo;
}

/** keel's and the media edge's refusals of a picture, said in a sentence; the row can be tried again or let go. */
const PICTURE_REFUSED: Record<string, string> = {
  storage_full: 'Your picture storage is full. Free some on onlyworlds.com, then try again.',
  quota_exceeded: "Today's picture limit for this world is reached. Try again tomorrow.",
  too_large: 'This picture is too large to send.',
};

/** The sentence for a refusal about a picture itself (storage, the day's limit, its size), or undefined for any other failure. */
export function pictureRefusalText(e: unknown): string | undefined {
  return e instanceof OwApiError ? PICTURE_REFUSED[e.code ?? ''] : undefined;
}

/** One object URL per queued photo for the life of the page (a photo is a few hundred KB, and few wait). */
const photoUrls = new WeakMap<Blob, string>();
function photoUrl(b: Blob): string {
  let u = photoUrls.get(b);
  if (!u) {
    u = URL.createObjectURL(b);
    photoUrls.set(b, u);
  }
  return u;
}

function blobToDataUrl(b: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(b);
  });
}
