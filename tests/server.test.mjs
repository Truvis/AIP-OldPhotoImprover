// Tests for server.mjs: the site, its options, and what the photo folder allows and refuses. Run with: node --test tests/server.test.mjs
// Needs the built site in docs/ (npm run build). Uses a temporary folder; nothing outside it is touched.
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../server.mjs', import.meta.url));
const JPEG = Buffer.concat([Buffer.from('ffd8ffe000104a464946', 'hex'), Buffer.alloc(5000, 7)]);
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(100)]);
const running = [];

/** Starts a server on a free port (its address is spelled out: localhost can mean ::1, where nothing listens); resolves with {url, port, stop} or, when it refuses to start, {error}. */
function start(env) {
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, PORT: '0', FIXER_STORAGE: '', FIXER_HOST: '', ...env } });
  running.push(child);
  return new Promise((resolve) => {
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.stdout.on('data', (d) => { const m = String(d).match(/localhost:(\d+)/); if (m) resolve({ child, port: +m[1], url: `http://127.0.0.1:${m[1]}/` }); });
    child.on('exit', (code) => resolve({ code, error: err }));
  });
}
/** One raw HTTP request, for things fetch() will not send (a foreign Host, an unencoded path). Resolves with the answer. */
const raw = (port, text) => new Promise((resolve, reject) => {
  let out = ''; const s = connect(port, '127.0.0.1', () => s.write(text));
  s.on('data', (d) => { out += d.toString('latin1'); }).on('close', () => resolve(out)).on('error', reject);
});
const get = (port, path, host = 'localhost', more = '') => raw(port, `GET ${path} HTTP/1.1\r\nHost: ${host}\r\n${more}Connection: close\r\n\r\n`);

// Set up here and taken down by the last test, not in hooks: Node 18 runs those before they are done or never.
const dir = mkdtempSync(join(tmpdir(), 'fixer-'));
for (const [n, d] of [['scan10.jpg', JPEG], ['scan2.JPG', JPEG], ['été 1.png', PNG], ['notes.txt', 'secret'], ['.hidden.jpg', JPEG]]) writeFileSync(join(dir, n), d);
writeFileSync(`${dir}-outside.jpg`, 'outside');
symlinkSync(join(dir, 'notes.txt'), join(dir, 'link.jpg'));
mkdirSync(join(dir, 'folder.jpg'));
const [plain, store] = await Promise.all([start({}), start({ FIXER_STORAGE: dir, FIXER_HOST: 'photos.example.com', FIXER_MAX_MB: '1' })]);
const put = (name, body, more = {}) => fetch(`${store.url}api/fixed/${encodeURIComponent(name)}`, { method: 'PUT', body, ...more });
const fixed = () => readdirSync(join(dir, 'fixed')).sort();

test('the site: compressed, cached by etag, with safe headers', async () => {
  const r = await fetch(plain.url);
  assert.strictEqual(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html/);
  assert.strictEqual(r.headers.get('content-encoding'), 'gzip');
  assert.strictEqual(r.headers.get('x-content-type-options'), 'nosniff');
  assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.strictEqual((await fetch(plain.url, { headers: { 'If-None-Match': r.headers.get('etag') } })).status, 304);
  assert.strictEqual((await fetch(plain.url, { method: 'POST', body: 'x' })).status, 405);
  for (const p of ['/../package.json', '/%2e%2e/package.json', '/..%2fpackage.json', '//etc/passwd', '/.nojekyll', '/nothing']) assert.match(await get(plain.port, p), /^HTTP\/1.1 404/, p);
});

test('storage is off unless asked for', async () => {
  const page = await (await fetch(plain.url)).text();
  assert.match(page, /"storage":false/);
  assert.match(page, /connect-src data:;/);                    // the page may not connect to anything
  assert.strictEqual((await fetch(`${plain.url}api/photos`)).status, 404);
  assert.strictEqual((await fetch(`${plain.url}api/fixed/a.jpg`, { method: 'PUT', body: JPEG })).status, 405);
});

test('options reach the page, and a changed page renames the offline cache', async () => {
  const file = join(dir, 'options.json');
  writeFileSync(file, JSON.stringify({ format: 'png', note: '</script><script>alert(1)</script>' }));
  const other = await start({ FIXER_CONFIG: file }), page = await (await fetch(other.url)).text();
  assert.match(page, /"format":"png"/);
  assert.ok(!page.includes('<script>alert(1)'));
  const cache = async (u) => (await (await fetch(`${u}sw.js`)).text()).match(/'fixer-[0-9a-f]+'/)[0];
  assert.notStrictEqual(await cache(other.url), await cache(plain.url));
  writeFileSync(file, '{ broken');
  const bad = await start({ FIXER_CONFIG: file });
  assert.strictEqual(bad.code, 1); assert.match(bad.error, /cannot read the options/);
});

test('lists photos only, in natural order, and serves them', async () => {
  const list = await (await fetch(`${store.url}api/photos`)).json();
  assert.deepStrictEqual(list, { photos: ['été 1.png', 'scan2.JPG', 'scan10.jpg'], fixed: [] });
  const r = await fetch(`${store.url}api/photos/${encodeURIComponent('été 1.png')}`);
  assert.deepStrictEqual(Buffer.from(await r.arrayBuffer()), PNG);
  assert.strictEqual(r.headers.get('content-type'), 'application/octet-stream');
  assert.strictEqual(r.headers.get('cross-origin-resource-policy'), 'same-origin');
});

test('never leaves the folder', async () => {
  const outside = `${dir.split('/').pop()}-outside.jpg`;
  for (const p of [`../${outside}`, `..%2f${outside}`, `%2e%2e%2f${outside}`, `..%5c${outside}`, 'notes.txt', '.hidden.jpg', 'link.jpg', 'folder.jpg', 'a%00.jpg', '%zz.jpg', 'none.jpg']) {
    const answer = await get(store.port, `/api/photos/${p}`);
    assert.match(answer, /^HTTP\/1.1 404/, p); assert.ok(!/outside|secret/.test(answer.split('\r\n\r\n')[1]), p);
  }
  for (const n of [`../${outside}`, '..\\x.jpg', '.x.jpg', 'x.html', 'x.jpg.exe', 'a:b.jpg', 'x\n.jpg']) assert.strictEqual((await put(n, JPEG)).status, 400, n);
  assert.strictEqual((await put(`${'x'.repeat(300)}.jpg`, JPEG)).status, 400);
  assert.deepStrictEqual(fixed(), []);
});

test('saves results and never replaces a file', async () => {
  const names = (await Promise.all([1, 2, 3].map(() => put('a-fixed.jpg', JPEG).then((r) => r.json())))).map((r) => r.name).sort();
  assert.deepStrictEqual(names, ['a-fixed-2.jpg', 'a-fixed-3.jpg', 'a-fixed.jpg']);
  assert.deepStrictEqual(readFileSync(join(dir, 'fixed', 'a-fixed.jpg')), JPEG);
  assert.strictEqual((await put('b.png', PNG)).status, 200);
  assert.strictEqual((await fetch(`${store.url}api/fixed/a-fixed.jpg`, { method: 'DELETE' })).status, 404);
  assert.strictEqual(fixed().length, 4);
});

test('refuses what is not a picture, too large, or cut off, and leaves nothing behind', async () => {
  const had = fixed();
  assert.strictEqual((await put('c.jpg', '<html>')).status, 415);
  assert.strictEqual((await put('c.jpg', '')).status, 415);
  assert.strictEqual((await put('c.jpg', Buffer.concat([JPEG, Buffer.alloc(1048576)])).catch(() => ({ status: 413 }))).status, 413);
  // the same without a declared length, and an upload that stops half way
  await raw(store.port, `PUT /api/fixed/c.jpg HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n180000\r\n${'\xff\xd8\xff'.padEnd(0x180000, 'x')}\r\n0\r\n\r\n`).catch(() => {});
  await new Promise((resolve) => { const s = connect(store.port, '127.0.0.1', () => { s.write('PUT /api/fixed/c.jpg HTTP/1.1\r\nHost: localhost\r\nContent-Length: 9000\r\n\r\n'); s.write(JPEG); setTimeout(() => { s.destroy(); setTimeout(resolve, 300); }, 200); }); });
  assert.deepStrictEqual(fixed(), had);
});

test('an upload under way is not a result, places are limited, and nothing is left when the server is killed', async () => {
  const place = mkdtempSync(join(tmpdir(), 'fixer-')), s = await start({ FIXER_STORAGE: place }), files = () => readdirSync(join(place, 'fixed'));
  const slow = Array.from({ length: 12 }, (_, k) => { const c = connect(s.port, '127.0.0.1', () => c.write(Buffer.concat([Buffer.from(`PUT /api/fixed/s${k}.jpg HTTP/1.1\r\nHost: localhost\r\nContent-Length: 99999\r\n\r\n`), JPEG]))); c.on('error', () => {}); return c; });
  await new Promise((r) => setTimeout(r, 700));
  assert.strictEqual(files().length, 8); assert.ok(files().every((n) => /^\..+\.part$/.test(n)), files().join());
  assert.deepStrictEqual((await (await fetch(`${s.url}api/photos`)).json()).fixed, []);
  const busy = await fetch(`${s.url}api/fixed/x.jpg`, { method: 'PUT', body: JPEG });
  assert.strictEqual(busy.status, 503); assert.match(await busy.text(), /busy/);
  const gone = new Promise((r) => s.child.on('exit', r)); s.child.kill('SIGKILL'); await gone; slow.forEach((c) => c.destroy());
  assert.strictEqual(files().length, 8);
  await start({ FIXER_STORAGE: place });
  assert.deepStrictEqual(files(), []);
  rmSync(place, { recursive: true });
});

test('only this server\'s own page may use the folder', async () => {
  for (const h of ['localhost', '127.0.0.1:8080', '192.168.1.20', '[::1]:8080', 'photos.example.com', 'PHOTOS.example.com:443']) assert.match(await get(store.port, '/api/photos', h), /^HTTP\/1.1 200/, h);
  for (const h of ['evil.example', 'localhost.evil.example', '127.0.0.1.evil.example']) assert.match(await get(store.port, '/api/photos', h), /^HTTP\/1.1 403[^]*FIXER_HOST/, h);
  for (const site of ['cross-site', 'same-site', 'none']) assert.match(await get(store.port, '/api/photos', 'localhost', `Sec-Fetch-Site: ${site}\r\n`), /^HTTP\/1.1 403/, site);
  const pre = await fetch(`${store.url}api/fixed/a.jpg`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'PUT' } });
  assert.ok(!pre.ok && !pre.headers.get('access-control-allow-origin'));
});

test('stops cleanly, and says so when the folder cannot be used', async () => {
  const s = await start({}); const gone = new Promise((r) => s.child.on('exit', (code) => r(code)));
  s.child.kill('SIGTERM');
  assert.strictEqual(await gone, 0);
  const bad = await start({ FIXER_STORAGE: join(dir, 'notes.txt') });
  assert.strictEqual(bad.code, 1); assert.match(bad.error, /cannot use the photo folder/);
  assert.ok(existsSync(join(dir, 'notes.txt')));
});

test('take everything down', () => { running.forEach((c) => c.kill()); rmSync(dir, { recursive: true }); rmSync(`${dir}-outside.jpg`); });
