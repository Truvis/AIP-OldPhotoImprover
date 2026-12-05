#!/usr/bin/env python3
"""Spots tool test: a dark stain is painted into the clear sky of a clean photo; tapping it in the Spots view must
remove it without touching the rest of the picture, Undo must bring the picture back exactly, and changing the crop
must clear the marks (they would otherwise point at the wrong place).

Usage: python3 tests/e2e/spots.py
Needs: npm run build:debug; python3 tests/make_corpus.py
"""
import asyncio
import sys
from pathlib import Path

import cv2
import numpy as np
from playwright.async_api import async_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
from helpers import Checks, corpus, errors, grab, idle, launch, open_app, out_dir, select_by_name, selected  # noqa: E402

FX, FY = 0.22, 0.14          # stain centre, as fractions of the picture (in the rocket photo's sky)


def stained(src, dst):
    """The photo with a dark, irregular stain (three overlapping soft blobs) at (FX, FY); returns the stain mask."""
    im = cv2.imread(str(src))
    h, w = im.shape[:2]
    m = np.zeros((h, w), np.float32)
    cx, cy, r = FX * w, FY * h, 0.011 * max(w, h)
    for dx, dy, k in [(0, 0, 1.0), (0.7, 0.3, 0.8), (-0.4, 0.6, 0.7)]:
        cv2.circle(m, (int(cx + dx * r), int(cy + dy * r)), int(k * r), 1.0, -1, cv2.LINE_AA)
    m = cv2.GaussianBlur(m, (0, 0), 1.2)
    out = im.astype(np.float32) * (1 - 0.8 * m[..., None]) + np.array([30, 45, 70], np.float32) * 0.8 * m[..., None]
    cv2.imwrite(str(dst), np.clip(out, 0, 255).astype(np.uint8))
    return m > 0.5


def ring_stats(img, fx, fy, r_in, r_out):
    """Median colour in a ring round (fx, fy): the clean surroundings the healed stain should match."""
    h, w = img.shape[:2]
    yy, xx = np.mgrid[0:h, 0:w]
    d = np.hypot(xx - fx * w, yy - fy * h)
    return np.median(img[(d > r_in) & (d < r_out)], axis=0)


async def main():
    out = out_dir('spots')
    photo = out / 'stained_rocket.png'
    stained(corpus('FF08_rocket_clean.png'), photo)
    c = Checks('spots')
    async with async_playwright() as p:
        browser = await launch(p)
        logs = []
        ctx, page = await open_app(browser, logs)
        await idle(page)
        await page.set_input_files('#file', [str(photo)])
        await idle(page)
        await select_by_name(page, photo.name)
        # analyse as already cropped and keep every edge, so the picture is exactly the file and the stain is at (FX, FY)
        await page.select_option('#mode', 'cropped'); await idle(page)
        await page.uncheck('#trim'); await idle(page)
        before = await grab(page, out / '0_before.jpg')
        await page.click('button[data-view=spots]')
        await page.click('#spottools .sizes button[data-size="0.024"]')
        await page.wait_for_timeout(200)
        view = page.locator('#view')
        box = await view.bounding_box()
        tap = {'x': FX * box['width'], 'y': FY * box['height']}     # relative to the canvas; click() scrolls it into view
        await view.click(position=tap)
        await idle(page)
        after = await grab(page, out / '1_after.jpg')
        info = await selected(page, '({ n: p.info.spots, marks: p.settings.spots.length, steps: p.info.steps })')
        c.ok(info['n'] == 1 and 'spots' in info['steps'], 'one mark applied', str(info))
        h, w = after.shape[:2]
        r = 0.011 * max(w, h)
        yy, xx = np.mgrid[0:h, 0:w]
        core = np.hypot(xx - FX * w, yy - FY * h) < 0.8 * r          # the darkest part of the stain
        ring = ring_stats(after, FX, FY, 3 * r, 5 * r)
        err_before = np.abs(before[core].astype(float) - ring_stats(before, FX, FY, 3 * r, 5 * r)).mean()
        err_after = np.abs(after[core].astype(float) - ring).mean()
        # the stain must stand out clearly before (the cleaned picture still shows it) and mostly vanish after
        c.ok(err_before > 15 and err_after < 0.3 * err_before, 'the stain is gone (matches the sky round it)',
             f'difference from surroundings {err_before:.1f} -> {err_after:.1f}')
        far = np.hypot(xx - FX * w, yy - FY * h) > 4 * r
        changed = (np.abs(after.astype(int) - before.astype(int)).max(axis=2) > 25)[far].mean()
        c.ok(changed < 0.002, 'the rest of the picture is untouched', f'{changed * 100:.3f}% of pixels changed')
        await page.click('#spotUndo'); await idle(page)
        undone = await grab(page, out / '2_undo.jpg')
        c.ok(int(np.abs(undone.astype(int) - before.astype(int)).max()) <= 2, 'Undo restores the picture')
        await view.click(position=tap); await idle(page)
        await page.click('button[data-view=crop]'); await page.wait_for_timeout(200)
        await page.click('#cropWhole'); await idle(page)
        marks = await selected(page, 'p.settings.spots.length')
        toast = await page.text_content('#toast')
        c.ok(marks == 0 and 'cleared' in toast, 'a crop change clears the marks and says so', toast)
        c.ok(not errors(logs), 'no console errors', '; '.join(errors(logs))[:200])
        await browser.close()
    c.finish()

asyncio.run(main())
