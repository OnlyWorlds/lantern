// World files: one .zip holding a world folder (world.json, elements/<type>/*.json, and maps,
// pins, zones and markers under spatial/<type>/), the way Atlas keeps a world on disk (SDK
// readWorldFile/writeWorldFile). A world on this phone only is saved as one, and any world file
// opens as a world on this phone.
import { OwWorldFileError, readWorldFile, SPATIAL_TYPES, writeWorldFile, type OwElement, type OwWorldFileEntry } from '@onlyworlds/sdk';
import { elementFileName, elementFileNameFullId, elementIdFault, fileNameFault, foldName } from '@onlyworlds/sdk/folder';
import * as db from './db';
import { aTypeName, isType, typeName } from './schema';
import { clockFrom, nowOf } from './time';
import { BUILD_ID } from './app-state';
import { fromWire } from './knownof';

const SPATIAL = new Set<string>(SPATIAL_TYPES);
/** Where a type's files live in a world folder. */
export function folderOf(type: string): string {
  return SPATIAL.has(type) ? 'spatial' : 'elements';
}

/**
 * Atlas wrote pin and marker links suffixed (`map_id`, `zone_id`) before the format settled on
 * the schema's names (Atlas `disk-link-names.ts`): read either, keep the schema's in Lantern.
 */
const SUFFIXED: Record<string, string[]> = { pin: ['map'], marker: ['map', 'zone'] };
function schemaLinks(type: string, body: Record<string, unknown>): void {
  for (const f of SUFFIXED[type] ?? []) {
    const disk = `${f}_id`;
    // Atlas reads the suffixed name when a file has both: so does Lantern, or one file means two maps.
    if (disk in body) {
      body[f] = body[disk];
      delete body[disk];
    }
  }
}

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Atlas's filename rule (tools/atlas/src/store/fs-utils.ts): `<slug>--<last 8 of the id>.json`. */
export function slugify(name: string): string {
  const s = (name || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s.length <= 40 ? s : s.slice(0, 40).replace(/-+$/g, '');
}

/**
 * Two ids in code point order (serial 123 point 4): which of two same-named elements keeps the short file
 * name. Never `localeCompare`, which folds case, so an upper-case id took the other one's name.
 */
function byCodePoint(a: string, b: string): number {
  if (a === b) return 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n;) {
    const x = a.codePointAt(i)!, y = b.codePointAt(i)!;
    if (x !== y) return x < y ? -1 : 1;
    i += x > 0xffff ? 2 : 1;
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}

/**
 * The folder format's file name for an element (folder spec §3.2, the SDK's own rule): the short name, or
 * the long one when the short is taken in its type folder, compared as the format compares names.
 */
function fileName(id: string, name: string | undefined, used: { has(folded: string): boolean }): string {
  const short = elementFileName(id, name ?? null);
  return used.has(foldName(short)) ? elementFileNameFullId(id, name ?? null) : short;
}

/**
 * A copy the world file cannot hold, said in Lantern's words. Its own class: the line can hold a person's
 * names, so it is shown as it is and never read by the error text's classifier.
 */
export class CopyRefused extends Error {}

/** "the character "Ada"", or "a character with no name", in the world's own words for its types. */
function whoLine(type: string, name: string | undefined, names: unknown): string {
  return name?.trim() ? `the ${typeName(type, { names })} "${name.trim()}"` : `${aTypeName(type, { names })} with no name`;
}

/**
 * Said when an element's id cannot name a file (empty, a path separator, a colon, a control character, half of
 * a surrogate pair: the SDK's `elementIdFault`). The format has no file for it, so no copy is made.
 */
export function unnamableLine(type: string, name: string | undefined, names?: unknown): string {
  return `Lantern cannot save a copy of this world: ${whoLine(type, name, names)} has an id no file can be named after. Nothing was saved.`;
}

/** Said when two ids of one type differ only in capitals: one file name on a disk that ignores case. */
export function caseTwinLine(type: string, a: { id: string; name?: string }, b: { id: string; name?: string }, names?: unknown): string {
  return `Lantern cannot save a copy of this world: ${whoLine(type, a.name, names)} and ${whoLine(type, b.name, names)} have ids too alike to name two files ("${a.id}" and "${b.id}"): a disk that ignores capitals would keep one file for both. Nothing was saved.`;
}

/** The world file's top folder: the name's slug and the id's first eight code points, or the slug alone when they cannot name a folder. */
function topName(rec: db.WorldRecord): string {
  const slug = slugify(rec.name) || 'world';
  const withId = `${slug}-${[...rec.id].slice(0, 8).join('')}`;
  if (!/[/\\]/.test(withId) && !fileNameFault(withId)) return withId;
  return fileNameFault(slug) ? 'world' : slug;
}

/** The producer line of a world born on this phone (folder spec §4.2: `bare`, a world born empty in a tool). */
export function lanternProducer(): Record<string, unknown> {
  return { tool: 'lantern', version: BUILD_ID, input: 'bare' };
}

/** A world.json's producer line, an object kept verbatim, or null when it has none. */
function producerLineOf(world: unknown): Record<string, unknown> | null {
  const p = world && typeof world === 'object' ? (world as Record<string, unknown>).producer : undefined;
  return p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : null;
}

/** The World's extension keys, by the prefixes keel and the folder spec carry (§3.3), each value as given. */
export function worldExtensionsOf(world: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!world || typeof world !== 'object') return out;
  for (const [k, v] of Object.entries(world as Record<string, unknown>)) if (/^(x_|atlas_|shadow_)/.test(k)) out[k] = v;
  return out;
}

const RECORDS_MANIFEST = 'records/RECORDS.json';

/** What Save a copy asks before it hands a file over (folder spec §4.5 rule 11, OW-8). */
export type CopyQuestion = { kind: 'private'; producers: string[] } | { kind: 'unreadable'; misnamed?: string };

/**
 * The records list under its name in another case, where none has the right one. The writer takes such a world for one
 * with no list, and every private record would go along.
 */
function misnamedList(kept: db.RecordFile[]): string | undefined {
  if (kept.some((f) => f.path === RECORDS_MANIFEST)) return undefined;
  const wanted = foldName(RECORDS_MANIFEST);
  return kept.find((f) => foldName(f.path) === wanted)?.path;
}

/** The producer a `records/<producer>/…` path belongs to, or null. */
function producerOf(path: string): string | null {
  const segs = path.split('/');
  return segs.length > 2 && segs[0] === 'records' ? segs[1] : null;
}

/**
 * A copy of a world on this phone, the parts it keeps unread carried through (`kept`: its records/
 * and media/, as they came). The SDK decides which records are
 * private and leaves them out unless asked; which went is read back from the file itself, so
 * Lantern holds no copy of the rule (Atlas's way, 1.82.0). No bytes when the records list will not
 * read: nothing is left out by guess, so the person asks for every record or makes no copy.
 */
export function worldCopy(
  rec: db.WorldRecord,
  elements: OwElement[],
  kept: db.RecordFile[],
  includePrivateRecords = false,
): { bytes: Uint8Array | null; name: string; question?: CopyQuestion } {
  const misnamed = includePrivateRecords ? undefined : misnamedList(kept);
  if (misnamed) return { bytes: null, name: '', question: { kind: 'unreadable', misnamed } };
  try {
    const made = toWorldFile(rec, elements, kept, includePrivateRecords);
    if (includePrivateRecords) return made;
    const had = new Set(kept.map((f) => producerOf(f.path)).filter((p): p is string => p !== null));
    if (!had.size) return made;
    const inFile = new Set(readWorldFile(made.bytes).files.map((f) => producerOf(f.path)));
    const producers = [...had].filter((p) => !inFile.has(p)).sort();
    return producers.length ? { ...made, question: { kind: 'private', producers } } : made;
  } catch (e) {
    // Lantern's options are always well formed, so the writer's TypeError is the records list.
    if (e instanceof TypeError && !includePrivateRecords && kept.some((f) => f.path === RECORDS_MANIFEST)) {
      return { bytes: null, name: '', question: { kind: 'unreadable' } };
    }
    throw e;
  }
}

export function toWorldFile(
  rec: db.WorldRecord,
  elements: OwElement[],
  kept: db.RecordFile[] = [],
  includePrivateRecords = false,
): { bytes: Uint8Array; name: string } {
  const world: Record<string, unknown> = { id: rec.id, name: rec.name };
  if (rec.description) world.description = rec.description;
  // The folder spec's names for the clock (Atlas reads both spellings of now).
  if (nowOf(rec) !== undefined) world.time_current = rec.timeNow;
  if (rec.timeUnit) world.time_basic_unit = rec.timeUnit;
  // Every extension key the world came with, carried as given: Lantern reads only x_names and x_strand of them.
  Object.assign(world, rec.extensions ?? {});
  if (rec.names !== undefined) world.x_names = rec.names;
  if (rec.producer) world.producer = rec.producer;
  const files: OwWorldFileEntry[] = [{ path: 'world.json', data: enc.encode(JSON.stringify(world, null, 2) + '\n') }];
  const used = new Map<string, Map<string, { id: string; name?: string }>>();
  for (const el of [...elements].sort((a, b) => byCodePoint(a.id, b.id))) {
    const { type, ...body } = el;
    if (elementIdFault(el.id)) throw new CopyRefused(unnamableLine(type, el.name, rec.names));
    const dir = used.get(type) ?? new Map<string, { id: string; name?: string }>();
    used.set(type, dir);
    const fn = fileName(el.id, el.name, dir);
    // Two ids that differ only in capitals reach the long name and still fold to one (the format's case rule).
    const twin = dir.get(foldName(fn));
    if (twin) throw new CopyRefused(caseTwinLine(type, twin, el, rec.names));
    dir.set(foldName(fn), { id: el.id, name: el.name });
    files.push({ path: `${folderOf(type)}/${type}/${fn}`, data: enc.encode(JSON.stringify(body, null, 2) + '\n') });
  }
  // As they came, byte for byte (rule 6, OW-9); the writer leaves private records out unless asked.
  for (const f of kept) files.push({ path: f.path, data: f.data });
  const top = topName(rec);
  try {
    return { bytes: writeWorldFile(files, top, { includePrivateRecords }), name: `${top}.zip` };
  } catch (e) {
    // Any other refusal of the writer's: its own words, kept away from the error text's classifier (a path holds names).
    if (e instanceof OwWorldFileError) throw new CopyRefused(`Lantern cannot save a copy of this world: ${e.message} Nothing was saved.`);
    throw e;
  }
}

/** Hand the file to the phone: the share sheet where there is one (Save to Files), else a download. */
export async function saveFile(bytes: Uint8Array, name: string): Promise<'shared' | 'downloaded'> {
  const file = new File([bytes as BlobPart], name, { type: 'application/zip' });
  if (navigator.canShare?.({ files: [file] })) {
    await navigator.share({ files: [file], title: name });
    return 'shared';
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  return 'downloaded';
}

/** Open a world file as a world on this phone. Returns its id; an id already here is refused. */
/** Said for a file the SDK cannot read at all (damaged, cut short, not a zip), in place of its path-and-cause line. */
export const NOT_OPENABLE = 'That file is not a world Lantern can open.';

/** A file holding world.json, elements/ or spatial/ only in other capitals (the SDK's `name_case`). */
export const NAME_CASE = 'That file is not a world Lantern can open: it holds world.json, elements/ or spatial/ in other capitals, where the folder format names them in small letters.';

/** Said for a file whose world.json is there and cannot be read (the SDK's `worldFault`), never "it has none". */
export const WORLD_FAULT: Record<NonNullable<OwWorldFileError['worldFault']>, string> = {
  too_deep: "That file's world.json is nested too deep to read, so Lantern does not open it. Ask whoever sent it for a new copy.",
  not_json: "That file's world.json cannot be read, so Lantern does not open it. Ask whoever sent it for a new copy.",
  number_out_of_range: "That file's world.json holds a number too large to read, so Lantern does not open it. Ask whoever sent it for a new copy.",
};

export async function openWorldFile(bytes: Uint8Array): Promise<string> {
  let read: ReturnType<typeof readWorldFile>;
  try {
    read = readWorldFile(bytes);
  } catch (e) {
    if (e instanceof OwWorldFileError && e.worldFault) throw new Error(WORLD_FAULT[e.worldFault] ?? NOT_OPENABLE);
    if (e instanceof OwWorldFileError && e.reason === 'name_case') throw new Error(NAME_CASE);
    throw e instanceof OwWorldFileError && e.reason === 'not_openable' ? new Error(NOT_OPENABLE) : e;
  }
  if (await db.getWorldRecord(read.worldId)) {
    throw new Error(`"${read.name || 'This world'}" is already on this phone.`);
  }
  // One element per id. A file in its type's own folder beats a copy in the other one.
  const byId = new Map<string, { el: OwElement; home: boolean }>();
  for (const f of read.files) {
    const m = f.path.match(/^(elements|spatial)\/([a-z]+)\/[^/]+\.json$/);
    // Either folder is read: an earlier Lantern saved pins under elements/.
    if (!m || !isType(m[2])) continue;
    try {
      const body = JSON.parse(dec.decode(f.data)) as Record<string, unknown>;
      if (typeof body.id !== 'string') continue;
      schemaLinks(m[2], body);
      // A world folder's files carry no type: the folder names it.
      const home = folderOf(m[2]) === m[1];
      if (byId.get(body.id)?.home && !home) continue;
      // A stub from a file is trimmed as one from keel is (another tool may keep more on it; the stub gate, G4).
      byId.set(body.id, { el: fromWire({ ...body, type: m[2] } as OwElement), home });
    } catch {
      /* a file that is not JSON is skipped, as Atlas skips it */
    }
  }
  const elements = [...byId.values()].map((x) => x.el);
  const rec: db.WorldRecord = {
    id: read.worldId,
    name: read.name || 'Opened world',
    description: typeof read.world.description === 'string' ? read.world.description : undefined,
    timeNow: clockFrom(read.world as Record<string, unknown>).now,
    timeUnit: clockFrom(read.world as Record<string, unknown>).unit,
    names: (read.world as Record<string, unknown>).x_names,
    extensions: worldExtensionsOf(read.world),
    producer: producerLineOf(read.world),
    kind: 'local',
    count: elements.length,
    addedAt: new Date().toISOString(),
  };
  // A file's records and media are kept unread for its next copy (rule 6, OW-9); the reader hands
  // over every one.
  const part = (p: string) => read.files.filter((f) => f.path.startsWith(p)).map((f) => ({ path: f.path, data: f.data }));
  await db.applyElements(rec.id, elements);
  await db.putRecords(rec.id, part('records/'));
  await db.putMedia(rec.id, part('media/'));
  await db.putWorldRecord(rec);
  return rec.id;
}
