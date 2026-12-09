// The seal fuzzer as a gate: the fixed cases, three controls that show the oracles still see a planted
// fault, and a random run. The driver is test/seal-fuzz.ts, the fake keel test/seal-keel.ts.
//
// The random run's size: FUZZ_N sequences from seed FUZZ_SEED (default 1), each at most FUZZ_LEN
// steps (default 32). `npm run fuzz:seal` runs 20,000 in chunks (test/seal-fuzz-long.mjs).
// FUZZ_OUT: a JSON file for the counts and the failing seeds. FUZZ_TRACE=<seed or case name>: one
// sequence, traced to FUZZ_LOG (or the console). PLANT=noseal|reorder|hostblind: the run with a fault.
import { describe, expect, it } from 'vitest';
import { appendFileSync, writeFileSync } from 'node:fs';
import { CASES, genSeq, runSeq, setBuildBehind, shrink, type Plant, type Seq } from './seal-fuzz';
import { SealKeel, type Violation } from './seal-keel';

/** The rules a sound build never breaks; P-late and P-cap are counted, never failures. */
const FAILS = new Set(['P', 'P-card', 'PK', 'Q', 'L', 'O', 'D']);

/**
 * Random seeds whose failure is named and accepted, each for its rules only. 16156: Keep mine after
 * the owner added a link hidden and unhid it while the conflict waited (the row's seal cannot name an
 * id added after its copy). 3259: a field cleared from a sheet's older value lands on a base taken late,
 * outside the seal.
 */
const ACCEPTED: Record<number, { rules: string[]; why: string }> = {
  16156: { rules: ['P'], why: 'Keep mine after an unhide while the conflict waited' },
  3259: { rules: ['P'], why: 'a clear sent on a base taken late' },
};

/** The failing rules' seeds, past the accepted ones (each excused for its own rules only). */
function failingOf(seeds: Record<string, number[]>): Record<string, number[]> {
  return Object.fromEntries(
    Object.entries(seeds)
      .filter(([rule]) => FAILS.has(rule))
      .map(([rule, xs]) => [rule, xs.filter((x) => !ACCEPTED[x]?.rules.includes(rule))] as const)
      .filter(([, xs]) => xs.length),
  );
}

/**
 * The random run's floor, per sequence: about half of what the generator reaches (seeds 1 to 1,000:
 * 2,532 PATCHes, 413 conflict cards answered, 193 host refusals, 314 sort plans run).
 */
const FLOOR = { patches: 1.2, cards: 0.2, refused: 0.09, plans: 0.15 };

/** The suite's own run: about 30 s on a laptop, beside the other files. */
const DEFAULT_N = 1000;

const lines = (vs: Violation[]) => [...new Set(vs.map((v) => `${v.rule} ${v.key}: ${v.what}`))].sort();
const caseSeq = (name: string): Seq => ({ seed: 1, ...CASES[name] }) as Seq;

/** What each fixed case ends with on this build: P-late and P-cap counted, the named give-up its P. */
const EXPECTED: Record<string, string[]> = {
  'pair-keep-mine-after-unhide': ['P-late P1.element_id: L3 pair broken: (location,L3) -> (character,L3)'],
  // The named give-up: the row's seal cannot name L3, added hidden after its copy and shown since.
  'seed-16156': ['P P1.element_id: L3 pair broken: (character,L3) -> (location,L3)', 'P-late P1.element_id: L3 pair broken: (location,L3) -> (character,L3)'],
  'keep-mine-still-hidden': ['P-late E1.abilities: A5 dropped from the list'],
  'second-edit-after-unhide': [],
  'keep-mine-on-row-before-unhide': ['P-late E1.abilities: A5 dropped from the list'],
  'host-fix-after-newer-copy': [],
  'sheet-open-while-row-settles': [],
  'plan-fixed-while-row-settles': [],
  'mixed-write-ahead-of-later-row': [],
  'stopped-fold-host-fix': [],
  'held-redraw-chips': [],
  'pin-type-after-widen': [],
  'guarded-row-next-edit': [],
  'guarded-fold-host-fix': [],
  'field-no-row-holds': ['P-late E1.abilities: A4 dropped from the list'],
  'keep-mine-with-later-row': [],
  'keep-mine-after-unhide': ['P-late E1.abilities: A4 dropped from the list', 'P-late E1.abilities: A5 dropped from the list'],
  // Keep mine sends the pair whole as the card showed it (the type with keel's target): nothing broken.
  'pair-type-over-moved-target': [],
  'row-before-promotion': [],
  'past-seal-holds': ["P-cap E1.abilities: A5 dropped from the list (left out, past the seal's 8)"],
  // The owner's text, changed after the plan was fixed, comes back as a card, never written over.
  'split-plan-owner-text': [],
  'drawn-then-hidden': [],
  'sheet-over-own-conflict-owner-text': [],
  'seen-after-promotion-then-cleared': [],
  'save-while-plan-row-lands': [],
  'pair-own-type-lands-under-open-target': [],
  'pair-own-type-lands-then-target-saved': [],
  'pair-own-type-lands-with-a-plan-let-go': [],
  'pair-both-written-target-moved-mine': [],
  'pair-both-written-target-moved-theirs': [],
  'pair-both-moved-mine': [],
  'pair-both-moved-theirs': [],
  // Keep mine on the traits row drops the owner's T3 (shown on its card); the held sheet's text comes
  // back as a card of its own, never written over the owner's.
  'sheet-held-across-conflict-joins-row-drawn-from-it': ['P-late E1.traits: T3 dropped from the list'],
  'keep-mine-rebases-row-drawn-from-row-ahead': [],
  'delete-behind-a-waiting-edit': [],
  'pair-type-already-there-then-target-behind': [],
  'pair-type-already-there-then-target-saved': [],
  // The old sheet's text meets the owner's as a card, never written over it.
  'host-row-takes-older-sheet': [],
  'host-row-folds-older-sheet': [],
  'refused-delete-keeps-waiting-edits': [],
  // The edit comes back and keel refuses it in turn: refused on the phone, never lost (D).
  'refused-delete-of-what-it-may-not-change': [],
  'co-builder-delete-of-a-played-character': [],
};

/**
 * What the conflict card drew for a Pin's pair, one row per pair, and the choice made (ids as names):
 * "Yours" is what lands, keel's stored pair with the row's values laid over it.
 */
const EXPECTED_CARDS: Record<string, string[]> = {
  // The 412's copy left the target out (hidden then, unhidden while the conflict waited): the card says
  // so on both sides, as that copy showed it.
  'pair-keep-mine-after-unhide': ['P1.element_type mine: Yours no target (character) | Changed elsewhere no target (no type)'],
  'seed-16156': ['P1.element_type mine: Yours no target (character) | Changed elsewhere no target (no type)'],
  // The row writes the type alone; the owner moved the target from L3 to L2: Keep mine lands on L2.
  'pair-type-over-moved-target': ['P1.element_type mine: Yours L2 (character) | Changed elsewhere L2 (location)'],
  // The row writes both columns: one row for the pair, whichever of keel's columns moved.
  'pair-both-written-target-moved-mine': ['P1.element_type mine: Yours L3 (character) | Changed elsewhere L1 (location)'],
  'pair-both-written-target-moved-theirs': ['P1.element_type theirs: Yours L3 (character) | Changed elsewhere L1 (location)'],
  'pair-both-moved-mine': ['P1.element_type mine: Yours L3 (character) | Changed elsewhere L1 (ability)'],
  'pair-both-moved-theirs': ['P1.element_type theirs: Yours L3 (character) | Changed elsewhere L1 (ability)'],
  // The owner's move of the target comes back as a card, the type this person wrote never read as theirs.
  'pair-type-already-there-then-target-behind': ['P1.element_id theirs: Yours L1 (location) | Changed elsewhere L3 (location)'],
  'pair-type-already-there-then-target-saved': ['P1.element_id theirs: Yours L1 (location) | Changed elsewhere L3 (location)'],
};

/** Where the Pin's pair ends: the side the card showed, whole. */
/** Cases where only this person's own writes moved anything: no conflict card at all. */
const NO_CARD = new Set(['save-while-plan-row-lands', 'pair-own-type-lands-under-open-target', 'pair-own-type-lands-then-target-saved', 'pair-own-type-lands-with-a-plan-let-go']);

const EXPECTED_PIN: Record<string, string> = {
  'pair-type-over-moved-target': 'character L2',
  'pair-both-written-target-moved-mine': 'character L3',
  'pair-both-written-target-moved-theirs': 'location L1',
  'pair-both-moved-mine': 'character L3',
  'pair-both-moved-theirs': 'ability L1',
  'delete-behind-a-waiting-edit': 'deleted',
  'pair-type-already-there-then-target-behind': 'location L3',
  'pair-type-already-there-then-target-saved': 'location L3',
};

setBuildBehind(false);

describe('the seal fuzzer: fixed cases', () => {
  for (const name of Object.keys(CASES)) {
    it(name, async () => {
      const { violations, cards, pin, stats } = await runSeq(caseSeq(name));
      // S (a needless card) is counted by the runs, not pinned here, except where a case says no card.
      expect(lines(violations.filter((v) => v.rule !== 'S'))).toEqual(EXPECTED[name]);
      expect(cards).toEqual(EXPECTED_CARDS[name] ?? []);
      if (name in EXPECTED_PIN) expect(pin).toBe(EXPECTED_PIN[name]);
      if (NO_CARD.has(name)) expect(stats.cards, 'conflict cards').toBe(0);
    });
  }
});

/** Runs a fixed case with a fault planted; its findings' rules. */
async function planted(name: string, plant: Plant): Promise<string[]> {
  return [...new Set((await runSeq(caseSeq(name), { plant })).violations.map((v) => v.rule))];
}

describe('accepted seeds', () => {
  it('excuse only the rule each was accepted for', () => {
    expect(failingOf({ P: [16156, 7], Q: [16156], P_late: [5] })).toEqual({ P: [7], Q: [16156] });
  });
});

describe("the fake keel's cap of 8", () => {
  it('an id past the 8 is excused only under the seal of the copy the value was drawn from', async () => {
    const keel = new SealKeel();
    const ids = ['X1', 'X2', 'X3', 'X4', 'X5', 'X6', 'X7', 'X8', 'X9'];
    for (const x of ids) keel.ownerPut({ id: x, type: 'ability', name: x });
    keel.ownerPut({ id: 'E', type: 'character', name: 'E', abilities: ids });
    for (const x of ids) keel.hidden.add(x);
    // An older copy leaves nine out: its seal names eight.
    const oldSeal = keel.served(keel.els.get('E')!).left_out_seal;
    const unnamed = ids.find((x) => keel.unnamed('E', oldSeal, `abilities:${x}`))!;
    expect(unnamed).toBeTruthy();
    // The owner drops another: the copy the person draws from leaves eight out, all named.
    const gone = unnamed === 'X1' ? 'X2' : 'X1';
    keel.ownerPut({ ...keel.els.get('E')!, abilities: ids.filter((x) => x !== gone) });
    const drawn = keel.served(keel.els.get('E')!);
    keel.intend('E', 'abilities', [], 1);
    keel.intendDraw(1, 'abilities', keel.noteLeftOut('E', 'abilities', [drawn.left_out_seal]), [drawn.left_out_seal]);
    // A write carrying the older copy's seal (a wrong seal), nothing hidden from the writer any more.
    keel.role = 'co_builder';
    await keel.fetch('https://keel.test/api/v2/character/E', { method: 'PATCH', headers: { 'API-Pin': keel.pin }, body: JSON.stringify({ abilities: [], left_out_seal: oldSeal }) });
    expect(keel.violations.filter((v) => v.key === 'E.abilities' && v.what.startsWith(`${unnamed} `)).map((v) => v.rule)).toEqual(['P']);
  });
});

describe("the fake keel's delete", () => {
  it("scrubs a Pin only where its pair names the dead element's type and id, as keel does", async () => {
    const keel = new SealKeel();
    keel.role = 'co_builder';
    keel.ownerPut({ id: 'L3', type: 'location', name: 'L3' });
    keel.ownerPut({ id: 'C1', type: 'character', name: 'C1', location: 'L3' });
    const kept = keel.ownerPut({ id: 'PA', type: 'pin', name: 'PA', element_type: 'character', element_id: 'L3' });
    keel.ownerPut({ id: 'PB', type: 'pin', name: 'PB', element_type: 'location', element_id: 'L3' });
    const res = await keel.fetch('https://keel.test/api/v2/location/L3', { method: 'DELETE', headers: { 'API-Pin': keel.pin } });
    expect(res.status).toBe(204);
    expect(keel.els.get('C1')!.location).toBeNull();
    // A broken pair (its type names another element type) is left as keel leaves it.
    expect(keel.els.get('PA')).toEqual(kept);
    expect([keel.els.get('PB')!.element_type, keel.els.get('PB')!.element_id]).toEqual(['', null]);
  });
});

describe('S, a needless card', () => {
  /** A value saved by edit 1 (drawn at tick 1) and again by edit 2 (drawn at tick 5), then landings. */
  const keelWith = (landings: { by: 'phone' | 'owner'; tick: number }[]) => {
    const keel = new SealKeel();
    keel.intend('E1', 'description', 'v', 1);
    keel.intendAt(1, 'description', 1);
    keel.intend('E1', 'description', 'v', 2);
    keel.intendAt(2, 'description', 5);
    keel.landings.set('E1.description', landings.map((l) => ({ ...l, intent: null, value: '"x"', at: 0 })));
    return keel;
  };

  it('judges a value two edits saved by the newest of them', () => {
    // Only this person's own write landed since the newest draw: a needless card.
    expect(keelWith([{ by: 'phone', tick: 7 }]).needlessCard('E1', { description: 'v' }, ['description'], 'character')).toBe(true);
    // Another writer's write since the newest draw: a card that asks about it.
    expect(keelWith([{ by: 'phone', tick: 6 }, { by: 'owner', tick: 7 }]).needlessCard('E1', { description: 'v' }, ['description'], 'character')).toBe(false);
    // Another writer's write before the newest draw (after the oldest): that draw showed it.
    expect(keelWith([{ by: 'owner', tick: 3 }, { by: 'phone', tick: 7 }]).needlessCard('E1', { description: 'v' }, ['description'], 'character')).toBe(true);
  });
});

describe('the seal fuzzer: controls (each plant must be seen, or the instrument is blind)', () => {
  it('P: a build that sends no seal drops ids the phone never drew', async () => {
    for (const name of ['second-edit-after-unhide', 'held-redraw-chips', 'sheet-open-while-row-settles', 'row-before-promotion', 'pin-type-after-widen']) {
      expect(await planted(name, 'noseal'), name).toContain('P');
    }
  });

  it('P: a build that sends no seal drops an id the phone drew once, before it was hidden', async () => {
    expect(await planted('drawn-then-hidden', 'noseal')).toContain('P');
  });

  it('Q: an edit that joins the oldest waiting row lands an older value last', async () => {
    expect(await planted('keep-mine-with-later-row', 'reorder')).toContain('Q');
  });

  it('L: a fix that never reaches its host-refused row', async () => {
    expect(await planted('host-fix-after-newer-copy', 'hostblind')).toContain('L');
    expect(await planted('stopped-fold-host-fix', 'hostblind')).toContain('L');
  });

  it("PK: a build that sends no seal drops, on Keep mine, an id the row's own copy left out and still hidden", async () => {
    expect(await planted('keep-mine-still-hidden', 'noseal')).toContain('PK');
  });

  it("P-card: Keep mine under the 412 copy's seal drops an id the row's own copy left out, shown on the card", async () => {
    for (const name of ['keep-mine-on-row-before-unhide', 'guarded-row-next-edit']) expect(await planted(name, 'keepk'), name).toContain('P-card');
  });
});

describe('the seal fuzzer: random sequences', () => {
  it('no failure past the named ones', async () => {
    const n = Number(process.env.FUZZ_N ?? DEFAULT_N);
    const seed0 = Number(process.env.FUZZ_SEED ?? 1);
    const maxLen = Number(process.env.FUZZ_LEN ?? 32);
    const plant = process.env.PLANT as Plant | undefined;
    const log = process.env.FUZZ_LOG;
    const say = (s: string) => (log ? appendFileSync(log, s + '\n') : console.log(s));
    const traced = process.env.FUZZ_TRACE;
    if (traced) {
      const seq = traced in CASES ? caseSeq(traced) : genSeq(Number(traced), maxLen);
      const { violations, log: trace } = await runSeq(seq, { trace: true, plant });
      say(trace.join('\n'));
      say(lines(violations).join('\n'));
      return;
    }
    const counts: Record<string, number> = {};
    const seeds: Record<string, number[]> = {};
    const life = { patches: 0, cards: 0, refused: 0, plans: 0, deletes: 0 };
    // The sequences no taught shape went into (`teach`): the generator's own, comparable across its versions.
    const plain = { n: 0, cards: 0, counts: {} as Record<string, number> };
    const t0 = Date.now();
    for (let k = 0; k < n; k++) {
      const seq = genSeq(seed0 + k, maxLen);
      let violations: Violation[];
      try {
        const res = await runSeq(seq, { plant });
        violations = res.violations;
        for (const key of Object.keys(life) as (keyof typeof life)[]) life[key] += res.stats[key];
        if (!seq.taught) (plain.n++, (plain.cards += res.stats.cards));
      } catch (e) {
        violations = [{ rule: 'L', key: 'crash', what: String((e as Error)?.stack ?? e).slice(0, 300) }];
      }
      for (const rule of new Set(violations.map((v) => v.rule))) {
        counts[rule] = (counts[rule] ?? 0) + 1;
        (seeds[rule] ??= []).push(seq.seed);
        if (!seq.taught) plain.counts[rule] = (plain.counts[rule] ?? 0) + 1;
      }
    }
    const failing = failingOf(seeds);
    const out = { n, seed0, maxLen, plant: plant ?? null, ms: Date.now() - t0, counts, life, plain, seeds: Object.fromEntries(Object.entries(seeds).map(([r, xs]) => [r, xs.slice(0, 200)])), failing };
    if (process.env.FUZZ_OUT) writeFileSync(process.env.FUZZ_OUT, JSON.stringify(out, null, 1));
    // A failure is shown shrunk and traced, its first seed per rule.
    const shown: string[] = [];
    for (const [rule, xs] of Object.entries(failing) as [string, number[]][]) {
      const small = await shrink(genSeq(xs[0], maxLen), rule, { plant });
      const { violations, log: trace } = await runSeq(small, { trace: true, plant });
      shown.push(`==== ${rule}, seed ${xs[0]} shrunk to ${small.steps.length} steps, hidden ${JSON.stringify(small.hidden)}`, ...trace, ...lines(violations));
    }
    expect(failing, shown.join('\n')).toEqual({});
    // Proof of life: a generator that stopped acting would pass the line above. On the suite's own run
    // (no plant, at least 500 sequences) the steps must still reach keel and its answers.
    if (!plant && n >= 500) {
      if (log) say(`floor: ${JSON.stringify({ ...life, pLate: counts['P-late'] ?? 0 })} over ${n}`);
      expect(life.patches, 'PATCHes keel took').toBeGreaterThan(n * FLOOR.patches);
      expect(life.cards, 'conflict cards answered').toBeGreaterThan(n * FLOOR.cards);
      expect(life.refused, 'host refusals').toBeGreaterThan(n * FLOOR.refused);
      expect(life.plans, 'sort plans run').toBeGreaterThan(n * FLOOR.plans);
      expect(counts['P-late'] ?? 0, 'P-late (visible ids lost, counted)').toBeGreaterThan(0);
    }
  }, 0);
});
