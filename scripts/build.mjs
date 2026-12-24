#!/usr/bin/env node
/* Builds Fixer.
 *
 *   npm run build          -> docs/  the site, for the Docker image, GitHub Pages or any web host: index.html (the
 *                                    whole app in one file), the web-app manifest, the service worker, icons and the
 *                                    link-preview image
 *                             dist/fixer.html  the standalone app: the same page without the parts that need a site
 *   npm run build:debug    -> build/fixer.debug.html  the same app with test hooks, used by tests/e2e
 *
 * The page template (src/app.html) has double-brace placeholders; this script fills them with the fonts, favicons,
 * the engine (OpenCV.js, the pipeline and the worker, compressed), the options in fixer.config.json, the sample print,
 * the TIFF decoders and the app, all read from the repository and node_modules/. No network access and no dependencies
 * beyond Node 18+ and `npm install`.
 *
 * Link previews need absolute addresses: set "homepage" in package.json to the site's address (for GitHub Pages,
 * https://<user>.github.io/<repo>/) and rebuild to add og:url, og:image and a large preview card.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DEBUG = process.argv.includes('--debug');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

// file helpers: rel() shortens a path for messages; need() stops with a hint when a file is missing;
// text(), b64() and mod() read a repository file as text, as base64, or from node_modules
const rel = (p) => relative(ROOT, p);
function need(path) {
  if (!existsSync(path)) {
    const hint = path.includes('node_modules') ? ' Run `npm install` first.' : '';
    throw new Error(`missing ${rel(path)}.${hint}`);
  }
  return path;
}
const text = (p) => readFileSync(need(join(ROOT, p)), 'utf8');
const b64 = (p) => readFileSync(need(join(ROOT, p))).toString('base64');
const mod = (p) => text(join('node_modules', p));

/** Replaces `find` with `repl` exactly once, so a change in app.js that moves a hook point fails the build loudly. */
function replaceOnce(src, find, repl, what) {
  const n = src.split(find).length - 1;
  if (n !== 1) throw new Error(`debug hook "${what}": expected 1 match in src/app.js, found ${n}`);
  return src.replace(find, () => repl);
}

/** Test hooks for the debug build: window.__fx exposes the interface state, window.__engines the engine pool, and
 *  #engines=N in the page address fixes the number of engines (tests/e2e/engines.py compares 1 and 2). */
function debugApp(src) {
  src = replaceOnce(src, 'const ENGINE_MAX = (() => {', 'let ENGINE_MAX = (() => {', 'ENGINE_MAX');
  src = replaceOnce(src, '  const engines = [];',
    "  { const m = location.hash.match(/engines=(\\d)/); if (m) ENGINE_MAX = +m[1]; }\n  const engines = [];", 'engines=N');
  src = replaceOnce(src, 'loadPrefs(); el.fmt.value = STATE.fmt;',
    'window.__fx = STATE; window.__engines = engines; loadPrefs(); el.fmt.value = STATE.fmt;', 'window.__fx');
  return src;
}

// a value made safe for an HTML attribute
const escAttr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const homepage = (pkg.homepage || '').trim().replace(/\/?$/, '/');   // '' stays '/' and means "not set"
const site = homepage !== '/' ? homepage : '';

/** Link-preview tags that need the site's absolute address; a plain summary card without it. */
function socialTags() {
  if (!site) return '<meta name="twitter:card" content="summary">';
  return [
    `<meta property="og:url" content="${escAttr(site)}">`,
    `<meta property="og:image" content="${escAttr(site + 'icons/social.jpg')}">`,
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    '<meta property="og:image:alt" content="Fixer: a faded print beside the same print restored, on a black album page.">',
    '<meta name="twitter:card" content="summary_large_image">',
  ].join('\n');
}

// the options block of the page; "<" is written as an escape so no text in it can end the script block early
const config = JSON.stringify(JSON.parse(text('fixer.config.json'))).replaceAll('<', '\\u003c');
// The engine, which app.js unpacks and starts as a Web Worker. Compressed, it is a third of its size. Packed with pako
// because Node's own zlib gives different bytes on different processors, and the build must not.
need(join(ROOT, 'node_modules', 'pako', 'index.js'));
const engine = createRequire(import.meta.url)('pako').gzip([mod('@techstark/opencv-js/dist/opencv.js'), text('src/pipeline.js'), text('src/worker.js')].join('\n;\n'), { level: 9 });

const parts = {
  FONT_HANKEN: b64('node_modules/@fontsource-variable/hanken-grotesk/files/hanken-grotesk-latin-wght-normal.woff2'),
  FONT_CAVEAT: b64('node_modules/@fontsource/caveat/files/caveat-latin-500-normal.woff2'),
  FAVICON_SVG: `data:image/svg+xml;base64,${b64('assets/icons/favicon.svg')}`,
  FAVICON_PNG: `data:image/png;base64,${b64('assets/icons/favicon-32.png')}`,
  SOCIAL: socialTags(),
  CONFIG: config,
  ENGINE: Buffer.from(engine).toString('base64'),
  DEMO: b64('assets/demo.jpg'),
  // pako's inflate (MIT and Zlib) unpacks the engine; the TIFF worker is pako again, then UTIF.js (MIT), then tiff.js
  PAKO: mod('pako/dist/pako_inflate.min.js'),
  TIFF: [mod('utif/UTIF.js'), text('src/tiff.js')].join('\n;\n'),
  APP: DEBUG ? debugApp(text('src/app.js')) : text('src/app.js'),
};

// Scripts are inlined into <script> blocks, where "</script" would end the block early and "<!--" switches the
// HTML parser into a different mode; neither may appear in any inserted part.
for (const [k, v] of Object.entries(parts)) {
  for (const bad of ['</script', '<!--']) {
    if (v.toLowerCase().includes(bad)) throw new Error(`${k} contains "${bad}", which would break the page`);
  }
}

/** Fills the template. site: false leaves out what only a hosted copy can use (link previews, the manifest and the
 *  service worker). Splitting on the placeholders means inserted text is never scanned again. */
function page(site) {
  const tpl = text('src/app.html').replace(/\{\{SITE_ONLY\}\}([\s\S]*?)\{\{\/SITE_ONLY\}\}/g, site ? '$1' : '');
  const used = new Set(['SCRIPT_HASHES']);
  const html = tpl.replace(/\{\{([A-Z_]+)\}\}/g, (m, k) => {
    if (k === 'SCRIPT_HASHES') return m;                       // needs the finished scripts; filled in below
    if (!(k in parts)) throw new Error(`src/app.html: unknown placeholder ${m}`);
    used.add(k);
    return k === 'SOCIAL' && !site ? '' : parts[k];
  }).replace(/\r\n?/g, '\n');                                // as an HTML parser reads it, so the hashes match
  const unused = Object.keys(parts).filter((k) => !used.has(k));
  if (unused.length) throw new Error(`src/app.html is missing placeholders for: ${unused.join(', ')}`);
  // the content security policy names each script by its hash, so no other script can run in the page
  const hashes = [...html.matchAll(/<script(?: id="\w+")?>([\s\S]*?)<\/script>/g)].map((m) => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`);
  return html.replace('{{SCRIPT_HASHES}}', hashes.join(' '));
}

// sizes for the build report
const mib = (n) => `${(n / 1048576).toFixed(2)} MiB`;

if (DEBUG) {
  const out = join(ROOT, 'build', 'fixer.debug.html');
  const html = page(false);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, html);
  console.log(`wrote ${rel(out)} (${mib(Buffer.byteLength(html))}, with test hooks)`);
  process.exit(0);
}

// ---- the standalone app: one file, nothing beside it
const alone = page(false);
mkdirSync(join(ROOT, 'dist'), { recursive: true });
writeFileSync(join(ROOT, 'dist', 'fixer.html'), alone);

// ---- the site
const DOCS = join(ROOT, 'docs');
mkdirSync(join(DOCS, 'icons'), { recursive: true });
writeFileSync(join(DOCS, 'index.html'), page(true));
// .nojekyll: serve the files as they are, without GitHub Pages' Jekyll processing
writeFileSync(join(DOCS, '.nojekyll'), '');

const ICONS = ['icon.svg', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png', 'social.jpg'];
for (const f of ICONS) copyFileSync(need(join(ROOT, 'assets', 'icons', f)), join(DOCS, 'icons', f));

// Web-app manifest. Paths are relative to the manifest, so the site works at any address (a GitHub Pages project
// site lives under /<repo>/). Without an explicit id, browsers identify the app by its start_url, which is unique
// per site; with "homepage" set, the id is that address's path.
const manifest = {
  name: 'Fixer',
  short_name: 'Fixer',
  description: pkg.description,
  lang: 'en',
  dir: 'ltr',
  start_url: './',
  scope: './',
  display: 'standalone',
  background_color: '#262320',
  theme_color: '#262320',
  categories: ['photo', 'utilities'],
  icons: [
    { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: 'icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    { src: 'icons/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
  ],
};
if (site) manifest.id = new URL(site).pathname;
// A wide screenshot lets Chromium show its richer install dialog on desktop (made by scripts/make-screenshot.py).
if (existsSync(join(ROOT, 'assets', 'screenshot.png'))) {
  copyFileSync(join(ROOT, 'assets', 'screenshot.png'), join(DOCS, 'screenshot.png'));
  manifest.screenshots = [{ src: 'screenshot.png', sizes: '1280x800', type: 'image/png', form_factor: 'wide', label: 'Fixer cleaning a faded print' }];
}
writeFileSync(join(DOCS, 'manifest.webmanifest'), `${JSON.stringify(manifest, null, 2)}\n`);

// Service worker: its cache name carries a hash of everything it caches, so each build that changes the app also
// changes sw.js, which is how browsers notice an update.
let sw = text('src/sw.js');
const listed = [...sw.matchAll(/^\s+'([^']+)',$/gm)].map((m) => m[1]);
for (const f of listed) need(join(DOCS, f));
const hash = createHash('sha256');
for (const f of listed) hash.update(f).update(readFileSync(join(DOCS, f)));
const build = hash.digest('hex').slice(0, 12);
if (!sw.includes('__BUILD__')) throw new Error('src/sw.js: missing the __BUILD__ marker');
sw = sw.replaceAll('__BUILD__', build);
writeFileSync(join(DOCS, 'sw.js'), sw);

const size = (f) => statSync(join(DOCS, f)).size;
console.log(`wrote dist/fixer.html (${mib(Buffer.byteLength(alone))}, the standalone app)`);
console.log(`wrote docs/ (build ${build}${site ? `, site ${site}` : ', no "homepage" set: link previews without an image'})`);
for (const f of ['index.html', 'manifest.webmanifest', 'sw.js', ...ICONS.map((i) => `icons/${i}`), ...(manifest.screenshots ? ['screenshot.png'] : [])]) {
  console.log(`  ${f.padEnd(28)} ${size(f) > 1048576 ? mib(size(f)) : `${(size(f) / 1024).toFixed(1)} KiB`}`);
}
