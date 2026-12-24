#!/usr/bin/env python3
"""Photo folder test: the page served by server.mjs with storage on, from picking up scans to saving results.

Checks that the folder buttons show only with storage on, that the page then says where photos go, that new photos are
added and cleaned, that results land in "fixed" and never replace a file, that photos with a result are not added
again, and that a server that has gone away gives a readable message.

Usage: python3 tests/e2e/storage.py [ADDRESS FOLDER]
  With an address and its folder, tests a server that is already running, such as the Docker container.
Needs: npm run build; python3 tests/make_corpus.py
"""
import asyncio
import shutil
import sys
import tempfile
from pathlib import Path

from playwright.async_api import Error, async_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
from helpers import Checks, corpus, errors, launch, serve, watch  # noqa: E402

# settled: n tiles with a thumbnail, no state text left, progress bar off
DONE = """(n) => document.querySelectorAll('#strip .thumb img').length === n
  && [...document.querySelectorAll('#strip .state')].every((s) => s.textContent === '')
  && !document.querySelector('#busy').classList.contains('on')"""

ELSEWHERE = """async (base) => {
  const tag = (name, key, url) => new Promise((ok) => { const e = document.createElement(name); e.onload = () => ok('loaded'); e.onerror = () => ok('blocked'); e[key] = url; document.body.append(e); });
  const put = (mode) => fetch(base + 'api/fixed/evil.jpg', { method: 'PUT', mode, body: new Uint8Array([255, 216, 255, 224]) }).then((r) => 'sent ' + r.status, () => 'blocked');
  return { list: await fetch(base + 'api/photos').then((r) => r.text(), () => 'blocked'), image: await tag('img', 'src', base + 'api/photos/scan.png'), script: await tag('script', 'src', base + 'api/photos'), save: await put('cors') };
}"""


async def main():
    c, own = Checks('storage'), len(sys.argv) < 3
    folder = Path(tempfile.mkdtemp()) if own else Path(sys.argv[2])
    server = None
    if own:
        server, base = serve(FIXER_STORAGE=str(folder))
    else:
        base = sys.argv[1]
    # "scan-1" is a photo of its own, not the first print of "scan": both must be picked up
    shutil.copy(corpus('FB01_three_prints.png'), folder / 'scan.png')
    shutil.copy(corpus('FF01_cat_70s_fade.png'), folder / 'scan-1.png')
    (folder / 'readme.txt').write_text('not a photo')
    fixed = lambda: sorted(p.name for p in (folder / 'fixed').iterdir())  # noqa: E731
    try:
        async with async_playwright() as p:
            browser, logs = await launch(p), []
            page = await browser.new_page()
            watch(page, logs)
            await page.goto(base)
            await page.wait_for_function(DONE, arg=1, timeout=60000)
            c.ok(await page.is_visible('#folderAdd') and await page.is_visible('#folderSave'), 'folder buttons are shown')
            c.ok('Only what you save' in await page.text_content('.sub'), 'the page says what is sent, and where')
            await page.click('#folderAdd')
            await page.wait_for_function(DONE, arg=4, timeout=90000)
            c.ok(await page.text_content('#albumTitle') == 'Your photos (4)', 'both scans are added and cleaned', await page.text_content('#albumTitle'))
            await page.click('#folderSave')
            await page.wait_for_function("document.querySelector('#toast').textContent === 'Saved to the folder.'", timeout=60000)
            c.ok(len(fixed()) == 1, 'Save to folder saves the selected photo', ' '.join(fixed()))
            await page.click('#folderSaveAll')
            await page.wait_for_function("document.querySelector('#toast').textContent.startsWith('Saved 4')", timeout=60000)
            got = fixed()
            c.ok(len(got) == 5 and {'scan-1-fixed.jpg', 'scan-2-fixed.jpg', 'scan-3-fixed.jpg'} <= set(got), 'Save all to folder saves every print and replaces nothing', ' '.join(got))
            c.ok(all((folder / 'fixed' / n).read_bytes()[:3] == b'\xff\xd8\xff' for n in got), 'the files are JPEGs')
            c.ok(await page.text_content('#folderSaveAll') == 'Save all to folder' and not await page.is_disabled('#folderAdd'), 'the buttons are ready again')

            # a fresh visit: only photos without a result are added
            shutil.copy(corpus('FF01_cat_70s_fade.png'), folder / 'new one #2 100%.png')
            await page.goto('about:blank'); await page.goto(base)
            await page.wait_for_function(DONE, arg=1, timeout=60000)
            await page.click('#folderAdd')
            await page.wait_for_function("document.querySelector('#toast').textContent.includes('from the folder')", timeout=60000)
            c.ok(await page.text_content('#toast') == 'Added one photo from the folder. 2 already have a result in "fixed".', 'photos that are done are not added again', await page.text_content('#toast'))
            await page.wait_for_function(DONE, arg=1, timeout=90000)
            c.ok('new one' in await page.text_content('#caption'), 'names with spaces and signs work', await page.text_content('#caption'))
            c.ok(not errors(logs), 'no console errors', '; '.join(errors(logs))[:200])

            # another web site, open in the same browser, can neither read, save nor frame anything
            other = await browser.new_page()
            await other.route('http://elsewhere.test/', lambda r: r.fulfill(content_type='text/html', body='<body>'))
            await other.goto('http://elsewhere.test/')
            had, res = fixed(), await other.evaluate(ELSEWHERE, base)
            await other.evaluate("(u) => { const f = document.createElement('iframe'); f.src = u; document.body.append(f); }", base)
            await other.wait_for_timeout(1500)
            res['frame'] = 'blocked'
            for f in other.frames[1:]:
                try:                               # Firefox does not answer for a frame that it refused to load
                    if await asyncio.wait_for(f.query_selector('#addBtn'), 3):
                        res['frame'] = 'loaded'
                except (asyncio.TimeoutError, Error):
                    pass
            c.ok(set(res.values()) == {'blocked'} and fixed() == had, 'another web site cannot reach the folder or frame the page', str(res))
            await other.close()
            if server:
                server.terminate(); server.wait()
                await page.click('#folderSave')
                await page.wait_for_function("document.querySelector('#toast').textContent.includes('could not be reached')", timeout=20000)
                c.ok(True, 'a server that is gone gives a readable message')
            await browser.close()
        if own:
            server, base = serve()
            async with async_playwright() as p:
                browser = await launch(p)
                page = await browser.new_page()
                await page.goto(base)
                c.ok(await page.is_hidden('#folderAdd') and await page.is_hidden('#folderSave') and 'never leave this device' in await page.text_content('.sub'), 'without storage there are no folder buttons, and nothing leaves the device')
                await browser.close()
    finally:
        if server:
            server.terminate()
        if own:
            shutil.rmtree(folder)
    c.finish()

asyncio.run(main())
