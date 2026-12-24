#!/usr/bin/env python3
"""Network test: the app (dist/fixer.html, and docs/index.html when hosted) must not contact any server.

The page and its engine workers are watched while Fixer cleans the sample print and a photo, shows before and after,
and saves a file. Every request the browser makes for them is routed through this script and recorded. data: and blob:
URLs are in-memory content (the embedded engine, fonts, sample and the worker code) and never reach the network, so
they are let through and left out of the record.

  From disk (file://): the only request allowed is the page itself.
  Hosted (http://localhost): requests may only go to the same server, and only for files of the built site (the
  page and its web-app files: manifest, service worker, icons). Nothing may go to any other host.
  Blocked by the browser: both of those run with the page's content security policy switched off, so they show what the
  page does, not what it is kept from doing. A last run keeps the policy on and tries to send data out in every usual
  way, from the page and from a worker; the browser must refuse each one.

Controls: a request from a separate worker and one from the page, both to a .invalid address, must show up in the
record. That proves the recorder sees worker and page traffic, so an empty record means no requests, not a blind
spot. Control requests are aborted before they leave the browser.

Usage: python3 tests/e2e/no_network.py
Needs: npm run build; python3 tests/make_corpus.py
"""
import asyncio
import sys
from pathlib import Path
from urllib.parse import urlparse

from playwright.async_api import async_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
from helpers import BROWSER, DOCS, STANDALONE, Checks, corpus, errors, launch, need, out_dir, serve, watch  # noqa: E402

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


async def session(browser, url, allowed, c, label, out):
    """Run a full cleanup at url, recording every request; allowed(url) says which may go through."""
    seen, blocked = [], []
    ctx = await browser.new_context(viewport={'width': 1280, 'height': 900}, accept_downloads=True, bypass_csp=True)

    async def route(r):
        req = r.request
        if req.url.startswith(('blob:', 'data:')):
            await r.continue_()
            return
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
    await page.wait_for_function(DONE, arg=1, timeout=300000)                  # the photo, which replaces the sample
    await page.locator('#strip .thumb').nth(0).click()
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


# every usual way to send data out; each resolves to the policy directive that stopped it, or "sent"
LEAKS_JS = """async () => {
  const stopped = (from) => new Promise((ok) => {
    const t = setTimeout(() => ok('sent'), 1500);
    from.addEventListener('securitypolicyviolation', (e) => { clearTimeout(t); ok(e.effectiveDirective); }, { once: true });
  });
  const url = 'http://page-control.invalid/leak', out = {};
  const attempt = async (name, f) => { const s = stopped(document); try { await f(); } catch (e) { /* refused */ } out[name] = await s; };
  await attempt('fetch', () => fetch(url, { method: 'POST', body: 'x' }).catch(() => {}));
  await attempt('XMLHttpRequest', () => { const x = new XMLHttpRequest(); x.open('POST', url); x.send('x'); });
  await attempt('sendBeacon', () => navigator.sendBeacon(url, 'x'));
  await attempt('WebSocket', () => new WebSocket('ws://page-control.invalid/'));
  await attempt('image', () => { new Image().src = url + '?x'; });
  await attempt('script', () => { const s = document.createElement('script'); s.textContent = 'window.injected = 1'; document.head.append(s); });
  await attempt('form', () => { const f = document.createElement('form'); f.action = url; f.method = 'post'; document.body.append(f); f.submit(); });
  await attempt('frame', () => { const f = document.createElement('iframe'); f.src = url; document.body.append(f); });
  const code = `addEventListener('securitypolicyviolation', (e) => postMessage(e.effectiveDirective)); fetch('${url}').catch(() => {}); setTimeout(() => postMessage('sent'), 1500);`;
  out.worker = await new Promise((ok) => { new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' }))).onmessage = (e) => ok(e.data); });
  return out;
}"""


async def policy(browser, url, c, label):
    """With the policy on, every attempt to send data out is refused by the browser."""
    page = await browser.new_page()
    await page.goto(url)
    res = await page.evaluate(LEAKS_JS)
    c.ok(all(v != 'sent' for v in res.values()), f'{label}: the browser refuses every way of sending data out', ', '.join(f'{k}: {v}' for k, v in res.items()))
    await page.close()


async def main():
    out = out_dir('no_network')
    c = Checks('no_network')
    page_file = need(STANDALONE, 'run npm run build first').as_uri()
    server, base = serve()
    origin = base.rstrip('/')
    site_files = {'/' + p.relative_to(DOCS).as_posix() for p in DOCS.rglob('*') if p.is_file()} | {'/'}
    try:
        async with async_playwright() as p:
            browser = await launch(p)
            if BROWSER == 'webkit':
                print('  info  WebKit does not show requests from workers to the recorder, so only the policy is tested')
            else:
                reqs = await session(browser, page_file, lambda u: u == page_file, c, 'from disk', out)
                # Firefox does not report the page itself when it comes from disk
                c.ok([u for _, u in reqs] in ([page_file], []), 'from disk: nothing is requested but the page itself', f'{len(reqs)} request(s)')

                def same_site(u):
                    parts = urlparse(u)
                    return f'{parts.scheme}://{parts.netloc}' == origin and parts.path in site_files

                reqs = await session(browser, origin + '/', same_site, c, 'hosted', out)
                hosts = {urlparse(u).netloc for _, u in reqs}
                c.ok(hosts <= {urlparse(base).netloc}, 'hosted: every request goes to the same server', ', '.join(sorted(hosts)))
            await policy(browser, page_file, c, 'from disk')
            await policy(browser, base, c, 'hosted')
            await browser.close()
    finally:
        server.terminate()
    c.finish()

asyncio.run(main())
