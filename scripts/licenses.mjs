/**
 * The licences of other people's work in a build: the packages and fonts that are really in it,
 * each with its licence's own text, written into the build as licenses.txt.
 *
 * MIT, BSD, Apache-2.0 and the SIL OFL all ask that their text goes along with a copy of the work,
 * and a minified bundle drops it. So the list is read from the output and not from package.json: a
 * package's own dependencies are in the page as much as the ones named there, and a build tool is not.
 *
 * A package with no licence text to be found stops the build and is named. The answer to that is
 * never a skip: find the text, and put it in TEXTS with the address it was read at.
 *
 * Copied from Atlas (https://github.com/OnlyWorlds/atlas, scripts/licenses.mjs at ee5f745a): change it
 * there first, then copy it here. What differs in the copy: a licence file may be named MIT-LICENCE,
 * `own` names icons kept as paths in a source file as well as fonts, and `ownWorker` names a service
 * worker written by hand, which has no Workbox in it.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const FILE = /^((mit-)?licen[cs]e|copying|copyright|notice|unlicense|third[-_]?party)/i;
const FONT = /\.(woff2?|ttf|otf|eot)$/i;

const MIT = (copyright) => `MIT License

${copyright}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;
export { MIT as mitText };

/** Packages that ship no licence file: the text, and where it was read. */
export const TEXTS = {
  // https://github.com/kazuhikoarase/qrcode-generator/blob/master/LICENSE (read 2026-12-25)
  'qrcode-generator': MIT('Copyright (c) 2009 Kazuhiko Arase'),
  // https://github.com/oxc-project/oxc/blob/main/npm/runtime/LICENSE (read 2026-12-25). The
  // helpers are Babel's; the build tool carries them inside itself, so no package folder holds them.
  '@oxc-project/runtime': MIT('Copyright (c) 2014-present Sebastian McKenzie and other contributors'),
  // https://github.com/guybedford/es-module-shims/blob/main/LICENSE (read 2026-12-25)
  'es-module-shims': MIT('Copyright (C) 2018-2021 Guy Bedford'),
};

/** Vite's file goes on with the licences of what is inside Vite, the program: none of it reaches a page. */
const CUT = { vite: /\n# Licenses of bundled dependencies[\s\S]*$/ };

/** The modules a build tool writes into the output itself, under names that are no file. */
const VIRTUAL = [
  // adapted from es-module-shims, as Vite's source said of it (modulePreloadPolyfill.ts, to 5.4)
  { at: /^vite\/modulepreload-polyfill/, of: ['vite', 'es-module-shims'] },
  { at: /^vite\//, of: ['vite'] },
  { at: /^rolldown\//, of: ['rolldown'] },
  { at: /^\/?@vite-plugin-pwa\//, of: ['vite-plugin-pwa'] },
  { at: /^@oxc-project\+runtime@([^/]+)\//, of: ['@oxc-project/runtime'] },
];

const slashes = (p) => p.replaceAll('\\', '/');
/** One newline, no byte order mark, no blank lines around it. */
export const tidy = (text) => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').replace(/^\n+|\n+$/g, '');

/** Is this the name of a licence or a notice? */
export const isLicence = (name) => FILE.test(name) && !/\.(js|mjs|cjs|ts|rs)$/i.test(name);

/** The licence and notice files of a folder, as { file, text }, by name. One word is the path of a link, not a text. */
export function licenceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && isLicence(e.name))
    .map((e) => e.name).sort()
    .map((file) => ({ file, text: tidy(readFileSync(join(dir, file), 'utf8')) }))
    .filter((t) => /\s/.test(t.text));
}

/** Is there a licence among them? A NOTICE or a COPYRIGHT goes beside one and never stands for it. */
export const hasLicence = (files) => files.some((f) => !/^(notice|copyright)/i.test(f.file));

/** A package's folder as Node finds it from `from`: the nearest node_modules that holds it, upwards. */
export function packageDir(name, from) {
  for (let d = resolve(from); ; d = dirname(d)) {
    const at = join(d, 'node_modules', name);
    if (existsSync(join(at, 'package.json'))) return at;
    if (dirname(d) === d) return null;
  }
}

/** One package of the list, read from its folder. Throws, naming it, when it has no licence text. */
export function readPackage(dir, texts = TEXTS) {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const license = typeof pkg.license === 'string' ? pkg.license : pkg.license?.type ?? pkg.licenses?.map((l) => l.type).join(' OR ') ?? '';
  const files = licenceFiles(dir);
  if (!hasLicence(files) && texts[pkg.name]) files.unshift({ file: 'LICENSE', text: tidy(texts[pkg.name]) });
  if (CUT[pkg.name]) for (const f of files) f.text = tidy(f.text.replace(CUT[pkg.name], ''));
  return checked({ name: pkg.name, version: pkg.version, license, source: `https://www.npmjs.com/package/${pkg.name}/v/${pkg.version}`, files });
}

/** Throws, naming the package, unless it has a licence and its text. */
export function checked(p) {
  const who = `${p.name} ${p.version ?? ''}`.trim();
  if (!hasLicence(p.files)) throw new Error(`licences: ${who} is in the build and has no licence text to be found. Find it, and add it to the table of texts with where it was read.`);
  if (!p.license) throw new Error(`licences: ${who} is in the build and names no licence.`);
  return p;
}

const real = (path) => slashes(realpathSync.native(path));
/** Is this file outside the project, links followed on both sides? A package linked in from elsewhere is. */
export const isOutside = (file, root) => existsSync(file) && !real(file).startsWith(real(root).replace(/\/$/, '') + '/');

/** The package a file outside the project belongs to: the folder of the nearest package.json that names one. */
function packageAbove(file) {
  for (let d = dirname(real(file)); ; d = dirname(d)) {
    const at = join(d, 'package.json');
    if (existsSync(at) && JSON.parse(readFileSync(at, 'utf8')).name) return d;
    if (dirname(d) === d) throw new Error(`licences: ${slashes(file)} is in the build, from outside the project, and no package.json above it says whose it is.`);
  }
}

/**
 * The packages behind a build's module ids and asset sources. `root` is the project's folder;
 * `own` names the work of others kept as files in the repository, a font or a source file with icons
 * in it: { at, name, version, license, source, file }, `file` being the licence's text.
 */
export function packagesOf(ids, { root, own = [], texts = TEXTS }) {
  const base = slashes(resolve(root)) + '/';
  const found = new Map();
  const add = (p) => found.set(`${p.name}@${p.version}`, p);
  const seen = new Set();
  const addDir = (dir) => { if (!seen.has(dir)) { seen.add(dir); add(readPackage(dir, texts)); } };
  for (const raw of ids) {
    const id = slashes(raw).replace(/^\0+/, '').replace(/[?#].*$/, '');
    const cut = id.lastIndexOf('node_modules/');
    if (cut !== -1) {
      const inside = id.slice(cut + 'node_modules/'.length).split('/');
      const dir = id.slice(0, cut) + 'node_modules/' + inside.slice(0, inside[0].startsWith('@') ? 2 : 1).join('/');
      addDir(resolve(root, dir));
      continue;
    }
    const tool = VIRTUAL.find((v) => v.at.test(id));
    if (tool) {
      for (const name of tool.of) {
        // rolldown is found from Vite, which brings it
        const dir = packageDir(name, root) ?? packageDir(name, packageDir('vite', root) ?? root);
        if (dir) addDir(dir);
        else add(checked({ name, version: tool.at.exec(id)[1] ?? '', license: 'MIT', source: `https://www.npmjs.com/package/${name}`, files: texts[name] ? [{ file: 'LICENSE', text: tidy(texts[name]) }] : [] }));
      }
      continue;
    }
    const path = id.startsWith(base) ? id.slice(base.length) : id;
    if (isOutside(resolve(root, path), root)) { addDir(packageAbove(resolve(root, path))); continue; }
    const face = own.find((o) => o.at.test(path));
    if (face) {
      add(checked({ name: face.name, version: face.version, license: face.license, source: face.source, files: [{ file: 'LICENSE', text: tidy(readFileSync(resolve(root, face.file), 'utf8')) }] }));
      continue;
    }
    if (FONT.test(path)) throw new Error(`licences: the font ${path} is in the build and no licence is named for it.`);
    // what is left must be a file of the project: a name that is neither is somebody's code
    if (!existsSync(resolve(root, path))) throw new Error(`licences: ${id} is in the build and belongs to no package known here.`);
  }
  return [...found.values()];
}

/** A service worker written by hand holds no package: it may load no code from elsewhere, or the build stops. */
function checkOwnWorker(path) {
  if (/\bimportScripts\b|\bimport\b\s*[\w*{('"]/.test(readFileSync(path, 'utf8'))) throw new Error(`licences: ${slashes(path)} loads other code, and what is in it is not known.`);
}

/**
 * The Workbox packages in a built service worker. Workbox is bundled by its own build, whose modules
 * no plugin here sees, but each of its packages leaves its name in the output (`workbox:core:7.4.0`).
 * What those packages depend on (idb, which leaves none) counts with them.
 */
export function workerPackages(outDir, { root, texts = TEXTS }) {
  if (!existsSync(join(outDir, 'sw.js'))) return [];
  const code = readdirSync(outDir).filter((f) => f === 'sw.js' || /^workbox-.*\.js$/.test(f)).map((f) => readFileSync(join(outDir, f), 'utf8')).join('\n');
  const names = new Set([...code.matchAll(/workbox:([a-z-]+):\d/g)].map((m) => `workbox-${m[1]}`));
  if (!names.size) throw new Error('licences: the service worker names none of its Workbox packages, so what is in it is not known.');
  const pwa = packageDir('vite-plugin-pwa', root) ?? root;
  const from = packageDir('workbox-build', pwa) ?? root;
  const dirs = new Set();
  const walk = (name, at) => {
    const dir = packageDir(name, at);
    if (!dir) throw new Error(`licences: ${name} is in the service worker and is not installed.`);
    if (dirs.has(dir)) return;
    dirs.add(dir);
    for (const dep of Object.keys(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).dependencies ?? {})) walk(dep, dir);
  };
  for (const n of names) walk(n, from);
  return [...dirs].map((d) => readPackage(d, texts));
}

const byName = (a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : a.version < b.version ? -1 : a.version > b.version ? 1 : 0);

/**
 * The list as a page of plain text: every name first, then the texts. A text several packages
 * share word for word stands once, under all their names.
 *
 * It opens with a byte order mark: the desktop app hands a .txt over with no charset, and a browser
 * then reads the names in it as another alphabet.
 */
export function renderLicenses(head, packages) {
  const unique = new Map(packages.map((p) => [`${p.name}@${p.version}`, p]));
  const list = [...unique.values()].sort(byName);
  const line = (p) => `${p.name}${p.version ? ' ' + p.version : ''} (${p.license})`;
  const groups = new Map();
  for (const p of list) {
    const text = p.files.map((f) => (p.files.length > 1 ? `[${f.file}]\n\n${f.text}` : f.text)).join('\n\n');
    groups.set(text, [...(groups.get(text) ?? []), p]);
  }
  const rule = '='.repeat(80);
  const parts = [...groups].map(([text, ps]) => `${rule}\n${ps.map((p) => `${line(p)}\n  ${p.source}`).join('\n')}\n${'-'.repeat(80)}\n\n${text}\n`);
  return `\uFEFF${tidy(head)}\n\n${list.map((p) => `  ${line(p)}`).join('\n')}\n\n${parts.join('\n')}`;
}

/**
 * The Vite plugin: writes `licenses.txt` into the build's folder, last. One thing it cannot see: a
 * package's stylesheet brought in by an `@import` inside another stylesheet, which is no module of
 * its own. Import a package's stylesheet from a script instead.
 *
 * Vite's own `build.license` lists the packages of the chunks alone: no worker, service worker, font or
 * build tool's helper, no NOTICE, and a package with no text passes in silence. The walk here is needed
 * for all of those, and once it is there the chunks are one more line of it.
 */
export function licensesPlugin({ head, own = [], texts = TEXTS, file = 'licenses.txt', ownWorker = '' }) {
  const ids = new Set();
  let config;
  let written = false;
  const take = (bundle) => {
    for (const f of Object.values(bundle)) for (const id of f.type === 'chunk' ? Object.keys(f.modules) : f.originalFileNames ?? []) ids.add(id);
  };
  return {
    name: 'licenses',
    apply: 'build',
    config: () => ({
      // a file written into a stylesheet or script as data leaves no trace in the output: a font, and any file of a
      // package, stays a file. For the rest Vite's own limit stands.
      build: { assetsInlineLimit: (path) => (FONT.test(path) || slashes(path).includes('/node_modules/') || isOutside(path, config.root) ? false : undefined) },
      // a worker is a bundle of its own, with plugins of its own
      worker: { plugins: () => [{ name: 'licenses-worker', generateBundle(_o, bundle) { take(bundle); } }] },
    }),
    configResolved(c) { config = c; },
    generateBundle(_o, bundle) {
      take(bundle);
    },
    writeBundle() { written = true; },
    // after the service worker, which is written in this same hook
    closeBundle: {
      order: 'post',
      sequential: true,
      handler() {
        if (!written) return; // the build failed before it had an output, and says why itself
        const { root } = config;
        const outDir = resolve(root, config.build.outDir);
        // public/ is copied as it stands, past every bundle
        const { publicDir } = config;
        if (publicDir && existsSync(publicDir)) for (const f of readdirSync(publicDir, { recursive: true })) if (FONT.test(f)) ids.add(join(publicDir, f));
        if (ownWorker) checkOwnWorker(resolve(root, ownWorker));
        const packages = [...packagesOf(ids, { root, own, texts }), ...(ownWorker ? [] : workerPackages(outDir, { root, texts }))];
        const text = renderLicenses(head, packages);
        writeFileSync(join(outDir, file), text, 'utf8');
        config.logger.info(`licences: ${packages.length} packages and fonts in ${file} (${Math.round(Buffer.byteLength(text) / 1024)} KB)`);
      },
    },
  };
}
