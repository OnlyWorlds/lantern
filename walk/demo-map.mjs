// The demo world's map a walk stands on, chosen by what it holds, never by its name (keel's demo
// maps have been renamed before, and a walk that looked one up by name could not start): the map
// with a picture whose pins place the most elements; a tie goes to the first by name.
export function pickDemoMap(maps, pins) {
  const placing = (m) => pins.filter((p) => p.map === m.id && p.element_id).length;
  const best = maps
    .filter((m) => m.image_url && placing(m) > 0)
    .sort((a, b) => placing(b) - placing(a) || a.name.localeCompare(b.name))[0];
  if (!best) throw new Error('the demo world holds no map with a picture whose pins place an element');
  return best;
}
