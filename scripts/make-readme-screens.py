#!/usr/bin/env python3
"""Screenshots of the app at work, for the README: the views, the album and the Spots tool.

Usage (from the repository root):

    python tests/make_corpus.py              # the synthetic test photos shown in the album
    npm run build:debug                      # the app with test hooks, so the script can wait until it is idle
    python scripts/make-readme-screens.py    # writes assets/readme/app-*.jpg

Uses Chromium from Playwright (python -m playwright install chromium), or CHROME=/path/to/chrome. Only the built-in
sample print and synthetic corpus photos appear, never your own photos. assets/screenshot.png (the Result view, also
used by the install dialog) is made by scripts/make-screenshot.py.
"""
import asyncio
import io
import os
import sys
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'tests' / 'e2e'))
from helpers import CORPUS, idle, select_by_name, selected, watch  # noqa: E402
from playwright.async_api import async_playwright  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / 'assets' / 'readme'
DEBUG_HTML = ROOT / 'build' / 'fixer.debug.html'


async def shot(page, name, max_w=1600, full=False, clip=None):
    """Screenshot at the page's device scale, scaled down to at most max_w px wide, saved as JPEG."""
    png = await page.screenshot(full_page=full, clip=clip)
    im = Image.open(io.BytesIO(png)).convert('RGB')
    if im.width > max_w:
        im = im.resize((max_w, round(im.height * max_w / im.width)), Image.LANCZOS)
    p = OUT / name
    im.save(p, quality=84, optimize=True, progressive=True)
    print(f'  {p.relative_to(ROOT)}  {im.width}x{im.height}  {p.stat().st_size / 1024:.0f} KiB')


async def desktop(browser):
    logs = []
    # 2x device scale for sharp text; shot() scales the result down to the README size
    ctx = await browser.new_context(viewport={'width': 1280, 'height': 800}, device_scale_factor=2)
    page = await ctx.new_page()
    watch(page, logs)
    await page.goto(DEBUG_HTML.as_uri())
    await idle(page)
    await page.wait_for_timeout(1500)              # the "developing" animation of the sample print
    # Before and after: the compare view with its divider in the middle
    await page.click('button[data-view=compare]')
    await page.wait_for_timeout(800)
    await shot(page, 'app-compare.jpg')
    # Crop: the corners Fixer found, on the original photo, ready to drag
    await page.click('button[data-view=crop]')
    await page.wait_for_timeout(800)
    await shot(page, 'app-crop.jpg')
    await page.click('button[data-view=result]')

    # A batch: phone photos, a scan and a flatbed scan with three prints; each print becomes its own photo
    names = ['PH01_cat_border_wood.png', 'FF09_astro_green_fade.png', 'FB01_three_prints.png', 'PH04_camera_border_lighttable.png']
    await page.set_input_files('#file', [str(CORPUS / n) for n in names])
    await idle(page)
    await select_by_name(page, 'PH01_cat_border_wood.png')
    # Fine-tune closed, "What was done to this photo" open, so the album and the list of fixes share one screen
    await page.evaluate("document.querySelector('#fine').open = false; document.querySelector('#done').open = true")
    await page.wait_for_timeout(1200)
    # the whole page in view: the app does not draw album tiles that are out of sight
    await page.set_viewport_size({'width': 1280, 'height': await page.evaluate('document.documentElement.scrollHeight')})
    await page.wait_for_timeout(600)
    await shot(page, 'app-album.jpg', full=True)

    # Spots: the long scratch the automatic clean-up leaves on this print, removed with a few taps along it
    await page.set_viewport_size({'width': 1280, 'height': 800})
    await page.evaluate("document.querySelector('#done').open = false")
    await page.wait_for_timeout(500)
    # a close-up of the result round the scratch, before and after marking it
    view = page.locator('#view')
    await view.scroll_into_view_if_needed()
    box = await view.bounding_box()
    region = {'x': box['x'] + 0.6 * box['width'], 'y': box['y'] + 0.04 * box['height'],
              'width': 0.34 * box['width'], 'height': 0.48 * box['height']}
    before = Image.open(io.BytesIO(await page.screenshot(clip=region))).convert('RGB')
    await page.click('button[data-view=spots]')
    await page.click('#spottools .sizes button[data-size="0.012"]')
    await page.wait_for_timeout(300)
    box = await view.bounding_box()
    # the scratch runs from about (0.741, 0.152) to (0.828, 0.399) of the finished picture (measured against the
    # corpus's clean original; see how-it-works.jpg), about 300 px: 12 medium marks cover it
    (x0, y0), (x1, y1), taps = (0.741, 0.152), (0.828, 0.399), 12
    for k in range(taps):
        t = k / (taps - 1)
        fx, fy = x0 + t * (x1 - x0), y0 + t * (y1 - y0)
        await view.click(position={'x': fx * box['width'], 'y': fy * box['height']})
        await page.wait_for_timeout(150)
    await idle(page)
    n = await selected(page, '(p.settings.spots || []).length')
    print(f'    spots marked: {n}')
    await page.wait_for_timeout(800)
    await shot(page, 'app-spots.jpg')
    await page.click('button[data-view=result]')
    await idle(page)
    await page.wait_for_timeout(800)
    box = await view.bounding_box()
    region = {'x': box['x'] + 0.6 * box['width'], 'y': box['y'] + 0.04 * box['height'],
              'width': 0.34 * box['width'], 'height': 0.48 * box['height']}
    after = Image.open(io.BytesIO(await page.screenshot(clip=region))).convert('RGB')
    gap = 16
    pairim = Image.new('RGB', (before.width + gap + after.width, max(before.height, after.height)), (38, 35, 32))
    pairim.paste(before, (0, 0))
    pairim.paste(after, (before.width + gap, 0))
    if pairim.width > 1000:
        pairim = pairim.resize((1000, round(pairim.height * 1000 / pairim.width)), Image.LANCZOS)
    pth = OUT / 'app-spots-detail.jpg'
    pairim.save(pth, quality=86, optimize=True, progressive=True)
    print(f'  {pth.relative_to(ROOT)}  {pairim.width}x{pairim.height}  {pth.stat().st_size / 1024:.0f} KiB')
    errs = [line for line in logs if line.startswith(('error', 'pageerror'))]
    if errs:
        print('    console errors:', *errs, sep='\n      ')
    await ctx.close()


async def phone(p, browser):
    dev = p.devices['iPhone 13']
    ctx = await browser.new_context(**dev)
    page = await ctx.new_page()
    await page.goto(DEBUG_HTML.as_uri())
    await idle(page)
    await page.wait_for_timeout(1500)
    png = await page.screenshot()
    im = Image.open(io.BytesIO(png)).convert('RGB')
    im = im.resize((im.width // 2, im.height // 2), Image.LANCZOS)
    pth = OUT / 'app-phone.jpg'
    im.save(pth, quality=84, optimize=True, progressive=True)
    print(f'  {pth.relative_to(ROOT)}  {im.width}x{im.height}  {pth.stat().st_size / 1024:.0f} KiB')
    await ctx.close()


async def main():
    if not DEBUG_HTML.exists():
        sys.exit('missing build/fixer.debug.html: run npm run build:debug first')
    if not (CORPUS / 'corpus.json').exists():
        sys.exit('missing tests/corpus: run python tests/make_corpus.py first')
    OUT.mkdir(parents=True, exist_ok=True)
    async with async_playwright() as p:
        browser = await p.chromium.launch(executable_path=os.environ.get('CHROME') or None)
        await desktop(browser)
        await phone(p, browser)
        await browser.close()


if __name__ == '__main__':
    asyncio.run(main())
