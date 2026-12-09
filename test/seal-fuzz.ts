// The seal fuzzer's driver: random sequences of what a person, the owner and keel do, run against a
// real WorldSession and the fake keel of test/seal-keel.ts, then read in keel's store. The suite is
// test/seal-fuzz.test.ts; the oracles (P, P-card, P-late, P-cap, PK, Q, L, O) are named in seal-keel.ts.
//
// A plant puts a known fault in, so a control can show the oracles still see it:
//   noseal     the PATCH goes out with its seal stripped (a build that sends none: P, PK)
//   reorder    an edit joins the element's oldest waiting row, not its last (Q)
//   hostblind  an edit never sees the element's host-refused row, so a fix never reaches it (L)
//   keepk      Keep mine takes the 412 copy's seal, not the row's own (P-card)
import 'fake-indexeddb/auto';
import { SealKeel, type Violation } from './seal-keel';

const store = new Map<string, string>();
Object.assign(globalThis, {
  window: globalThis,
  localStorage: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  },
});

const { openWorld, forgetSession, setBuildBehind, movedFields } = await import('../src/world');
const { setPin } = await import('../src/pin');
const db = await import('../src/db');
const { planWrites } = await import('../src/sortplan');
const { fixPlan, runWrites } = await import('../src/sortwrite');
const { cardRows, pairSides } = await import('../src/pairshown');
type Session = Awaited<ReturnType<typeof openWorld>>;
type Row = import('../src/db').OutboxRow;

export type Plant = 'noseal' | 'reorder' | 'hostblind' | 'keepk';
export { setBuildBehind };

// ---------- the world ----------

const TARGETS: Record<string, string> = { A1: 'ability', A2: 'ability', A3: 'ability', A4: 'ability', A5: 'ability', T1: 'trait', T2: 'trait', T3: 'trait', L1: 'location', L2: 'location', L3: 'location' };
const OF_TYPE: Record<string, string[]> = { ability: ['A1', 'A2', 'A3', 'A4', 'A5'], trait: ['T1', 'T2', 'T3'], location: ['L1', 'L2', 'L3'] };
/** Abilities only a fixed case seeds (past SEAL_HOLDS); the random runs never meet them. */
const EXTRA: Record<string, string> = { A6: 'ability', A7: 'ability', A8: 'ability', A9: 'ability', A10: 'ability' };
const FIELD_TARGET: Record<string, string> = { abilities: 'ability', traits: 'trait', location: 'location', element_id: 'location' };
const LINKS = new Set(['abilities', 'traits', 'location', 'element_id']);
const MULTIS = new Set(['abilities', 'traits']);

/**
 * The owner's world. The phone's member plays E1 (the owner granted it may change it: it may never
 * delete it) and made E2 and P1 (it may change and delete them), as keel's write rule reads them. E3, an
 * element of the owner's it may neither change nor delete, only where a fixed case asks for it.
 */
function seedWorld(keel: SealKeel, extra: boolean, stranger: boolean): void {
  for (const [id, type] of Object.entries(TARGETS)) keel.ownerPut({ id, type, name: id });
  if (extra) for (const [id, type] of Object.entries(EXTRA)) keel.ownerPut({ id, type, name: id });
  keel.played.add('E1');
  keel.madeByPhone.add('E2');
  keel.madeByPhone.add('P1');
  if (stranger) keel.ownerPut({ id: 'E3', type: 'character', name: 'E3', description: 'f0', abilities: [], traits: [], location: null });
  keel.ownerPut({ id: 'E1', type: 'character', name: 'E1', description: 'd0', abilities: ['A1', 'A2'], traits: ['T1'], location: 'L1' });
  keel.ownerPut({ id: 'E2', type: 'character', name: 'E2', description: 'e0', abilities: ['A3'], traits: ['T2', 'T3'], location: 'L3' });
  keel.ownerPut({ id: 'P1', type: 'pin', name: 'P1', element_type: 'location', element_id: 'L2', map: null });
}

// ---------- the steps ----------

export type Step =
  | { k: 'open'; el: string; f: string }
  | { k: 'save' | 'edit'; el: string; f: string; add?: string; rm?: string; set?: string | null; bad?: boolean }
  | { k: 'press' }
  | { k: 'fix'; rows: { el: string; f: string; add?: string }[] }
  | { k: 'run'; cut?: number }
  | { k: 'offline' | 'online' | 'pinOff' | 'pinOn' | 'poll' | 'pull' | 'flush' | 'promote' | 'demote' }
  | { k: 'owner'; el: string; f: string; add?: string; rm?: string; set?: string | null }
  | { k: 'hide' | 'unhide'; t: string }
  | { k: 'resolve'; el: string; how: 'mine' | 'theirs' | 'retry' | 'drop' }
  | { k: 'remove'; el: string };

export interface Seq {
  seed: number;
  hidden: string[];
  steps: Step[];
  /** Seed the extra abilities (a fixed case past SEAL_HOLDS). */
  extra?: boolean;
  /** Seed E3, which the phone's member may neither change nor delete. */
  stranger?: boolean;
  /** The shapes `genSeq` put into the random steps (`teach`), by name. */
  taught?: string[];
}

function rng(seed: number): () => number {
  let a = seed >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(r: () => number, xs: readonly T[]): T {
  return xs[Math.floor(r() * xs.length)];
}

const FIELDS: Record<string, string[]> = { E1: ['abilities', 'traits', 'location', 'description'], E2: ['abilities', 'traits', 'location', 'description'], P1: ['element_type', 'element_id'] };

/**
 * A sequence's focus: most steps meet one element and two of its fields, so rows and sheets collide.
 * And a swarm (Groce et al.): each sequence leaves some kinds of step out, so the others come thicker.
 */
interface Focus {
  el: string;
  fields: string[];
  off: Set<string>;
}

const WEIGHTS: [Step['k'], number][] = [
  ['edit', 14], ['open', 8], ['save', 10], ['press', 2], ['fix', 5], ['run', 5], ['offline', 5], ['online', 5], ['pinOff', 5], ['pinOn', 5],
  ['poll', 8], ['pull', 2], ['owner', 10], ['hide', 5], ['unhide', 9], ['promote', 1], ['demote', 1], ['resolve', 10], ['flush', 1],
];

function genStep(r: () => number, focus: Focus): Step {
  const el = r() < 0.75 ? focus.el : pick(r, ['E1', 'E1', 'E2', 'P1']);
  const f = el === focus.el && r() < 0.8 ? pick(r, focus.fields) : pick(r, FIELDS[el]);
  const target = (fld: string) => pick(r, OF_TYPE[FIELD_TARGET[fld]]);
  const weights = WEIGHTS.filter(([k]) => !focus.off.has(k));
  let x = r() * weights.reduce((n, [, w]) => n + w, 0);
  let k: Step['k'] = 'flush';
  for (const [kk, w] of weights) if ((x -= w) < 0) {
    k = kk;
    break;
  }
  switch (k) {
    case 'open':
      return { k, el, f };
    case 'save':
    case 'edit': {
      if (MULTIS.has(f)) return { k, el, f, ...(r() < 0.8 ? { add: target(f) } : {}), ...(r() < 0.35 ? { rm: target(f) } : {}) };
      if (LINKS.has(f)) return { k, el, f, set: r() < 0.8 ? target(f) : null };
      if (f === 'element_type') return { k, el, f, set: pick(r, ['location', 'character', 'ability']) };
      return { k, el, f, bad: r() < 0.25 };
    }
    case 'fix': {
      const n = r() < 0.5 ? 1 : 2;
      const rows: { el: string; f: string; add?: string }[] = [];
      for (let i = 0; i < n; i++) {
        const e = focus.el !== 'P1' && r() < 0.75 ? focus.el : pick(r, ['E1', 'E1', 'E2']);
        const ff = e === focus.el && r() < 0.7 ? pick(r, focus.fields.filter((x) => x !== 'location').concat(['description'])) : pick(r, ['abilities', 'traits', 'description']);
        rows.push(ff === 'description' ? { el: e, f: ff } : { el: e, f: ff, add: target(ff) });
      }
      return { k, rows };
    }
    case 'run':
      return r() < 0.4 ? { k, cut: 1 } : { k };
    case 'owner': {
      if (MULTIS.has(f)) return r() < 0.6 ? { k, el, f, add: target(f) } : { k, el, f, rm: target(f) };
      if (LINKS.has(f)) return { k, el, f, set: r() < 0.85 ? target(f) : null };
      if (f === 'element_type') return { k, el: 'P1', f: 'element_id', set: target('element_id') };
      return { k, el, f: r() < 0.7 ? 'description' : 'name' };
    }
    case 'hide':
    case 'unhide':
      return { k, t: pick(r, Object.keys(TARGETS)) };
    case 'resolve':
      return { k, el, how: pick(r, ['mine', 'theirs', 'retry', 'drop'] as const) };
    case 'press':
    case 'offline':
    case 'online':
    case 'pinOff':
    case 'pinOn':
    case 'poll':
    case 'pull':
    case 'flush':
    case 'promote':
    case 'demote':
      return { k };
  }
  return { k: 'flush' };
}

export function genSeq(seed: number, maxLen: number): Seq {
  const r = rng(seed);
  // The ids the three elements link to are hidden more often than the rest: they are where a seal matters.
  const hidden = Object.keys(TARGETS).filter((t) => r() < (['A1', 'A2', 'A3', 'T1', 'T2', 'T3', 'L1', 'L2', 'L3'].includes(t) ? 0.35 : 0.15));
  const len = 6 + Math.floor(r() * (maxLen - 5));
  const steps: Step[] = [];
  const fel = pick(r, ['E1', 'E1', 'E1', 'E2', 'P1']);
  const fs = FIELDS[fel];
  const f1 = pick(r, fs);
  // The swarm: every kind but the person's own edits may be left out of this sequence.
  const off = new Set(WEIGHTS.map(([k]) => k).filter((k) => k !== 'edit' && k !== 'save' && k !== 'open' && r() < 0.3));
  const focus: Focus = { el: fel, fields: [f1, pick(r, fs.filter((x) => x !== f1))], off };
  for (let i = 0; i < len; i++) steps.push(genStep(r, focus));
  return teachRefusedDelete(teachDelete(teach({ seed, hidden, steps }, fel), fel), fel);
}

/**
 * Shapes too long for the random steps to meet by chance, put into a few sequences at a random place.
 * They draw from a random stream of their own, so every sequence they leave alone is the one the
 * generator made before them.
 *   held-sheet-across-conflict: a text sheet held open while a link row meets a 412, a later edit of
 *   that link drawn from it, the sheet saved, then Keep mine (or Take theirs) on the row ahead.
 *   delete: the person deletes an element (`teachDelete`).
 */
export const TEACH_RATE = 0.03;

function teach(seq: Seq, fel: string): Seq {
  const t = rng(seq.seed * 104729 + 3);
  if (t() >= TEACH_RATE) return seq;
  const el = fel === 'P1' ? pick(t, ['E1', 'E2']) : fel;
  const b = pick(t, ['abilities', 'traits', 'location']);
  const target = () => pick(t, OF_TYPE[FIELD_TARGET[b]]);
  const linkEdit = (): Step => (MULTIS.has(b) ? { k: 'edit', el, f: b, add: target() } : { k: 'edit', el, f: b, set: target() });
  const keep = (s: Step, p = 0.85): Step[] => (t() < p ? [s] : []);
  const shape: Step[] = [
    ...keep({ k: 'promote' }, 0.15),
    { k: 'open', el, f: 'description' },
    { k: 'pinOff' },
    linkEdit(),
    ...keep(MULTIS.has(b) ? { k: 'owner', el, f: b, add: target() } : { k: 'owner', el, f: b, set: target() }),
    { k: 'owner', el, f: 'description' },
    ...keep({ k: 'poll' }),
    { k: 'pinOn' },
    linkEdit(),
    { k: 'save', el, f: 'description' },
    ...keep({ k: 'resolve', el, how: t() < 0.7 ? 'mine' : 'theirs' }),
  ];
  const at = Math.floor(t() * (seq.steps.length + 1));
  return { ...seq, steps: [...seq.steps.slice(0, at), ...shape, ...seq.steps.slice(at)], taught: ['held-sheet-across-conflict'] };
}

/** delete: the person deletes an element at a random place in the sequence (a stream of its own too). */
export const DELETE_RATE = 0.02;

function teachDelete(seq: Seq, fel: string): Seq {
  const t = rng(seq.seed * 7907 + 11);
  if (t() >= DELETE_RATE) return seq;
  const el = t() < 0.75 ? fel : pick(t, ['E1', 'E2', 'P1']);
  const at = Math.floor(t() * (seq.steps.length + 1));
  return { ...seq, steps: [...seq.steps.slice(0, at), { k: 'remove', el }, ...seq.steps.slice(at)], taught: [...(seq.taught ?? []), 'delete'] };
}

/**
 * refused-delete: edits of an element wait (no PIN), then Delete; with the PIN keel refuses the delete
 * (a member below co-builder deletes only what it made), so the edits must come back and go (D).
 */
export const REFUSED_DELETE_RATE = 0.02;

function teachRefusedDelete(seq: Seq, fel: string): Seq {
  const t = rng(seq.seed * 6151 + 29);
  if (t() >= REFUSED_DELETE_RATE) return seq;
  const el = t() < 0.75 ? fel : pick(t, ['E1', 'E2', 'P1']);
  const anEdit = (): Step => {
    const f = pick(t, FIELDS[el]);
    if (MULTIS.has(f)) return { k: 'edit', el, f, add: pick(t, OF_TYPE[FIELD_TARGET[f]]) };
    if (LINKS.has(f)) return { k: 'edit', el, f, set: pick(t, OF_TYPE[FIELD_TARGET[f]]) };
    if (f === 'element_type') return { k: 'edit', el, f, set: pick(t, ['location', 'character', 'ability']) };
    return { k: 'edit', el, f };
  };
  const shape: Step[] = [{ k: 'pinOff' }, anEdit(), ...(t() < 0.6 ? [anEdit()] : []), { k: 'remove', el }, ...(t() < 0.5 ? [{ k: 'poll' } as Step] : []), { k: 'pinOn' }];
  const at = Math.floor(t() * (seq.steps.length + 1));
  return { ...seq, steps: [...seq.steps.slice(0, at), ...shape, ...seq.steps.slice(at)], taught: [...(seq.taught ?? []), 'refused-delete'] };
}

// ---------- running one sequence ----------

let worldN = 0;
const CUT = new Error('cut');

interface Sheet {
  id: string;
  f: string;
  start: unknown;
  base: Row['base'];
  seal: string | null;
  /** The ids the phone's copies left out of the field as the sheet opened (P's class). */
  lo: Set<string>;
  /** The seals of the copies the phone held as the sheet opened. */
  seals: unknown[];
  /** The draw's place among the phone's shows, after its own (S). */
  at: number;
}

/** The columns a card's row shows: a Pin's pair both, any other field itself. */
const cardColumns = (f: string): string[] => (f === 'element_type' || f === 'element_id' ? ['element_type', 'element_id'] : [f]);

/** One draw's record for P: what the copies left out, and the copies' seals. */
interface Draw {
  lo: Set<string>;
  seals: unknown[];
}

function fmtRow(r: Row): string {
  const seal = 'seal' in r ? ` seal=${r.seal ?? 'null'}` : '';
  const vals = Object.entries(r.values).map(([k, v]) => `${k}:${JSON.stringify(v)}`).join(' ');
  return `#${r.seq}${r.op === 'patch' ? '' : ' ' + r.op}{${vals}${r.photo ? ' photo' : ''}} ${r.state}${r.keepsText ? '+text' : ''}${r.lateBase ? ' late' : r.base ? ` base@${r.base.change_seq}` : ''}${seal}`;
}

/** The PATCH as a build that sends no seal would put it on the wire (the P control). */
function withoutSeal(f: typeof fetch): typeof fetch {
  return (input, init = {}) => {
    if ((init.method ?? 'GET').toUpperCase() === 'PATCH' && typeof init.body === 'string') {
      const body = JSON.parse(init.body) as Record<string, unknown>;
      delete body.left_out_seal;
      init = { ...init, body: JSON.stringify(body) };
    }
    return f(input, init);
  };
}

export interface RunOpts {
  trace?: boolean;
  plant?: Plant;
}

export async function runSeq(seq: Seq, opts: RunOpts = {}): Promise<{ violations: Violation[]; log: string[]; cards: string[]; pin: string; stats: { patches: number; cards: number; refused: number; plans: number; deletes: number } }> {
  const trace = !!opts.trace;
  const plant = opts.plant;
  const keel = new SealKeel();
  keel.trace = trace;
  globalThis.fetch = (plant === 'noseal' ? withoutSeal(keel.fetch as typeof fetch) : keel.fetch) as typeof fetch;
  seedWorld(keel, !!seq.extra, !!seq.stranger);
  for (const t of seq.hidden) keel.hidden.add(t);
  const log = keel.log;
  const id = `fz-${++worldN}`;
  await db.putWorldRecord({ id, name: 'Fake world', kind: 'online', apiKey: 'ow_w_' + 'a'.repeat(40), keyKind: 'write', addedAt: '' });
  forgetSession(id);
  const s = await openWorld(id);
  const internals = s as unknown as { lastRowFor: (id: string) => Row | undefined; rebuild: () => void };
  if (plant === 'reorder') {
    internals.lastRowFor = (eid: string) => {
      const rows = s.outbox.filter((r) => r.id === eid).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
      return rows.find((r) => r.state === 'waiting') ?? rows[rows.length - 1];
    };
  }
  setPin(s.rec, keel.pin);
  await s.pull();

  // Every edit() call is one of the person's acts, numbered in the order made (Q's intents).
  let intent = 0;
  /** The edits waiting in the outbox when a Delete was pressed (D). */
  const atDelete: { id: string; f: string; n: number; value: unknown }[] = [];
  // Let it go, on any row but a delete: the person's choice over its values (D).
  const origDrop = s.drop.bind(s);
  s.drop = async (row, theirs) => {
    if (row.op !== 'delete') for (const [f, v] of Object.entries(row.values)) keel.choose(row.id, f, v);
    return origDrop(row, theirs);
  };
  let drawCtx: Draw | null = null;
  const planDraws = new Map<string, Draw>();
  // S: the draw's tick for the edit being saved (a sheet's open), and for each plan field's fixing.
  let atCtx: number | undefined;
  const planAt = new Map<string, number>();
  const origEdit = s.edit.bind(s);
  s.edit = async (eid, values, base, seal, photo) => {
    const n = ++intent;
    for (const [f, v] of Object.entries(values)) {
      keel.intend(eid, f, v, n);
      const lf = f === 'element_type' ? 'element_id' : f;
      const d = drawCtx ?? planDraws.get(`${eid}.${lf}`);
      if (d) keel.intendDraw(n, lf, d.lo, d.seals);
      const at = atCtx ?? planAt.get(`${eid}.${f}`);
      if (at !== undefined) keel.intendAt(n, f, at);
    }
    drawCtx = null;
    atCtx = undefined;
    if (trace) log.push(`    edit#${n}(${eid}, ${JSON.stringify(values)}, seal=${seal ?? 'null'}) on: ${snapshot()}`);
    const blind = plant === 'hostblind' ? s.outbox.filter((r) => r.id === eid && r.state === 'refused' && r.keepsText) : [];
    if (blind.length) s.outbox = s.outbox.filter((r) => !blind.includes(r));
    try {
      return await origEdit(eid, values, base, seal, photo);
    } finally {
      if (blind.length) {
        s.outbox = [...s.outbox, ...blind].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
        internals.rebuild();
      }
    }
  };

  const sheets: Sheet[] = [];
  let plan: { plan: ReturnType<typeof fixPlan>; notes: string[]; step?: number } | null = null;
  const ret: Violation[] = keel.violations;
  /** What each conflict card said for a Pin's moved pair column as Keep mine was pressed (ids as names). */
  const cards: string[] = [];
  /** Proof of life for the random run's floor: conflict cards answered, sort plans run. */
  let answered = 0;
  let plansRun = 0;

  // For P's class: the seals of every copy the phone holds of the element as it draws a field.
  const copySeals = (eid: string): unknown[] => [s.serverCopy(eid)?.left_out_seal, ...s.outbox.filter((r) => r.id === eid).map((r) => r.base?.left_out_seal)];
  const noteCopies = (eid: string, f: string): Set<string> => keel.noteLeftOut(eid, f, copySeals(eid));

  const openSheet = (eid: string, f: string): Sheet | null => {
    // As the app's sheets do: the values from the view as the sheet opens, never the page as last drawn
    // (a held redraw can leave it older than the outbox), and the seal in the same read.
    const el = s.get(eid) as Record<string, unknown> | undefined;
    if (!el) return null;
    const start = el[f];
    const sh: Sheet = { id: eid, f, start, base: s.serverCopy(eid), seal: s.writeSeal(eid, f), lo: new Set(), seals: copySeals(eid), at: 0 };
    if (LINKS.has(f)) keel.draw(eid, f, start);
    keel.showValue(eid, f, start);
    // A Pin's type sheet shows the pair's target too.
    if (f === 'element_type') keel.showValue(eid, 'element_id', el.element_id);
    sh.at = keel.tick;
    sh.lo = noteCopies(eid, f === 'element_type' ? 'element_id' : f);
    // A Pin's type is text to the SDK and a link column to keel: its sheet is read beside the pair's id.
    if (f === 'element_type') keel.draw(eid, 'element_id', el.element_id);
    sheets.push(sh);
    if (trace) log.push(`    sheet ${eid}.${f} drew ${JSON.stringify(start)} base@${sh.base?.change_seq} seal=${sh.seal ?? 'null'}`);
    return sh;
  };

  const saveSheet = async (st: Extract<Step, { k: 'save' | 'edit' }>, i: number, text?: string, which?: Sheet) => {
    const at = which ? sheets.indexOf(which) : sheets.findIndex((x) => x.id === st.el && x.f === st.f);
    if (at < 0) return;
    const sh = sheets.splice(at, 1)[0];
    let value: unknown;
    if (MULTIS.has(sh.f)) {
      let chosen = Array.isArray(sh.start) ? (sh.start as unknown[]).map(String) : [];
      if (st.rm && chosen.includes(st.rm)) chosen = chosen.filter((x) => x !== st.rm);
      const pool = s.ofType(FIELD_TARGET[sh.f]).map((e) => e.id);
      if (st.add && pool.includes(st.add) && !chosen.includes(st.add)) chosen = [...chosen, st.add];
      value = chosen;
    } else if (LINKS.has(sh.f)) {
      if (st.set === null) {
        if (!sh.start) return; // "Clear it" shows only when a target is chosen
        value = null;
      } else {
        const pool = s.ofType(FIELD_TARGET[sh.f]).map((e) => e.id);
        if (!st.set || !pool.includes(st.set) || st.set === sh.start) return;
        value = st.set;
      }
    } else if (sh.f === 'element_type') {
      value = st.set;
    } else {
      value = text ?? `p${i}${st.bad ? ' BAD' : ''}`;
    }
    try {
      drawCtx = { lo: sh.lo, seals: sh.seals };
      atCtx = sh.at;
      await s.edit(sh.id, { [sh.f]: value }, sh.base, sh.seal);
    } catch (e) {
      if (trace) log.push(`    edit threw: ${(e as Error).message}`);
    }
  };

  const quiesce = async () => {
    await s.flush();
  };

  // Keep mine: the conflict screen showed each moved field's current value beside the person's own.
  const keepMine = (row: Row) => {
    const moved = movedFields(row, row.current!);
    // PK: what the row's own copy left out of a moved field and is still hidden as Keep mine is pressed.
    const own = keel.opened(row.id, row.seal);
    const watch = new Map<string, Set<string>>();
    for (const f of moved) watch.set(f === 'element_type' ? 'element_id' : f, new Set());
    for (const p of own) {
      const [pf, x] = p.split(':');
      if (watch.has(pf) && keel.role === 'contributor' && keel.hidden.has(x)) watch.get(pf)!.add(x);
    }
    for (const [f, xs] of watch) keel.watchKeep(row.id, f, xs);
    for (const f of moved) if (LINKS.has(f)) keel.shownInConflict(row.id, f, row.current![f]);
    for (const f of moved) for (const g of cardColumns(f)) keel.showValue(row.id, g, row.current![g]);
    // The card shows a Pin's moved type with its target (src/pairshown.ts).
    if (moved.includes('element_type')) keel.shownInConflict(row.id, 'element_id', row.current!.element_id);
    record(row, moved, 'mine');
    judgeCard(row, moved);
    answered++;
    if (plant === 'keepk') row.seal = typeof row.current?.left_out_seal === 'string' ? row.current.left_out_seal : null;
    return s.resolve(row, moved);
  };

  // What the card drew for a Pin's pair, one row per pair (the view's own rule), and the choice made.
  const record = (row: Row, moved: string[], choice: string) => {
    for (const f of cardRows(moved)) {
      const sides = pairSides(f, row.values, row.current!, (x) => x);
      if (sides) cards.push(`${row.id}.${f} ${choice}: Yours ${sides.yours} | Changed elsewhere ${sides.theirs}`);
    }
  };

  // S: a card whose every moved field only this person's own writes moved since its draw.
  const judgeCard = (row: Row, moved: string[]) => {
    if (keel.needlessCard(row.id, row.values, moved, row.type)) ret.push({ rule: 'S', key: `${row.id}.${moved.join('+')}`, what: `a card moved only by this person's own writes: ${fmtRow(row)}` });
  };

  // Take theirs: the same card was on the screen (O reads what it showed).
  const takeTheirs = (row: Row) => {
    const moved = movedFields(row, row.current!);
    for (const f of moved) for (const g of cardColumns(f)) keel.showValue(row.id, g, row.current![g]);
    record(row, moved, 'theirs');
    judgeCard(row, moved);
    answered++;
    for (const f of moved) keel.choose(row.id, f, row.values[f]);
    return s.resolve(row, []);
  };

  const snapshot = () => s.outbox.slice().sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)).map(fmtRow).join(' | ') || '(empty)';

  const doStep = async (st: Step, i: number) => {
    switch (st.k) {
      case 'open':
        openSheet(st.el, st.f);
        break;
      case 'save':
        await saveSheet(st, i);
        break;
      case 'edit':
        // A sheet opened and saved at once (most edits): its values, base and seal read as it opens.
        {
          const sh = openSheet(st.el, st.f);
          if (sh) await saveSheet({ ...st, k: 'save' }, i, undefined, sh);
        }
        break;
      case 'press':
        // A press holds the page's redraw; a sheet reads the view as it opens, so nothing here reads the page.
        break;
      case 'fix': {
        if (plan) break;
        const ticked = st.rows.map((row, j) => {
          const tg = { id: row.el, type: 'character', name: row.el };
          return row.f === 'description'
            ? { key: String(j), row: { kind: 'add_to' as const, source_line: '', target: tg, field: 'description', value: `n${i}` } }
            : { key: String(j), row: { kind: 'link' as const, source_line: '', target: tg, field: row.f, value_id: row.add! } };
        });
        const ctx = {
          base: (x: string) => s.serverCopy(x),
          waitsOnYou: (x: string) => [...s.pending(x).values()].some((r) => r.state === 'needs-you' || r.state === 'gone'),
          seal: (x: string, f: string) => s.writeSeal(x, f),
        };
        let planned;
        try {
          planned = planWrites(ticked, (x) => s.get(x), undefined, ctx);
        } catch {
          break;
        }
        if (planned.skipped.length || !planned.writes.length) {
          if (trace) log.push(`    plan not fixed: ${planned.skipped.map((x) => x.reason).join('; ') || 'nothing'}`);
          break;
        }
        for (const w of planned.writes) {
          if (w.op !== 'edit') continue;
          for (const f of Object.keys(w.values)) {
            keel.showValue(w.id, f, s.get(w.id)?.[f]);
            planAt.set(`${w.id}.${f}`, keel.tick);
            if (LINKS.has(f)) keel.draw(w.id, f, s.get(w.id)?.[f]), planDraws.set(`${w.id}.${f}`, { lo: noteCopies(w.id, f), seals: copySeals(w.id) });
          }
        }
        plan = { plan: fixPlan(planned.writes), notes: [], step: 0 };
        if (trace) log.push(`    plan fixed: ${JSON.stringify(plan.plan.map((w) => (w.op === 'edit' ? { id: w.id, values: w.values, base: w.base?.change_seq, seal: w.seal } : w)))}`);
        break;
      }
      case 'run': {
        if (!plan) break;
        const k = plan;
        const stopAt = st.cut === undefined ? Infinity : (k.step ?? 0) + st.cut;
        try {
          plansRun++;
          await runWrites(s, k, () => {
            if ((k.step ?? 0) >= stopAt) throw CUT;
          });
          plan = null;
        } catch (e) {
          if (e !== CUT && trace) log.push(`    run threw: ${(e as Error).message}`);
          if (trace && e === CUT) log.push(`    run cut at step ${k.step}`);
        }
        break;
      }
      case 'offline':
        keel.offline = true;
        break;
      case 'online':
        keel.offline = false;
        break;
      case 'pinOff':
        setPin(s.rec, undefined);
        break;
      case 'pinOn':
        setPin(s.rec, keel.pin);
        break;
      case 'poll':
        await s.pull(true);
        break;
      case 'pull':
        await s.pull();
        break;
      case 'flush':
        break;
      case 'promote':
        if (keel.role !== 'co_builder') (keel.role = 'co_builder'), keel.epoch++;
        break;
      case 'demote':
        if (keel.role !== 'contributor') (keel.role = 'contributor'), keel.epoch++;
        break;
      case 'owner': {
        const el = keel.els.get(st.el);
        if (!el) break;
        const next: Record<string, unknown> = { ...el };
        if (st.f === 'description' || st.f === 'name') next[st.f] = `o${i}`;
        else if (MULTIS.has(st.f)) {
          const cur = (el[st.f] as string[]) ?? [];
          if (st.add) next[st.f] = cur.includes(st.add) ? cur : [...cur, st.add];
          if (st.rm) next[st.f] = cur.filter((x) => x !== st.rm);
        } else if (st.f === 'element_id') {
          next.element_type = st.set ? TARGETS[st.set] : '';
          next.element_id = st.set ?? null;
        } else next[st.f] = st.set ?? null;
        keel.ownerPut(next as never);
        break;
      }
      case 'hide':
        if (!keel.hidden.has(st.t)) keel.hidden.add(st.t), keel.epoch++;
        break;
      case 'unhide':
        if (keel.hidden.has(st.t)) keel.hidden.delete(st.t), keel.epoch++;
        break;
      case 'remove':
        // Delete, after its warning: queued like any change, sent in order.
        // The edits a delete lets go: the values of the element's rows not being sent, each named by the
        // newest edit that saved it.
        for (const r of s.outbox.filter((x) => x.id === st.el && x.op !== 'delete' && x.state !== 'sending')) {
          for (const [f, v] of Object.entries(r.values)) {
            const n = keel.lastIntent.get(`${st.el}.${f}|${JSON.stringify(v ?? null)}`);
            if (n !== undefined) atDelete.push({ id: st.el, f, n, value: v });
          }
        }
        try {
          await s.remove(st.el);
        } catch (e) {
          if (trace) log.push(`    remove threw: ${(e as Error).message}`);
        }
        break;
      case 'resolve': {
        const row = s.outbox.filter((r) => r.id === st.el && r.state !== 'waiting' && r.state !== 'sending').sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))[0];
        if (!row) break;
        try {
          if (row.state === 'needs-you' && row.current) {
            if (st.how === 'mine' || st.how === 'retry') await keepMine(row);
            else await takeTheirs(row);
          } else if (row.state === 'refused') {
            if (st.how === 'retry' || st.how === 'mine') await s.retryRefused(row);
            else await s.drop(row);
          } else if (row.state === 'gone') await s.drop(row);
        } catch (e) {
          if (trace) log.push(`    resolve threw: ${(e as Error).message}`);
        }
        break;
      }
    }
  };

  const desc = (st: Step) => {
    const { k, ...rest } = st as Record<string, unknown>;
    return `${k} ${Object.keys(rest).length ? JSON.stringify(rest) : ''}`.trim();
  };

  for (let i = 0; i < seq.steps.length; i++) {
    const st = seq.steps[i];
    if (trace) log.push(`${i}. ${desc(st)}`);
    await doStep(st, i);
    await quiesce();
    if (trace) log.push(`    outbox: ${snapshot()}`);
  }

  // ---------- the quiet end: online, everything settled or let go ----------
  const r = rng(seq.seed * 7919 + 17);
  if (trace) log.push(`-- end`);
  keel.offline = false;
  setPin(s.rec, keel.pin);
  await s.pull(true);
  await quiesce();
  if (plan) {
    if (r() < 0.7) {
      if (trace) log.push(`end: finish the plan`);
      await doStep({ k: 'run' }, 900);
    } else if (trace) log.push(`end: let the plan go`);
    plan = null;
  }
  for (const sh of [...sheets]) {
    if (r() < 0.5) {
      if (trace) log.push(`end: save the open sheet ${sh.id}.${sh.f}`);
      await saveSheet({ k: 'save', el: sh.id, f: sh.f, add: pick(r, OF_TYPE[FIELD_TARGET[sh.f] ?? 'ability'] ?? ['A1']), set: sh.f === 'element_type' ? 'location' : pick(r, OF_TYPE[FIELD_TARGET[sh.f] ?? 'location'] ?? ['L1']) }, 901);
    } else sheets.splice(sheets.indexOf(sh), 1);
  }
  await quiesce();
  const fixes = new Map<number, number>();
  const retried = new Set<number>();
  for (let it = 0; it < 40 && s.outbox.length; it++) {
    await s.pull(true);
    await quiesce();
    const row = s.outbox.filter((x) => x.state !== 'waiting' && x.state !== 'sending').sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))[0];
    if (!row) continue;
    if (trace) log.push(`end: ${fmtRow(row)}`);
    if (row.state === 'needs-you' && row.current) {
      if (r() < 0.5) await keepMine(row);
      else await takeTheirs(row);
    } else if (row.state === 'refused' && row.keepsText) {
      const bad = Object.keys(row.values).find((f) => /BAD/.test(String(row.values[f])));
      const n = fixes.get(row.seq!) ?? 0;
      if (bad && n < 2) {
        fixes.set(row.seq!, n + 1);
        if (n === 1) ret.push({ rule: 'L', key: `${row.id}.${bad}`, what: `a fix to a host-refused text did not reach it: ${fmtRow(row)} :: ${snapshot()}` });
        const sh = openSheet(row.id, bad);
        if (sh) await saveSheet({ k: 'save', el: row.id, f: bad }, 902 + it, `fix${it}`, sh);
      } else if (!retried.has(row.seq!) && !bad) {
        retried.add(row.seq!);
        await s.retryRefused(row);
      } else {
        await s.drop(row);
      }
    } else if (row.state === 'refused' && !retried.has(row.seq!) && r() < 0.3) {
      retried.add(row.seq!);
      await s.retryRefused(row);
    } else {
      await s.drop(row);
    }
    await quiesce();
    if (trace) log.push(`    outbox: ${snapshot()}`);
  }
  if (s.outbox.length) ret.push({ rule: 'L', key: 'outbox', what: `never quiet: ${snapshot()}` });
  keel.checkQ();
  keel.checkD(atDelete);
  if (trace) log.push(`-- keel ends: ${['E1', 'E2', 'P1'].map((x) => `${x} ${keel.els.has(x) ? JSON.stringify(keel.show(keel.els.get(x)!)) : 'deleted'}`).join(' · ')}`);
  forgetSession(id);
  await db.removeWorld(id);
  const stats = { patches: keel.sent.length, cards: answered, refused: keel.hostRefusals, plans: plansRun, deletes: keel.deletes };
  return { violations: ret, log, cards, pin: keel.els.has('P1') ? `${keel.els.get('P1')!.element_type} ${keel.els.get('P1')!.element_id}` : 'deleted', stats };
}

/** Delta debugging: the smallest sequence (hidden set first, then steps) that still breaks `rule`. */
export async function shrink(seq: Seq, rule: string, opts: RunOpts = {}): Promise<Seq> {
  const fails = async (q: Seq) => (await runSeq(q, { plant: opts.plant })).violations.some((v) => v.rule === rule);
  let cur = seq;
  for (let changed = true; changed; ) {
    changed = false;
    for (const t of [...cur.hidden]) {
      const q = { ...cur, hidden: cur.hidden.filter((x) => x !== t) };
      if (await fails(q)) (cur = q), (changed = true);
    }
    for (let size = Math.max(1, Math.floor(cur.steps.length / 2)); size >= 1; size = Math.floor(size / 2)) {
      for (let at = 0; at + size <= cur.steps.length; ) {
        const q = { ...cur, steps: [...cur.steps.slice(0, at), ...cur.steps.slice(at + size)] };
        if (await fails(q)) (cur = q), (changed = true);
        else at += size;
      }
    }
  }
  return cur;
}

// ---------- fixed cases: each a sequence that once broke a rule, or the one a rule must keep ----------

export const CASES: Record<string, Omit<Seq, 'seed'> & { seed?: number }> = {
  // Keep mine on a Pin's type after its target, hidden at the 412, is shown.
  'pair-keep-mine-after-unhide': {
    hidden: ['L3'],
    steps: [{ k: 'owner', el: 'P1', f: 'element_id', set: 'L3' }, { k: 'edit', el: 'P1', f: 'element_type', set: 'character' }, { k: 'pinOff' }, { k: 'unhide', t: 'L3' }, { k: 'poll' }, { k: 'resolve', el: 'P1', how: 'mine' }, { k: 'pinOn' }],
  },
  // Seed 16156's pair form, shrunk, with its own seed (the quiet end reads it): the named give-up, Keep
  // mine after the owner added a link hidden and unhid it while the conflict waited.
  'seed-16156': {
    seed: 16156,
    hidden: ['L3'],
    steps: [{ k: 'owner', el: 'P1', f: 'element_id', set: 'L3' }, { k: 'edit', el: 'P1', f: 'element_type', set: 'character' }, { k: 'poll' }, { k: 'open', el: 'P1', f: 'element_type' }, { k: 'unhide', t: 'L3' }, { k: 'open', el: 'E1', f: 'traits' }],
  },
  // The row's copy left out A2; A2 is still hidden at Keep mine: kept.
  'keep-mine-still-hidden': {
    hidden: ['A2'],
    steps: [{ k: 'open', el: 'E1', f: 'abilities' }, { k: 'owner', el: 'E1', f: 'abilities', add: 'A5' }, { k: 'save', el: 'E1', f: 'abilities', add: 'A3' }, { k: 'pinOff' }, { k: 'resolve', el: 'E1', how: 'mine' }, { k: 'unhide', t: 'A2' }, { k: 'poll' }, { k: 'pinOn' }],
  },
  // A second sheet edit on a waiting row's values after an unhide.
  'second-edit-after-unhide': {
    hidden: ['A2'],
    steps: [{ k: 'pinOff' }, { k: 'open', el: 'E1', f: 'abilities' }, { k: 'save', el: 'E1', f: 'abilities', add: 'A3' }, { k: 'unhide', t: 'A2' }, { k: 'poll' }, { k: 'open', el: 'E1', f: 'abilities' }, { k: 'save', el: 'E1', f: 'abilities', add: 'A4' }, { k: 'pinOn' }],
  },
  // A 412 then Keep mine on a row made before an unhide.
  'keep-mine-on-row-before-unhide': {
    hidden: ['A2'],
    steps: [{ k: 'pinOff' }, { k: 'open', el: 'E1', f: 'abilities' }, { k: 'save', el: 'E1', f: 'abilities', add: 'A3' }, { k: 'owner', el: 'E1', f: 'abilities', add: 'A5' }, { k: 'unhide', t: 'A2' }, { k: 'poll' }, { k: 'open', el: 'E1', f: 'abilities' }, { k: 'save', el: 'E1', f: 'abilities', add: 'A4' }, { k: 'pinOn' }, { k: 'resolve', el: 'E1', how: 'mine' }],
  },
  // A fix to a host-refused text after a newer copy arrived.
  'host-fix-after-newer-copy': {
    hidden: [],
    steps: [{ k: 'open', el: 'E1', f: 'description' }, { k: 'save', el: 'E1', f: 'description', bad: true }, { k: 'owner', el: 'E1', f: 'name' }, { k: 'poll' }, { k: 'open', el: 'E1', f: 'description' }, { k: 'save', el: 'E1', f: 'description' }],
  },
  // The link sheet held open while its row settles after a widen; a 412 and Keep mine.
  'sheet-open-while-row-settles': {
    hidden: ['A2'],
    steps: [{ k: 'pinOff' }, { k: 'open', el: 'E1', f: 'abilities' }, { k: 'save', el: 'E1', f: 'abilities', add: 'A3' }, { k: 'unhide', t: 'A2' }, { k: 'poll' }, { k: 'open', el: 'E1', f: 'abilities' }, { k: 'pinOn' }, { k: 'owner', el: 'E1', f: 'name' }, { k: 'save', el: 'E1', f: 'abilities', add: 'A4' }, { k: 'resolve', el: 'E1', how: 'mine' }],
  },
  // The same through the sort: a plan fixed, its row settled, the plan run later.
  'plan-fixed-while-row-settles': {
    hidden: ['A2'],
    steps: [{ k: 'pinOff' }, { k: 'open', el: 'E1', f: 'abilities' }, { k: 'save', el: 'E1', f: 'abilities', add: 'A3' }, { k: 'unhide', t: 'A2' }, { k: 'poll' }, { k: 'fix', rows: [{ el: 'E1', f: 'abilities', add: 'A4' }] }, { k: 'pinOn' }, { k: 'run' }],
  },
  // A mixed edit carried ahead of a later row (offline rows, a stamp, the sort's mixed write).
  'mixed-write-ahead-of-later-row': {
    hidden: ['A2'],
    steps: [{ k: 'pinOff' }, { k: 'open', el: 'E1', f: 'abilities' }, { k: 'save', el: 'E1', f: 'abilities', add: 'A3' }, { k: 'open', el: 'E1', f: 'description' }, { k: 'save', el: 'E1', f: 'description' }, { k: 'owner', el: 'E1', f: 'name' }, { k: 'poll' }, { k: 'open', el: 'E1', f: 'traits' }, { k: 'save', el: 'E1', f: 'traits', add: 'T2' }, { k: 'open', el: 'E1', f: 'description' }, { k: 'save', el: 'E1', f: 'description' }, { k: 'fix', rows: [{ el: 'E1', f: 'description' }, { el: 'E1', f: 'abilities', add: 'A4' }] }, { k: 'run' }, { k: 'pinOn' }],
  },
  // A stopped fold puts a later row's text out of the refused row's reach.
  'stopped-fold-host-fix': {
    hidden: ['A2'],
    steps: [{ k: 'pinOff' }, { k: 'open', el: 'E1', f: 'abilities' }, { k: 'save', el: 'E1', f: 'abilities', add: 'A3' }, { k: 'open', el: 'E1', f: 'description' }, { k: 'save', el: 'E1', f: 'description', bad: true }, { k: 'owner', el: 'E1', f: 'name' }, { k: 'poll' }, { k: 'open', el: 'E1', f: 'traits' }, { k: 'save', el: 'E1', f: 'traits', add: 'T2' }, { k: 'open', el: 'E1', f: 'description' }, { k: 'save', el: 'E1', f: 'description' }, { k: 'pinOn' }, { k: 'open', el: 'E1', f: 'description' }, { k: 'save', el: 'E1', f: 'description' }],
  },
  // Chips from the page's held draw while the row settles: the sheet reads the view as it opens.
  'held-redraw-chips': {
    hidden: ['A2'],
    steps: [{ k: 'pinOff' }, { k: 'open', el: 'E1', f: 'abilities' }, { k: 'save', el: 'E1', f: 'abilities', add: 'A3' }, { k: 'unhide', t: 'A2' }, { k: 'poll' }, { k: 'press' }, { k: 'pinOn' }, { k: 'open', el: 'E1', f: 'abilities' }, { k: 'save', el: 'E1', f: 'abilities', add: 'A4' }],
  },
  // A Pin's element_type through the text sheet after a widen: the pair kept whole.
  'pin-type-after-widen': {
    hidden: ['L2'],
    steps: [{ k: 'open', el: 'P1', f: 'element_type' }, { k: 'unhide', t: 'L2' }, { k: 'poll' }, { k: 'save', el: 'P1', f: 'element_type', set: 'character' }],
  },
  // After the seal guard makes a row of its own, the next edit of the guarded row's field.
  'guarded-row-next-edit': {
    hidden: ['A2'],
    steps: [{ k: 'fix', rows: [{ el: 'E1', f: 'abilities', add: 'A3' }] }, { k: 'unhide', t: 'A2' }, { k: 'poll' }, { k: 'pinOff' }, { k: 'open', el: 'E1', f: 'description' }, { k: 'save', el: 'E1', f: 'description' }, { k: 'run' }, { k: 'open', el: 'E1', f: 'abilities' }, { k: 'save', el: 'E1', f: 'abilities', add: 'A4' }, { k: 'pinOn' }],
  },
  // A fold stopped by the seal guard; the fix joins the host row ahead of a later row.
  'guarded-fold-host-fix': {
    hidden: [],
    steps: [{ k: 'fix', rows: [{ el: 'E1', f: 'description' }] }, { k: 'owner', el: 'E1', f: 'name' }, { k: 'poll' }, { k: 'pinOff' }, { k: 'open', el: 'E1', f: 'description' }, { k: 'save', el: 'E1', f: 'description', bad: true }, { k: 'run' }, { k: 'pinOn' }, { k: 'open', el: 'E1', f: 'description' }, { k: 'save', el: 'E1', f: 'description' }],
  },
  // A field no row holds, drawn from a newer copy, sent under that copy's seal.
  'field-no-row-holds': {
    hidden: ['T3'],
    steps: [{ k: 'pinOff' }, { k: 'open', el: 'E1', f: 'abilities' }, { k: 'save', el: 'E1', f: 'abilities', add: 'A3' }, { k: 'owner', el: 'E1', f: 'abilities', add: 'A4' }, { k: 'owner', el: 'E1', f: 'traits', add: 'T3' }, { k: 'poll' }, { k: 'pinOn' }, { k: 'open', el: 'E1', f: 'traits' }, { k: 'save', el: 'E1', f: 'traits', add: 'T2' }, { k: 'unhide', t: 'T3' }, { k: 'poll' }, { k: 'resolve', el: 'E1', how: 'mine' }],
  },
  // The Q control's own road: a 412 row put back to waiting by Keep mine while a later row waits.
  'keep-mine-with-later-row': {
    hidden: [],
    steps: [{ k: 'open', el: 'E1', f: 'description' }, { k: 'owner', el: 'E1', f: 'description' }, { k: 'save', el: 'E1', f: 'description' }, { k: 'open', el: 'E1', f: 'description' }, { k: 'save', el: 'E1', f: 'description' }, { k: 'pinOff' }, { k: 'resolve', el: 'E1', how: 'mine' }, { k: 'open', el: 'E1', f: 'description' }, { k: 'save', el: 'E1', f: 'description' }, { k: 'pinOn' }],
  },
  // Keep mine after the 412's copy left out an id the row's own copy never held (the owner added it
  // hidden), shown before the resend goes.
  'keep-mine-after-unhide': {
    hidden: ['A4'],
    steps: [{ k: 'open', el: 'E1', f: 'abilities' }, { k: 'owner', el: 'E1', f: 'abilities', add: 'A4' }, { k: 'owner', el: 'E1', f: 'abilities', add: 'A5' }, { k: 'save', el: 'E1', f: 'abilities', add: 'A3' }, { k: 'pinOff' }, { k: 'unhide', t: 'A4' }, { k: 'poll' }, { k: 'resolve', el: 'E1', how: 'mine' }, { k: 'pinOn' }],
  },
  // The pair's 412 rule: the owner moves a Pin's target while a type edit waits on an older copy.
  'pair-type-over-moved-target': {
    hidden: ['L2'],
    steps: [{ k: 'edit', el: 'P1', f: 'element_id', set: 'L3' }, { k: 'unhide', t: 'L2' }, { k: 'owner', el: 'P1', f: 'element_id', set: 'L2' }, { k: 'edit', el: 'P1', f: 'element_type', set: 'character' }],
  },
  // A row made as a contributor, a promotion, then the send keeps what the copy left out.
  'row-before-promotion': {
    hidden: ['A2'],
    steps: [{ k: 'pinOff' }, { k: 'open', el: 'E1', f: 'abilities' }, { k: 'save', el: 'E1', f: 'abilities', add: 'A3' }, { k: 'promote' }, { k: 'poll' }, { k: 'pinOn' }],
  },
  // A sort plan split by seal (a waiting row under the older seal holds abilities); the owner changes the
  // second part's field after the plan is fixed: a card for it, never an overwrite.
  'split-plan-owner-text': {
    hidden: [],
    steps: [{ k: 'pinOff' }, { k: 'edit', el: 'E1', f: 'abilities', add: 'A3' }, { k: 'owner', el: 'E1', f: 'name' }, { k: 'poll' }, { k: 'fix', rows: [{ el: 'E1', f: 'abilities', add: 'A4' }, { el: 'E1', f: 'description' }] }, { k: 'pinOn' }, { k: 'owner', el: 'E1', f: 'description' }, { k: 'run' }],
  },
  // An id the phone drew once, then hidden; a row drawn from the copy that left it out; unhidden before
  // the send: the seal keeps it (a build that sends none drops it, an earlier draw notwithstanding).
  'drawn-then-hidden': {
    hidden: [],
    steps: [{ k: 'edit', el: 'E1', f: 'abilities', add: 'A1' }, { k: 'hide', t: 'A2' }, { k: 'poll' }, { k: 'pinOff' }, { k: 'edit', el: 'E1', f: 'abilities', add: 'A3' }, { k: 'unhide', t: 'A2' }, { k: 'poll' }, { k: 'pinOn' }],
  },
  // A sheet opened over this person's own conflict on the field: it shows their pending value, while the
  // copy holds the owner's later text. Their conflict let go, the new value must not write over it unseen.
  'sheet-over-own-conflict-owner-text': {
    hidden: [],
    steps: [{ k: 'owner', el: 'E1', f: 'description' }, { k: 'edit', el: 'E1', f: 'description' }, { k: 'owner', el: 'E1', f: 'description' }, { k: 'poll' }, { k: 'edit', el: 'E1', f: 'description' }, { k: 'resolve', el: 'E1', how: 'theirs' }],
  },
  // A link left out at the first read, seen after a promotion, changed and then cleared: the clear is
  // this person's own (the draw after the promotion showed it).
  'seen-after-promotion-then-cleared': {
    hidden: ['L1'],
    steps: [{ k: 'edit', el: 'E1', f: 'location', set: 'L1' }, { k: 'pinOff' }, { k: 'promote' }, { k: 'poll' }, { k: 'edit', el: 'E1', f: 'location', set: 'L2' }, { k: 'edit', el: 'E1', f: 'location', set: null }],
  },
  // A sheet opened before a sort plan's row on the same element, saved while that row is still sending:
  // the row lands during the new row's own write, and its text must never read as someone else's.
  'save-while-plan-row-lands': {
    hidden: [],
    steps: [{ k: 'open', el: 'E1', f: 'description' }, { k: 'open', el: 'E2', f: 'description' }, { k: 'fix', rows: [{ el: 'E2', f: 'abilities', add: 'A2' }, { el: 'E2', f: 'description' }] }],
    seed: 448,
  },
  // A Pin's target sheet held open while this person's own type edit lands, then saved: the type is
  // their own write, never a move of the pair (three shapes from the long run).
  'pair-own-type-lands-under-open-target': {
    seed: 221,
    hidden: [],
    steps: [{ k: 'open', el: 'P1', f: 'element_id' }, { k: 'edit', el: 'P1', f: 'element_type', set: 'ability' }],
  },
  'pair-own-type-lands-then-target-saved': {
    seed: 593,
    hidden: [],
    steps: [{ k: 'open', el: 'P1', f: 'element_id' }, { k: 'edit', el: 'P1', f: 'element_type', set: 'ability' }, { k: 'save', el: 'P1', f: 'element_id', set: 'L1' }],
  },
  'pair-own-type-lands-with-a-plan-let-go': {
    seed: 595,
    hidden: [],
    steps: [{ k: 'open', el: 'P1', f: 'element_id' }, { k: 'fix', rows: [{ el: 'E1', f: 'abilities', add: 'A4' }, { el: 'E2', f: 'traits', add: 'T1' }] }, { k: 'edit', el: 'P1', f: 'element_type', set: 'character' }],
  },
  // A Pin's pair is one card row: the row writes both columns, keel moved only the target.
  'pair-both-written-target-moved-mine': {
    hidden: [],
    steps: [{ k: 'pinOff' }, { k: 'edit', el: 'P1', f: 'element_type', set: 'character' }, { k: 'edit', el: 'P1', f: 'element_id', set: 'L3' }, { k: 'owner', el: 'P1', f: 'element_id', set: 'L1' }, { k: 'pinOn' }, { k: 'resolve', el: 'P1', how: 'mine' }],
  },
  'pair-both-written-target-moved-theirs': {
    hidden: [],
    steps: [{ k: 'pinOff' }, { k: 'edit', el: 'P1', f: 'element_type', set: 'character' }, { k: 'edit', el: 'P1', f: 'element_id', set: 'L3' }, { k: 'owner', el: 'P1', f: 'element_id', set: 'L1' }, { k: 'pinOn' }, { k: 'resolve', el: 'P1', how: 'theirs' }],
  },
  // The same with both columns moved by keel: still one row, and either side lands whole.
  'pair-both-moved-mine': {
    hidden: [],
    steps: [{ k: 'pinOff' }, { k: 'edit', el: 'P1', f: 'element_type', set: 'character' }, { k: 'edit', el: 'P1', f: 'element_id', set: 'L3' }, { k: 'owner', el: 'P1', f: 'element_id', set: 'L1' }, { k: 'owner', el: 'P1', f: 'element_type', set: 'ability' }, { k: 'pinOn' }, { k: 'resolve', el: 'P1', how: 'mine' }],
  },
  'pair-both-moved-theirs': {
    hidden: [],
    steps: [{ k: 'pinOff' }, { k: 'edit', el: 'P1', f: 'element_type', set: 'character' }, { k: 'edit', el: 'P1', f: 'element_id', set: 'L3' }, { k: 'owner', el: 'P1', f: 'element_id', set: 'L1' }, { k: 'owner', el: 'P1', f: 'element_type', set: 'ability' }, { k: 'pinOn' }, { k: 'resolve', el: 'P1', how: 'theirs' }],
  },
  // A description sheet held open while a traits row meets a 412; the next traits edit follows that row,
  // drawn from it (its If-Match stamp lowered to the row ahead's), on a newer copy that holds the owner's
  // text. The sheet's save must not join that row: its base holds text the sheet never showed.
  'sheet-held-across-conflict-joins-row-drawn-from-it': {
    hidden: [],
    steps: [
      { k: 'pinOff' }, { k: 'open', el: 'E1', f: 'description' }, { k: 'edit', el: 'E1', f: 'traits', add: 'T2' },
      { k: 'owner', el: 'E1', f: 'traits', add: 'T3' }, { k: 'owner', el: 'E1', f: 'description' }, { k: 'poll' }, { k: 'pinOn' },
      { k: 'edit', el: 'E1', f: 'traits', add: 'T3' }, { k: 'save', el: 'E1', f: 'description' }, { k: 'resolve', el: 'E1', how: 'mine' },
    ],
  },
  // The same row drawn from a row ahead, then Keep mine on its own card: its base is now the card's copy
  // whole, so a sheet opened before that copy must not join it either (a co-builder: no seal keeps them apart).
  'keep-mine-rebases-row-drawn-from-row-ahead': {
    hidden: [],
    steps: [
      { k: 'promote' }, { k: 'poll' }, { k: 'pinOff' }, { k: 'edit', el: 'E1', f: 'traits', add: 'T2' }, { k: 'owner', el: 'E1', f: 'traits', add: 'T3' },
      { k: 'poll' }, { k: 'pinOn' }, { k: 'edit', el: 'E1', f: 'traits', add: 'T3' }, { k: 'open', el: 'E1', f: 'description' }, { k: 'owner', el: 'E1', f: 'description' },
      { k: 'resolve', el: 'E1', how: 'theirs' }, { k: 'pinOff' }, { k: 'resolve', el: 'E1', how: 'mine' },
      { k: 'save', el: 'E1', f: 'description' }, { k: 'pinOn' },
    ],
  },
  // A Pin's type written as keel already holds it meets a 412 and settles with keel's copy, whose target
  // the owner moved; a target row behind it (drawn on an older copy) must still meet that move as a card.
  'pair-type-already-there-then-target-behind': {
    hidden: [],
    steps: [
      { k: 'pinOff' }, { k: 'open', el: 'P1', f: 'element_id' }, { k: 'owner', el: 'P1', f: 'name' }, { k: 'poll' },
      { k: 'edit', el: 'P1', f: 'element_type', set: 'location' }, { k: 'save', el: 'P1', f: 'element_id', set: 'L1' },
      { k: 'owner', el: 'P1', f: 'element_id', set: 'L3' }, { k: 'pinOn' }, { k: 'resolve', el: 'P1', how: 'theirs' },
    ],
  },
  // The same with the target sheet saved after the type settled.
  'pair-type-already-there-then-target-saved': {
    hidden: [],
    steps: [
      { k: 'open', el: 'P1', f: 'element_id' }, { k: 'owner', el: 'P1', f: 'name' }, { k: 'poll' }, { k: 'pinOff' },
      { k: 'edit', el: 'P1', f: 'element_type', set: 'location' }, { k: 'owner', el: 'P1', f: 'element_id', set: 'L3' }, { k: 'pinOn' },
      { k: 'save', el: 'P1', f: 'element_id', set: 'L1' }, { k: 'resolve', el: 'P1', how: 'theirs' },
    ],
  },
  // A co-builder (no seal): a description sheet held open across the owner's description, a name edit
  // the web host refuses on the newer copy, then the old sheet saved and the name fixed. The old sheet's
  // text must not go out on the refused row's newer base.
  'host-row-takes-older-sheet': {
    hidden: [],
    steps: [
      { k: 'promote' }, { k: 'poll' }, { k: 'open', el: 'E1', f: 'description' }, { k: 'owner', el: 'E1', f: 'description' }, { k: 'poll' },
      { k: 'edit', el: 'E1', f: 'name', bad: true }, { k: 'save', el: 'E1', f: 'description' }, { k: 'edit', el: 'E1', f: 'name' },
    ],
  },
  // The same, the old sheet saved while the name row still waits (a row of its own), then the refusal
  // and the fix: the fold must not take that row onto the refused row's newer base.
  'host-row-folds-older-sheet': {
    hidden: [],
    steps: [
      { k: 'promote' }, { k: 'poll' }, { k: 'open', el: 'E1', f: 'description' }, { k: 'owner', el: 'E1', f: 'description' }, { k: 'poll' },
      { k: 'pinOff' }, { k: 'edit', el: 'E1', f: 'name', bad: true }, { k: 'save', el: 'E1', f: 'description' }, { k: 'pinOn' },
      { k: 'edit', el: 'E1', f: 'name' },
    ],
  },
  // A contributor's Delete of an element the owner made, with two edits of it waiting: keel refuses the
  // delete, and the edits come back and land.
  'refused-delete-keeps-waiting-edits': {
    hidden: [],
    steps: [{ k: 'pinOff' }, { k: 'edit', el: 'E1', f: 'traits', add: 'T2' }, { k: 'edit', el: 'E1', f: 'description' }, { k: 'remove', el: 'E1' }, { k: 'pinOn' }],
  },
  // A Delete of an element the member may neither change nor delete, an edit of it waiting: keel refuses
  // the delete, the edit comes back, and keel refuses it too (it stays on the phone, refused).
  'refused-delete-of-what-it-may-not-change': {
    stranger: true,
    hidden: [],
    steps: [{ k: 'pinOff' }, { k: 'edit', el: 'E3', f: 'description' }, { k: 'remove', el: 'E3' }, { k: 'pinOn' }],
  },
  // A co-builder's Delete of the Character the member plays: keel refuses it (played), the edits come back.
  'co-builder-delete-of-a-played-character': {
    hidden: [],
    steps: [{ k: 'promote' }, { k: 'poll' }, { k: 'pinOff' }, { k: 'edit', el: 'E1', f: 'description' }, { k: 'remove', el: 'E1' }, { k: 'pinOn' }],
  },
  // A Pin deleted while an edit of it waits, by a co-builder: the edit is let go, the delete lands.
  'delete-behind-a-waiting-edit': {
    hidden: [],
    steps: [{ k: 'promote' }, { k: 'poll' }, { k: 'pinOff' }, { k: 'edit', el: 'P1', f: 'element_type', set: 'character' }, { k: 'remove', el: 'P1' }, { k: 'pinOn' }, { k: 'open', el: 'P1', f: 'element_id' }],
  },
  // Past SEAL_HOLDS: nine abilities left out, the seal names eight; a promotion before the save (so
  // none is hidden from the writer any more): the eight named are kept, the ninth is written as before.
  'past-seal-holds': {
    extra: true,
    hidden: ['A1', 'A2', 'A3', 'A4', 'A5', 'A7', 'A8', 'A9', 'A10'],
    steps: [
      { k: 'owner', el: 'E1', f: 'abilities', add: 'A3' }, { k: 'owner', el: 'E1', f: 'abilities', add: 'A4' }, { k: 'owner', el: 'E1', f: 'abilities', add: 'A5' },
      { k: 'owner', el: 'E1', f: 'abilities', add: 'A7' }, { k: 'owner', el: 'E1', f: 'abilities', add: 'A8' }, { k: 'owner', el: 'E1', f: 'abilities', add: 'A9' },
      { k: 'owner', el: 'E1', f: 'abilities', add: 'A10' }, { k: 'poll' }, { k: 'open', el: 'E1', f: 'abilities' }, { k: 'promote' },
      { k: 'save', el: 'E1', f: 'abilities', add: 'A6' },
    ],
  },
};
