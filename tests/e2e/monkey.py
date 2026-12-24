#!/usr/bin/env python3
"""Monkey test: a few hundred random actions at random moments, then a check that the app is still in order.

Adds, removes, combines, rotates, re-detects, re-types, tunes, marks, drags corners, switches views, saves and replaces
engines without waiting for anything to finish. Afterwards the app must settle with no errors, every photo done, prints
in album order, every picture readable, and Download all working. The actions follow from the seed, so a failure can be
run again.

Usage: python3 tests/e2e/monkey.py [SEED ...]          (default: 1 2 3; three pages at a time)
Needs: npm run build:debug
"""
import asyncio
import sys
from pathlib import Path

from playwright.async_api import async_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
from helpers import Checks, errors, idle, launch, open_app  # noqa: E402

SEEDS = [int(x) for x in sys.argv[1:]] or [1, 2, 3]
ACTIONS = 250
MONKEY = """async ([seed, count]) => {
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const pick = (a) => a[Math.floor(rnd() * a.length)], $ = (s) => document.querySelector(s), all = (s) => [...document.querySelectorAll(s)], fx = window.__fx;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const photo = async (n) => {
    const c = document.createElement('canvas'), x = c.getContext('2d'); c.width = 420 + Math.floor(200 * rnd()); c.height = 320;
    x.fillStyle = '#2a2420'; x.fillRect(0, 0, 999, 999); x.fillStyle = '#eee6d4'; x.fillRect(40, 30, c.width - 80, 260);
    for (let i = 0; i < 300; i++) { x.fillStyle = `hsl(${rnd() * 360} 40% ${20 + 50 * rnd()}%)`; x.fillRect(55 + rnd() * (c.width - 130), 45 + rnd() * 210, 20, 20); }
    return new File([await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9))], `m${n}.jpg`, { type: 'image/jpeg' });
  };
  const set = (id, v, ev) => { const e = $(id); if (e.disabled) return; if (e.type === 'checkbox') e.checked = v; else e.value = v; e.dispatchEvent(new Event(ev)); };
  const click = (e) => { if (e && !e.disabled) e.click(); };
  const point = (type, e, x, y) => e.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, pointerId: 1, bubbles: true, pointerType: 'mouse' }));
  $('#view').setPointerCapture = () => {};                              // there is no real pointer to capture
  let n = 0, saves = 0; const done = [];
  const acts = {
    add: async () => { if (fx.srcs.length > 7) return; const d = new DataTransfer(); for (let k = 0; k <= 2 * rnd(); k++) d.items.add(await photo(++n)); $('#file').files = d.files; $('#file').dispatchEvent(new Event('change')); },
    remove: () => { if (fx.srcs.length > 3) click(pick(all('#strip .tools button'))); },
    choose: () => click(pick(all('#strip .thumb'))),
    view: () => click(pick(all('.views button'))),
    slider: () => { const e = pick(all('#sliders input')); e.value = +e.min + rnd() * (e.max - e.min); e.dispatchEvent(new Event('input')); },
    type: () => set('#mode', pick(['auto', 'phone', 'scan', 'cropped']), 'change'),
    colour: () => set('#mono', pick(['auto', 'mono', 'color']), 'change'),
    negative: () => set('#neg', pick(['off', 'off', 'color', 'bw']), 'change'),
    trim: () => set('#trim', rnd() < 0.5, 'change'), tone: () => set('#tone', rnd() < 0.5, 'change'),
    format: () => set('#fmt', pick(['jpeg', 'png']), 'change'),
    button: () => click($(pick(['#rotate', '#rotate', '#cropWhole', '#cropAuto', '#reset', '#applyAll', '#spotUndo', '#spotClear']))),
    combine: () => { const b = all('#strip input[type=checkbox]'); for (let k = 0; k < 3; k++) { const c = pick(b); if (c) { c.checked = true; c.dispatchEvent(new Event('change')); } } if (rnd() < 0.5 && fx.srcs.length < 9) click($('#mergeBtn')); },
    draw: () => { const v = $('#view'), b = v.getBoundingClientRect(), L = fx.layout; if (!b.width) return; let [x, y] = [rnd() * b.width, rnd() * b.height]; if (fx.view === 'crop' && L && L.q) [x, y] = pick(L.q); point('pointerdown', v, b.left + x, b.top + y); point('pointermove', v, b.left + x + 60 * rnd() - 30, b.top + y + 60 * rnd() - 30); point('pointerup', v, b.left + x, b.top + y); },
    save: () => { saves++; click($(pick(['#dl', '#dlAll']))); },
    engine: () => { const e = pick(window.__engines); if (e && e.ready && rnd() < 0.25) e.w.onmessage({ data: { t: 'crashed', message: 'out of memory (monkey)' } }); },
  };
  const names = Object.keys(acts);
  for (let i = 0; i < count; i++) { const a = pick(names); done.push(a); await acts[a](); if (rnd() < 0.6) await wait(rnd() * 120); }
  return { photos: n, saves, last: done.slice(-6) };
}"""
AFTER = """async () => {
  const f = window.__fx, bad = [], order = f.prints.map((p) => f.srcs.findIndex((s) => s.id === p.srcId));
  // a photo may only have failed for lack of memory, which the monkey pretends when it stops engines
  const failed = (s) => s.status === 'error' && /memory/.test(s.error);
  for (const s of f.srcs) if (!failed(s)) { if (s.status !== 'done') bad.push(`${s.name} is ${s.status}: ${s.error || ''}`); if (!f.prints.some((p) => p.srcId === s.id)) bad.push(`${s.name} has no print`); }
  if (order.some((v, i) => v < 0 || (i && v < order[i - 1]))) bad.push('prints out of order: ' + order);
  if (f.prints.length && !f.prints.some((p) => p.id === f.sel)) bad.push('nothing is selected');
  for (const p of f.prints) for (const k of ['blob', 'preview', 'before']) { try { (await createImageBitmap(p[k])).close(); } catch (e) { bad.push(`a print's ${k} cannot be read`); } }
  await new Promise((r) => setTimeout(r, 300));
  if ([...document.querySelectorAll('#strip img')].some((i) => !i.naturalWidth)) bad.push('a broken thumbnail');
  if (document.querySelectorAll('#strip .thumb').length !== f.prints.length + f.srcs.filter((s) => !f.prints.some((p) => p.srcId === s.id)).length) bad.push('tiles do not match the album');
  if (document.querySelector('#dlAll').disabled) bad.push('Download all is off');
  return bad;
}"""


async def main():
    c = Checks('monkey')
    async with async_playwright() as p:
        browser, turn = await launch(p), asyncio.Semaphore(3)

        async def run(seed):
            async with turn:
                logs = []
                ctx, page = await open_app(browser, logs, f'#engines={1 + seed % 2}')
                try:
                    await idle(page)
                    did = await page.evaluate(MONKEY, [seed, ACTIONS])
                    await idle(page, 120)
                    bad = await page.evaluate(AFTER) + errors(logs)
                    c.ok(not bad, f'seed {seed}: in order after {ACTIONS} random actions', '; '.join(bad)[:400] or f"{did['photos']} photos added, {did['saves']} saves")
                except Exception as e:  # noqa: BLE001  the other seeds still count
                    state = await page.evaluate("JSON.stringify([window.__engines.map((e) => [e.ready, e.job]), window.__fx.srcs.map((s) => s.name + ' ' + s.status), window.__fx.prints.filter((p) => p.pendingReq).length])")
                    c.ok(False, f'seed {seed}: {type(e).__name__}', f'{str(e)[:120]} {state[:300]} {errors(logs)[:2]}')
                await ctx.close()
        await asyncio.gather(*map(run, SEEDS))
        await browser.close()
    c.finish()

asyncio.run(main())
