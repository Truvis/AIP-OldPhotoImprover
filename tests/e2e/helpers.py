"""Shared helpers for the browser tests: paths, launching Chromium, waiting for the app, reading results, checks.

The tests drive the debug build (npm run build:debug), which exposes the interface state as window.__fx and the
engine pool as window.__engines. Chromium comes from Playwright (python -m playwright install chromium); set
CHROME=/path/to/chrome to use an installed Chrome or Chromium instead, or BROWSER=firefox or BROWSER=webkit (Safari's
engine) to test another browser.
"""
import base64
import os
import socket
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DEBUG_HTML = ROOT / 'build' / 'fixer.debug.html'
DOCS = ROOT / 'docs'
STANDALONE = ROOT / 'dist' / 'fixer.html'
CORPUS = ROOT / 'tests' / 'corpus'
BROWSER = os.environ.get('BROWSER', 'chromium')
OUT = ROOT / 'tests' / 'e2e' / 'out' / BROWSER


def need(path, how):
    """Path, or exit with a hint on how to make it."""
    path = Path(path)
    if not path.exists():
        sys.exit(f'missing {path}: {how}')
    return path


def corpus(name):
    return need(CORPUS / name, 'run python3 tests/make_corpus.py (and make_negatives.py / make_edge_files.py)')


def out_dir(test):
    d = OUT / test
    d.mkdir(parents=True, exist_ok=True)
    return d


def serve(**env):
    """Start server.mjs on a free port with extra environment settings; returns (process, address)."""
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        port = s.getsockname()[1]
    need(DOCS / 'index.html', 'run npm run build first')
    server = subprocess.Popen(['node', str(ROOT / 'server.mjs')], stdout=subprocess.PIPE, env={**os.environ, 'PORT': str(port), **env})
    server.stdout.readline()                       # "Fixer is at ..." once it listens
    return server, f'http://localhost:{port}/'


async def launch(p):
    return await getattr(p, BROWSER).launch(executable_path=(os.environ.get('CHROME') or None) if BROWSER == 'chromium' else None)


def watch(page, logs):
    """Collect console messages and uncaught errors from a page."""
    page.on('console', lambda m: logs.append(f'{m.type}: {m.text}'[:300]))
    page.on('pageerror', lambda e: logs.append(f'pageerror: {e}'[:300]))


def errors(logs):
    return [line for line in logs if line.startswith(('error', 'pageerror'))]


async def open_app(browser, logs, hash_='', init=None):
    """A fresh browser context with the debug build loaded, after running the script init; returns (context, page)."""
    need(DEBUG_HTML, 'run npm run build:debug first')
    context = await browser.new_context(viewport={'width': 1440, 'height': 1000}, accept_downloads=True)
    if init:
        await context.add_init_script(init)
    page = await context.new_page()
    watch(page, logs)
    await page.goto(DEBUG_HTML.as_uri() + hash_)
    return context, page


# Busy while no engine has started yet (the sample print is queued the moment the first one is ready), while any
# photo is queued or working, or while any print has a render in flight.
BUSY = """!(window.__engines && window.__engines.some((e) => e && e.ready))
  || document.querySelector('#busy').classList.contains('on')
  || window.__fx.prints.some((p) => p.pendingReq)
  || window.__fx.srcs.some((s) => s.status === 'working' || s.status === 'queued')"""


async def idle(page, timeout=900):
    """Wait until the app has nothing left to do."""
    await page.wait_for_function('window.__fx', timeout=120000)
    await page.wait_for_timeout(600)          # let debounced edits start
    t0 = time.time()
    while time.time() - t0 < timeout:
        if not await page.evaluate(BUSY):
            return
        await page.wait_for_timeout(300)
    raise TimeoutError('the app is still busy')


SEL = '(window.__fx.prints.find((q) => q.id === window.__fx.sel))'


async def selected(page, expr):
    """Evaluate a JavaScript expression on the selected print, available as p."""
    return await page.evaluate(f'((p) => ({expr}))({SEL})')


async def select_by_name(page, name, index=None):
    """Click the strip tile of a photo by its file name (for a photo with several prints, the index-th print).
    Tiles are labelled "Show <name>" or "Show <name>, print 2 of 3" (see renderStrip in src/app.js)."""
    label = f'Show {name}' + (f', print {index + 1} of' if index is not None else '')
    tile = page.locator(f'#strip .thumb[aria-label^="{label}"]').first
    await tile.click()
    await idle(page)


async def grab(page, path):
    """Save the selected print's current file (what Download would save) and return it as a BGR array."""
    import cv2
    b64 = await page.evaluate(f"""async () => {{ const p = {SEL}; const u8 = new Uint8Array(await p.blob.arrayBuffer());
        let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
        return btoa(s); }}""")
    Path(path).write_bytes(base64.b64decode(b64))
    return cv2.imread(str(path))


class Checks:
    """Collects pass/fail lines; finish() prints a summary and exits non-zero if anything failed."""

    def __init__(self, name):
        self.name, self.failed = name, []

    def ok(self, cond, what, detail=''):
        print(f"  {'PASS' if cond else 'FAIL'}  {what}{f'  ({detail})' if detail else ''}")
        if not cond:
            self.failed.append(what)
        return cond

    def finish(self):
        print(f"{self.name}: {'all checks passed' if not self.failed else f'{len(self.failed)} failed: ' + '; '.join(self.failed)}")
        sys.exit(1 if self.failed else 0)
