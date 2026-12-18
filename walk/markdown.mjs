// A text field's Markdown, drawn on an element's page, both engines, on a fake keel (the known-of walk's shape):
// Tor's description holds the standard's set, a link to Ana (on this phone), one to an element that is not, raw
// HTML and a picture; his physicality is a short Markdown value. The page draws them, fetches no picture, runs no
// script, and a tap on the drawn link to Ana opens Ana's page. Nothing is written.
// Run: npm run build && (npx vite preview &) && node walk/markdown.mjs [webkit|chromium]
import './guard.mjs';
const VIEWPORT_KEY = /Viewport argument key "interactive-widget" not recognized/;
import { chromium, webkit, devices } from 'playwright';
import { mkdirSync } from 'node:fs';

const BASE = process.env.LANTERN_URL ?? 'http://localhost:5181';
const OUT = process.env.SHOTS ?? 'walk/shots';
mkdirSync(OUT, { recursive: true });
const only = process.argv[2];
let failures = 0;
const check = (tag, ok, what) => {
  console.log(`[${tag}] ${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures++;
};
const WID = '0aaa0000-0000-4000-8000-0000000000ab';
const TOR = '0ccc0000-0000-4000-8000-0000000000cc';
const ANA = '0ccc0000-0000-4000-8000-0000000000ad';
const CATO = '0ccc0000-0000-4000-8000-0000000000ca';
const GONE = '0ccc0000-0000-4000-8000-0000000000ee';
// Images nested thousands deep: the renderer threw on them before the SDK's 4.269.0, and the page that drew it stopped.
const DEEP = 12000;
const nested = '!['.repeat(DEEP) + 'far down' + '](https://evil.example/n)'.repeat(DEEP);
const KEY = 'ow_r_' + 'q'.repeat(30);
const description = [
  '## The ferry',
  '',
  'A **ferryman**, *quiet*,',
  'and owed money.',
  '',
  `- owes [Ana](ow://character/${ANA})`,
  `- fears [the other](ow://character/${GONE})`,
  '',
  '<script>window.__ran = 1</script> <b>raw</b> ![his face](https://evil.example/face.png)',
  '',
  'Also [](https://evil.example/rope).',
].join('\n');
const stamp = { created_at: '2026-10-20T10:00:00Z', updated_at: '2026-10-20T10:00:00Z', created_by: null, changed_by: null, changed_via: null };
const TOR_EL = { id: TOR, type: 'character', name: 'Tor', description, supertype: '', subtype: '', image_url: '', physicality: '*Broad*', friends: [ANA], species: [], change_seq: 2, ...stamp };
const ANA_EL = { id: ANA, type: 'character', name: 'Ana', description: 'Sells mules.', supertype: '', subtype: '', image_url: '', friends: [], species: [], change_seq: 1, ...stamp };
const CATO_EL = { id: CATO, type: 'character', name: 'Cato', description: nested, supertype: '', subtype: '', image_url: '', physicality: '*Tall*', friends: [], species: [], change_seq: 3, ...stamp };

async function walk(engine, deviceName, tag) {
  const browser = await engine.launch();
  const page = await (await browser.newContext({ ...devices[deviceName], serviceWorkers: 'block' })).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !VIEWPORT_KEY.test(m.text()) && !/ERR_FAILED|cancelled/i.test(m.text()) && errors.push(m.text()));
  const away = [];
  page.on('request', (r) => { if (/evil\.example/.test(r.url())) away.push(r.url()); });
  let n = 0;
  const shot = (name) => page.screenshot({ path: `${OUT}/markdown-${tag}-${String(++n).padStart(2, '0')}-${name}.png`, fullPage: true });

  await page.route(/www\.onlyworlds\.com\/api\//, async (r) => {
    const req = r.request();
    const path = new URL(req.url()).pathname.replace('/api/v2', '').replace(/\/+$/, '');
    const h = req.headers();
    const json = (status, body) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (req.method() === 'POST' && path === '/join/preview') {
      return json(200, { reader: 'player', world: { name: 'The Reach', description: 'Salt and debts.' }, invited_by: 'Ada', owner_character: null, role: 'guest', with_character: true, expires_at: '2026-10-27T00:00:00+00:00' });
    }
    if (req.method() === 'POST' && path === '/join') {
      return json(201, { kind: 'player', key: KEY, world: { id: WID, name: 'The Reach', description: 'Salt and debts.' }, character: { id: TOR, name: 'Tor' }, role: 'guest' });
    }
    if (h['api-key'] !== KEY || req.method() !== 'GET') return r.abort();
    if (path === '/world') return json(200, { id: WID, name: 'The Reach', description: 'Salt and debts.' });
    if (path === '/me') return json(200, { kind: 'player', role: 'guest', character: TOR, scope: 'read' });
    if (path === '/changes') {
      const changes = [ANA_EL, TOR_EL, CATO_EL].map((e) => ({ op: 'upsert', id: e.id, type: e.type, element: e, change_seq: e.change_seq }));
      return json(200, { cursor: '3:ffffffff:1', changes, has_more: false, head: 3, epoch: 1, epoch_reason: 'view' });
    }
    if (/\/files$/.test(path)) return json(200, { results: [] });
    const one = path.match(/^\/character\/([^/]+)$/);
    const held = one && [TOR_EL, ANA_EL, CATO_EL].find((e) => e.id === one[1]);
    if (held) return json(200, { ...held, doors: null });
    return json(404, { error: { code: 'not_found', message: 'not_found' } });
  });

  await page.goto(`${BASE}/?from=keel#/join/ow_j_markdown`);
  await page.waitForSelector('.invite', { timeout: 15000 });
  await page.getByRole('button', { name: 'Open The Reach' }).tap();
  await page.waitForSelector('[data-screen="home"] .el-row', { timeout: 15000 });
  await page.goto(`${BASE}/?tor#/w/${WID}/e/${TOR}`);
  await page.waitForSelector('[data-screen="element"] h1', { timeout: 15000 });
  await page.waitForTimeout(400);
  const tor = page.locator('[data-screen="element"]');
  const read = await tor.locator('.prose').evaluate((n) => ({
    head: n.querySelector('h1,h2,h3,h4,h5,h6')?.textContent ?? null, strong: n.querySelector('strong')?.textContent ?? null,
    em: n.querySelector('em')?.textContent ?? null, lis: [...n.querySelectorAll('li')].map((l) => l.textContent),
    links: [...n.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href'), a.title]),
    scripts: n.querySelectorAll('script').length, imgs: n.querySelectorAll('img').length, bold: n.querySelectorAll('b').length,
    text: n.innerText, ws: n.querySelector('p') ? getComputedStyle(n.querySelector('p')).whiteSpace : null,
  }));
  check(tag, read.head === 'The ferry' && read.strong === 'ferryman' && read.em === 'quiet', `the description is drawn: ${JSON.stringify([read.head, read.strong, read.em])}`);
  check(tag, read.ws === 'pre-wrap' && /quiet,\nand owed money\./.test(read.text), `a line break inside a paragraph is kept (${read.ws})`);
  const ana = read.links.find((l) => l[0] === 'Ana');
  check(tag, !!ana && ana[1] === `#/w/${WID}/e/${ANA}` && ana[2] === 'Ana', `a link to Ana leads to her page, her name in the title: ${JSON.stringify(read.links)}`);
  check(tag, read.lis[1] === 'fears the other' && !read.links.some((l) => l[0] === 'the other'), `a link to an element not here is its label: ${JSON.stringify(read.lis)}`);
  check(tag, read.scripts === 0 && read.imgs === 0 && read.bold === 0 && read.text.includes('<script>') && read.links.some((l) => l[0] === 'his face'), 'raw HTML stays text, the picture is its alt text as a link');
  // A web link with no words reads as its address (the SDK's rule since 4.264.0), never an empty link.
  const bare = read.links.find((l) => l[1] === 'https://evil.example/rope');
  check(tag, !!bare && bare[0] === 'https://evil.example/rope', `a web link with no words reads as its address: ${JSON.stringify(bare)}`);
  const phys = await tor.locator('.frow[data-field="physicality"] .v').innerHTML();
  check(tag, phys.includes('<em>Broad</em>'), `a short field is drawn too: ${phys}`);
  await shot('tor');
  await tor.locator('.prose a', { hasText: 'Ana' }).tap();
  await page.waitForSelector(`[data-screen="element"][data-id="${ANA}"] h1`, { timeout: 5000 }).catch(() => {});
  check(tag, (await page.locator('[data-screen="element"] h1').first().innerText()).startsWith('Ana'), 'a tap on the drawn link opens Ana');
  await page.evaluate((to) => { location.hash = to; }, `#/w/${WID}/e/${CATO}`);
  await page.waitForSelector(`[data-screen="element"][data-id="${CATO}"] h1`, { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(400);
  const deep = await page.evaluate(() => {
    const el = document.querySelector('[data-screen="element"]');
    return { name: el?.querySelector('h1')?.textContent ?? '', prose: el?.querySelector('.prose')?.textContent.length ?? 0, em: el?.querySelector('.frow[data-field="physicality"] .v em')?.textContent ?? '' };
  });
  check(tag, deep.name.startsWith('Cato') && deep.prose > 0 && deep.em === 'Tall', `a text with images nested thousands deep is drawn, and the page around it stands: ${JSON.stringify(deep)}`);
  check(tag, (await page.evaluate(() => window.__ran)) === undefined, 'the script never ran');
  check(tag, away.length === 0, `no picture asked for (${away.join(' ') || 'none'})`);
  check(tag, errors.length === 0, `no errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
  await browser.close();
}

if (!only || only === 'chromium') await walk(chromium, 'Pixel 7', 'chromium');
if (!only || only === 'webkit') await walk(webkit, 'iPhone 13', 'webkit');
console.log(failures ? `${failures} FAILED` : 'all ok');
process.exit(failures ? 1 : 0);
