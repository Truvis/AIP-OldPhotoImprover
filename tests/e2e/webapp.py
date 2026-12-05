#!/usr/bin/env python3
"""Web-app test for the built site in docs/: served over http, it must be installable (manifest, icons, no
installability errors from Chromium) and keep working offline through the service worker; opened from disk as a
single file, it must run without the manifest and service worker and without console errors.

Usage: python3 tests/e2e/webapp.py
Needs: npm run build (writes docs/)
"""
import asyncio
import json
import os
import socket
import struct
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

from playwright.async_api import async_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
from helpers import ROOT, Checks, errors, launch, need, watch  # noqa: E402

DOCS = ROOT / 'docs'
# the sample print has been cleaned: a print exists and nothing is queued or working
SAMPLE_DONE = """() => { const t = document.querySelector('#strip .state');
  return !!document.querySelector('#strip img') && t && t.textContent === '' && !document.querySelector('#busy').classList.contains('on'); }"""


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def png_size(data):
    """Width and height from a PNG header."""
    assert data[:8] == b'\x89PNG\r\n\x1a\n', 'not a PNG'
    return struct.unpack('>II', data[16:24])


async def main():
    need(DOCS / 'index.html', 'run npm run build first')
    c = Checks('webapp')
    port = free_port()
    server = subprocess.Popen(['node', str(ROOT / 'scripts' / 'serve.mjs'), str(DOCS), str(port)], stdout=subprocess.PIPE)
    server.stdout.readline()                       # "serving ..." once it listens
    base = f'http://localhost:{port}/'
    try:
        # ---- manifest and icons, straight from the server
        manifest = json.loads(urllib.request.urlopen(base + 'manifest.webmanifest').read())
        c.ok(manifest.get('display') == 'standalone' and manifest.get('start_url') == './', 'manifest: standalone app starting at ./')
        for icon in manifest['icons']:
            data = urllib.request.urlopen(base + icon['src']).read()
            if icon['type'] == 'image/png':
                w, h = png_size(data)
                c.ok(f'{w}x{h}' == icon['sizes'], f"icon {icon['src']} ({icon['purpose']})", f'{w}x{h}')
            else:
                c.ok(data.lstrip().startswith(b'<svg'), f"icon {icon['src']} is an SVG")
        c.ok(png_size(urllib.request.urlopen(base + 'icons/apple-touch-icon.png').read()) == (180, 180), 'apple-touch-icon is 180x180')
        for shot in manifest.get('screenshots', []):
            w, h = png_size(urllib.request.urlopen(base + shot['src']).read())
            c.ok(f'{w}x{h}' == shot['sizes'], f"screenshot {shot['src']} ({shot.get('form_factor', 'any')})", f'{w}x{h}')

        async with async_playwright() as p:
            # a persistent (non-incognito) profile, so Chromium reports installability as it would for a user
            with tempfile.TemporaryDirectory() as profile:
                ctx = await p.chromium.launch_persistent_context(profile, executable_path=os.environ.get('CHROME') or None,
                                                                 viewport={'width': 1280, 'height': 900})
                page = ctx.pages[0] if ctx.pages else await ctx.new_page()
                logs = []
                watch(page, logs)
                await page.goto(base)
                await page.wait_for_function(SAMPLE_DONE, timeout=180000)
                c.ok(await page.title() == 'Fixer: old photo cleanup', 'page title')
                c.ok(await page.evaluate("!!document.querySelector('link[rel=manifest]')"), 'manifest linked when served over http')
                cdp = await ctx.new_cdp_session(page)
                am = await cdp.send('Page.getAppManifest')
                c.ok(am.get('url', '').endswith('/manifest.webmanifest') and not am.get('errors'),
                     'Chromium finds and parses the manifest', f"{am.get('url')} errors={am.get('errors')}")
                inst = await cdp.send('Page.getInstallabilityErrors')
                c.ok(not inst.get('installabilityErrors'), 'Chromium reports no installability errors',
                     str(inst.get('installabilityErrors'))[:200])
                scope = await page.evaluate('navigator.serviceWorker.ready.then((r) => r.scope)')
                c.ok(scope == base, 'service worker registered for the site', scope)
                await page.reload()
                await page.wait_for_function(SAMPLE_DONE, timeout=180000)
                c.ok(await page.evaluate('!!navigator.serviceWorker.controller'), 'service worker controls the page after a reload')
                cached = await page.evaluate("caches.keys().then((k) => Promise.all(k.map((n) => caches.open(n).then((c) => c.keys())))).then((a) => a.flat().map((r) => new URL(r.url).pathname))")
                c.ok('/index.html' in cached and '/manifest.webmanifest' in cached, 'app files cached for offline use', f'{len(cached)} files')
                # ---- offline: the server is still up, but the browser cannot reach it
                await ctx.set_offline(True)
                await page.reload()
                await page.wait_for_function(SAMPLE_DONE, timeout=180000)
                c.ok(True, 'reloads and cleans the sample print while offline')
                await ctx.set_offline(False)
                c.ok(not errors(logs), 'no console errors over http', '; '.join(errors(logs))[:200])
                await ctx.close()

            # ---- opened from disk as a single file: no manifest, no service worker, no errors
            browser = await launch(p)
            page = await (await browser.new_context()).new_page()
            logs = []
            watch(page, logs)
            await page.goto((DOCS / 'index.html').as_uri())
            await page.wait_for_function(SAMPLE_DONE, timeout=180000)
            c.ok(not await page.evaluate("!!document.querySelector('link[rel=manifest]')"), 'no manifest when opened from disk')
            icons = await page.evaluate("[...document.querySelectorAll('link[rel=icon]')].map((l) => l.href.slice(0, 22))")
            c.ok(len(icons) == 2 and all(i.startswith('data:image/') for i in icons), 'favicons are embedded', str(icons))
            c.ok(not errors(logs), 'no console errors from disk', '; '.join(errors(logs))[:200])
            await browser.close()
    finally:
        server.terminate()
    c.finish()

asyncio.run(main())
