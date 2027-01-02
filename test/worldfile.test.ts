// World files: a phone-only world saved and opened again comes back whole, with Atlas's names.
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readWorldFile, writeWorldFile, type OwElement } from '@onlyworlds/sdk';
import { zipSync, strToU8 } from 'fflate';
import { lanternProducer, NAME_CASE, openWorldFile, slugify, toWorldFile, CopyRefused, worldCopy, WORLD_FAULT } from '../src/worldfile';
import * as db from '../src/db';

// The standard's own pair for private records (schema-dist fixtures/owworld, OW-8, serial 49):
// the same world asked for and left out. Vendored; Atlas carries the same two files.
const ow8 = (name: string) => new Uint8Array(readFileSync(join(__dirname, 'fixtures/owworld', name)));
const recordsOf = (bytes: Uint8Array) =>
  readWorldFile(bytes).files.filter((f) => f.path.startsWith('records/')).sort((a, b) => (a.path < b.path ? -1 : 1));

describe('records/ through a copy (folder spec §4.5 rules 6, 6a and 11)', () => {
  it("a file's records come back byte for byte; a private producer is left out and said, asked it travels", async () => {
    const asked = ow8('pass-OW-8-private-asked.owworld');
    const id = await openWorldFile(asked);
    const rec = (await db.getWorldRecord(id))!;
    const els = await db.allElements(id);
    const recs = [...(await db.getRecords(id)), ...(await db.getMedia(id))];
    expect(recs.filter((f) => f.path.startsWith('records/')).map((f) => f.path)).toEqual(recordsOf(asked).map((f) => f.path));
    // The file's picture comes back too, whatever is asked (OW-9: a rewriter passes the parts through).
    const mediaOf = (bytes: Uint8Array) => readWorldFile(bytes).files.filter((f) => f.path.startsWith('media/'));
    const picture = mediaOf(asked);
    expect(picture.map((f) => f.path)).toEqual(['media/a.png']);

    const def = worldCopy(rec, els, recs);
    for (const made of [def.bytes!, worldCopy(rec, els, recs, true).bytes!]) {
      const back = mediaOf(made);
      expect(back.map((f) => f.path)).toEqual(['media/a.png']);
      expect(Buffer.from(back[0].data).equals(Buffer.from(picture[0].data))).toBe(true);
    }
    expect(def.question).toEqual({ kind: 'private', producers: ['fold'] });
    const want = recordsOf(ow8('pass-OW-8-private-left-out.owworld'));
    const got = recordsOf(def.bytes!);
    expect(got.map((f) => f.path)).toEqual(want.map((f) => f.path));
    got.forEach((f, i) => expect(Buffer.from(f.data).equals(Buffer.from(want[i].data))).toBe(true));

    const all = worldCopy(rec, els, recs, true);
    expect(all.question).toBeUndefined();
    const every = recordsOf(all.bytes!);
    const src = recordsOf(asked);
    expect(every.map((f) => f.path)).toEqual(src.map((f) => f.path));
    every.forEach((f, i) => expect(Buffer.from(f.data).equals(Buffer.from(src[i].data))).toBe(true));
    await db.removeWorld(id);
    expect(await db.getRecords(id)).toEqual([]);
    expect(await db.getMedia(id)).toEqual([]);
  });

  it('a records list that will not read leaves nothing out by guess: no copy until every record is asked for', async () => {
    const enc = new TextEncoder();
    const file = writeWorldFile(
      [
        { path: 'world.json', data: enc.encode(JSON.stringify({ id: 'w0000000-0000-4000-8000-0000000000c1', name: 'Bad list' })) },
        { path: 'records/RECORDS.json', data: enc.encode('{"producer":"fold"}') },
        { path: 'records/fold/spine.jsonl', data: enc.encode('{"a":1}\n') },
      ],
      'Bad list',
      { includePrivateRecords: true },
    );
    const id = await openWorldFile(file);
    const rec = (await db.getWorldRecord(id))!;
    const recs = await db.getRecords(id);
    const def = worldCopy(rec, [], recs);
    expect(def).toMatchObject({ bytes: null, question: { kind: 'unreadable' } });
    expect(recordsOf(worldCopy(rec, [], recs, true).bytes!).map((f) => f.path)).toEqual(['records/RECORDS.json', 'records/fold/spine.jsonl']);
    // Under its name in another case the list is found by nobody, so it is asked about, never passed over.
    for (const path of ['records/records.json', 'records/Records.JSON']) {
      const odd = [{ ...recs[0]!, path, data: enc.encode('[{"producer":"fold","format":"x","version":"1","deltas":false,"private":true}]') }, recs[1]!];
      expect(worldCopy(rec, [], odd)).toMatchObject({ bytes: null, question: { kind: 'unreadable', misnamed: path } });
      expect(recordsOf(worldCopy(rec, [], odd, true).bytes!).map((f) => f.path)).toContain('records/fold/spine.jsonl');
    }
    await db.removeWorld(id);
  });

  it('a world with no records asks nothing', () => {
    const made = worldCopy({ id: 'w0000000-0000-4000-8000-0000000000c2', name: 'Plain', kind: 'local', addedAt: '' }, [], []);
    expect(made.question).toBeUndefined();
    expect(recordsOf(made.bytes!)).toEqual([]);
  });
});


describe('world files', () => {
  it("a damaged world file is refused whole, in Lantern's words, and nothing is kept (folder spec 4.7 OW-14, SDK 4.72.1)", async () => {
    // The standard's own file (schema-dist dist.60): the stream ends four bytes early, those bytes junk,
    // the sizes and CRC honest. Read whole on SDK 4.72.0. Vendored; Atlas carries the same file.
    const before = (await db.listWorlds()).length;
    await expect(openWorldFile(ow8('fail-OW-14-deflate-early-end.owworld'))).rejects.toThrow(/^That file is not a world Lantern can open\.$/);
    expect((await db.listWorlds()).length).toBe(before);
  });

  it("a world.json that is there and cannot be read is said for what it is, in Lantern's words, and nothing is kept", async () => {
    const before = (await db.listWorlds()).length;
    const file = (worldJson: string) => zipSync({ 'w/world.json': strToU8(worldJson), 'w/elements/character/a--1.json': strToU8('{"id":"1","name":"A"}') });
    const deep = `{"id":"0192b000-0000-7000-8000-000000000148","name":"Deep","x":${'['.repeat(200)}${']'.repeat(200)}}`;
    await expect(openWorldFile(file(deep))).rejects.toThrow(WORLD_FAULT.too_deep);
    await expect(openWorldFile(file('{"id": '))).rejects.toThrow(WORLD_FAULT.not_json);
    expect((await db.listWorlds()).length).toBe(before);
  });

  it('a world file holding elements/ in other capitals is said to be named wrong, and nothing is kept', async () => {
    const before = (await db.listWorlds()).length;
    const z = zipSync({ 'w/world.json': strToU8('{"id":"0192b000-0000-7000-8000-000000000149","name":"Caps"}'), 'w/Elements/character/a--1.json': strToU8('{"id":"1","name":"A"}') });
    await expect(openWorldFile(z)).rejects.toThrow(NAME_CASE);
    expect((await db.listWorlds()).length).toBe(before);
  });

  it('names files as Atlas does', () => {
    expect(slugify('José’s Ferry-Debt!')).toBe('jose-s-ferry-debt');
    const { bytes } = toWorldFile({ id: '019f0000-0000-7000-8000-00000000abcd', name: 'Bus stop ideas', kind: 'local', addedAt: '' }, [
      { id: '019f0000-0000-7000-8000-0000ferry001', type: 'narrative', name: 'The ferryman’s debt', supertype: 'Unsorted' },
    ]);
    const read = readWorldFile(bytes);
    expect(read.files.map((f) => f.path)).toEqual(['elements/narrative/the-ferryman-s-debt--ferry001.json', 'world.json']);
    expect(read.name).toBe('Bus stop ideas');
  });

  it("the producer line: Lantern's for a world born here, a file's own kept, none claimed for a file that had none", async () => {
    const base = { kind: 'local' as const, addedAt: '' };
    const lineOf = (bytes: Uint8Array) =>
      JSON.parse(new TextDecoder().decode(readWorldFile(bytes).files.find((f) => f.path === 'world.json')!.data)).producer;
    const born = toWorldFile({ ...base, id: 'w0000000-0000-4000-8000-0000000000b1', name: 'Born', producer: lanternProducer() }, []);
    expect(lineOf(born.bytes)).toMatchObject({ tool: 'lantern', input: 'bare' });
    const atlas = { tool: 'atlas', version: '1.81.0', input: 'bare', extra: 1 };
    const fromAtlas = writeWorldFile([{ path: 'world.json', data: new TextEncoder().encode(JSON.stringify({ id: 'w0000000-0000-4000-8000-0000000000b2', name: 'From Atlas', producer: atlas })) }], 'From Atlas');
    const id = await openWorldFile(fromAtlas);
    const rec = (await db.getWorldRecord(id))!;
    expect(lineOf(toWorldFile(rec, []).bytes)).toEqual(atlas);
    const bare = writeWorldFile([{ path: 'world.json', data: new TextEncoder().encode(JSON.stringify({ id: 'w0000000-0000-4000-8000-0000000000b3', name: 'No line' })) }], 'No line');
    const id2 = await openWorldFile(bare);
    expect(lineOf(toWorldFile((await db.getWorldRecord(id2))!, []).bytes)).toBeUndefined();
    expect(lineOf(toWorldFile({ ...base, id: 'w0000000-0000-4000-8000-0000000000b4', name: 'Old record' }, []).bytes)).toBeUndefined();
  });

  it("every World extension key a file brought (the strand's x_strand, another tool's atlas_ and shadow_) leaves in its copy as given", async () => {
    const strand = { narrative: 'n1', event: null, location: 'l1' };
    const world = { id: 'w0000000-0000-4000-8000-0000000000c1', name: 'Strand', x_strand: strand, atlas_home: { grid: [1, 2] }, shadow_note: 'kept', x_gone: null, plain: 'not a tool key' };
    const id = await openWorldFile(writeWorldFile([{ path: 'world.json', data: new TextEncoder().encode(JSON.stringify(world)) }], 'Strand'));
    const rec = (await db.getWorldRecord(id))!;
    const out = JSON.parse(new TextDecoder().decode(readWorldFile(toWorldFile(rec, []).bytes).files.find((f) => f.path === 'world.json')!.data));
    expect([out.x_strand, out.atlas_home, out.shadow_note, out.x_gone]).toEqual([strand, { grid: [1, 2] }, 'kept', null]);
    expect('plain' in out).toBe(false);
    expect('x_strand' in JSON.parse(new TextDecoder().decode(readWorldFile(toWorldFile({ ...rec, extensions: undefined }, []).bytes).files.find((f) => f.path === 'world.json')!.data))).toBe(false);
  });

  it("a world's own words (x_names) leave in its file and come back verbatim", async () => {
    const names = { version: 1, types: { character: { one: 'Employee', many: 'Employees' } }, later: [1] };
    const { bytes } = toWorldFile({ id: 'w0000000-0000-4000-8000-0000000000aa', name: 'Work', kind: 'local', addedAt: '', names }, []);
    const world = JSON.parse(new TextDecoder().decode(readWorldFile(bytes).files.find((f) => f.path === 'world.json')!.data));
    expect(world.x_names).toEqual(names);
    const id = await openWorldFile(bytes);
    expect((await db.getWorldRecord(id))?.names).toEqual(names);
  });

  it('a hidden element opens with its mark and Save a copy keeps it: a world file is a copy (folder spec §4.8)', async () => {
    const els = [
      { id: 'a2222222-0000-4000-8000-000000000001', type: 'character', name: 'Wren', hidden: true },
      { id: 'a2222222-0000-4000-8000-000000000002', type: 'character', name: 'Ada' },
    ];
    const { bytes } = toWorldFile({ id: 'w0000000-0000-4000-8000-0000000000d1', name: 'Kept', kind: 'local', addedAt: '' }, els);
    const id = await openWorldFile(bytes);
    const back = await db.allElements(id);
    expect(back.find((e) => e.name === 'Wren')?.hidden).toBe(true);
    const rec = (await db.getWorldRecord(id))!;
    const again = readWorldFile(toWorldFile(rec, back).bytes).files.filter((f) => f.path.startsWith('elements/'));
    const bodies = again.map((f) => JSON.parse(new TextDecoder().decode(f.data)));
    expect(bodies).toHaveLength(2);
    expect(bodies.find((b) => b.name === 'Wren')?.hidden).toBe(true);
  });

  it('a saved world opens again whole, the type taken from the folder', async () => {
    const els = [
      { id: 'a1111111-0000-4000-8000-000000000001', type: 'character', name: 'Ada', friends: ['a1111111-0000-4000-8000-000000000002'] },
      { id: 'a1111111-0000-4000-8000-000000000002', type: 'character', name: 'Ada' }, // a same-named twin
      { id: 'a1111111-0000-4000-8000-000000000003', type: 'location', name: '' },
    ];
    const { bytes } = toWorldFile({ id: 'w0000000-0000-4000-8000-000000000001', name: 'Round trip', kind: 'local', addedAt: '' }, els);
    const read = readWorldFile(bytes);
    for (const f of read.files.filter((x) => x.path.startsWith('elements/'))) {
      expect(JSON.parse(new TextDecoder().decode(f.data)).type).toBeUndefined();
    }
    const id = await openWorldFile(bytes);
    const back = await db.allElements(id);
    expect(back.map((e) => [e.id, e.type, e.name]).sort()).toEqual(els.map((e) => [e.id, e.type, e.name]).sort());
    expect(back.find((e) => e.id.endsWith('01'))?.friends).toEqual(['a1111111-0000-4000-8000-000000000002']);
    await expect(openWorldFile(bytes)).rejects.toThrow(/already on this phone/);
  });

  it('opens a real Atlas world folder', async () => {
    const dir = join(homedir(), 'Desktop/TESTOWFOLDER/onlyworlds-atlas/moppetopia-sample-55a9b4d5');
    let files: { path: string; data: Uint8Array }[];
    try {
      const walk = (d: string, rel = ''): { path: string; data: Uint8Array }[] =>
        readdirSync(d, { withFileTypes: true }).flatMap((e) =>
          e.isDirectory() ? walk(join(d, e.name), `${rel}${e.name}/`) : [{ path: `${rel}${e.name}`, data: new Uint8Array(readFileSync(join(d, e.name))) }],
        );
      files = walk(dir);
    } catch {
      return; // Titus's folder is not on this machine
    }
    const zip = writeWorldFile(files, 'moppetopia-sample-55a9b4d5');
    await db.removeWorld('55a9b4d5-d203-4e80-b9f3-91fff436ff75');
    const id = await openWorldFile(zip);
    const els = await db.allElements(id);
    const onDisk = files.filter((f) => /^(elements|spatial)\/[a-z]+\/[^/]+\.json$/.test(f.path)).length;
    expect(els.length).toBe(onDisk);
    expect(els.find((e) => e.name === 'Admiral Fluffington')?.type).toBe('character');
  });

  it("opens an Atlas world's maps, pins, zones and markers (spatial/, Atlas's map_id spelling)", async () => {
    const dir = join(homedir(), 'Desktop/TESTOWFOLDER/onlyworlds-atlas/tuvsh-ul-019f6295');
    let files: { path: string; data: Uint8Array }[];
    try {
      const walk = (d: string, rel = ''): { path: string; data: Uint8Array }[] =>
        readdirSync(d, { withFileTypes: true }).flatMap((e) =>
          e.isDirectory() ? walk(join(d, e.name), `${rel}${e.name}/`) : [{ path: `${rel}${e.name}`, data: new Uint8Array(readFileSync(join(d, e.name))) }],
        );
      files = walk(dir).filter((f) => !f.path.startsWith('media/'));
    } catch {
      return; // Titus's folder is not on this machine
    }
    const count = (t: string) => files.filter((f) => f.path.startsWith(`spatial/${t}/`) && f.path.endsWith('.json')).length;
    expect(count('pin')).toBeGreaterThan(0); // the fixture fields the shape this test is about
    const zip = writeWorldFile(files, 'tuvsh-ul-019f6295');
    const read = readWorldFile(zip);
    await db.removeWorld(read.worldId);
    const id = await openWorldFile(zip);
    const els = await db.allElements(id);
    const of = (t: string) => els.filter((e) => e.type === t);
    for (const t of ['map', 'pin', 'zone', 'marker']) expect(of(t).length).toBe(count(t));
    const map = of('map')[0];
    expect(of('pin').every((p) => p.map === map.id && !('map_id' in p))).toBe(true);
    expect(of('marker').filter((m) => typeof m.zone === 'string').length).toBeGreaterThan(0);
    expect(of('marker').some((m) => 'zone_id' in m)).toBe(false);
  }, 30_000); // a real world folder, read and opened whole: about 7 s here under either Vitest

  it("a file with both map and map_id lands where Atlas puts it; one id in both folders is one element (the gate, C2 C3)", async () => {
    const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
    const wid = 'w0000000-0000-4000-8000-0000000000c2';
    const pin = 'b2222222-0000-4000-8000-000000000001';
    const zip = writeWorldFile(
      [
        { path: 'world.json', data: enc({ id: wid, name: 'Both names' }) },
        { path: 'spatial/pin/a.json', data: enc({ id: pin, name: 'Here', map_id: 'NEW', map: 'OLD', x: 1, y: 2 }) },
        { path: 'elements/pin/a.json', data: enc({ id: pin, name: 'Stale copy', map: 'OLD', x: 9, y: 9 }) },
      ],
      'both-names',
    );
    await db.removeWorld(wid);
    const id = await openWorldFile(zip);
    const els = await db.allElements(id);
    expect(els).toHaveLength(1);
    expect(els[0]).toMatchObject({ name: 'Here', map: 'NEW' });
    expect('map_id' in els[0]).toBe(false);
    expect((await db.getWorldRecord(id))?.count).toBe(1);
  });

  it('a saved world keeps its pins under spatial/, with the schema\'s link names', () => {
    const { bytes } = toWorldFile({ id: 'w0000000-0000-4000-8000-000000000002', name: 'Pins', kind: 'local', addedAt: '' }, [
      { id: 'b1111111-0000-4000-8000-000000000001', type: 'map', name: 'Sea' },
      { id: 'b1111111-0000-4000-8000-000000000002', type: 'pin', name: 'Port', map: 'b1111111-0000-4000-8000-000000000001', x: 1, y: 2 },
      { id: 'b1111111-0000-4000-8000-000000000003', type: 'location', name: 'Port' },
    ]);
    const paths = readWorldFile(bytes).files.map((f) => f.path).sort();
    expect(paths).toEqual(['elements/location/port--00000003.json', 'spatial/map/sea--00000001.json', 'spatial/pin/port--00000002.json', 'world.json']);
  });
});

describe('two same-named elements in a world file (serial 123 point 4)', () => {
  it('the id first by code point keeps the short name: an upper-case id before a lower-case one', () => {
    const rec = { id: 'w0000000-0000-4000-8000-0000000000c1', name: 'Ties', kind: 'local', addedAt: '' } as db.WorldRecord;
    const els = [
      { id: 'a0000000-0000-4000-8000-00000000abcd', type: 'character', name: 'Ada' },
      { id: 'B0000000-0000-4000-8000-00000000abcd', type: 'character', name: 'Ada' },
    ] as OwElement[];
    for (const order of [els, [...els].reverse()]) {
      const short = readWorldFile(toWorldFile(rec, order).bytes).files.find((f) => f.path.endsWith('ada--0000abcd.json'))!;
      expect(JSON.parse(new TextDecoder().decode(short.data)).id).toBe('B0000000-0000-4000-8000-00000000abcd');
    }
  });
});

describe("an id no file can be named after (folder spec 3.2, SDK 4.227.1's elementIdFault)", () => {
  const rec = { id: 'w0000000-0000-4000-8000-0000000000d1', name: 'Odd ids', kind: 'local', addedAt: '' } as db.WorldRecord;
  const ok = { id: 'c0000000-0000-4000-8000-000000000001', type: 'character', name: 'Ada' } as OwElement;
  it('refuses the copy in words that name the element, before any file is made', () => {
    for (const [id, name, who] of [
      ['abc' + String.fromCharCode(0xd800) + 'def', 'Spy Network', 'the location "Spy Network"'],
      ['a:b', '', 'a location with no name'],
      ['a/b', 'Gate', 'the location "Gate"'],
    ]) {
      const odd = { id, type: 'location', name } as OwElement;
      let thrown: unknown;
      try { worldCopy(rec, [ok, odd], []); } catch (e) { thrown = e; }
      expect(thrown).toBeInstanceOf(CopyRefused);
      expect((thrown as Error).message).toBe(`Lantern cannot save a copy of this world: ${who} has an id no file can be named after. Nothing was saved.`);
    }
  });
  it('a world file holding such an id opens, and its copy is then refused in words', async () => {
    const odd = 'abc' + String.fromCharCode(0xd800) + 'def';
    const enc = new TextEncoder();
    const bytes = zipSync({
      'odd-world/world.json': enc.encode(JSON.stringify({ id: 'w0000000-0000-4000-8000-0000000000d2', name: 'Odd file' })),
      'odd-world/elements/character/odd.json': enc.encode(JSON.stringify({ id: odd, name: 'Odd' })),
      'odd-world/elements/character/ada.json': enc.encode(JSON.stringify({ id: 'c0000000-0000-4000-8000-0000000000d3', name: 'Ada' })),
    });
    const id = await openWorldFile(bytes);
    const els = await db.allElements(id);
    expect(els.map((e) => e.name).sort()).toEqual(['Ada', 'Odd']);
    const world = (await db.getWorldRecord(id))!;
    expect(() => worldCopy(world, els, [])).toThrow('Lantern cannot save a copy of this world: the character "Odd" has an id no file can be named after. Nothing was saved.');
  });
  it("an article from the word: an event with no name", () => {
    expect(() => worldCopy(rec, [{ id: 'a:b', type: 'event', name: '' } as OwElement], [])).toThrow('Lantern cannot save a copy of this world: an event with no name has an id no file can be named after. Nothing was saved.');
  });
  it('two ids that differ only in capitals are refused in words that name both, a name holding "network" included', () => {
    const els = [
      { id: 'Char_001', type: 'character', name: 'Network Bob' },
      { id: 'char_001', type: 'character', name: 'Network Bob' },
    ] as OwElement[];
    let thrown: unknown;
    try { worldCopy(rec, els, []); } catch (e) { thrown = e; }
    expect(thrown).toBeInstanceOf(CopyRefused);
    expect((thrown as Error).message).toBe('Lantern cannot save a copy of this world: the character "Network Bob" and the character "Network Bob" have ids too alike to name two files ("Char_001" and "char_001"): a disk that ignores capitals would keep one file for both. Nothing was saved.');
  });
  it("a world id cut by whole code points names the file; one that cannot name a folder leaves the slug alone", () => {
    const pair = String.fromCodePoint(0x1f600);
    const made = toWorldFile({ id: 'abcdefg' + pair + '-0000', name: 'Network of Spies', kind: 'local', addedAt: '' } as db.WorldRecord, [ok]);
    expect(made.name).toBe(`network-of-spies-abcdefg${pair}.zip`);
    expect(readWorldFile(made.bytes).files.map((f) => f.path)).toContain('elements/character/ada--00000001.json');
    const colon = toWorldFile({ id: 'ab:cd-0000', name: 'Colon', kind: 'local', addedAt: '' } as db.WorldRecord, [ok]);
    expect(colon.name).toBe('colon.zip');
    expect(toWorldFile({ id: 'ab/cdefg-1234', name: 'Slash', kind: 'local', addedAt: '' } as db.WorldRecord, [ok]).name).toBe('slash.zip');
    expect(toWorldFile({ id: 'ab:cd-0000', name: 'Con', kind: 'local', addedAt: '' } as db.WorldRecord, [ok]).name).toBe('world.zip');
  });
  it("names a file by whole code points: an id whose last eight units split a pair keeps the pair", () => {
    const id = 'x' + String.fromCodePoint(0x1f600) + 'abcdefg';
    const paths = readWorldFile(toWorldFile(rec, [{ id, type: 'character', name: 'Ada' } as OwElement]).bytes).files.map((f) => f.path);
    expect(paths).toContain(`elements/character/ada--${String.fromCodePoint(0x1f600)}abcdefg.json`);
  });
  it('a world of ordinary ids names its files as before', () => {
    const paths = readWorldFile(toWorldFile(rec, [ok, { id: 'c0000000-0000-4000-8000-000000000002', type: 'character', name: 'Ada' } as OwElement]).bytes).files.map((f) => f.path).sort();
    expect(paths).toEqual(['elements/character/ada--00000001.json', 'elements/character/ada--00000002.json', 'world.json']);
  });
});
