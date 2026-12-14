// keel keeps a multi-link's order: Lantern compares a link list place by place, so a list keel served
// back in another order would read as someone else's change. Three Species and a Character on keel, the
// Character's species written in an order that is neither creation, name nor id order, read back; then a
// change of order alone, read back. Every element made is deleted by its recorded id.
// Runs on a throwaway world of its own, made and deleted around the run:
//   CREW_WALK_<X>_*=… node walk/live-ground.mjs walk/live-order.mjs
import './guard.mjs';
import { readFileSync } from 'node:fs';
import { OwV2Client } from '@onlyworlds/sdk';

const KEY = process.env.OW_WRITE_KEY;
const PIN = process.env.OW_PIN_FILE ? readFileSync(process.env.OW_PIN_FILE, 'utf8').trim() : '';
if (!KEY || !PIN) throw new Error('OW_WRITE_KEY and OW_PIN_FILE are needed (run through walk/live-ground.mjs)');
const api = new OwV2Client({ apiKey: KEY, apiPin: PIN });
let failures = 0;
const check = (ok, what) => { console.log(`[order] ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures++; return ok; };
const made = []; // [type, id], deleted in reverse

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// An order of the three that is none of: creation, id ascending, id descending.
function unsorted(ids, avoid) {
  const perms = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]].map((p) => p.map((i) => ids[i]));
  const asc = [...ids].sort();
  return perms.find((p) => !same(p, ids) && !same(p, asc) && !same(p, [...asc].reverse()) && !avoid.some((x) => same(p, x)));
}

try {
  const species = [];
  for (const name of ['Mid', 'Zed', 'Alpha']) {
    const s = await api.create('species', { name: `Order walk ${name}` });
    made.push(['species', s.id]);
    species.push(s.id);
  }
  const first = unsorted(species, []);
  check(Boolean(first), `an order that is not creation, id or name order: ${first ? 'found' : 'none'}`);
  const c = await api.create('character', { name: 'Order walk Character', species: first });
  made.push(['character', c.id]);
  const read1 = (await api.get('character', c.id)).species;
  check(same(read1, first), `keel serves the list in the order written (written ${JSON.stringify(first.map((id) => species.indexOf(id)))}, served ${JSON.stringify((read1 ?? []).map((id) => species.indexOf(id)))})`);

  const second = unsorted(species, [first]);
  await api.patch('character', c.id, { species: second });
  const read2 = (await api.get('character', c.id)).species;
  check(same(read2, second), `a change of order alone lands as written (written ${JSON.stringify(second.map((id) => species.indexOf(id)))}, served ${JSON.stringify((read2 ?? []).map((id) => species.indexOf(id)))})`);

  // The control: the instrument tells two orders apart.
  check(!same(first, second), 'the control: the two written orders differ');
} catch (e) {
  check(false, `the run threw: ${e?.name ?? ''} ${e?.status ?? ''}`);
} finally {
  for (const [type, id] of made.reverse()) {
    try { await api.delete(type, id); } catch { check(false, `delete ${type} by its recorded id`); }
  }
  console.log(`[order] deleted ${made.length} made elements by id`);
}
console.log(failures ? `[order] ${failures} failed` : '[order] all ok');
process.exit(failures ? 1 : 0);
