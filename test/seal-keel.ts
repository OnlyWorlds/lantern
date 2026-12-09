// A fake keel for the seal fuzzer (test/seal-fuzz.ts), from keel's seal code: elements/left_out.py
// (the seal), elements/visibility.py `remerge_hidden` (the write's merge), elements/service.py's
// PATCH order (If-Match, validate_links with the viewer, then the merge). Everything else copies
// test/outbox.test.ts's FakeKeel answers (PIN, the web host's 403 page, the feed with a view epoch,
// 412 with `current`).
//
// One world. The owner writes straight into the store. The phone's person is a member below the
// owner (a contributor: a guest cannot edit in Lantern) until a promotion makes them a co-builder.
// What they are not served is every link id to an element hidden from them. The seal of a body
// names those (field, id) pairs, the empty set included, up to SEAL_HOLDS of them: past that keel's
// seal names SEAL_HOLDS of its own choosing (here a pick salted by the stamp, the same for the same
// copy) and the rest are written as they were before the seal existed.

export type El = Record<string, unknown> & { id: string; type: string; change_seq: number };

/** How many left-out ids one seal names (keel's `SEAL_HOLDS`). */
export const SEAL_HOLDS = 8;

/** keel's not_author sentence (service.NOT_AUTHOR_MESSAGE). */
const NOT_AUTHOR_MESSAGE = 'You can change only the elements you created in this world.';

/** FNV-1a, for the fake's pick of the ids a seal names past SEAL_HOLDS. */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

export const MULTI: Record<string, Record<string, string>> = {
  character: { abilities: 'ability', traits: 'trait' },
};
export const SINGLE: Record<string, Record<string, string>> = {
  character: { location: 'location' },
};
/** The generic pair (keel's generic_pairs): type column, id column. */
export const PAIR: Record<string, [string, string]> = { pin: ['element_type', 'element_id'] };

/**
 * P: an id the phone never drew, left out of a copy it held, dropped (the seal's promise).
 * P-card: the same, shown under "Changed elsewhere" before Keep mine dropped it.
 * P-late: a visible id lost to a late base or Keep mine (outside the seal; counted, never a failure).
 * P-cap: an id left out past SEAL_HOLDS, unnamed by the seal sent, dropped (keel's rule; counted).
 * PK: an id the row's own copy left out, still hidden at Keep mine, dropped.
 * Q: an older value of the person's landing after a newer one of theirs.
 * L: a fixed host refusal that never sends, or an outbox that never goes quiet.
 * S: a needless conflict card: every field it moved was moved only by the phone's own writes landing,
 *    no other writer having touched it since the draw that made the row's value (counted, never a failure).
 * O: a value another writer wrote to a field that is not a link (a text), overwritten by the phone
 *    with no conflict card shown for it and never drawn by the edit that wrote over it.
 * D: an edit of an element whose delete keel refused, waiting when Delete was pressed, that never
 *    landed and that the person never let go (Take theirs, Let it go), itself or by a newer edit of
 *    the field: lost with the delete keel refused.
 */
export interface Violation {
  rule: 'P' | 'P-card' | 'P-late' | 'P-cap' | 'PK' | 'Q' | 'L' | 'O' | 'S' | 'D';
  key: string;
  what: string;
}

export interface Landing {
  intent: number | null; // the person's edit() call that made the value; null when unknown or ambiguous
  by: 'phone' | 'owner';
  value: string;
  /** keel's stamp of the write. */
  at: number;
  /** Its place among the phone's draws and shows (S). */
  tick: number;
  /** The phone's: the value it sent (D). */
  sent?: string;
}

export class SealKeel {
  els = new Map<string, El>();
  /** Deleted elements, as the feed serves them (keel's tombstones). */
  tombs = new Map<string, { type: string; change_seq: number }>();
  seq = 0;
  epoch = 1;
  pin = '1234';
  offline = false;
  role: 'contributor' | 'co_builder' = 'contributor';
  /** Elements hidden from the phone's person. */
  hidden = new Set<string>();
  /** Every seal served: its element, the pairs it names, and every pair its copy left out (keel's is opaque; this one reads back). */
  private seals = new Map<string, { el: string; pairs: Set<string>; all: Set<string> }>();
  log: string[] = [];
  trace = false;

  // ---- what the oracles read ----
  /** (el.field) -> ids the phone drew at a sheet's open, a plan's fixing, or the conflict screen. */
  drawn = new Map<string, Set<string>>();
  /** (el.field) -> ids ever left out of a body served to the phone. */
  everLeftOut = new Map<string, Set<string>>();
  /** (el.field) -> ids a copy the phone held when it drew the field had left out (its copy's and its rows' bases' seals). */
  drawnLeftOut = new Map<string, Set<string>>();
  /** (el.field|id) removed by the owner at some point. */
  ownerRemoved = new Set<string>();
  /** (el.field) -> value key -> intent (or -1 when the same value was saved twice: ambiguous). */
  intents = new Map<string, Map<string, number>>();
  firstIntent = new Map<string, number>();
  /** (el.field|value key) -> the newest edit that saved the value (S). */
  lastIntent = new Map<string, number>();
  landings = new Map<string, Landing[]>();
  violations: Violation[] = [];
  /** Writes the web host refused (the random run's floor counts them). */
  hostRefusals = 0;
  /** Elements the phone's deletes removed. */
  deletes = 0;
  /** Elements the phone's own creates made (a member below co-builder may delete those). */
  madeByPhone = new Set<string>();
  /** The Character the phone's member plays, the owner having granted it may change it (may_change_character). */
  played = new Set<string>();
  /** Elements whose delete keel refused (D reads them). */
  refusedDeletes = new Set<string>();
  /** The PATCH bodies the phone sent, as they reached keel. */
  sent: { id: string; body: Record<string, unknown> }[] = [];

  note(s: string): void {
    if (this.trace) this.log.push(s);
  }

  static key(id: string, f: string): string {
    return `${id}.${f}`;
  }

  draw(id: string, f: string, value: unknown): void {
    const k = SealKeel.key(id, f);
    let set = this.drawn.get(k);
    if (!set) this.drawn.set(k, (set = new Set()));
    for (const v of Array.isArray(value) ? value : [value]) if (typeof v === 'string' && v) set.add(v);
  }

  /** At a draw: the ids the phone's copies of the element (the copy, each row's base) left out of field f. */
  noteLeftOut(id: string, f: string, sealTexts: unknown[]): Set<string> {
    const k = SealKeel.key(id, f);
    let all = this.drawnLeftOut.get(k);
    if (!all) this.drawnLeftOut.set(k, (all = new Set()));
    const set = new Set<string>();
    for (const t of sealTexts) {
      const s = typeof t === 'string' ? this.seals.get(t) : undefined;
      if (!s || s.el !== id) continue;
      for (const p of s.all) {
        const [pf, x] = p.split(':');
        if (pf === f) set.add(x), all.add(x);
      }
    }
    // P's class reads every id left out of a copy the phone held at this draw or an earlier one of the
    // field: a value drawn now may come from a row made on an older copy.
    // An id this draw's own copies left out is plain; one only an earlier draw's copies left out is
    // marked ~ (read as the seal's class unless a conflict screen showed it since).
    return new Set([...set, ...[...all].filter((x) => !set.has(x)).map((x) => '~' + x)]);
  }

  /** (el.field) -> ids the row's own copy left out, still hidden from the person when they pressed Keep mine. */
  keepWatch = new Map<string, Set<string>>();
  /** At each press of Keep mine on a field, the watch is that press's set (an empty one clears it). */
  watchKeep(id: string, f: string, xs: Set<string>): void {
    this.keepWatch.set(SealKeel.key(id, f), xs);
  }

  /** (el.field) -> ids a conflict screen showed under "Changed elsewhere" before the person kept theirs. */
  shown = new Map<string, Set<string>>();
  shownInConflict(id: string, f: string, value: unknown): void {
    const k = SealKeel.key(id, f);
    let set = this.shown.get(k);
    if (!set) this.shown.set(k, (set = new Set()));
    for (const v of Array.isArray(value) ? value : [value]) if (typeof v === 'string' && v) set.add(v);
  }

  /** intent n's draw: (field) -> the ids its copies left out, for P's class. */
  drawOf = new Map<string, Set<string>>();
  /** intent n's draw: (field) -> the seals of the copies the phone held then (P-cap reads it). */
  drawSeals = new Map<string, Set<unknown>>();
  intendDraw(n: number, f: string, leftOut: Set<string>, seals?: unknown[]): void {
    this.drawOf.set(`${n}|${f}`, leftOut);
    if (seals) this.drawSeals.set(`${n}|${f}`, new Set(seals));
  }

  /** A counter of the phone's draws and shows, so "shown before the draw" has an order (S). */
  tick = 0;
  /** intent n's draw: (field) -> the tick when its sheet opened or its plan was fixed (S). */
  drawTick = new Map<string, number>();
  intendAt(n: number, f: string, at: number): void {
    this.drawTick.set(`${n}|${f}`, at);
  }

  /**
   * S at a conflict card: every moved field (a pair's both columns) took a write of the phone's own
   * since the draw that made the row's value, and none from another writer. Such a card asks the person
   * about their own writes only.
   */
  needlessCard(id: string, values: Record<string, unknown>, moved: string[], type: string): boolean {
    if (!moved.length) return false;
    for (const f of moved) {
      const k = SealKeel.key(id, f);
      const vk = JSON.stringify(values[f] ?? null);
      // A value saved by two edits is judged by the newest of them: its draw is the latest the row's
      // value can have come from, so an own write landed before it is never read as one since.
      const one = this.intents.get(k)?.get(vk);
      const n = one === -1 ? this.lastIntent.get(`${k}|${vk}`) : one;
      const drawn = n !== undefined && n >= 0 ? this.drawTick.get(`${n}|${f}`) : undefined;
      if (drawn === undefined) return false;
      const cols = PAIR[type]?.includes(f) ? PAIR[type] : [f];
      const since = cols.flatMap((c) => this.landings.get(SealKeel.key(id, c)) ?? []).filter((l) => l.tick > drawn);
      if (!since.some((l) => l.by === 'phone') || since.some((l) => l.by === 'owner')) return false;
    }
    return true;
  }

  /** (el.field) -> every value the phone showed for the field (a sheet's open, a plan's fixing, a conflict card), with keel's stamp then (O). */
  shownValues = new Map<string, { v: string; at: number; tick: number }[]>();
  showValue(id: string, f: string, value: unknown): void {
    const k = SealKeel.key(id, f);
    let list = this.shownValues.get(k);
    if (!list) this.shownValues.set(k, (list = []));
    list.push({ v: JSON.stringify(value ?? null), at: this.seq, tick: ++this.tick });
  }

  /** O at the landing: a text another writer wrote, written over though the phone never showed it since. */
  private checkO(old: El, now: El, sent: Record<string, unknown>): void {
    const links = new Set([...this.linkFields(old.type), ...(PAIR[old.type] ? [PAIR[old.type][0]] : [])]);
    for (const f of Object.keys(sent)) {
      if (links.has(f)) continue;
      const k = SealKeel.key(old.id, f);
      const last = this.landings.get(k)?.at(-1);
      const was = JSON.stringify(old[f] ?? null);
      if (last?.by !== 'owner' || last.value !== was || was === JSON.stringify(now[f] ?? null)) continue;
      if (this.shownValues.get(k)?.some((d) => d.v === was && d.at >= last.at)) continue;
      this.violations.push({ rule: 'O', key: k, what: `the owner's ${was} written over by ${JSON.stringify(sent[f] ?? null)}, never shown on the phone` });
    }
  }

  intend(id: string, f: string, value: unknown, n: number): void {
    const k = SealKeel.key(id, f);
    let m = this.intents.get(k);
    if (!m) this.intents.set(k, (m = new Map()));
    const vk = JSON.stringify(value ?? null);
    m.set(vk, m.has(vk) && m.get(vk) !== n ? -1 : n);
    // P's class reads the first edit that sent this value (the oldest copy it can have come from).
    if (!this.firstIntent.has(`${k}|${vk}`)) this.firstIntent.set(`${k}|${vk}`, n);
    this.lastIntent.set(`${k}|${vk}`, n);
  }

  // ---- the store ----

  ownerPut(el: Omit<El, 'change_seq'>): El {
    const old = this.els.get(el.id);
    const full = { ...el, change_seq: ++this.seq } as El;
    this.els.set(el.id, full);
    if (old) {
      for (const f of this.linkFields(el.type)) {
        const was = this.idsOf(old, f);
        const now = new Set(this.idsOf(full, f));
        for (const x of was) if (!now.has(x)) this.ownerRemoved.add(`${SealKeel.key(el.id, f)}|${x}`);
      }
      for (const f of Object.keys(full)) {
        if (['id', 'type', 'change_seq'].includes(f)) continue;
        if (JSON.stringify(old[f] ?? null) !== JSON.stringify(full[f] ?? null)) this.land(el.id, f, full[f], 'owner');
      }
    }
    return full;
  }

  linkFields(type: string): string[] {
    return [...Object.keys(MULTI[type] ?? {}), ...Object.keys(SINGLE[type] ?? {}), ...(PAIR[type] ? [PAIR[type][1]] : [])];
  }

  idsOf(el: El, f: string): string[] {
    const v = el[f];
    return Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? [v] : [];
  }

  sees(id: string): boolean {
    return this.role === 'co_builder' || !this.hidden.has(id);
  }

  /** A body as the phone's person is served it: hidden link ids left out, sealed (keel's `redact` + `seal`). */
  served(el: El): El {
    if (this.role === 'co_builder') return { ...el };
    const out: El = { ...el };
    const pairs: string[] = [];
    for (const f of Object.keys(MULTI[el.type] ?? {})) {
      const v = (el[f] as string[] | undefined) ?? [];
      out[f] = v.filter((x) => this.sees(x));
      for (const x of v) if (!this.sees(x)) pairs.push(`${f}:${x}`);
    }
    for (const f of Object.keys(SINGLE[el.type] ?? {})) {
      const v = el[f];
      if (typeof v === 'string' && v && !this.sees(v)) {
        out[f] = null;
        pairs.push(`${f}:${v}`);
      }
    }
    const pair = PAIR[el.type];
    if (pair) {
      const [tcol, icol] = pair;
      const v = el[icol];
      if (typeof v === 'string' && v && !this.sees(v)) {
        out[tcol] = '';
        out[icol] = null;
        pairs.push(`${icol}:${v}`);
      }
    }
    pairs.sort();
    for (const p of pairs) {
      const [f, x] = p.split(':');
      const k = SealKeel.key(el.id, f);
      let set = this.everLeftOut.get(k);
      if (!set) this.everLeftOut.set(k, (set = new Set()));
      set.add(x);
      // A copy that leaves x out again: an earlier draw of x no longer counts as the phone's (P).
      this.drawn.get(k)?.delete(x);
    }
    // Past SEAL_HOLDS the seal names a pick of its own: the same for the same copy, salted by the stamp.
    const salt = `${el.id}@${el.change_seq}|`;
    const named = pairs.length <= SEAL_HOLDS ? pairs : [...pairs].sort((a, b) => hash(salt + a) - hash(salt + b) || (a < b ? -1 : 1)).slice(0, SEAL_HOLDS).sort();
    const text = `σ${el.id}@${el.change_seq}[${named.join(',')}]${pairs.length > named.length ? `+${pairs.length - named.length}` : ''}`;
    this.seals.set(text, { el: el.id, pairs: new Set(named), all: new Set(pairs) });
    out.left_out_seal = text;
    return out;
  }

  /** A pair its copy left out that the seal does not name (past SEAL_HOLDS). */
  unnamed(id: string, given: unknown, pair: string): boolean {
    const s = typeof given === 'string' ? this.seals.get(given) : undefined;
    return !!s && s.el === id && s.all.has(pair) && !s.pairs.has(pair);
  }

  /** keel's `opened`: the pairs a sent seal names for this element; empty for anything else. */
  opened(id: string, given: unknown): Set<string> {
    if (typeof given !== 'string') return new Set();
    const s = this.seals.get(given);
    return s && s.el === id ? s.pairs : new Set();
  }

  /** keel's `remerge_hidden` with replace=False, for the phone's writer. */
  remerge(old: El, fields: Record<string, unknown>, also: Set<string>): Record<string, unknown> {
    const out = { ...fields };
    const viewer = this.role === 'contributor';
    const hiddenNow = (x: string) => viewer && !this.sees(x);
    for (const f of Object.keys(MULTI[old.type] ?? {})) {
      if (!(f in fields)) continue;
      const oldIds = this.idsOf(old, f);
      const kept = oldIds.filter((x) => hiddenNow(x) || also.has(`${f}:${x}`));
      if (!kept.length) continue;
      const sent = Array.isArray(fields[f]) ? (fields[f] as string[]).map(String) : [];
      out[f] = [...sent, ...kept.filter((x) => !sent.includes(x))];
    }
    for (const f of Object.keys(SINGLE[old.type] ?? {})) {
      if (!(f in fields)) continue;
      const ov = old[f];
      if (typeof ov !== 'string' || !ov) continue;
      if (fields[f] !== null && fields[f] !== undefined) continue; // a new target stands
      if (also.has(`${f}:${ov}`) || hiddenNow(ov)) out[f] = ov;
    }
    const pair = PAIR[old.type];
    if (pair) {
      const [tcol, icol] = pair;
      if (tcol in fields || icol in fields) {
        const oet = old[tcol];
        const oid = old[icol];
        if (typeof oid === 'string' && oid && typeof oet === 'string' && oet) {
          if (fields[icol] === null || fields[icol] === undefined) {
            if (also.has(`${icol}:${oid}`) || hiddenNow(oid)) {
              out[tcol] = oet;
              out[icol] = oid;
            }
          }
        }
      }
    }
    return out;
  }

  // ---- the oracles ----

  private land(id: string, f: string, value: unknown, by: 'phone' | 'owner', sentValue?: unknown): void {
    const k = SealKeel.key(id, f);
    let list = this.landings.get(k);
    if (!list) this.landings.set(k, (list = []));
    let intent: number | null = null;
    if (by === 'phone') {
      const n = this.intents.get(k)?.get(JSON.stringify(sentValue ?? null));
      intent = n !== undefined && n >= 0 ? n : null;
    }
    list.push({ intent, by, value: JSON.stringify(value ?? null), at: this.seq, tick: ++this.tick, ...(by === 'phone' ? { sent: JSON.stringify(sentValue ?? null) } : {}) });
  }

  /** P at the landing that would lose an id: checked against what the phone drew before it. */
  private checkP(old: El, now: El, sent: Record<string, unknown>, seal: unknown): void {
    const id = old.id;
    const flag = (f: string, x: string, what: string) => {
      const k = SealKeel.key(id, f);
      const sf = f in sent ? f : PAIR[old.type]?.[0] && PAIR[old.type][0] in sent ? PAIR[old.type][0] : f;
      // "Never drew": no draw of the field showed x since the last copy served to the phone that left it
      // out (`served` clears it), so an id seen once, then hidden, is not seen by a later draw.
      if (this.drawn.get(k)?.has(x)) return;
      if (this.ownerRemoved.has(`${k}|${x}`)) return;
      // The seal's class: x was left out of a copy the phone held when it drew the value sent (its
      // edit's own draw when the sent value names one edit; else any draw of the field).
      const n = this.firstIntent.get(`${SealKeel.key(id, sf)}|${JSON.stringify(sent[sf] ?? null)}`);
      const own = n !== undefined ? this.drawOf.get(`${n}|${f}`) : undefined;
      // An id the conflict screen showed before Keep mine dropped it is the person's choice over a copy
      // that never held it (Keep mine keeps only what the row's own copy left out): P-late.
      // PK: Keep mine's own promise, read apart from P's class.
      if (this.keepWatch.get(k)?.has(x)) this.violations.push({ rule: 'PK', key: k, what: `${x} ${what} (left out of the row's own copy, hidden at Keep mine)` });
      const shown = this.shown.get(k)?.has(x);
      const sealClass = own ? own.has(x) || (own.has('~' + x) && !shown) : this.drawnLeftOut.get(k)?.has(x) && !shown;
      // P-card: left out of the row's own copy, then shown under "Changed elsewhere" before Keep mine
      // dropped it (what Keep mine under the 412 copy's seal would cost).
      const card = sealClass && shown && own?.has(x);
      // Past SEAL_HOLDS keel's seal names only some of what its copy left out: an unnamed id is written
      // as before the seal, so its loss is keel's rule, never the phone's. Decided after P and PK have
      // looked, and only under the seal of a copy the phone held at the draw: a wrong seal is never
      // excused by its own cap.
      const drawSeals = n !== undefined ? this.drawSeals.get(`${n}|${f}`) : undefined;
      if (sealClass && this.unnamed(id, seal, `${f}:${x}`) && (!drawSeals || drawSeals.has(seal))) {
        this.violations.push({ rule: 'P-cap', key: k, what: `${x} ${what} (left out, past the seal's ${SEAL_HOLDS})` });
        return;
      }
      this.violations.push({ rule: card ? 'P-card' : sealClass ? 'P' : 'P-late', key: k, what: `${x} ${what}` });
    };
    for (const f of Object.keys(MULTI[old.type] ?? {})) {
      const now_ = new Set(this.idsOf(now, f));
      for (const x of this.idsOf(old, f)) if (!now_.has(x)) flag(f, x, 'dropped from the list');
    }
    for (const f of Object.keys(SINGLE[old.type] ?? {})) {
      const ov = old[f];
      if (typeof ov === 'string' && ov && now[f] !== ov && (sent[f] === null || sent[f] === undefined)) flag(f, ov, 'cleared');
    }
    const pair = PAIR[old.type];
    if (pair) {
      const [tcol, icol] = pair;
      const oid = old[icol];
      if (typeof oid === 'string' && oid && (now[icol] !== oid || now[tcol] !== old[tcol]) && (sent[icol] === null || sent[icol] === undefined))
        flag(icol, oid, `pair broken: (${old[tcol]},${oid}) -> (${now[tcol]},${now[icol]})`);
    }
  }

  /** (el.field, value key) the person let go (Take theirs on the field, Let it go on a row holding it), or keel refused (D). */
  letGoByPerson: { k: string; vk: string }[] = [];
  choose(id: string, f: string, value: unknown): void {
    this.letGoByPerson.push({ k: SealKeel.key(id, f), vk: JSON.stringify(value ?? null) });
  }

  /** Edit n of id.f landed, or the person let it go, itself or through a newer edit of the field (D). */
  covered(id: string, f: string, n: number): boolean {
    const k = SealKeel.key(id, f);
    const newest = (vk: string) => this.lastIntent.get(`${k}|${vk}`) ?? -1;
    return (this.landings.get(k) ?? []).some((l) => l.by === 'phone' && l.sent !== undefined && newest(l.sent) >= n) || this.letGoByPerson.some((c) => c.k === k && newest(c.vk) >= n);
  }

  /** D at the end: the edits waiting when a delete keel refused was pressed, each landed or let go. */
  checkD(pending: { id: string; f: string; n: number; value: unknown }[]): void {
    // A value keel already holds as the phone is served it is not lost (a 412 that finds it there settles
    // the row with nothing sent).
    const same = (a: unknown, b: unknown) => JSON.stringify(Array.isArray(a) ? [...a].map(String).sort() : a ?? null) === JSON.stringify(Array.isArray(b) ? [...b].map(String).sort() : b ?? null);
    for (const p of pending) {
      if (!this.refusedDeletes.has(p.id) || !this.els.has(p.id) || this.covered(p.id, p.f, p.n)) continue;
      if (same(this.served(this.els.get(p.id)!)[p.f], p.value)) continue;
      this.violations.push({ rule: 'D', key: SealKeel.key(p.id, p.f), what: `edit #${p.n} lost with a delete keel refused` });
    }
  }

  /** Q at the end: no field ends on an older value of the person's after a newer one of theirs landed. */
  checkQ(): void {
    for (const [k, list] of this.landings) {
      const last = list[list.length - 1];
      if (!last || last.by !== 'phone' || last.intent === null) continue;
      const newer = list.slice(0, -1).find((l) => l.by === 'phone' && l.intent !== null && l.intent > last.intent!);
      if (newer) this.violations.push({ rule: 'Q', key: k, what: `ends on edit #${last.intent} ${last.value}, after edit #${newer.intent} ${newer.value} landed` });
    }
  }

  // ---- the wire ----

  json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }

  err(status: number, code: string, extra: Record<string, unknown> = {}, param: string | null = null): Response {
    return this.json(status, { error: { code, message: code, type: 'x', param }, ...extra });
  }

  hostPage(): Response {
    const html = `<!DOCTYPE html><html><head><title>Blocked</title></head><body><h1>Sorry, you have been blocked</h1></body></html>`;
    return new Response(html, { status: 403, headers: { 'content-type': 'text/html; charset=UTF-8' } });
  }

  private visibleEls(): El[] {
    return [...this.els.values()].filter((e) => this.sees(e.id));
  }

  fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    if (this.offline) throw new TypeError('Failed to fetch');
    const url = new URL(String(input));
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = new Headers(init.headers);
    const path = url.pathname.replace('/api/v2', '').replace(/\/+$/, '');
    // The web host in front of keel: text with BAD in a write's body never reaches keel.
    if (method !== 'GET' && /BAD/.test(String(init.body ?? ''))) {
      this.note(`  host refuses ${method} ${path} ${String(init.body)}`);
      this.hostRefusals++;
      return this.hostPage();
    }
    const sentPin = headers.get('API-Pin');
    if (sentPin && sentPin !== this.pin) return this.err(401, 'invalid_credentials', {}, 'API-Pin');
    if (method !== 'GET' && !sentPin) return this.err(401, 'invalid_credentials', {}, 'API-Pin');
    if (path === '/world') return this.json(200, { id: 'w1', name: 'Fake world' });
    if (path === '/me') return this.json(200, { role: this.role, character: null });
    if (path === '/changes') {
      const cur = (seq: number) => `${seq}:ffffffff:${this.epoch}`;
      if (url.searchParams.get('head') === 'true') return this.json(200, { head: this.seq, cursor: cur(this.seq), changes: [], has_more: false, epoch: this.epoch });
      const sinceRaw = url.searchParams.get('since');
      if (sinceRaw && sinceRaw.split(':')[2] !== String(this.epoch)) {
        this.note(`  feed: 409 resync_required`);
        return this.err(409, 'resync_required');
      }
      const since = Number((sinceRaw ?? '0').split(':')[0]);
      const changes = [
        ...this.visibleEls()
          .filter((e) => e.change_seq > since)
          .map((e) => ({ op: 'upsert', id: e.id, type: e.type, element: this.served(e), change_seq: e.change_seq })),
        ...[...this.tombs].filter(([, t]) => t.change_seq > since).map(([id, t]) => ({ op: 'delete', id, type: t.type, change_seq: t.change_seq })),
      ].sort((a, b) => a.change_seq - b.change_seq);
      return this.json(200, { cursor: changes.length || !sinceRaw ? cur(this.seq) : sinceRaw, changes, has_more: false, head: this.seq, epoch: this.epoch });
    }
    const m = path.match(/^\/([a-z]+)\/?([^/]*)\/?$/);
    if (!m) return this.err(404, 'not_found');
    const [, type, id] = m;
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (method === 'GET') {
      const el = this.els.get(id);
      return el && this.sees(id) ? this.json(200, this.served(el)) : this.err(404, 'not_found');
    }
    if (method === 'PATCH') {
      const el = this.els.get(id);
      if (!el || !this.sees(id)) return this.err(404, 'not_found');
      // keel's write rule (service._check_author, deleting=False), before If-Match: a member below
      // co-builder changes only what it made, or the Character it plays when the owner granted it.
      if (this.role !== 'co_builder' && !this.madeByPhone.has(id) && !this.played.has(id)) {
        this.note(`  keel: PATCH ${id} 403 not_author`);
        // Refused by keel, never lost by the phone (D).
        for (const [g, v] of Object.entries(body)) if (g !== 'left_out_seal') this.choose(id, g, v);
        return this.json(403, { error: { code: 'not_author', type: 'permission_denied', message: NOT_AUTHOR_MESSAGE, param: null } });
      }
      const ifMatch = headers.get('If-Match');
      if (ifMatch !== null && Number(ifMatch.replace(/"/g, '')) !== el.change_seq) {
        this.note(`  keel: PATCH ${id} 412 (If-Match ${ifMatch}, stamp ${el.change_seq})`);
        return this.err(412, 'precondition_failed', { current: this.served(el) });
      }
      const seal = body.left_out_seal;
      const fields: Record<string, unknown> = { ...body };
      delete fields.left_out_seal;
      delete fields.id;
      // validate_links with the viewer: an id hidden from the writer answers as a missing one.
      if (this.role === 'contributor') {
        for (const f of this.linkFields(type)) {
          if (!(f in fields)) continue;
          for (const x of Array.isArray(fields[f]) ? (fields[f] as string[]) : [fields[f]]) {
            if (typeof x === 'string' && x && !this.sees(x)) {
              this.note(`  keel: PATCH ${id} 400 invalid_link ${f}:${x}`);
              // Refused by keel, never lost by the phone (D).
              for (const [g, v] of Object.entries(fields)) this.choose(id, g, v);
              return this.json(400, { error: { code: 'invalid_link', type: 'invalid_request', message: `No element with id ${x}.`, param: f } });
            }
          }
        }
      }
      this.sent.push({ id, body });
      const merged = this.remerge(el, fields, this.opened(id, seal));
      const now = { ...el, ...merged, change_seq: ++this.seq } as El;
      this.checkP(el, now, fields, seal);
      this.checkO(el, now, fields);
      // What the phone sent it knew: its own ids count as drawn from here on.
      for (const f of this.linkFields(type)) if (f in fields) this.draw(id, f, fields[f]);
      this.els.set(id, now);
      for (const f of Object.keys(fields)) this.land(id, f, now[f], 'phone', fields[f]);
      this.note(`  keel: PATCH ${id} ${JSON.stringify(fields)} seal=${seal ?? '-'} -> stored ${JSON.stringify(this.show(now))}`);
      return this.json(200, this.served(now));
    }
    if (method === 'DELETE') {
      // keel's delete (elements/api.py delete_element, service.delete): 204 whether or not the element
      // is there, an id hidden from the writer read as a missing one; If-Match as on a PATCH; a tombstone
      // in the feed, and the id scrubbed from every element that links to it, each with a stamp of its
      // own. keel's write rule with deleting=True (service._check_author): a member below co-builder
      // deletes only what it made, never the Character it plays (403 not_author, after the hidden check
      // and before If-Match); and nobody deletes a Character someone plays (_check_not_played, 422
      // character_played, after If-Match).
      const el = this.els.get(id);
      if (!el || !this.sees(id)) return new Response(null, { status: 204 });
      if (this.role !== 'co_builder' && !this.madeByPhone.has(id)) {
        this.refusedDeletes.add(id);
        this.note(`  keel: DELETE ${id} 403 not_author`);
        return this.json(403, { error: { code: 'not_author', type: 'permission_denied', message: NOT_AUTHOR_MESSAGE, param: null } });
      }
      const ifMatch = headers.get('If-Match');
      if (ifMatch !== null && Number(ifMatch.replace(/"/g, '')) !== el.change_seq) return this.err(412, 'precondition_failed', { current: this.served(el) });
      if (this.played.has(id)) {
        this.refusedDeletes.add(id);
        this.note(`  keel: DELETE ${id} 422 character_played`);
        return this.json(422, { error: { code: 'character_played', type: 'invalid_request', message: "This Character is a member's on the roster: re-point or remove that member first, then delete.", param: 'id' } });
      }
      this.els.delete(id);
      this.deletes++;
      this.tombs.set(id, { type: el.type, change_seq: ++this.seq });
      // As keel's _scrub_cross_type: a link field that links to the dead element's type, and a Pin's pair
      // only where both its columns name the dead element (a pair whose type names another stays).
      for (const other of this.els.values()) {
        const next: El = { ...other };
        let changed = false;
        for (const [f, to] of Object.entries({ ...MULTI[other.type], ...SINGLE[other.type] })) {
          if (to !== el.type) continue;
          const v = other[f];
          if (Array.isArray(v) && v.includes(id)) (next[f] = v.filter((x) => x !== id)), (changed = true);
          else if (v === id) (next[f] = null), (changed = true);
        }
        const pair = PAIR[other.type];
        if (pair && other[pair[1]] === id && other[pair[0]] === el.type) {
          next[pair[0]] = '';
          next[pair[1]] = null;
          changed = true;
        }
        if (changed) this.els.set(other.id, { ...next, change_seq: ++this.seq });
      }
      this.note(`  keel: DELETE ${id}`);
      return new Response(null, { status: 204 });
    }
    if (method === 'POST') {
      if (this.els.has(body.id)) return this.err(409, 'id_conflict');
      const el = { ...body, type, change_seq: ++this.seq } as El;
      delete el.left_out_seal;
      this.els.set(el.id, el);
      this.madeByPhone.add(el.id);
      return this.json(201, this.served(el));
    }
    return this.err(405, 'method_not_allowed');
  };

  show(el: El): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const f of [...this.linkFields(el.type), 'description', 'element_type']) if (f in el) out[f] = el[f];
    return out;
  }
}
