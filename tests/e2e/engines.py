#!/usr/bin/env python3
"""Engine pool test: the same batch with one and with two image engines. Results must be identical whichever engine
cleaned each photo, and the timings show what the second engine gains.

Usage: python3 tests/e2e/engines.py [N ...]      (engine counts to compare; default 1 2)
Needs: npm run build:debug; python3 tests/make_corpus.py
The debug build reads #engines=N from the page address to fix the number of engines.
"""
import asyncio
import base64
import hashlib
import sys
import time
from pathlib import Path

from playwright.async_api import async_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
from helpers import Checks, corpus, errors, idle, launch, open_app  # noqa: E402

COUNTS = [int(x) for x in sys.argv[1:]] or [1, 2]
FILES = ['PH01_cat_border_wood', 'PH02_astro_dark_steepyaw', 'PH03_coffee_cloth', 'PH04_camera_border_lighttable',
         'PH05_rocket_steep', 'PH06_astro_shadow', 'PH07_cat_curl_glare', 'PH09_astro_innerline', 'FB01_three_prints',
         'FB03_black_lid', 'FF01_cat_70s_fade', 'FF07_camera_yellowed_dust']


async def run(browser, n):
    """Process the batch with n engines; returns (seconds, engines started, {(photo, print): sha256 of the file}, errors)."""
    logs = []
    ctx, page = await open_app(browser, logs, f'#engines={n}')
    await idle(page)
    t0 = time.time()
    await page.set_input_files('#file', [str(corpus(f'{f}.png')) for f in FILES])
    await idle(page, timeout=1800)
    dt = time.time() - t0
    info = await page.evaluate("""async () => {
      const out = [];
      for (const p of window.__fx.prints) {
        const s = window.__fx.srcs.find((x) => x.id === p.srcId);
        if (s.sample) continue;
        const u8 = new Uint8Array(await p.blob.arrayBuffer());
        let bin = ''; for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
        out.push({ name: s.name, index: p.index, engine: s.engine, b64: btoa(bin) });
      }
      return { out, engines: window.__engines.length };
    }""")
    rows = {(r['name'], r['index']): hashlib.sha256(base64.b64decode(r['b64'])).hexdigest() for r in info['out']}
    per_engine = {}
    for r in info['out']:
        per_engine[r['engine']] = per_engine.get(r['engine'], 0) + 1
    print(f'engines={n}: {len(FILES)} photos -> {len(rows)} prints in {dt:.1f}s ({dt / len(FILES):.2f} s/photo); '
          f"engines started {info['engines']}; prints per engine {per_engine}")
    await ctx.close()
    return dt, info['engines'], rows, errors(logs)


async def main():
    c = Checks('engines')
    async with async_playwright() as p:
        browser = await launch(p)
        res = {}
        for n in COUNTS:
            dt, started, rows, errs = await run(browser, n)
            c.ok(started == n, f'{n} engine(s) used', f'{started} started')
            c.ok(not errs, f'no console errors with {n} engine(s)', '; '.join(errs)[:200])
            res[n] = rows
        await browser.close()
    if len(res) > 1:
        a, b = res[COUNTS[0]], res[COUNTS[1]]
        diff = [k for k in a if a.get(k) != b.get(k)] + [k for k in b if k not in a]
        c.ok(not diff, 'identical results whatever the engine count', f'{len(diff)} of {len(a)} prints differ: {diff[:4]}')
    c.finish()

asyncio.run(main())
