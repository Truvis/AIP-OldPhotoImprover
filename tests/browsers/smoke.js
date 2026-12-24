// The checks every browser must pass, for tests/browsers/run.sh. Plain JavaScript that also runs in Node 12 and with
// Playwright 1.7, because it is used inside containers that hold old browsers.
//
//   node smoke.js playwright ENGINE    through the Playwright beside this file's node_modules (chromium, firefox, webkit)
//   node smoke.js cdp PORT             a Chrome started with --remote-debugging-port (needs Node 22 for WebSocket)
//   node smoke.js marionette PORT      a Firefox started with -marionette, its built-in remote control
// Prints one line: PASS or FAIL, the browser version, and what went wrong.
//
// Each browser opens the standalone app from disk, cleans the sample print, then a phone photo that is stored lying down
// (it must come out upright), then a PNG and a TIFF, turns a picture, shows it before and after, and makes the file.
'use strict';
const APP = 'file:///app/fixer.html', FILES = ['/app/photo.png', '/app/scan.tif'];
const [,, how, where] = process.argv;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// what the page shows: tiles that are finished, tiles that failed, and the message in place of a photo
const LOOK = `(function () {
  var t = [].slice.call(document.querySelectorAll('#strip li')).filter(function (l) { return l.querySelector('.thumb'); });
  var s = t.map(function (l) { return l.querySelector('.state').textContent; });
  return JSON.stringify({ names: t.map(function (l) { return l.querySelector('.name').textContent; }), done: t.filter(function (l, i) { return !s[i] && l.querySelector('.thumb img'); }).length, states: s,
    busy: document.querySelector('#busy').classList.contains('on'), message: document.querySelector('#empty').hidden ? '' : document.querySelector('#emptyTitle').textContent + ': ' + document.querySelector('#emptyText').textContent,
    toast: document.querySelector('#toast').textContent, caption: document.querySelector('#caption').textContent, size: document.querySelector('#view').width + 'x' + document.querySelector('#view').height, agent: navigator.userAgent });
})()`;
// the picture on the stage is not blank: its pixels differ
const DRAWN = `(function () { var c = document.querySelector('#view'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data, a = 255, b = 0; for (var i = 0; i < d.length; i += 404) { a = Math.min(a, d[i]); b = Math.max(b, d[i]); } return String(b - a); })()`;
const CLICK = (s) => `(document.querySelector('${s}').click(), 'ok')`;

/** Runs the checks through page = {go(url), run(expression), files(paths), close()}. */
async function checks(page) {
  const look = async () => JSON.parse(await page.run(LOOK));
  const until = async (what, ok, seconds = 60) => {
    let last; const end = Date.now() + seconds * 1000;
    for (;;) {
      last = await look();
      if (ok(last)) return last;
      if (/cannot run|failed to start/.test(last.message) || last.states.some((s) => /Could not/.test(s)) || Date.now() > end) throw new Error(`${what}: ${last.states.some((x) => /Could not/.test(x)) ? last.toast : last.message || last.toast || last.states.join(', ') || 'nothing happened'}`);
      await sleep(250);
    }
  };
  await page.go(APP);
  await until('the sample print', (l) => l.done === 1 && !l.busy);
  await sleep(300);
  if (+await page.run(DRAWN) < 60) throw new Error('the sample print is not drawn');
  await page.files(['/app/turned.jpg']);
  const up = await until('a phone photo', (l) => l.done === 1 && !l.busy && l.names.indexOf('Sample print') < 0); await sleep(500);
  const [w, h] = (await look()).size.split('x').map(Number);
  if (w < h) throw new Error(`a phone photo comes out lying down (${up.names[0]}, ${w}x${h})`);
  await page.files(FILES);
  const two = await until('a PNG and a TIFF', (l) => l.done >= 3 && !l.busy && l.done === l.states.length);
  await page.run(CLICK('#rotate'));
  await until('Rotate', (l) => { const s = (x) => x.size.split('x').map(Number), a = s(l), b = s(two); return !l.busy && (a[0] - a[1]) * (b[0] - b[1]) < 0; });
  await page.run(CLICK('[data-view=compare]')); await sleep(800);
  if (+await page.run(DRAWN) < 60) throw new Error('before and after is not drawn');
  await page.run(`(URL.createObjectURL = (function (f) { return function (b) { if (/^image/.test(b.type)) window.saved = b.type + ' ' + b.size; return f.call(URL, b); }; })(URL.createObjectURL), 'ok')`);
  await page.run(CLICK('#dl')); await sleep(1500);
  const saved = await page.run(`String(window.saved)`);
  if (!/^image\/(jpeg|png) \d{5,}/.test(saved)) throw new Error(`the finished file: ${saved} ${(await look()).toast}`);
}

const drivers = {
  async playwright() {
    const pw = require(require.resolve('playwright', { paths: [process.cwd()] }))[where];
    const browser = await pw.launch(), page = await browser.newPage();
    return { version: `${where} ${browser.version()}`, go: (u) => page.goto(u), run: (e) => page.evaluate(e), files: (f) => page.setInputFiles('#file', f), close: () => browser.close() };
  },
  async cdp() {
    let info; for (let k = 0; !info; k++) { try { info = await (await fetch(`http://127.0.0.1:${where}/json/version`)).json(); } catch (e) { if (k > 40) throw e; await sleep(250); } }
    const tab = (await (await fetch(`http://127.0.0.1:${where}/json/list`)).json()).find((t) => t.type === 'page');
    const ws = new WebSocket(tab.webSocketDebuggerUrl), wait = new Map(); let n = 0;
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
    ws.onmessage = (m) => { const d = JSON.parse(m.data); if (wait.has(d.id)) { wait.get(d.id)(d); wait.delete(d.id); } };
    const send = (method, params) => new Promise((ok, no) => { wait.set(++n, (d) => (d.error ? no(new Error(d.error.message)) : ok(d.result))); ws.send(JSON.stringify({ id: n, method, params })); });
    const run = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception.description); return r.result.value; };
    return { version: info.Browser, run, go: async (url) => { await send('Page.navigate', { url }); await sleep(1500); },
      files: async (files) => { const { root } = await send('DOM.getDocument', {}), { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '#file' }); await send('DOM.setFileInputFiles', { nodeId, files }); }, close: () => ws.close() };
  },
  async marionette() {
    // messages are "LENGTH:JSON"; a command is [0, id, name, parameters] and its answer [1, id, error, result]
    const net = require('net'); let sock, buf = Buffer.alloc(0), n = 0; const wait = new Map();
    for (let k = 0; !sock; k++) { try { sock = await new Promise((ok, no) => { const c = net.connect(+where, '127.0.0.1', () => ok(c)); c.on('error', no); }); } catch (e) { if (k > 80) throw e; await sleep(250); } }
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const at = buf.indexOf(58), len = parseInt(buf.slice(0, at).toString(), 10); if (at < 1 || buf.length < at + 1 + len) return;
        const m = JSON.parse(buf.slice(at + 1, at + 1 + len).toString()); buf = buf.slice(at + 1 + len);
        if (Array.isArray(m) && wait.has(m[1])) { const w = wait.get(m[1]); wait.delete(m[1]); if (m[2]) w[1](new Error(m[2].message)); else w[0](m[3]); }
      }
    });
    const call = (name, params) => new Promise((ok, no) => { wait.set(++n, [ok, no]); const t = JSON.stringify([0, n, name, params || {}]); sock.write(`${Buffer.byteLength(t)}:${t}`); });
    const s = await call('WebDriver:NewSession', {});
    return { version: `firefox ${s.capabilities.browserVersion}`, go: (url) => call('WebDriver:Navigate', { url }),
      run: async (e) => (await call('WebDriver:ExecuteScript', { script: `return ${e}`, args: [] })).value,
      files: async (f) => { const r = await call('WebDriver:FindElement', { using: 'css selector', value: '#file' }), id = Object.values(r.value)[0]; await call('WebDriver:ElementSendKeys', { id, text: f.join('\n') }); }, close: () => sock.destroy() };
  },
};

(async () => {
  let page = { version: where, close() {} }, why = '';
  try { page = await drivers[how](); await checks(page); } catch (e) { why = String((e && e.message) || e).split('\n')[0].slice(0, 260); }
  console.log(`${why ? 'FAIL' : 'PASS'}  ${page.version}${why ? `  ${why}` : ''}`);
  try { await page.close(); } catch (e) { /* gone already */ }
  process.exit(why ? 1 : 0);
})();
