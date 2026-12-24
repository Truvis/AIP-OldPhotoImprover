#!/usr/bin/env node
/* Packages the built site for hosting on any web server.
 *
 *   npm run package    -> dist/fixer-site.zip   (runs `npm run build` first)
 *
 * The zip holds one folder, fixer/: everything in docs/ (the page, the web-app manifest, the service worker, the icons
 * and the install screenshot), the licence files, and HOSTING.txt. Upload the folder's contents to a web server's
 * root, or the folder itself to serve the app under /fixer/: every path in the site is relative, so it works at any
 * address.
 *
 * The zip is deterministic: entries are in a fixed order with a fixed timestamp, so the same docs/ always gives the
 * same bytes. It is written with Node's zlib only (no `zip` command), so it works the same on every system.
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DOCS = join(ROOT, 'docs');
const OUT = join(ROOT, 'dist', 'fixer-site.zip');
const TOP = 'fixer/';

const HOSTING = `Fixer: hosting the app

This folder is the whole Fixer web app. Copy everything in it to any static web host (Apache, nginx, IIS, GitHub
Pages, Netlify, Cloudflare Pages, Amazon S3 and similar). There is no server code, database or build step.

- Serve it over HTTPS. Browsers only allow installing the app and using it offline (manifest.webmanifest and sw.js)
  on https:// sites, and on http://localhost for testing.
- It can live at the site's root or in a sub-folder (for example https://example.com/fixer/): every path is relative.
- Keep the files together: the page asks its server for sw.js, manifest.webmanifest and icons/. For one file on its
  own, use dist/fixer.html (npm run build) instead.
- If your server does not know the .webmanifest extension, map it to the type application/manifest+json.
- Photos are processed in the visitor's browser and are never uploaded; the page contacts no other server.

LICENSE, THIRD_PARTY_NOTICES.md and licenses/ cover the code and fonts inside the app; keep them with the files.
`;

/** Every file under dir, as paths relative to it with forward slashes, sorted so the zip is the same every time. */
function walk(dir, base = dir) {
  return readdirSync(dir).sort().flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p, base) : [relative(base, p).split('\\').join('/')];
  });
}

const entries = [
  ...walk(DOCS).map((f) => ({ name: TOP + f, data: readFileSync(join(DOCS, f)) })),
  { name: `${TOP}HOSTING.txt`, data: Buffer.from(HOSTING) },
  { name: `${TOP}LICENSE`, data: readFileSync(join(ROOT, 'LICENSE')) },
  { name: `${TOP}THIRD_PARTY_NOTICES.md`, data: readFileSync(join(ROOT, 'THIRD_PARTY_NOTICES.md')) },
  ...walk(join(ROOT, 'licenses')).map((f) => ({ name: `${TOP}licenses/${f}`, data: readFileSync(join(ROOT, 'licenses', f)) })),
];
if (!entries.some((e) => e.name === `${TOP}index.html`)) throw new Error('docs/index.html is missing: run `npm run build` first.');

// CRC-32 (the zip checksum), table-driven; zlib.crc32 needs Node 22, the build supports 18
const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

// Fixed DOS timestamp, 2026-01-01 00:00, for a deterministic zip.
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1, DOS_TIME = 0;

// Zip writer: deflated entries (stored when deflate does not help, as with PNG and JPEG), UTF-8 names (flag 0x0800),
// Unix file mode 0644 so unzip on Linux and macOS makes ordinary readable files, a central directory and the end record.
const locals = [], central = [];
let offset = 0;
for (const { name, data } of entries) {
  const nm = Buffer.from(name, 'utf8'), crc = crc32(data);
  const packed = deflateRawSync(data, { level: 9 });
  const store = packed.length >= data.length, body = store ? data : packed, method = store ? 0 : 8;
  const h = Buffer.alloc(30);
  h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(method, 8);
  h.writeUInt16LE(DOS_TIME, 10); h.writeUInt16LE(DOS_DATE, 12); h.writeUInt32LE(crc, 14);
  h.writeUInt32LE(body.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(nm.length, 26); h.writeUInt16LE(0, 28);
  const c = Buffer.alloc(46);
  c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE((3 << 8) | 20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8);
  c.writeUInt16LE(method, 10); c.writeUInt16LE(DOS_TIME, 12); c.writeUInt16LE(DOS_DATE, 14); c.writeUInt32LE(crc, 16);
  c.writeUInt32LE(body.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(nm.length, 28);
  c.writeUInt32LE((0o100644 << 16) >>> 0, 38); c.writeUInt32LE(offset, 42);
  locals.push(h, nm, body); central.push(c, nm);
  offset += h.length + nm.length + body.length;
}
const cdSize = central.reduce((n, b) => n + b.length, 0);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
end.writeUInt32LE(cdSize, 12); end.writeUInt32LE(offset, 16);

mkdirSync(dirname(OUT), { recursive: true });
const zip = Buffer.concat([...locals, ...central, end]);
writeFileSync(OUT, zip);
console.log(`wrote ${relative(ROOT, OUT)} (${(zip.length / 1048576).toFixed(2)} MiB, ${entries.length} files in ${TOP})`);
