#!/usr/bin/env node
/* Minimal static file server for trying the built site locally, including install and offline support (service
 * workers need http(s); http://localhost counts as secure).
 *
 *   npm run serve                    serves docs/ at http://localhost:8080/
 *   node scripts/serve.mjs DIR PORT  serves another folder or port
 *
 * Local testing only: it listens on 127.0.0.1, serves files under DIR and nothing else, and sends no-cache headers
 * so a rebuild shows up on the next reload. */
import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';

const root = resolve(process.argv[2] || 'docs');
const port = Number(process.argv[3] || process.env.PORT || 8080);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

createServer((req, res) => {
  let path;
  try { path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); } catch { path = null; }
  // map the URL onto a file under root; anything that would leave root (../) is refused
  const file = path && normalize(join(root, path.endsWith('/') ? `${path}index.html` : path));
  if (!file || (file !== root && !file.startsWith(root + sep))) { res.writeHead(400).end('bad path'); return; }
  let st;
  try { st = statSync(file); } catch { st = null; }
  if (!st || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found'); return; }
  res.writeHead(200, {
    'Content-Type': TYPES[extname(file).toLowerCase()] || 'application/octet-stream',
    'Content-Length': st.size,
    'Cache-Control': 'no-cache',
  });
  if (req.method === 'HEAD') { res.end(); return; }
  createReadStream(file).pipe(res);
}).listen(port, '127.0.0.1', () => console.log(`serving ${root} at http://localhost:${port}/`));
