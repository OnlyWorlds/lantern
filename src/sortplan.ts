// The morning after, the pure part: the world's slice a sort sends with its notes, and the rows a
// person ticked turned into writes. The rows' shape is Simmer's contract (2026-10-12); the
// route is Skeld's (2026-10-12,
// POST /account/ai/sort). Nothing here writes: the screen hands the plan to the outbox.
import { isKnownOf, lookupWorld, type OwElement, type OwWorldIndex } from '@onlyworlds/sdk';
import { BASE_FIELDS, fieldInfo, isType } from './schema';
import { handsOnAsProposed } from './review';
import { isHidden } from './hidden';

/** One element the notes may be about, as the route takes it. */
export interface SliceItem {
  id: string;
  type: string;
  name: string;
  anchor?: string;
}

export interface Target extends SliceItem {}

export interface MakeRow {
  kind: 'make';
  source_line: string;
  proposal: { type: string; name: string; description?: string };
}
export interface AddToRow {
  kind: 'add_to';
  source_line: string;
  target: Target;
  field: string;
  op?: 'append' | 'set';
  value: string;
}
export interface LinkRow {
  kind: 'link';
  source_line: string;
  target: Target;
  field: string;
  value_id: string;
  value_name?: string;
}
/** A question for the person: which one, or is it new. `then` (if the route sends it) is the row it stands for, its target filled by the pick. */
export interface AskRow {
  kind: 'ask';
  source_line: string;
  question: string;
  candidates: Target[];
  then?: (Omit<AddToRow, 'target' | 'source_line'> | Omit<LinkRow, 'target' | 'source_line'>) & { kind: 'add_to' | 'link' };
}
export type SortRow = MakeRow | AddToRow | LinkRow | AskRow;

export const SLICE_MAX = 100; // Skeld, on Simmer's word: 40 dropped real candidates on a big world
/** Pictures a sort may carry, each on keel's media host. */
export const PICTURES_MAX = 4;
const MEDIA = 'https://media.onlyworlds.com/';

/**
 * keel's own test (accounts/sort.py `_image_url_ok`): on the media host, no query or fragment, the
 * object key under this world's `u/<world id>/` with a name after it, no empty or dot segment, at
 * most 512 characters of key. keel refuses the whole sort for one picture that fails it, so such a
 * picture is held back here (the merge gate: a picture from another world).
 */
export function pictureOk(url: string, worldId: string): boolean {
  if (!url.startsWith(MEDIA) || /[?#\s]/.test(url) || [...url].length > MEDIA.length + 512) return false;
  const key = url.slice(MEDIA.length);
  const prefix = `u/${worldId.toLowerCase()}/`;
  if (!key.startsWith(prefix) || key.length === prefix.length) return false;
  let plain: string;
  try {
    plain = decodeURIComponent(key);
  } catch {
    return false;
  }
  return !plain.split('/').some((seg) => seg === '' || seg === '.' || seg === '..');
}

/**
 * The notes as the route takes them: a note is its words, or its words and its picture when the
 * picture is this world's and online (a photo still waiting to send, a phone-only world's, or one
 * from another world goes as words only, and is counted so the screen can say so). At most four
 * pictures a sort.
 */
export function notesPayload(notes: OwElement[], worldId: string): { notes: (string | { text: string; image_url: string })[]; held: number } {
  let pictures = 0;
  let held = 0;
  const out = notes.map((n) => {
    const text = noteText(n);
    const pic = typeof n.image_url === 'string' ? n.image_url : '';
    if (!pic) return text;
    if (pictureOk(pic, worldId) && pictures < PICTURES_MAX) {
      pictures++;
      return { text, image_url: pic };
    }
    held++;
    return text;
  });
  return { notes: out, held };
}
/** The route's limits: 1 to 8 notes, each up to 4,000 characters, 16,000 in all. */
export const NOTES_MAX = 8;
export const NOTE_CHARS = 4000;
export const NOTES_CHARS = 16000;
/** What a sorted note becomes (Q2's lean: kept, the source every row points at). */
export const SORTED = 'Sorted';

/** A note's words as the model reads them: its text, else its name. */
export function noteText(note: OwElement): string {
  const d = typeof note.description === 'string' ? note.description.trim() : '';
  const n = typeof note.name === 'string' ? note.name.trim() : '';
  const t = d || n;
  return [...t].slice(0, NOTE_CHARS).join('');
}

/** A note longer than one sort reads: never cut and filed (its tail would never be read). */
export function tooLong(note: OwElement): boolean {
  const d = typeof note.description === 'string' ? note.description.trim() : '';
  return [...d].length > NOTE_CHARS;
}

/** The notes' texts within the route's total, oldest dropped last: a note that does not fit is left for the next sort. */
export function fitNotes(notes: OwElement[]): OwElement[] {
  const out: OwElement[] = [];
  let total = 0;
  for (const n of notes.filter((x) => !tooLong(x)).slice(0, NOTES_MAX)) {
    const len = [...noteText(n)].length;
    if (!len || total + len > NOTES_CHARS) continue;
    total += len;
    out.push(n);
  }
  return out;
}

/** The one line that tells two of a name apart (Simmer: the anchor the card shows). */
export function anchorOf(el: OwElement, get: (id: string) => OwElement | undefined): string | undefined {
  const parts: string[] = [];
  if (typeof el.supertype === 'string' && el.supertype.trim()) parts.push(el.supertype.trim());
  for (const f of ['location', 'parent_location', 'species']) {
    const v = el[f];
    const id = Array.isArray(v) ? v[0] : v;
    const t = typeof id === 'string' ? get(id) : undefined;
    if (t?.name) {
      parts.push(String(t.name));
      break;
    }
  }
  if (!parts.length && typeof el.description === 'string' && el.description.trim()) {
    const cps = [...el.description.trim().split(/\n/)[0]];
    parts.push(cps.length > 48 ? cps.slice(0, 46).join('').trimEnd() + '…' : cps.join(''));
  }
  if (!parts.length) return undefined;
  const cps = [...parts.join(', ')];
  return cps.length > ANCHOR_MAX ? cps.slice(0, ANCHOR_MAX - 1).join('').trimEnd() + '…' : cps.join('');
}

// keel refuses the whole sort (422) for one slice item with a name outside 1 to 200 characters
// or an anchor past 120 (keel accounts/sort.py, `clean`): the phone keeps to both.
export const SLICE_NAME_MAX = 200;
export const ANCHOR_MAX = 120;

const NOT_IN_SLICE = new Set(['pin', 'marker']);

/**
 * The elements the notes name or touch, best first across all notes, at most 40: the phone's own
 * lookup (free, offline) picks them, so the model sees only what the world already has to offer.
 */
export function buildSlice(
  notes: OwElement[],
  index: OwWorldIndex<OwElement>,
  get: (id: string) => OwElement | undefined,
  heldBack?: { hidden: Set<string>; proposed: Set<string> },
): SliceItem[] {
  const noteIds = new Set(notes.map((n) => n.id));
  const best = new Map<string, number>();
  for (const n of notes) {
    // Each line of a note is its own question: a name on line three still counts.
    const lines = noteText(n).split(/\n+/).filter((l) => l.trim());
    for (const line of lines.length ? lines : [noteText(n)]) {
      for (const hit of lookupWorld(index, line, { limit: 12 })) {
        const el = hit.element;
        // A stub (keel's known of) is never written, so no row may be planned onto it (the stub gate, G3).
        if (noteIds.has(el.id) || NOT_IN_SLICE.has(el.type) || isKnownOf(el)) continue;
        // The slice hands the world to keel's AI: a hidden element stays with its holder (src/hidden.ts,
        // folder spec §4.8), and a proposed one is not canon until a keeper accepts it, so neither is
        // offered as what the world has (src/review.ts). The review says how many of each.
        if (isHidden(el)) {
          heldBack?.hidden.add(el.id);
          continue;
        }
        if (handsOnAsProposed(el)) {
          heldBack?.proposed.add(el.id);
          continue;
        }
        if (el.type === 'narrative' && (el.supertype === 'Unsorted' || el.supertype === SORTED)) continue;
        // An element with no name, or one past keel's limit, cannot be named in a row: left out.
        const len = [...sliceName(el)].length;
        if (!len || len > SLICE_NAME_MAX) continue;
        best.set(el.id, Math.max(best.get(el.id) ?? 0, hit.score));
      }
    }
  }
  return [...best.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, SLICE_MAX)
    .map(([id]) => {
      const el = get(id)!;
      // An anchor names a linked element: never a hidden or proposed one (the slice's own rule above).
      const anchor = anchorOf(el, (aid) => {
        const t = get(aid);
        return t && !isHidden(t) && !handsOnAsProposed(t) ? t : undefined;
      });
      return { id, type: el.type, name: sliceName(el), ...(anchor ? { anchor } : {}) };
    });
}

// Trimmed as keel's Python strips: JS trim() keeps \x1c-\x1f and \x85, which Python counts as
// whitespace, so a name of only those passed here and was refused there (the merge gate).
const PY_EDGES = /^[\s\x1c-\x1f\x85]+|[\s\x1c-\x1f\x85]+$/g;
const sliceName = (el: OwElement): string => (typeof el.name === 'string' ? el.name.replace(PY_EDGES, '') : '');

// ---------- from ticked rows to writes ----------

export type Write =
  /** `id` and `idempotencyKey`: minted when the plan is fixed (`fixPlan`), so a step run twice after a
   * crash meets its own outbox row or keel's copy, and makes nothing twice (the merge gate). */
  | { op: 'create'; key: string; type: string; values: Record<string, unknown>; id?: string; idempotencyKey?: string }
  /** `base`: keel's copy when the plan was fixed. The edit is judged against it, so a change made
   * elsewhere before a late Finish writing is a conflict, never overwritten (the merge gate). */
  | { op: 'edit'; id: string; values: Record<string, unknown>; base?: OwElement; seal?: string | null };

/** What the plan reads beside the view: keel's copy now, and whether a change to an element waits on the person. */
export interface PlanContext {
  base?: (id: string) => OwElement | undefined;
  /** The seal each planned field is drawn under (the session's writeSeal), read as the plan is fixed. */
  seal?: (id: string, field: string) => string | null;
  waitsOnYou?: (id: string) => boolean;
}

export interface Planned {
  writes: Write[];
  /** Rows that cannot be written as they stand, each with its reason (said on the screen, never silent). */
  skipped: { row: SortRow; reason: string }[];
}

/** A row the person ticked, with what they changed on its card. */
export interface Ticked {
  key: string;
  row: SortRow;
  /** A make's name and type as edited on the card. */
  name?: string;
  type?: string;
  /** An ask's pick: a candidate's id. */
  pick?: string;
}

const IDENTITY = new Set(['name', 'type', 'id']);
/** A kind word: set when empty, never appended to ("Brewer\n\nSmuggler" is not a kind). */
const KIND_FIELDS = new Set(['supertype', 'subtype']);
/** Text fields that hold a setting, not prose: a map's colour Atlas paints, a pin's element type (the merge gate). */
const NOT_PROSE = new Set(['background_color', 'element_type']);

function lower(t: string): string {
  return (t || '').trim().toLowerCase();
}

/**
 * The fields a row may add to: the description, the kind words, and the type's own text fields.
 * Never a base field the person sets by hand: image_url above all (the sort gate: the model
 * could have set any address as a picture every viewer's phone then loads).
 */
function addable(type: string, field: string): boolean {
  if (field === 'description' || KIND_FIELDS.has(field)) return true;
  if (BASE_FIELDS.includes(field) || NOT_PROSE.has(field)) return false;
  return fieldInfo(type, field)?.type === 'text';
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isRef = (v: unknown): v is Target => isObj(v) && isStr(v.id) && isStr(v.type) && isStr(v.name);

/**
 * Rows as they must be to be shown at all: a row of another shape is left out with a reason
 * instead of breaking the screen (a kept sort is reopened, so a bad row would break it every time).
 */
export function sanitizeRows(rows: unknown): { rows: SortRow[]; dropped: { source_line: string; reason: string }[] } {
  const ok: SortRow[] = [];
  const dropped: { source_line: string; reason: string }[] = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    const line = isObj(r) && isStr(r.source_line) ? r.source_line : '';
    const good =
      isObj(r) &&
      isStr(r.source_line) &&
      ((r.kind === 'make' && isObj(r.proposal) && isStr(r.proposal.name) && isStr(r.proposal.type)) ||
        (r.kind === 'add_to' && isRef(r.target) && isStr(r.field) && isStr(r.value)) ||
        (r.kind === 'link' && isRef(r.target) && isStr(r.field) && isStr(r.value_id)) ||
        (r.kind === 'ask' &&
          isStr(r.question) &&
          Array.isArray(r.candidates) &&
          r.candidates.every(isRef) &&
          (r.then === undefined ||
            (isObj(r.then) && isStr(r.then.field) && ((r.then.kind === 'add_to' && isStr(r.then.value)) || (r.then.kind === 'link' && isStr(r.then.value_id)))))));
    if (good) ok.push(r as unknown as SortRow);
    else dropped.push({ source_line: line, reason: 'It came back in a shape this phone cannot show.' });
  }
  return { rows: ok, dropped };
}

/**
 * The writes for what was ticked, makes first so nothing waits on them, then one edit per element
 * with every addition and link to it merged (the outbox sends each element's edits in order).
 * Every check the route already makes is made again here: the page writes only what it can see is
 * sound (the target exists, the field is the type's, a link points at the field's own type).
 */
export function planWrites(
  ticked: Ticked[],
  get: (id: string) => OwElement | undefined,
  /** The ids sent in the slice: a row may name no other (keel filters too; the page does not rely on it). */
  sent?: Set<string>,
  ctx: PlanContext = {},
): Planned {
  const writes: Write[] = [];
  const skipped: Planned['skipped'] = [];
  const working = new Map<string, Record<string, unknown>>();
  const order: string[] = [];
  const touch = (id: string): Record<string, unknown> => {
    if (!working.has(id)) {
      working.set(id, {});
      order.push(id);
    }
    return working.get(id)!;
  };
  const current = (id: string, field: string): unknown => {
    const w = working.get(id);
    return w && field in w ? w[field] : get(id)?.[field];
  };

  const apply = (row: AddToRow | LinkRow, t: Ticked) => {
    const notSent = (id: string) => !!sent && !sent.has(id);
    if (notSent(row.target.id) || (row.kind === 'link' && notSent(row.value_id)))
      return skipped.push({ row: t.row, reason: 'It names something this phone did not send.' });
    const target = get(row.target.id);
    if (!target) return skipped.push({ row: t.row, reason: 'It is not in this world on this phone.' });
    // The view holds the person's own change waiting on a conflict: adding to it would carry that
    // text back even if they then take theirs (the merge gate). Settle it first.
    if (ctx.waitsOnYou?.(target.id))
      return skipped.push({ row: t.row, reason: `A change to ${target.name} waits for you: settle it in Waiting to send, then write this.` });
    if (IDENTITY.has(row.field)) return skipped.push({ row: t.row, reason: 'A name is changed by hand, on its page.' });
    if (row.kind === 'add_to') {
      if (!addable(target.type, row.field)) return skipped.push({ row: t.row, reason: `${row.field} is set by hand, not added to.` });
      const value = String(row.value ?? '').trim();
      if (!value) return skipped.push({ row: t.row, reason: 'Nothing to add.' });
      const cur = current(target.id, row.field);
      const had = typeof cur === 'string' ? cur.trim() : '';
      if (had && (row.op === 'set' || KIND_FIELDS.has(row.field)))
        return skipped.push({ row: t.row, reason: `${target.name} already has a ${row.field}: it is added to, never replaced.` });
      touch(target.id)[row.field] = had ? `${had}\n\n${value}` : value;
      return;
    }
    const info = fieldInfo(target.type, row.field);
    if (!info || (info.type !== 'single_link' && info.type !== 'multi_link'))
      return skipped.push({ row: t.row, reason: `${row.field} is not a link of a ${target.type}.` });
    const value = get(row.value_id);
    if (!value) return skipped.push({ row: t.row, reason: 'What it links to is not on this phone.' });
    if (info.target && value.type !== info.target) return skipped.push({ row: t.row, reason: `${row.field} takes a ${info.target}, not a ${value.type}.` });
    if (value.id === target.id) return skipped.push({ row: t.row, reason: 'It cannot link to itself.' });
    if (info.type === 'single_link') {
      const cur = current(target.id, row.field);
      if (typeof cur === 'string' && cur && cur !== value.id)
        return skipped.push({ row: t.row, reason: `${target.name}'s ${row.field} is already set: change it on its page.` });
      touch(target.id)[row.field] = value.id;
    } else {
      const cur = current(target.id, row.field);
      const ids = Array.isArray(cur) ? cur.map(String) : [];
      if (!ids.includes(value.id)) touch(target.id)[row.field] = [...ids, value.id];
    }
  };

  for (const t of ticked) {
    const row = t.row;
    if (row.kind === 'make') {
      const type = lower(t.type ?? row.proposal.type);
      const name = (t.name ?? row.proposal.name ?? '').trim();
      if (!isType(type)) {
        skipped.push({ row, reason: 'Choose what kind of thing it is.' });
        continue;
      }
      if (!name) {
        skipped.push({ row, reason: 'It needs a name.' });
        continue;
      }
      const values: Record<string, unknown> = { name };
      const d = row.proposal.description?.trim();
      if (d) values.description = d;
      writes.push({ op: 'create', key: t.key, type, values });
    } else if (row.kind === 'add_to' || row.kind === 'link') {
      apply(row, t);
    } else if (row.kind === 'ask') {
      // A pick with nothing behind it writes nothing: the question was the whole row.
      if (!t.pick || !row.then) continue;
      const cand = row.candidates.find((c) => c.id === t.pick);
      if (!cand) {
        skipped.push({ row, reason: 'That choice is not one of its candidates.' });
        continue;
      }
      apply({ ...row.then, source_line: row.source_line, target: cand } as AddToRow | LinkRow, t);
    }
  }
  for (const id of order) {
    const base = ctx.base?.(id);
    const values = working.get(id)!;
    if (!ctx.seal) {
      writes.push({ op: 'edit', id, values, ...(base ? { base } : {}) });
      continue;
    }
    // A write sends one seal: fields drawn under two seals are two writes, in the order first met.
    const bySeal = new Map<string | null, Record<string, unknown>>();
    for (const [f, v] of Object.entries(values)) {
      const sl = ctx.seal(id, f);
      if (!bySeal.has(sl)) bySeal.set(sl, {});
      bySeal.get(sl)![f] = v;
    }
    for (const [sl, part] of bySeal) writes.push({ op: 'edit', id, values: part, ...(base ? { base } : {}), seal: sl });
  }
  return { writes, skipped };
}
