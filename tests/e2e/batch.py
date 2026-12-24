#!/usr/bin/env python3
"""Batch test: phone photos, flatbed scans, already-cropped scans, TIFF variants and broken files added in one go,
then Download all.

Checks that every good file is cleaned, that every broken file fails with a reason the user can act on (a PDF is
skipped when added, with a message), that TIFF variants of the same scan find the same prints as the PNG, that the
zip holds one entry per print, and that nothing logs an error.

Usage: python3 tests/e2e/batch.py
Needs: npm run build:debug; python3 tests/make_corpus.py; python3 tests/make_edge_files.py
"""
import asyncio
import sys
import time
import zipfile
from pathlib import Path

from playwright.async_api import async_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
from helpers import Checks, corpus, errors, idle, launch, open_app, out_dir  # noqa: E402

GOOD = ['PH01_cat_border_wood', 'PH02_astro_dark_steepyaw', 'PH03_coffee_cloth', 'PH04_camera_border_lighttable',
        'PH05_rocket_steep', 'PH06_astro_shadow', 'PH07_cat_curl_glare', 'PH08_fill_frame', 'PH09_astro_innerline',
        'PH10_coffee_12mp', 'FB01_three_prints', 'FB02_border_lowcontrast', 'FB03_black_lid', 'FF01_cat_70s_fade',
        'FF03_coffee_dust', 'FF07_camera_yellowed_dust']
TIFFS = ['scan_raw', 'scan_lzw', 'scan_deflate', 'scan_packbits', 'scan_16bit', 'scan_jpeg', 'scan_gray_lzw']
BAD = {'broken.jpg': 'could not be read', 'phone.heic': 'HEIC'}   # fail when decoded; truncated.jpg may open partly
SKIPPED = 'scan.pdf'                                               # not a picture type: skipped when added


async def main():
    out = out_dir('batch')
    files = [corpus(f'{n}.png') for n in GOOD] + [corpus(f'edge/tiff/{n}.tif') for n in TIFFS] + \
            [corpus(f'edge/bad/{n}') for n in [*BAD, SKIPPED, 'truncated.jpg']]
    c = Checks('batch')
    async with async_playwright() as p:
        browser = await launch(p)
        logs = []
        ctx, page = await open_app(browser, logs)
        await idle(page)                                   # the sample print is processed first
        t0 = time.time()
        await page.set_input_files('#file', [str(f) for f in files])
        skipped_msg = await page.text_content('#toast')      # shown at once, before any photo is decoded
        await idle(page, timeout=1800)
        print(f'{len(files)} files settled in {time.time() - t0:.1f}s')
        rows = await page.evaluate("""() => window.__fx.srcs.filter((s) => !s.sample).map((s) => ({ name: s.name,
            status: s.status, error: s.error || '', prints: window.__fx.prints.filter((p) => p.srcId === s.id).length }))""")
        by = {r['name']: r for r in rows}
        failed = sorted(r['name'] for r in rows if r['status'] == 'error')
        print('failed files:', failed)
        for n in GOOD:
            r = by.get(f'{n}.png', {})
            c.ok(r.get('status') == 'done' and r.get('prints', 0) >= 1, f'{n} cleaned', f"{r.get('prints')} print(s)")
        fb01 = by.get('FB01_three_prints.png', {}).get('prints', 0)
        c.ok(fb01 == 3, 'flatbed scan with three prints gives three', f'{fb01}')
        for n in TIFFS:
            r = by.get(f'{n}.tif', {})
            same = n not in ('scan_jpeg', 'scan_gray_lzw')     # lossy or grey copies may legitimately differ
            want = r.get('prints') == fb01 if same else r.get('prints', 0) >= 1
            c.ok(r.get('status') == 'done' and want, f'TIFF {n} opens' + (' and finds the same prints' if same else ''),
                 f"{r.get('prints')} print(s)")
        for n, words in BAD.items():
            r = by.get(n, {})
            c.ok(r.get('status') == 'error' and words.lower() in r.get('error', '').lower(), f'{n} fails with a clear reason',
                 r.get('error', '')[:90])
        c.ok(SKIPPED not in by and 'PDF' in skipped_msg, f'{SKIPPED} is skipped with a message', skipped_msg[:90])
        trunc = by.get('truncated.jpg', {})
        print(f"  info  truncated.jpg: {trunc.get('status')} {trunc.get('error', '')[:80]}")
        # Download all: one zip entry per print, valid checksums
        n_prints = await page.evaluate('window.__fx.prints.length')
        async with page.expect_download(timeout=600000) as dl:
            await page.click('#dlAll')
        d = await dl.value
        zp = out / 'all.zip'
        await d.save_as(zp)
        z = zipfile.ZipFile(zp)
        c.ok(len(z.namelist()) == n_prints and z.testzip() is None, 'Download all: one valid zip entry per print',
             f'{len(z.namelist())} entries for {n_prints} prints')
        await page.screenshot(path=str(out / 'strip.png'))
        errs = [e for e in errors(logs) if 'Image corrupt or truncated' not in e]     # Firefox's note on the broken files
        c.ok(not errs, 'no console errors', '; '.join(errs)[:200])
        restarts = [line for line in logs if 'restarted' in line]
        print(f'  info  engine restarts: {restarts or "none"}')
        await browser.close()
    c.finish()

asyncio.run(main())
