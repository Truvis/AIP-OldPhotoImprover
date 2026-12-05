#!/usr/bin/env python3
"""Controls test on a white-bordered black-and-white print photographed on a light table (PH04): the border crop
off and on (including fast toggling while renders are in flight), the print's tone off and on, brightness, a
hand-set crop corner, and Download this photo.

Usage: python3 tests/e2e/controls.py
Needs: npm run build:debug; python3 tests/make_corpus.py
"""
import asyncio
import sys
from pathlib import Path

from playwright.async_api import async_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
from helpers import Checks, corpus, errors, idle, launch, open_app, out_dir, select_by_name, selected  # noqa: E402

NAME = 'PH04_camera_border_lighttable.png'


async def main():
    out = out_dir('controls')
    c = Checks('controls')
    async with async_playwright() as p:
        browser = await launch(p)
        logs = []
        ctx, page = await open_app(browser, logs)
        await idle(page)
        await page.set_input_files('#file', [str(corpus(NAME))])
        await idle(page)
        await select_by_name(page, NAME)
        size = lambda: selected(page, '[p.w, p.h]')
        auto = await size()
        steps = await selected(page, 'p.info.steps')
        c.ok('trim-border' in steps, 'white border found and trimmed', f'{auto[0]}x{auto[1]}')
        await page.uncheck('#trim'); await idle(page)
        off = await size()
        await page.screenshot(path=str(out / 'a_border_kept.png'))
        c.ok(off[0] > auto[0] and off[1] > auto[1], 'Crop to the picture off keeps the border', f'{off[0]}x{off[1]}')
        await page.check('#trim'); await idle(page)
        c.ok(await size() == auto, 'Crop to the picture on again gives the same picture')
        # toggling faster than renders finish must still end in the state the box shows
        for _ in range(2):
            await page.uncheck('#trim'); await page.check('#trim')
        await idle(page)
        c.ok(await size() == auto, 'fast toggling ends in the right state')
        await page.uncheck('#tone'); await idle(page)
        toned_off = await selected(page, '!!p.info.color.toned')
        await page.check('#tone'); await idle(page)
        toned_on = await selected(page, '!!p.info.color.toned')
        c.ok(await selected(page, '!!p.info.color.mono'), 'treated as black and white')
        c.ok(not toned_off and toned_on, "Keep the print's original tone switches the toning", f'off={toned_off} on={toned_on}')
        await page.locator('#s-brightness').fill('25'); await idle(page)
        c.ok(await selected(page, 'p.settings.brightness') == 0.25 and not await selected(page, 'p.dirty'), 'brightness applied')
        await page.screenshot(path=str(out / 'b_brighter.png'))
        # drag the top-left crop corner in the Crop view
        await page.click('button[data-view=crop]'); await page.wait_for_timeout(400)
        await page.locator('#view').scroll_into_view_if_needed()
        box = await page.locator('#view').bounding_box()
        q = await page.evaluate('window.__fx.layout.q')
        x, y = box['x'] + q[0][0], box['y'] + q[0][1]
        await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + 40, y + 50, steps=6); await page.mouse.up()
        await idle(page)
        c.ok(await selected(page, 'p.region.source') == 'manual', 'a dragged corner becomes a hand-set crop')
        await page.click('button[data-view=result]'); await page.wait_for_timeout(300)
        await page.screenshot(path=str(out / 'c_manual_crop.png'))
        async with page.expect_download(timeout=120000) as dl:
            await page.click('#dl')
        d = await dl.value
        c.ok(d.suggested_filename == 'PH04_camera_border_lighttable-fixed.jpg', 'Download this photo', d.suggested_filename)
        c.ok(not errors(logs), 'no console errors', '; '.join(errors(logs))[:200])
        await browser.close()
    c.finish()

asyncio.run(main())
