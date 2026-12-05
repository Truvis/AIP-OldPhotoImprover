#!/usr/bin/env python3
"""Network test: the deployable page (docs/index.html) must not contact any server.

The page and its engine workers are watched while Fixer cleans the sample print and a photo, shows before and after,
and saves a file. Every request Chromium makes for them is routed through this script and recorded. data: and blob:
URLs are in-memory content (the embedded engine, fonts, sample and the worker code), never reach the network, and
are not routed.

  From disk (file://): the only request allowed is the page itself.
  Hosted (http://localhost): requests may only go to the same server, and only for files of the built site (the
  page and its web-app files: manifest, service worker, icons). Nothing may go to any other host.

Controls: a request from a separate worker and one from the page, both to a .invalid address, must show up in the
record. That proves the recorder sees worker and page traffic, so an empty record means no requests, not a blind
spot. Control requests are aborted before they leave the browser.

Usage: python3 tests/e2e/no_network.py
Needs: npm run build; python3 tests/make_corpus.py
"""
import asyncio
import socket
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlparse

from playwright.async_api import async_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
from helpers import ROOT, Checks, corpus, errors, launch, need, out_dir, watch  # noqa: E402

DOCS = ROOT / 'docs'
PHOTO = 'PH01_cat_border_wood.png'
CONTROLS = ('http://page-control.invalid/', 'http://worker-control.invalid/')
# n prints finished: thumbnails shown, no state text left, progress bar off
DONE = """(n) => document.querySelectorAll('#strip img').length >= n
  && [...document.querySelectorAll('#strip .state')].every((s) => s.textContent === '')
  && !document.querySelector('#busy').classList.contains('on')"""
CONTROL_JS = """() => {
  fetch('http://page-control.invalid/ping').catch(() => {});
  const code = "fetch('http://worker-control.invalid/ping').catch(() => {}).finally(() => postMessage('sent'));";
  return new Promise((resolve) => {
    const w = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
    w.onmessage = () => { w.terminate(); resolve(true); };
  });
}"""


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


async def session(browser, url, allowed, c, label, out):
    """Run a full cleanup at url, recording every request; allowed(url) says which may go through."""
    seen, blocked = [], []
    ctx = await browser.new_context(viewport={'width': 1280, 'height': 900}, accept_downloads=True)

    async def route(r):
        req = r.request
        seen.append((req.resource_type, req.url))
        if allowed(req.url):
            await r.continue_()
        else:
            blocked.append(req.url)
            await r.abort('blockedbyclient')

    await ctx.route('**/*', route)
    logs = []
    page = await ctx.new_page()
    watch(page, logs)
    await page.goto(url)
    await page.wait_for_function(DONE, arg=1, timeout=180000)                  # the sample print
    await page.set_input_files('#file', [str(corpus(PHOTO))])
    await page.wait_for_function(DONE, arg=2, timeout=300000)                  # plus the photo
    await page.locator('#strip .thumb').nth(1).click()
    await page.click('button[data-view=compare]')
    await page.wait_for_timeout(500)
    await page.click('button[data-view=result]')
    async with page.expect_download(timeout=120000) as dl:
        await page.click('#dl')
    d = await dl.value
    await d.save_as(out / f'{label}-{d.suggested_filename}')
    errs = errors(logs)                     # before the controls, whose aborted requests are logged as errors
    await page.evaluate(CONTROL_JS)
    await page.wait_for_timeout(500)
    await ctx.close()

    controls_seen = [u for u in CONTROLS if any(s.startswith(u) for _, s in seen)]
    other = [(t, u) for t, u in seen if not u.startswith(CONTROLS)]
    print(f'  {label}: {len(other)} request(s) besides the controls')
    for t, u in other:
        print(f'      {t:10} {u[:110]}')
    c.ok(len(controls_seen) == 2, f'{label}: the recorder sees page and worker requests (controls)', f'{len(controls_seen)} of 2 seen')
    c.ok(not [u for u in blocked if not u.startswith(CONTROLS)], f'{label}: no request outside what is allowed',
         '; '.join(u[:80] for u in blocked if not u.startswith(CONTROLS))[:240])
    c.ok(not errs, f'{label}: no console errors', '; '.join(errs)[:200])
    return other


async def main():
    need(DOCS / 'index.html', 'run npm run build first')
    out = out_dir('no_network')
    c = Checks('no_network')
    page_file = (DOCS / 'index.html').as_uri()
    port = free_port()
    server = subprocess.Popen(['node', str(ROOT / 'scripts' / 'serve.mjs'), str(DOCS), str(port)], stdout=subprocess.PIPE)
    server.stdout.readline()
    origin = f'http://localhost:{port}'
    site_files = {'/' + p.relative_to(DOCS).as_posix() for p in DOCS.rglob('*') if p.is_file()} | {'/'}
    try:
        async with async_playwright() as p:
            browser = await launch(p)
            reqs = await session(browser, page_file, lambda u: u == page_file, c, 'from disk', out)
            c.ok([u for _, u in reqs] == [page_file], 'from disk: the page itself is the only request', f'{len(reqs)} request(s)')

            def same_site(u):
                parts = urlparse(u)
                return f'{parts.scheme}://{parts.netloc}' == origin and parts.path in site_files

            reqs = await session(browser, origin + '/', same_site, c, 'hosted', out)
            hosts = {urlparse(u).netloc for _, u in reqs}
            c.ok(hosts <= {f'localhost:{port}'}, 'hosted: every request goes to the same server', ', '.join(sorted(hosts)))
            await browser.close()
    finally:
        server.terminate()
    c.finish()

asyncio.run(main())
