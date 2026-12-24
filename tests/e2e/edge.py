#!/usr/bin/env python3
"""Interface edge cases: what goes wrong when people click at the wrong moment or add odd files.

Each scenario runs in a fresh page. They cover: the sample making way for real photos; removing a photo while it is
being cleaned, or while Download all is preparing it; changing the photo type twice in a row; prints staying in album
order; transparent, tiny and odd files; file names that differ only by case; damaged saved preferences; an engine that
crashes on every render, during a download or at the start; the Rotate button; dropping a folder; an older Safari; swiping
on a phone; hostile files; what the finished file gives away; an engine left idle; combining twice; the keyboard; a
browser that cannot run the app; and the warning before unsaved results are lost.

Usage: python3 tests/e2e/edge.py [SCENARIO ...]
Needs: npm run build:debug; python3 tests/make_corpus.py
"""
import asyncio
import struct
import sys
import tempfile
import zipfile
from pathlib import Path

from playwright.async_api import async_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
from helpers import BROWSER, Checks, corpus, errors, idle, launch, open_app, out_dir, selected  # noqa: E402

A, B, C, SCAN = 'PH01_cat_border_wood.png', 'PH02_astro_dark_steepyaw.png', 'FF01_cat_70s_fade.png', 'FB01_three_prints.png'
NAMES = "window.__fx.srcs.map((s) => s.name)"
# drops files made in the page: [name, type, function returning a Blob]
DROP = """async (list) => {
  const canvas = (w, h, paint) => { const c = document.createElement('canvas'); c.width = w; c.height = h; paint(c.getContext('2d')); return new Promise((r) => c.toBlob(r)); };
  const speckle = (x) => { for (let i = 0; i < 400; i++) { x.fillStyle = `rgb(${i % 255},${(i * 7) % 255},90)`; x.fillRect(150 + (i * 37) % 300, 100 + (i * 53) % 200, 20, 20); } };
  const make = { clear: () => canvas(600, 400, speckle), tiny: () => canvas(5, 300, (x) => x.fillRect(0, 0, 5, 300)),
    photo: () => canvas(600, 400, (x) => { x.fillStyle = '#a98'; x.fillRect(0, 0, 600, 400); speckle(x); }) };
  const dt = new DataTransfer();
  for (const [name, kind] of list) dt.items.add(new File([await make[kind]()], name, { type: 'image/png' }));
  const e = new Event('drop'); Object.defineProperty(e, 'dataTransfer', { value: dt }); window.dispatchEvent(e);
}"""


async def add(page, *names):
    await page.set_input_files('#file', [str(corpus(n)) for n in names])


async def remove(page, name):
    await page.evaluate("(n) => document.querySelector(`#strip button[aria-label=\"Remove ${n}\"]`).click()", name)


async def sample(page, c, logs, out):
    c.ok(await page.evaluate(NAMES) == ['Sample print'], 'starts with the sample print')
    await add(page, C); await idle(page)
    c.ok(await page.evaluate(NAMES) == [C], 'the first photo replaces the sample')


async def remove_working(page, c, logs, out):
    await add(page, A, B)
    await page.wait_for_function("window.__engines[0].settle && window.__fx.srcs[0].w")     # the engine has the photo
    await remove(page, A)
    await idle(page, 60)
    c.ok(await page.evaluate("window.__fx.srcs.map((s) => s.status)") == ['done'], 'removing the photo being cleaned does not hold up the next one')


async def remove_download(page, c, logs, out):
    await add(page, A, B, C); await idle(page)
    await page.evaluate("document.querySelector('#applyAll').click()")                      # every other print needs a render
    await page.evaluate("window.__fx.prints[0].dirty = true")
    async with page.expect_download(timeout=60000) as dl:
        await page.click('#dlAll')
        await page.wait_for_function("window.__fx.prints[0].pendingReq")
        await remove(page, A)                                                              # the one being rendered
        await remove(page, C)                                                              # one still to come
    c.ok((await dl.value).suggested_filename.startswith('PH02'), 'Download all saves what is left when photos are removed meanwhile')
    await idle(page)
    c.ok(not await page.is_disabled('#dlAll'), 'and the button works again')


async def reanalyse(page, c, logs, out):
    await add(page, A); await idle(page)
    await page.evaluate("""() => { const m = document.querySelector('#mode'); for (const v of ['scan', 'cropped']) { m.value = v; m.dispatchEvent(new Event('change')); } }""")
    await idle(page)
    c.ok(await selected(page, 'p.region.source') == 'full' and await page.input_value('#mode') == 'cropped', 'of two quick changes of photo type, the last one counts')
    await page.evaluate("""() => { const m = document.querySelector('#mode'); m.value = 'phone'; m.dispatchEvent(new Event('change')); const s = document.querySelector('#s-contrast'); s.value = 80; s.dispatchEvent(new Event('input')); }""")
    await idle(page)
    c.ok(await selected(page, 'p.settings.contrast') == 0.8 and await selected(page, 'p.region.kind') == 'phone', 'a slider moved meanwhile is kept')


async def order(page, c, logs, out):
    await add(page, A, SCAN, C); await idle(page)
    await page.click('#strip li:nth-child(1) .thumb'); await page.click('[data-view=crop]'); await page.click('#cropAuto'); await idle(page)
    got = await page.evaluate("window.__fx.prints.map((p) => window.__fx.srcs.find((s) => s.id === p.srcId).name)")
    c.ok(got == [A, SCAN, SCAN, SCAN, C], 'prints stay in album order after detecting again', ' '.join(n[:4] for n in got))
    await page.focus('#strip .thumb[aria-current=true]'); await page.keyboard.press('ArrowRight')
    c.ok(await page.text_content('#caption') == 'FB01_three_prints, print 1 of 3', 'the arrow key goes to the next tile')


async def odd_files(page, c, logs, out):
    await page.evaluate(DROP, [['clear.png', 'clear'], ['tiny.png', 'tiny'], ['IMG.png', 'photo'], ['img.PNG', 'photo'], ['a\x07b:c.png', 'photo'], ['\U0001F4F7' * 90 + '.png', 'photo']])
    await idle(page)
    corner = await page.evaluate("""async () => { const b = await createImageBitmap(window.__fx.srcs[0].preview); const c = document.createElement('canvas'); const x = c.getContext('2d'); x.drawImage(b, 0, 0); return x.getImageData(3, 3, 1, 1).data[0]; }""")
    c.ok(corner > 245, 'transparent areas become white, not black', f'{corner}')
    c.ok('too small' in await page.evaluate("window.__fx.srcs[1].error"), 'a tiny picture is refused with a reason')
    async with page.expect_download() as dl:
        await page.click('#dlAll')
    await (await dl.value).save_as(out / 'odd.zip')
    names = zipfile.ZipFile(out / 'odd.zip').namelist()
    c.ok(len(names) == 5 and len({n.lower() for n in names}) == 5, 'names in the zip differ by more than case', ', '.join(n[:20] for n in names))
    c.ok(not any(ch in n for n in names for ch in '\x07:\ufffd'), 'and hold no control or reserved characters')


async def prefs(page, c, logs, out):
    await page.evaluate("""localStorage.setItem('fixer.prefs2', JSON.stringify({ defaults: { dust: 'x', tone: null, color: 99, mono: 'zz', sharpen: 0.8 }, fmt: 'bmp' }))""")
    await page.reload(); await idle(page)
    got = await page.evaluate("[window.__fx.fmt, window.__fx.defaults.dust, window.__fx.defaults.tone, window.__fx.defaults.color, window.__fx.defaults.mono, window.__fx.defaults.sharpen]")
    c.ok(got == ['jpeg', 0.6, 0.7, 1, 'auto', 0.8], 'damaged preferences fall back to sensible values', str(got))


async def crash_loop(page, c, logs, out):
    await add(page, C); await idle(page)
    # every engine from now on reports a crash when asked to render
    await page.evaluate("""() => { window.crashes = 0; const post = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (m, t) { if (m.t === 'render') { window.crashes++; setTimeout(() => this.onmessage({ data: { t: 'crashed', req: m.req, message: 'out of memory' } }), 50); } else post.call(this, m, t); }; }""")
    await page.evaluate("""() => { const s = document.querySelector('#s-contrast'); s.value = 90; s.dispatchEvent(new Event('input')); }""")
    await page.wait_for_function("window.crashes >= 2", timeout=30000)
    await page.wait_for_timeout(2500); await idle(page)
    n = await page.evaluate('window.crashes')
    c.ok(n == 2, 'an edit that crashes the engine is tried twice, not for ever', f'{n} tries')
    c.ok('more memory' in await page.text_content('#toast'), 'and the reason is shown', await page.text_content('#toast'))


async def save_at_once(page, c, logs, out):
    await add(page, C); await idle(page)
    size = await selected(page, 'p.blob.size')
    # the edit and the click come in the same moment, and the engine is replaced while it renders the edit
    async with page.expect_download(timeout=60000) as dl:
        await page.evaluate("""() => { const s = document.querySelector('#s-brightness'); s.value = 50; s.dispatchEvent(new Event('input')); document.querySelector('#dl').click();
          setTimeout(() => window.__engines[0].w.onmessage({ data: { t: 'crashed', message: 'out of memory' } }), 100); }""")
    await (await dl.value).save_as(out / 'at-once.jpg')
    c.ok((out / 'at-once.jpg').stat().st_size == await selected(page, 'p.blob.size') != size and await selected(page, '!p.dirty'), 'a download right after an edit has the edit, even when the engine restarts')


async def no_engine(page, c, logs, out):
    await page.evaluate("window.__engines[0].ready = false; window.__engines[0].w.onmessage({ data: { t: 'fatal', message: 'no luck' } })")
    await add(page, C)
    c.ok(await page.text_content('#emptyTitle') == 'The image engine failed to start', 'an engine that cannot start is still explained after adding a photo')


async def rotate(page, c, logs, out):
    await add(page, C); await idle(page)
    w, h = await selected(page, '[p.w, p.h]')
    await page.click('[data-view=spots]')
    box = await page.locator('#view').bounding_box()
    await page.mouse.click(box['x'] + 0.25 * box['width'], box['y'] + 0.1 * box['height']); await idle(page)
    await page.click('#rotate'); await idle(page)
    c.ok(await selected(page, '[p.w, p.h]') == [h, w], 'Rotate turns the picture', f'{w}x{h} to {h}x{w}')
    x, y, _ = await selected(page, 'p.settings.spots[0]')
    c.ok(abs(x - 0.9) < 0.02 and abs(y - 0.25) < 0.02, 'spot marks turn with it', f'{x:.2f}, {y:.2f}')
    bw, bh = await selected(page, 'createImageBitmap(p.before).then((b) => [b.width, b.height])')
    c.ok(abs(bw / bh - h / w) < 0.01, 'so does the before picture')
    await page.click('[data-view=compare]'); await page.wait_for_timeout(400); await page.screenshot(path=str(out / 'rotated.png'))
    await page.click('#reset'); await idle(page)
    c.ok(await selected(page, 'p.w') == h, 'Reset keeps the turn')
    for _ in range(3):
        await page.click('#rotate')
    await idle(page)
    c.ok(await selected(page, '[p.w, p.h]') == [w, h], 'four turns come back round')


async def folder(page, c, logs, out):
    # a stand-in for a dropped folder: a real one cannot be dropped from a script
    await page.evaluate("""async () => {
      const b = await (await new Promise((r) => { const c = document.createElement('canvas'); c.width = 300; c.height = 200; c.getContext('2d').fillRect(20, 20, 200, 100); c.toBlob(r); }));
      const file = (name) => ({ isFile: true, name, file: (ok) => ok(new File([b], name, { type: name.endsWith('png') ? 'image/png' : '' })) });
      const dir = (name, list) => ({ isDirectory: true, name, createReader: () => { let at = 0; return { readEntries: (ok) => { const part = list.slice(at, at + 2); at += 2; ok(part); } }; } });
      const root = dir('scans', [file('b2.png'), file('b10.png'), file('.DS_Store'), dir('more', [file('c.png')]), file('b1.png')]);
      const e = new Event('drop'); Object.defineProperty(e, 'dataTransfer', { value: { files: [], items: [{ webkitGetAsEntry: () => root }] } }); window.dispatchEvent(e);
    }""")
    await page.wait_for_timeout(300); await idle(page)
    got = await page.evaluate(NAMES)
    c.ok(got == ['b1.png', 'b2.png', 'b10.png', 'c.png'], 'a dropped folder adds every photo in it and its subfolders, in name order', ' '.join(got))


async def old_safari(page, c, logs, out):
    c.ok(await page.evaluate("typeof createImageBitmap + typeof OffscreenCanvas") == 'undefinedundefined', 'runs without what Safari 14 lacks')
    await add(page, C); await idle(page)
    w, h = await selected(page, '(async () => { const i = new Image(); i.src = URL.createObjectURL(p.blob); await i.decode(); return [i.naturalWidth, i.naturalHeight]; })()')
    c.ok([w, h] == [1400, 931] and await selected(page, "p.blob.type === 'image/jpeg' && !!p.before && !!p.thumb"), 'and cleans a photo all the same', f'{w}x{h}')
    await page.evaluate("""() => { const f = document.querySelector('#fmt'); f.value = 'png'; f.dispatchEvent(new Event('change')); document.querySelector('#s-contrast').dispatchEvent(new Event('input')); }"""); await idle(page)
    c.ok(await selected(page, 'p.blob.type') == 'image/png', 'and saves PNG')


async def swipe(page, c, logs, out):
    if BROWSER != 'chromium':
        print('  info  swipe: real touches can only be sent to Chromium')
        return
    await add(page, C); await idle(page)
    await page.set_viewport_size({'width': 400, 'height': 800})
    cdp = await page.context.new_cdp_session(page)
    await cdp.send('Emulation.setTouchEmulationEnabled', {'enabled': True})

    async def drag(view, dx, dy):
        await page.evaluate("(v) => { document.querySelector(`[data-view=${v}]`).click(); scrollTo(0, 150); }", view)
        await page.wait_for_timeout(200)
        b = await page.locator('#view').bounding_box()
        x, y = b['x'] + b['width'] / 2, b['y'] + b['height'] / 2
        await cdp.send('Input.dispatchTouchEvent', {'type': 'touchStart', 'touchPoints': [{'x': x, 'y': y}]})
        for i in range(1, 11):
            await cdp.send('Input.dispatchTouchEvent', {'type': 'touchMove', 'touchPoints': [{'x': x + dx * i / 10, 'y': y + dy * i / 10}]})
            await page.wait_for_timeout(16)
        await cdp.send('Input.dispatchTouchEvent', {'type': 'touchEnd', 'touchPoints': []})
        await page.wait_for_timeout(300)
        return await page.evaluate('[scrollY - 150, window.__fx.split]')
    got = {v: (await drag(v, 0, -120))[0] for v in ('result', 'compare', 'crop', 'spots')}
    c.ok(got['result'] > 60 and got['compare'] > 60 and got['crop'] == 0 and got['spots'] == 0, 'a finger on the picture scrolls the page, except in Crop and Spots', str(got))
    moved, split = await drag('compare', 90, 0)
    c.ok(split > 0.6 and moved == 0, 'and moves the divider sideways', f'{split:.2f}')


async def hostile(page, c, logs, out):
    # a 4 KB TIFF whose page follows itself, one that claims 3600 megapixels, and one whose name is markup
    def tiff(w, h, following):
        tags = [(256, 4, 1, w), (257, 4, 1, h), (258, 3, 1, 8), (259, 3, 1, 1), (262, 3, 1, 1), (273, 4, 1, 122), (277, 3, 1, 1), (278, 4, 1, h), (279, 4, 1, 4096)]
        return b'II*\0' + struct.pack('<IH', 8, 9) + b''.join(struct.pack('<HHII', *t) for t in tags) + struct.pack('<I', following) + bytes(range(256)) * 16
    markup = '<img src=x onerror=window.pwned=1>.tif'
    files = [{'name': 'loop.tif', 'mimeType': 'image/tiff', 'buffer': tiff(64, 64, 8)}, {'name': 'huge.tif', 'mimeType': 'image/tiff', 'buffer': tiff(60000, 60000, 0)}, {'name': markup, 'mimeType': 'image/tiff', 'buffer': tiff(64, 64, 0)}]
    await page.set_input_files('#file', files)
    await idle(page, 30)
    got = await page.evaluate("window.__fx.srcs.map((s) => [s.status, s.error || ''])")
    c.ok(got[0][0] == 'done', 'a TIFF whose pages go in circles opens', got[0][1])
    c.ok(got[1][0] == 'error' and 'too large' in got[1][1], 'a small TIFF that claims an enormous picture is refused', got[1][1])
    c.ok(await page.evaluate("window.pwned === undefined && !document.querySelector('#strip img[src=x]')"), 'a file name with markup in it stays text')


async def metadata(page, c, logs, out):
    from PIL import Image
    im, exif = Image.open(corpus(C)).convert('RGB'), Image.Exif()
    exif[0x010F] = 'SecretCamera'
    exif.get_ifd(0x8825).update({1: 'N', 2: (48.0, 51.0, 29.0), 3: 'E', 4: (2.0, 17.0, 40.0)})
    im.save(out / 'gps.jpg', exif=exif)
    await page.set_input_files('#file', [str(out / 'gps.jpg')]); await idle(page)
    raw = await selected(page, "p.blob.arrayBuffer().then((b) => new TextDecoder('latin1').decode(b))")
    c.ok('SecretCamera' in (out / 'gps.jpg').read_bytes().decode('latin1') and 'SecretCamera' not in raw and 'Exif' not in raw, "the finished file does not carry the original's place or camera")


async def quiet(page, c, logs, out):
    # nobody touched the page for an hour; then a photo is added
    await page.evaluate("window.__engines[0].lastBeat = Date.now() - 3600000")
    await add(page, C)
    await page.wait_for_function("window.__engines[0].job")
    c.ok(await page.evaluate("Date.now() - window.__engines[0].lastBeat < 60000"), 'an engine that rested for an hour is not taken for a hung one')


async def combine_twice(page, c, logs, out):
    await add(page, 'GL01_astro_glare.png', 'GL02_astro_glare.png'); await idle(page)
    tick = "(n) => [...document.querySelectorAll('#strip input[type=checkbox]')].slice(0, n).forEach((b) => { b.checked = true; b.dispatchEvent(new Event('change')); })"
    await page.evaluate(tick, 2); await page.click('#mergeBtn')
    c.ok(await page.evaluate("document.querySelectorAll('#strip input[type=checkbox]').length") == 2, 'a combined photo cannot be combined again before it is made')
    await idle(page)
    await page.evaluate(tick, 3); await page.click('#mergeBtn'); await idle(page)
    c.ok(await page.evaluate("window.__fx.srcs.map((s) => s.status)") == ['done'] * 4, 'and can be afterwards', await page.evaluate("window.__fx.srcs.map((s) => s.error || '').join(' ')"))


async def keyboard(page, c, logs, out):
    await add(page, A, C); await idle(page)
    await page.focus('#strip li:nth-child(2) .thumb'); await page.keyboard.press('Enter'); await idle(page)
    on = "document.activeElement.getAttribute('aria-label')"
    c.ok(await page.evaluate(on) == f'Show {C}', 'choosing a photo with the keyboard keeps the focus on it', str(await page.evaluate(on)))
    await page.keyboard.press('ArrowLeft'); await idle(page)
    c.ok(await page.evaluate(on) == f'Show {A}', 'and the arrow keys move it', str(await page.evaluate(on)))


async def old_browser(page, c, logs, out):
    # WebAssembly missing, then a browser that trips over the app's code
    for init, words in (('delete window.WebAssembly', ['cannot run Fixer', 'WebAssembly', 'Lockdown']), ('window.ResizeObserver = function () { throw new Error("odd browser"); }', ['could not start', 'Firefox 77'])):
        ctx = await page.context.browser.new_context()
        await ctx.add_init_script(init)
        p2 = await ctx.new_page()
        await p2.goto(page.url)
        await p2.wait_for_timeout(500)
        text = await p2.text_content('#empty')
        c.ok(all(w in text for w in words), f'a browser that cannot run it is told why ({words[-1]})', ' '.join(text.split())[:170])
        await ctx.close()


async def unsaved(page, c, logs, out):
    warned = "(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; })()"
    c.ok(not await page.evaluate(warned), 'leaving with only the sample does not warn')
    await add(page, C); await idle(page)
    c.ok(await page.evaluate(warned), 'leaving with unsaved results warns')
    async with page.expect_download():
        await page.click('#dl')
    await idle(page)
    c.ok(not await page.evaluate(warned), 'and not once they are saved')


ALL = [sample, remove_working, remove_download, reanalyse, order, odd_files, prefs, crash_loop, save_at_once, no_engine, rotate, folder, old_safari, swipe,
       hostile, metadata, quiet, combine_twice, keyboard, old_browser, unsaved]
# old_safari: the page and its engines lose these features before any script runs
WITHOUT = """for (const k of ['DecompressionStream', 'OffscreenCanvas', 'structuredClone', 'createImageBitmap']) delete window[k];
  const B = Blob; window.Blob = function (parts, o) { return new B(o && o.type === 'text/javascript' ? ['self.OffscreenCanvas = self.structuredClone = undefined;', ...parts] : parts, o); };
  window.Blob.prototype = B.prototype;"""


async def main():
    wanted = [f for f in ALL if not sys.argv[1:] or f.__name__ in sys.argv[1:]]
    out, c = out_dir('edge'), Checks('edge')
    async with async_playwright() as p:
        browser, turn = await launch(p), asyncio.Semaphore(3)

        async def run(f):
            async with turn:
                logs = []
                ctx, page = await open_app(browser, logs, '#engines=1', WITHOUT if f is old_safari else None)
                try:
                    await idle(page); await f(page, c, logs, out)
                    c.ok(not errors(logs), f'{f.__name__}: no console errors', '; '.join(errors(logs))[:200])
                except Exception as e:  # noqa: BLE001  one broken scenario must not hide the others
                    c.ok(False, f'{f.__name__}: {type(e).__name__}', str(e)[:300])
                await ctx.close()
        await asyncio.gather(*[run(f) for f in wanted if f is not keyboard])
        # by itself, once the other pages are closed: Firefox does not let a script move the focus while another page has it
        if keyboard in wanted:
            await run(keyboard)
        await browser.close()
    c.finish()

asyncio.run(main())
