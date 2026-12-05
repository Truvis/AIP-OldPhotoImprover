#!/usr/bin/env python3
"""Screenshot of the app cleaning its sample print, for the README and the install dialog.

Writes assets/screenshot.png (1280x800). The build copies it to docs/ and lists it in the web-app manifest, where
Chromium shows it in its richer install dialog on desktop. Only the built-in sample print appears, never your photos.

Usage: npm run build, then python3 scripts/make-screenshot.py   (set CHROME=/path/to/chrome to use an installed Chrome)
"""
import asyncio
import os
import sys
from pathlib import Path

from playwright.async_api import async_playwright

ROOT = Path(__file__).resolve().parent.parent
PAGE = ROOT / 'docs' / 'index.html'
OUT = ROOT / 'assets' / 'screenshot.png'
# the sample print has been cleaned and the "developing" animation has finished
DONE = """() => { const t = document.querySelector('#strip .state');
  return !!document.querySelector('#strip img') && t && t.textContent === '' && !document.querySelector('#busy').classList.contains('on'); }"""


async def main():
    if not PAGE.exists():
        sys.exit('missing docs/index.html: run npm run build first')
    async with async_playwright() as p:
        browser = await p.chromium.launch(executable_path=os.environ.get('CHROME') or None)
        page = await browser.new_page(viewport={'width': 1280, 'height': 800}, device_scale_factor=1)
        await page.goto(PAGE.as_uri())
        await page.wait_for_function(DONE, timeout=180000)
        await page.wait_for_timeout(1500)
        await page.screenshot(path=str(OUT))
        await browser.close()
    print('wrote', OUT.relative_to(ROOT))


if __name__ == '__main__':
    asyncio.run(main())
