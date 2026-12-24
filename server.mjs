#!/usr/bin/env node
/* Fixer server: serves the built site, and can lend the page one folder for photos. No dependencies beyond Node 18+.
 *
 *   npm run serve                              the site at http://localhost:8080/
 *   FIXER_STORAGE=~/scans npm run serve        the same, with a photo folder
 *   docker compose up                          in a container (Dockerfile, compose.yaml)
 *
 * Settings (environment):
 *   PORT, HOST       address to listen on; default 8080 on 127.0.0.1 (the container listens on all its interfaces)
 *   FIXER_CONFIG     options file for the page; default fixer.config.json beside this file
 *   FIXER_STORAGE    photo folder; storage is off without it
 *   FIXER_HOST       host names, separated by commas, that may use the photo folder besides localhost and IP addresses
 *   FIXER_MAX_MB     largest file that can be saved; default 200
 *
 * The site is read once at start, given its options and compressed, then answered from memory, so no address can reach
 * another file on disk.
 *
 * The photo folder (only with FIXER_STORAGE):
 *   GET api/photos          {photos: names in the folder, fixed: names in its "fixed" subfolder}
 *   GET api/photos/NAME     one photo
 *   PUT api/fixed/NAME      saves a result (JPEG or PNG) in "fixed"; an existing file is never replaced, the new one
 *                           gets a number instead. Answers {name}. An upload is a hidden .part file until it is whole,
 *                           at most 8 run at once, and none starts when the disk has under 1 GB free.
 * There is no way to change or delete anything through it. There are no accounts either: whoever can reach the port can
 * see the folder's photos, so keep it on localhost or put a signing-in proxy in front (README, Docker). Other web sites
 * are kept out by the browser (no CORS headers, same-origin resource policy) and by the Host check, which stops a site
 * that points its own name at this server (DNS rebinding). */
import { createHash, randomUUID } from 'node:crypto';
import { constants, readFileSync, readdirSync } from 'node:fs';
import { access, mkdir, open, readdir, rename, statfs, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { dirname, extname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const env = process.env, HERE = dirname(fileURLToPath(import.meta.url)), SITE = join(HERE, 'docs');
const PORT = Number(env.PORT || 8080), HOST = env.HOST || '127.0.0.1';
const STORAGE = env.FIXER_STORAGE ? resolve(env.FIXER_STORAGE) : '', FIXED = STORAGE && join(STORAGE, 'fixed');
const HOSTS = new Set(['localhost', ...(env.FIXER_HOST || '').toLowerCase().split(',').map((h) => h.trim()).filter(Boolean)]);
const MAX_BYTES = (Number(env.FIXER_MAX_MB) || 200) * 1048576, MAX_UPLOADS = 8, KEEP_FREE = 1e9;

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
};
const PHOTO = /\.(jpe?g|png|webp|gif|bmp|tiff?|heic|heif|avif)$/i, RESULT = /\.(jpe?g|png)$/i;
const HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin' };
const PART = /^\.[0-9a-f-]{36}\.part$/;      // an upload under way

// stops with one readable line instead of a stack trace
const stop = (message) => { console.error(`fixer: ${message}`); process.exit(1); };
const sha = (data) => createHash('sha256').update(data).digest('hex').slice(0, 12);

// ---- the site, in memory: address -> {body, gzip, type, etag}
const files = new Map();
function loadSite() {
  let config;
  const file = resolve(env.FIXER_CONFIG || join(HERE, 'fixer.config.json'));
  try { config = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { stop(`cannot read the options in ${file}: ${e.message}`); }
  if (!config || typeof config !== 'object' || Array.isArray(config)) stop(`${file} must hold one JSON object`);
  const read = (name) => { try { return readFileSync(join(SITE, name)); } catch { return stop(`missing docs/${name}: run npm run build first`); } };

  // the page gets its options, and may talk to this server only when it has a photo folder
  let page = read('index.html').toString().replace(/(<script type="application\/json" id="config">)[^<]*/,
    (m, tag) => tag + JSON.stringify({ ...config, storage: !!STORAGE }).replaceAll('<', '\\u003c'));
  if (STORAGE) page = page.replace('connect-src data:', "connect-src 'self' data:");
  // the service worker's cache is named after the page, so browsers also notice changed options
  const worker = read('sw.js').toString().replace(/'fixer-[0-9a-f]+'/, `'fixer-${sha(page)}'`);

  // every file, as an address below the site (not readdir's own recursion: Node 18.17 gets the folders wrong)
  const walk = (folder) => readdirSync(join(SITE, folder), { withFileTypes: true }).filter((e) => !e.name.startsWith('.'))
    .flatMap((e) => (e.isDirectory() ? walk(`${folder}${e.name}/`) : [`${folder}${e.name}`]));
  for (const name of walk('')) {
    const body = name === 'index.html' ? Buffer.from(page) : name === 'sw.js' ? Buffer.from(worker) : read(name);
    const type = TYPES[extname(name)] || 'application/octet-stream';
    files.set(`/${name}`, { body, gzip: /text|json|svg/.test(type) ? gzipSync(body) : null, type, etag: `"${sha(body)}"` });
  }
  files.set('/', files.get('/index.html'));
}

function sendFile(req, res, file) {
  const headers = { ...HEADERS, 'Content-Type': file.type, 'Cache-Control': 'no-cache', ETag: file.etag, Vary: 'Accept-Encoding' };
  if (file.type.startsWith('text/html')) headers['Content-Security-Policy'] = "frame-ancestors 'none'";       // the page's own policy cannot say this
  if (req.headers['if-none-match'] === file.etag) { res.writeHead(304, headers).end(); return; }
  const zipped = file.gzip && /\bgzip\b/.test(req.headers['accept-encoding'] || ''), body = zipped ? file.gzip : file.body;
  if (zipped) headers['Content-Encoding'] = 'gzip';
  res.writeHead(200, { ...headers, 'Content-Length': body.length }).end(req.method === 'HEAD' ? undefined : body);
}

// ---- the photo folder
// an error with an HTTP status, whose text is shown to the user
const refuse = (status, message) => Object.assign(new Error(message), { status });
// a file name, never a path or a hidden file; names for new files must also be valid on every system
const plain = (n, strict) => !!n && !n.startsWith('.') && !/[\x00-\x1f\\/]/.test(n) && !(strict && /[:*?"<>|]/.test(n));
const byName = new Intl.Collator(undefined, { numeric: true }).compare;
const names = async (dir, kind) => (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile() && plain(e.name) && kind.test(e.name)).map((e) => e.name).sort(byName);

async function sendPhoto(req, res, name) {
  // no symbolic links (they could lead out of the folder), and no waiting on pipes or devices
  const file = await open(join(STORAGE, name), constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const st = await file.stat();
    if (!st.isFile()) throw refuse(404, 'No such photo.');
    res.writeHead(200, { ...HEADERS, 'Content-Type': 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-store' });
    await pipeline(file.createReadStream({ autoClose: false, end: Math.max(0, st.size - 1) }), res);
  } finally { await file.close(); }
}

let uploads = 0;
async function savePhoto(req, name) {
  const tooLarge = () => refuse(413, `This file is larger than the server accepts (${MAX_BYTES / 1048576} MB).`);
  if (Number(req.headers['content-length']) > MAX_BYTES) throw tooLarge();
  if (uploads >= MAX_UPLOADS) throw refuse(503, 'The server is busy saving other files. Try again in a moment.');
  uploads++;
  req.setTimeout(20000, () => req.destroy());                   // an upload that goes silent gives its place back
  const part = join(FIXED, `.${randomUUID()}.part`);
  try {
    const { bavail, bsize } = await statfs(FIXED);
    if (bavail * bsize < KEEP_FREE + MAX_BYTES) throw refuse(507, 'The folder is almost full.');
    const file = await open(part, 'wx', 0o644);
    try {
      let size = 0, head = Buffer.alloc(0);
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BYTES) throw tooLarge();
        if (head.length < 4) head = Buffer.concat([head, chunk.subarray(0, 4)]);
        await file.appendFile(chunk);
      }
      if (!['ffd8ff', '89504e'].includes(head.toString('hex', 0, 3))) throw refuse(415, 'Only JPEG and PNG pictures can be saved.');
    } finally { await file.close(); }
    // take a free name first (wx: fails when it exists), then move the whole file onto that empty one in a single step
    const dot = name.lastIndexOf('.');
    for (let k = 1; ; k++) {
      const saved = k === 1 ? name : `${name.slice(0, dot)}-${k}${name.slice(dot)}`;
      try { await (await open(join(FIXED, saved), 'wx', 0o644)).close(); } catch (e) { if (e.code === 'EEXIST' && k < 10000) continue; throw e; }
      await rename(part, join(FIXED, saved));
      console.log(`saved ${JSON.stringify(saved)}`);
      return saved;
    }
  } finally { uploads--; await unlink(part).catch(() => {}); }      // nothing is left of an upload that failed
}

async function api(req, res, path) {
  const host = (req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
  if (!HOSTS.has(host) && !isIP(host.replace(/^\[|\]$/g, ''))) throw refuse(403, `The photo folder is not open to the name ${host.slice(0, 100)}. Add it to FIXER_HOST on the server.`);
  if (!['same-origin', undefined].includes(req.headers['sec-fetch-site'])) throw refuse(403, 'The photo folder is for the Fixer page only.');
  const json = (data) => { const body = JSON.stringify(data); res.writeHead(200, { ...HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) }).end(body); };
  const [, what, raw] = path.match(/^\/api\/(photos|fixed)(?:\/([^/]+))?$/) || [];
  let name; try { name = raw && decodeURIComponent(raw); } catch { name = '/'; }
  if (what === 'photos' && !raw && req.method === 'GET') return json({ photos: await names(STORAGE, PHOTO), fixed: await names(FIXED, RESULT) });
  if (what === 'photos' && raw && req.method === 'GET') { if (!plain(name) || !PHOTO.test(name)) throw refuse(404, 'No such photo.'); return sendPhoto(req, res, name); }
  if (what === 'fixed' && raw && req.method === 'PUT') { if (!plain(name, true) || !RESULT.test(name)) throw refuse(400, 'This file name cannot be used.'); return json({ name: await savePhoto(req, name) }); }
  throw refuse(404, 'Not found.');
}
// what the user sees for errors from the file system
const DISK = { ENOENT: [404, 'No such photo.'], ELOOP: [404, 'No such photo.'], ENOSPC: [507, 'The folder is full.'], EDQUOT: [507, 'The folder is full.'],
  EACCES: [500, 'The server may not use this folder.'], EROFS: [500, 'The folder is read-only.'], ENAMETOOLONG: [400, 'This file name is too long.'] };

const server = createServer(async (req, res) => {
  try {
    const path = req.url.split('?')[0];
    if (STORAGE && path.startsWith('/api/')) { await api(req, res, path); return; }
    if (!['GET', 'HEAD'].includes(req.method)) throw refuse(405, 'Method not allowed.');
    const file = files.get(path);
    if (!file) throw refuse(404, 'Not found.');
    sendFile(req, res, file);
  } catch (e) {
    if (req.destroyed && !req.complete || res.destroyed) { res.destroy(); return; }          // the visitor has gone
    const [status, message] = e.status ? [e.status, e.message] : DISK[e.code] || [500, 'Something went wrong on the server.'];
    if (status >= 500) console.error(`${req.method} failed:`, e.message);
    if (res.headersSent) { res.destroy(); return; }
    // the rest of a refused upload is not read
    res.writeHead(status, { ...HEADERS, 'Content-Type': 'text/plain; charset=utf-8', ...(req.complete ? {} : { Connection: 'close' }) }).end(message);
  }
});

loadSite();
if (STORAGE) {
  try {
    await mkdir(FIXED, { recursive: true }); await access(FIXED, constants.W_OK); await readdir(STORAGE);
    for (const n of await readdir(FIXED)) if (PART.test(n)) await unlink(join(FIXED, n));    // uploads cut off by a stop
  }
  catch (e) { stop(`cannot use the photo folder ${STORAGE}: ${e.message}. It must be writable by user ${process.getuid?.() ?? 'running this server'}.`); }
}
server.on('error', (e) => stop(e.message));
server.listen(PORT, HOST, () => console.log(`Fixer is at http://localhost:${server.address().port}/ (photo folder: ${STORAGE || 'off'})`));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { server.close(() => process.exit(0)); server.closeIdleConnections(); setTimeout(() => process.exit(0), 5000).unref(); });
