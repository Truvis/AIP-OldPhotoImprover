#!/usr/bin/env python3
"""Film negative test: a colour negative photographed on a light box and a flat black-and-white negative scan.

Checks that the Film negative setting turns each negative into a positive that matches the known picture, that the
unexposed film edge is cut off, and that the before picture in the compare view has the same framing as the result.
The hint that suggests the setting is only reported: it is a heuristic for strongly orange film.

Usage: python3 tests/e2e/negative.py
Needs: npm run build:debug; python3 tests/make_corpus.py; python3 tests/make_negatives.py
"""
import asyncio
import sys
from pathlib import Path

import cv2
import numpy as np
from playwright.async_api import async_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
from helpers import Checks, corpus, errors, grab, idle, launch, open_app, out_dir, select_by_name, selected  # noqa: E402

COLOUR = 'NG06_rocket_colourneg_lightbox'
BW = 'NG05_camera_bwneg'


def likeness(result, truth_path):
    """Correlation of the result's luminance with the true positive's (1 = same picture, -1 = still a negative)."""
    t = cv2.imread(str(truth_path), cv2.IMREAD_GRAYSCALE).astype(float)
    r = cv2.cvtColor(result, cv2.COLOR_BGR2GRAY)
    r = cv2.resize(r, (t.shape[1], t.shape[0]), interpolation=cv2.INTER_AREA).astype(float)
    m = (slice(int(0.05 * t.shape[0]), int(0.95 * t.shape[0])), slice(int(0.05 * t.shape[1]), int(0.95 * t.shape[1])))
    return float(np.corrcoef(r[m].ravel(), t[m].ravel())[0, 1])


async def main():
    out = out_dir('negative')
    c = Checks('negative')
    async with async_playwright() as p:
        browser = await launch(p)
        logs = []
        ctx, page = await open_app(browser, logs)
        await idle(page)
        await page.set_input_files('#file', [str(corpus(f'negatives/{COLOUR}.png')), str(corpus(f'negatives/{BW}.png'))])
        await idle(page)

        await select_by_name(page, f'{COLOUR}.png')
        # the hint is a heuristic for strongly orange film; it does not fire on every negative, so it is only reported
        notes = await page.text_content('#notes')
        print(f"  info  Film negative hint shown: {'yes' if 'negative' in notes.lower() else 'no'}")
        await page.screenshot(path=str(out / '1_negative.png'))
        await page.select_option('#neg', 'color'); await idle(page)
        info = await selected(page, '({ steps: p.info.steps, w: p.w, h: p.h, rebate: !!(p.info.negative && p.info.negative.rebate) })')
        info['bw'], info['bh'] = await selected(page, 'createImageBitmap(p.before).then((b) => [b.width, b.height])')
        c.ok('negative' in info['steps'], 'Film negative: colour turns it into a positive', '>'.join(info['steps']))
        c.ok(info['rebate'] and 'rebate' in info['steps'], 'the unexposed film edge is cut off')
        aspect_ok = info['bw'] and abs(info['bw'] / info['bh'] - info['w'] / info['h']) < 0.01
        c.ok(aspect_ok, 'the before picture has the same framing as the result',
             f"result {info['w']}x{info['h']}, before {info['bw']}x{info['bh']}")
        k = likeness(await grab(page, out / '2_colour_positive.jpg'), corpus(f'negatives/{COLOUR}_truth.png'))
        c.ok(k > 0.8, 'the positive matches the original picture', f'correlation {k:.3f}')
        await page.click('button[data-view=compare]'); await page.wait_for_timeout(400)
        await page.screenshot(path=str(out / '3_compare.png'))
        await page.click('button[data-view=result]')

        await select_by_name(page, f'{BW}.png')
        await page.select_option('#neg', 'bw'); await idle(page)
        steps = await selected(page, 'p.info.steps')
        c.ok('negative' in steps and await selected(page, '!!p.info.color.mono'), 'Film negative: black and white', '>'.join(steps))
        k = likeness(await grab(page, out / '4_bw_positive.jpg'), corpus(f'negatives/{BW}_truth.png'))
        c.ok(k > 0.9, 'the black-and-white positive matches the original picture', f'correlation {k:.3f}')
        c.ok(not errors(logs), 'no console errors', '; '.join(errors(logs))[:200])
        await browser.close()
    c.finish()

asyncio.run(main())
