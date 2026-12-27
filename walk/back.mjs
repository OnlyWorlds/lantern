// The phone's own Back with a sheet open: it closes the sheet and stays on the page, on the first page too, where it used to
// leave Lantern. Then what stands on the same history: a sheet closed by hand costs no press, a sheet that makes something
// and opens it leads Back to where it was opened, and a page opened from outside keeps its Back arrow.
// Run: npm run build && (npx vite preview --port 5181 &) && node walk/back.mjs [webkit|chromium]
import './guard.mjs';
import { chromium, webkit, devices } from 'playwright';
import { writeWorldFile } from '@onlyworlds/sdk';

const BASE = process.env.LANTERN_URL ?? 'http://localhost:5181';
const OUT = process.env.WALK_OUT ?? '';
const only = process.argv[2];
if (only && !['webkit', 'chromium'].includes(only)) throw new Error(`no engine called ${only}`);
let failures = 0;
const check = (tag, ok, what) => {
  console.log(`[${tag}] ${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures++;
};
const enc = (o) => new TextEncoder().encode(JSON.stringify(o));
const WID = '0f0f0f0f-0000-4000-8000-00000000bac0';
const MIRA = 'bac00000-0000-4000-8000-000000000001';
const zip = Buffer.from(writeWorldFile([
  { path: 'world.json', data: enc({ id: WID, name: 'The Way Back' }) },
  { path: 'elements/character/mira.json', data: enc({ id: MIRA, name: 'Mira', description: 'A smith.' }) },
], 'back'));

async function walk(engine, tag) {
  const browser = await engine.launch();
  const phone = async () => {
    const ctx = await browser.newContext({ ...(engine === webkit ? devices['iPhone 13'] : devices['Pixel 7']), serviceWorkers: 'block' });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', (e) => check(tag, false, `an error on the page: ${e.message}`));
    await page.route(/^https:\/\/(?!lantern\.)[^/]*onlyworlds\.com\//, (r) => r.abort());
    return page;
  };
  const hash = (p) => p.evaluate(() => (location.href.startsWith('http') ? location.hash : location.href));
  const sheets = (p) => p.locator('.sheet').count();
  const back = async (p) => {
    await p.evaluate(() => setTimeout(() => history.back(), 0));
    await p.waitForTimeout(700);
  };

  // 1. The first page, opened from nothing: what is before it is outside Lantern.
  {
    const p = await phone();
    await p.goto('about:blank');
    await p.goto(`${BASE}/`);
    const add = p.locator('[data-action=install]').first();
    await add.waitFor();
    const at = await hash(p);
    await add.tap();
    await p.locator('.sheet').waitFor();
    if (OUT) await p.screenshot({ path: `${OUT}/back-${tag}-sheet.png` });
    await back(p);
    check(tag, p.url().startsWith(BASE) && (await hash(p)) === at, `Back on the first page stays in Lantern (${p.url()})`);
    if (!p.url().startsWith(BASE)) await p.goto(`${BASE}/`);
    check(tag, (await sheets(p)) === 0, 'and the sheet is closed');
    // Closed by its own button, it leaves nothing behind that eats a press.
    await add.tap();
    await p.locator('.sheet').getByText('Got it').tap();
    await p.waitForTimeout(400);
    await back(p);
    check(tag, p.url() === 'about:blank', `after Got it, one Back leaves (${p.url()})`);
    await p.context().close();
  }

  // 2. Inside a world: page by page, with sheets on the way.
  const p = await phone();
  await p.goto(`${BASE}/#/worlds`);
  await p.locator('input[aria-label="A world file"]').setInputFiles({ name: 'back.zip', mimeType: 'application/zip', buffer: zip });
  await p.waitForSelector('[data-screen="home"]', { timeout: 30000 });
  const home = await hash(p);
  await p.evaluate((h) => { location.hash = h; }, `#/w/${WID}/e/${MIRA}`);
  await p.waitForSelector('[data-screen="element"] h1');
  const el = await hash(p);
  const describe = p.locator('[data-screen="element"]').getByText('A smith.').first();
  await describe.tap();
  await p.locator('.sheet textarea').waitFor();
  await back(p);
  check(tag, (await sheets(p)) === 0 && (await hash(p)) === el, 'an element: Back closes the sheet and stays on its page');
  await describe.tap();
  await p.locator('.sheet textarea').fill('A smith, and patient.');
  await p.locator('.sheet').getByRole('button', { name: 'Save' }).tap();
  await p.waitForFunction(() => !document.querySelector('.sheet') && document.body.innerText.includes('A smith, and patient.'));
  await p.waitForTimeout(300);
  await p.locator('[data-screen="element"]').getByText('A smith, and patient.').first().tap();
  await p.locator('.sheet textarea').waitFor();
  await p.locator('.backdrop').tap({ position: { x: 20, y: 20 } });
  await p.waitForTimeout(300);
  check(tag, (await sheets(p)) === 0 && (await hash(p)) === el, 'saved, opened again and closed beside it: still on its page');
  await back(p);
  check(tag, (await hash(p)) === home, `then one Back goes to where one came from (${await hash(p)})`);

  // 3. The page's own arrow where nothing of Lantern is before it, after a sheet was open.
  const opening = p.context().waitForEvent('page');
  await p.evaluate((u) => void window.open(u), `${BASE}/#/w/${WID}/e/${MIRA}`); // a tab of its own, with nothing before it (newPage has about:blank there)
  const q = await opening;
  q.setDefaultTimeout(8000);
  await q.waitForSelector('[data-screen="element"] h1');
  await q.locator('[data-screen="element"]').getByText('A smith, and patient.').first().tap();
  await q.locator('.sheet textarea').waitFor();
  await back(q);
  check(tag, (await q.evaluate(() => history.length)) === 2, 'the sheet\'s step still counts in the length, with nothing before the page');
  await q.locator('[data-screen="element"] [aria-label="Back"]').first().tap();
  await q.waitForTimeout(900);
  check(tag, (await hash(q)) === `#/w/${WID}`, `the arrow of a page opened by its address leads to the world (${await hash(q)})`);

  // 4. A sheet read anew: the page comes back without it, and Back is not spent on it.
  await q.evaluate((h) => { location.hash = h; }, `#/w/${WID}/e/${MIRA}`);
  await q.waitForSelector('[data-screen="element"] h1');
  await q.locator('[data-screen="element"]').getByText('A smith, and patient.').first().tap();
  await q.locator('.sheet textarea').waitFor();
  await q.reload();
  await q.waitForSelector('[data-screen="element"] h1');
  await q.waitForTimeout(700);
  await back(q);
  check(tag, (await hash(q)) === `#/w/${WID}`, `read anew with a sheet open, one Back goes to the page before (${await hash(q)})`);

  // 5. A sheet that opens a page when it is done: Back leads to where it was opened, in one press.
  const go = async (h, what) => { await p.evaluate((h) => { location.hash = h; }, h); await p.waitForSelector(what); };
  await go(`#/w/${WID}/t/character`, 'main h1');
  await p.locator('main').getByRole('button', { name: /new/i }).first().tap();
  await p.locator('.sheet input').fill('Tove');
  await p.locator('.sheet').getByRole('button', { name: 'Make it' }).tap();
  await p.waitForSelector('[data-screen="element"] h1');
  await p.waitForTimeout(300);
  check(tag, /\?fill$/.test(await hash(p)) && (await sheets(p)) === 0, `a new Character opens (${await hash(p)})`);
  await back(p);
  check(tag, (await hash(p)) === `#/w/${WID}/t/character`, `one Back, and it's the list it was made from (${await hash(p)})`);
  await go(home, '[data-screen="home"]');
  await go(`#/w/${WID}/e/${MIRA}`, '[data-screen="element"] h1');
  await p.locator('[data-screen="element"]').getByRole('button', { name: /delete/i }).first().tap();
  await p.locator('.sheet').getByRole('button', { name: /delete/i }).last().tap();
  await p.waitForFunction((h) => location.hash.startsWith(h), `#/w/${WID}/t/character`);
  await p.waitForTimeout(300);
  await back(p);
  check(tag, (await hash(p)) === home, `deleted: Back never shows its page again (${await hash(p)})`);

  // 6. An empty world: the types fill the screen like a page, so Back folds them up again, and from a type's list it leads to them.
  const EMPTY = '0f0f0f0f-0000-4000-8000-00000000bac1';
  await p.goto(`${BASE}/#/worlds`);
  await p.locator('input[aria-label="A world file"]').setInputFiles({ name: 'empty.zip', mimeType: 'application/zip', buffer: Buffer.from(writeWorldFile([{ path: 'world.json', data: enc({ id: EMPTY, name: 'Nothing Yet' }) }], 'empty')) });
  const start = p.getByRole('button', { name: 'Or choose a type to start with' });
  await start.waitFor({ timeout: 30000 });
  await start.tap();
  await p.locator('.type-tile').first().waitFor();
  await back(p);
  check(tag, (await hash(p)) === `#/w/${EMPTY}` && (await start.isVisible()), `the types unfolded: Back folds them up (${await hash(p)})`);
  if ((await hash(p)) === `#/w/${EMPTY}`) {
    await start.tap();
    await p.locator('.type-tile', { hasText: 'Locations' }).tap();
    await p.waitForFunction(() => location.hash.endsWith('/t/location'));
    await back(p);
    check(tag, await p.locator('.type-tile', { hasText: 'Locations' }).isVisible(), 'and from a type\'s list to the types');
  }
  await browser.close();
}
if (only !== 'webkit') await walk(chromium, 'chromium');
if (only !== 'chromium') await walk(webkit, 'webkit');
console.log(failures ? `${failures} FAILED` : 'all ok');
process.exit(failures ? 1 : 0);
