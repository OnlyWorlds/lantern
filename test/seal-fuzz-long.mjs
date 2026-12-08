// The seal fuzzer's long run: `npm run fuzz:seal [-- N [CHUNK]]` (default 20,000 sequences in chunks of
// 2,000), one test process at a time, each chunk the random test of test/seal-fuzz.test.ts with
// FUZZ_N and FUZZ_SEED set. PLANT in the environment passes through. Prints the summed counts, the
// seeds of every failing rule and of every accepted one, and exits non-zero on a failure.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const total = Number(process.argv[2] ?? 20000);
const chunk = Number(process.argv[3] ?? 2000);
const seed0 = Number(process.env.FUZZ_SEED ?? 1);
const dir = mkdtempSync(join(tmpdir(), 'lantern-seal-fuzz-'));
const vitest = join(process.cwd(), 'node_modules', 'vitest', 'vitest.mjs');

const counts = {};
const life = {};
const failing = {};
const seen = {};
// The sequences no taught shape went into: the generator's own, comparable across its versions.
const plain = { n: 0, cards: 0, counts: {} };
let ms = 0;
let bad = false;
for (let from = seed0; from < seed0 + total; from += chunk) {
  const n = Math.min(chunk, seed0 + total - from);
  const out = join(dir, `${from}.json`);
  const r = spawnSync(process.execPath, [vitest, 'run', 'test/seal-fuzz.test.ts', '-t', 'no failure past the named ones'], {
    env: { ...process.env, FUZZ_N: String(n), FUZZ_SEED: String(from), FUZZ_OUT: out },
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  let res;
  try {
    res = JSON.parse(readFileSync(out, 'utf8'));
  } catch {
    console.log(`seeds ${from} to ${from + n - 1}: no result (exit ${r.status})\n${(r.stdout ?? '').slice(-2000)}${(r.stderr ?? '').slice(-2000)}`);
    bad = true;
    continue;
  }
  ms += res.ms;
  for (const [rule, c] of Object.entries(res.counts)) counts[rule] = (counts[rule] ?? 0) + c;
  for (const [what, c] of Object.entries(res.life ?? {})) life[what] = (life[what] ?? 0) + c;
  if (res.plain) {
    plain.n += res.plain.n;
    plain.cards += res.plain.cards;
    for (const [rule, c] of Object.entries(res.plain.counts)) plain.counts[rule] = (plain.counts[rule] ?? 0) + c;
  }
  for (const [rule, xs] of Object.entries(res.seeds)) (seen[rule] ??= []).push(...xs);
  for (const [rule, xs] of Object.entries(res.failing)) (failing[rule] ??= []).push(...xs);
  if (r.status !== 0) bad = true;
  console.log(`seeds ${from} to ${from + n - 1}: ${JSON.stringify(res.counts)} (${Math.round(res.ms / 1000)} s)`);
}
console.log(`\n${total} sequences from seed ${seed0}${process.env.PLANT ? `, planted ${process.env.PLANT}` : ''}, ${Math.round(ms / 1000)} s of runs`);
console.log(`counts (sequences with at least one finding of the rule): ${JSON.stringify(counts)}`);
console.log(`what the runs did (totals): ${JSON.stringify(life)}${life.cards !== undefined ? `, ${(life.cards / total).toFixed(3)} conflict cards answered a sequence` : ''}`);
if (plain.n) console.log(`the ${plain.n} sequences no taught shape went into: ${JSON.stringify(plain.counts)}, ${(plain.cards / plain.n).toFixed(3)} conflict cards answered a sequence`);
for (const rule of ['P', 'P-card', 'PK', 'Q', 'L', 'P-cap']) if (seen[rule]) console.log(`${rule} seeds: ${seen[rule].slice(0, 40).join(', ')}${seen[rule].length > 40 ? ', ...' : ''}`);
console.log(Object.keys(failing).length ? `FAILING past the accepted seeds: ${JSON.stringify(failing)}` : 'nothing failing past the accepted seeds');
// A failing seed is traced by FUZZ_TRACE=<seed> on the suite; the chunks' files go.
for (const f of readdirSync(dir)) unlinkSync(join(dir, f));
rmdirSync(dir);
process.exit(bad || Object.keys(failing).length ? 1 : 0);
