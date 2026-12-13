// A real sign-in through SDK 4.31: a crew account signs in on Lantern
// with its username, and again with its email (read from keel's /account on the first sign-in's token,
// since only the name comes from outside); each lands on Your worlds with the phone's own token;
// each token Lantern minted is recorded by its id as keel answers the mint, then revoked by that id and
// read back 401; no row is picked from a list. No question is asked, nothing is written.
//
// Run from tools/lantern: CREW_WALK_<X>_*=… node walk/live-signin.mjs [crew-walk-b]
// LANTERN_URL picks the build (default the local preview). Credentials are read at run time, never printed.
import { chromium } from 'playwright';

const API = 'https://www.onlyworlds.com/api/v2';
const SITE = process.env.LANTERN_URL ?? 'http://localhost:5181';
const acct = process.argv.find((a) => a.startsWith('crew-walk-')) ?? 'crew-walk-b';
// The account, from the environment (set from outside the repository), never printed.
const crewEnv = (k) => {
  const name = `CREW_WALK_${acct.slice(-1).toUpperCase()}_${k}`;
  if (process.env[name]) return process.env[name];
  console.error(`set ${name}: the team's walk-accounts runner sets it, from outside the repository`);
  process.exit(2);
};
const password = crewEnv('PASSWORD');
const logins = [crewEnv('LOGIN')];

const browser = await chromium.launch();
const minted = [];
let failed = 0;
for (let i = 0; i < logins.length; i++) {
  const login = logins[i];
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('response', async (r) => {
    if (r.request().method() === 'POST' && r.url().startsWith(`${API}/account/tokens`) && r.status() === 201) {
      try { const j = await r.json(); if (j.id && j.token) minted.push({ id: j.id, token: j.token }); } catch { /* not json */ }
    }
  });
  await page.goto(`${SITE}/#/signin`);
  await page.waitForSelector('[data-screen="signin"]');
  await page.locator('input[aria-label="Email or username"]').fill(login);
  await page.locator('input[aria-label="Password"]').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const landed = await page.waitForURL(/#\/worlds/, { timeout: 30000 }).then(() => true, () => false);
  const err = await page.locator('.error').first().textContent().catch(() => '');
  const token = await page.evaluate(() => new Promise((resolve) => {
    const open = indexedDB.open('lantern');
    open.onsuccess = () => {
      try {
        const tx = open.result.transaction('kv', 'readonly');
        const get = tx.objectStore('kv').get('accountToken');
        get.onsuccess = () => resolve(get.result?.value ?? get.result ?? null);
        get.onerror = () => resolve(null);
      } catch { resolve(null); }
    };
    open.onerror = () => resolve(null);
  }));
  const which = login.includes('@') ? 'email' : 'username';
  const ok = landed && typeof token === 'string' && token.startsWith('ow_a_');
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} signed in with the ${which}: ${landed ? 'Your worlds' : `stayed, ${JSON.stringify(err)}`}; token kept: ${typeof token === 'string' && token.startsWith('ow_a_')}; page errors: ${errors.length || 'none'}`);
  if (ok && !minted.some((m) => m.token === token)) { console.log('FAIL the kept token is not one this walk saw minted'); failed++; }
  if (i === 0 && ok) {
    // The account's address, from keel's own answer on the token Lantern kept: the second sign-in types it.
    const me = await fetch(`${API}/account`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) }).then((r) => r.json()).catch(() => null);
    if (typeof me?.email === 'string' && me.email.includes('@')) logins.push(me.email);
    else { console.log('FAIL keel\'s /account named no address for the second sign-in'); failed++; }
  }
  await ctx.close();
}
await browser.close();

// Revoke each token this walk saw minted, by its recorded id and with itself, and read it back.
for (const m of minted) {
  const auth = { Authorization: `Bearer ${m.token}` };
  const del = await fetch(`${API}/account/tokens/${encodeURIComponent(m.id)}`, { method: 'DELETE', headers: auth, signal: AbortSignal.timeout(15000) });
  const after = await fetch(`${API}/account`, { headers: auth, signal: AbortSignal.timeout(15000) });
  console.log(`token ${m.id} revoked by its recorded id: DELETE ${del.status}, then GET /account ${after.status}`);
  if (after.status !== 401) failed++;
}
process.exit(failed ? 1 : 0);
