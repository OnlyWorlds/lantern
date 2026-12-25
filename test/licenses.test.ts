/**
 * licenses.txt (scripts/licenses.mjs), read from a real build of this repository: the list is not empty,
 * holds what Lantern is known to be made with, and the built page links to it.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';

const out = mkdtempSync(join(tmpdir(), 'licenses-'));
beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'production');
  await build({ logLevel: 'silent', build: { outDir: out, emptyOutDir: true } });
  vi.unstubAllEnvs();
}, 120_000);
afterAll(() => { rmSync(out, { recursive: true, force: true }); });

it('the build carries the licence of each package in it', () => {
  const text = readFileSync(join(out, 'licenses.txt'), 'utf8');
  const names = text.slice(0, text.indexOf('='.repeat(80))).split('\n').filter((l) => l.startsWith('  '));
  // a name in the list, and words of its own licence further down
  for (const [name, words] of [
    ['leaflet', 'Volodymyr Agafonkin'],
    ['leaflet.markercluster', 'David Leaver'],
    ['qrcode-generator', 'Kazuhiko Arase'],
    ['@onlyworlds/sdk', 'MIT License'],
    ['fflate', 'Arjun Barrett'],
    ['@fontsource/lato', 'Reserved Font Name'],
    ['@fontsource-variable/bricolage-grotesque', 'The Bricolage Grotesque Project Authors'],
    ['Material Symbols', 'Apache License'],
    ['Feather', 'Cole Bemis'],
  ]) {
    expect(names.some((l) => l.startsWith(`  ${name} `)), name).toBe(true);
    expect(text, name).toContain(words);
  }
});

it('the built page links to it', () => {
  const files = readdirSync(out, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.js') && f !== 'sw.js');
  const code = files.map((f) => readFileSync(join(out, f), 'utf8')).join('\n');
  expect(code).toMatch(/href[:=]\s*["'`]\/licenses\.txt["'`]/);
  expect(code).toContain('Licences of the code and fonts Lantern uses');
});

it('the service worker does not keep it, and leaves a visit to it to the host', () => {
  const sw = readFileSync(join(out, 'sw.js'), 'utf8');
  expect(sw).toContain('"/manifest.webmanifest"');
  expect(sw).not.toContain('licenses.txt');
  const heard: Record<string, (e: unknown) => void> = {};
  const self = { location: { origin: 'https://lantern.example' }, addEventListener: (name: string, run: (e: unknown) => void) => { heard[name] = run; } };
  new Function('self', 'caches', 'fetch', sw)(self, { match: async () => 'the shell' }, async () => 'the host');
  const answered = (path: string): boolean => {
    let took = false;
    heard.fetch({ request: { method: 'GET', mode: 'navigate', url: self.location.origin + path }, respondWith: () => { took = true; } });
    return took;
  };
  expect(answered('/')).toBe(true);
  expect(answered('/licenses.txt')).toBe(false);
});
