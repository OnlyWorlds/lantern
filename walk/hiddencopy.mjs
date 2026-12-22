// A copy that holds hidden elements says so before it leaves the phone; a world with none is saved at the one tap, as before.
// Run: npm run build && (npx vite preview --port 5181 &) && node walk/hiddencopy.mjs [webkit|chromium]
import './guard.mjs';
import { chromium, webkit, devices } from 'playwright';
import { mkdirSync, readFileSync } from 'node:fs';
import { readWorldFile, writeWorldFile } from '@onlyworlds/sdk';

const BASE = process.env.LANTERN_URL ?? 'http://localhost:5181';
const OUT = 'walk/shots';
mkdirSync(OUT, { recursive: true });
const only = process.argv[2];
let failures = 0;
const check = (tag, ok, what) => {
  console.log(`[${tag}] ${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures++;
};
const enc = (o) => new TextEncoder().encode(JSON.stringify(o));
const zipOf = (id, name, hidden) =>
  Buffer.from(
    writeWorldFile(
      [
        { path: 'world.json', data: enc({ id, name }) },
        { path: 'elements/character/ada--aaaaaaaa.json', data: enc({ id: `${id.slice(0, 24)}aaaaaaaaaaaa`, name: 'Ada' }) },
        { path: 'elements/character/the-heir--bbbbbbbb.json', data: enc({ id: `${id.slice(0, 24)}bbbbbbbbbbbb`, name: 'The heir', ...(hidden ? { hidden: true } : {}) }) },
      ],
      name,
    ),
  );

async function walk(engine, tag) {
  const browser = await engine.launch();
  const ctx = await browser.newContext({ ...(engine === webkit ? devices['iPhone 13'] : devices['Pixel 7']), serviceWorkers: 'block' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // The page hands a file over by the share sheet or a download: count the files it makes, on any engine.
  await page.addInitScript(() => {
    window.__files = [];
    const made = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (f) => { if (f instanceof File) window.__files.push(f.name); return made(f); };
    navigator.canShare = () => false;
  });
  const open = async (id, name, hidden) => {
    await page.goto(`${BASE}/#/worlds`);
    await page.locator('input[aria-label="A world file"]').waitFor({ state: 'attached' });
    await page.locator('input[aria-label="A world file"]').setInputFiles({ name: `${name}.zip`, mimeType: 'application/zip', buffer: zipOf(id, name, hidden) });
    await page.waitForSelector('[data-screen="home"]', { timeout: 30000 });
    await page.goto(`${BASE}/#/worlds`);
    await page.locator('.local-group', { hasText: name }).waitFor();
  };
  const tapSave = (name) => page.locator('.local-group', { hasText: name }).getByRole('button', { name: 'Save a copy' }).tap();
  const files = () => page.evaluate(() => window.__files.length);
  const sheet = page.getByRole('dialog', { name: 'This copy holds 1 hidden element' });

  await open('0f0f0f0f-0000-4000-8000-0000000000c3', 'Plain world', false);
  await tapSave('Plain world');
  await page.waitForFunction(() => window.__files.length === 1, null, { timeout: 10000 }).catch(() => {});
  check(tag, (await files()) === 1 && !(await sheet.isVisible()), 'a world with nothing hidden is saved at one tap');

  await open('0f0f0f0f-0000-4000-8000-0000000000d4', 'Secret world', true);
  const before = await files();
  await tapSave('Secret world');
  const asked = await sheet.waitFor({ timeout: 5000 }).then(() => true, () => false);
  check(tag, asked && (await files()) === before, 'a world with a hidden element says so first, and nothing has left the phone');
  if (asked) {
    check(tag, /marked hidden in the file, but whoever opens it can read it\. Keep this copy for yourself\./.test(await sheet.innerText()), `in these words (${JSON.stringify(await sheet.innerText())})`);
    await page.screenshot({ path: `${OUT}/hiddencopy-${tag}.png` });
    await sheet.getByRole('button', { name: 'Cancel' }).tap();
    await sheet.waitFor({ state: 'hidden' });
    check(tag, (await files()) === before, 'Cancel saves nothing');
    await tapSave('Secret world');
    const download = engine === chromium ? page.waitForEvent('download', { timeout: 10000 }).catch(() => null) : null;
    await sheet.getByRole('button', { name: 'Save the copy' }).tap();
    await page.waitForFunction((n) => window.__files.length === n + 1, before, { timeout: 10000 }).catch(() => {});
    check(tag, (await files()) === before + 1, 'Save the copy hands it over');
    const d = await download;
    if (d) {
      const heir = readWorldFile(new Uint8Array(readFileSync(await d.path()))).files.map((f) => new TextDecoder().decode(f.data)).find((t) => t.includes('The heir'));
      check(tag, /"hidden": true/.test(heir ?? ''), 'and the element is in it, still marked');
    }
  }
  check(tag, errors.length === 0, `no page errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
  await browser.close();
}

if (only !== 'webkit') await walk(chromium, 'chromium');
if (only !== 'chromium') await walk(webkit, 'webkit');
console.log(failures ? `\n${failures} FAILED` : '\nall ok');
process.exit(failures ? 1 : 0);
