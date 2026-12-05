#!/usr/bin/env python3
"""Render Fixer's icon set and link-preview image from assets/icons/icon.svg.

Writes into assets/icons/ (these files are committed, so a normal build does not need this script):
  icon-192.png, icon-512.png   manifest icons ("any" purpose), rounded like icon.svg
  icon-maskable-512.png        "maskable" purpose: full-bleed page colour, artwork inside the central safe circle
  apple-touch-icon.png         180 px, square (iOS rounds the corners itself and fills transparency with black)
  favicon.svg, favicon-32.png  favicons, embedded in the page: the artwork cropped tighter so it reads at 16-32 px
  social.jpg                   1200x630 link-preview image (og:image)

Rendering uses Chromium through Playwright, the same browser the end-to-end tests use, so the output matches what
browsers draw. Fonts for the preview image come from node_modules (run npm install first).

Usage: python3 scripts/make-icons.py            (set CHROME=/path/to/chrome to use an installed Chrome)
"""
import asyncio
import base64
import os
import re
import sys
from pathlib import Path

from playwright.async_api import async_playwright

ROOT = Path(__file__).resolve().parent.parent
ICONS = ROOT / 'assets' / 'icons'
SVG = (ICONS / 'icon.svg').read_text(encoding='utf-8')
PAGE = '#262320'

# Maskable icons may be cropped to any shape that contains the central circle with a radius of 40% of the icon
# (the "safe zone"). The artwork's farthest point (a photo corner) is 222 px from the centre of the 512 px icon,
# so scaling by 0.86 puts it at 191 px, inside the 204.8 px safe radius with a little room to spare.
MASKABLE_SCALE = 0.86


def part(name, svg=SVG):
    """The <defs> block or the <g id="art"> group of the source icon, as text."""
    if name == 'defs':
        m = re.search(r'<defs>.*?</defs>', svg, re.S)
    else:
        # the art group is the last top-level group: from its opening tag to the closing tag before </svg>
        m = re.search(r'<g id="art">.*</g>\s*(?=</svg>)', svg, re.S)
    if not m:
        raise SystemExit(f'icon.svg: could not find the {name} part')
    return m.group(0)


def square_svg(scale):
    """The icon on a full-bleed square of page colour, with the artwork scaled about the centre."""
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">{part("defs")}'
            f'<rect width="512" height="512" fill="{PAGE}"/>'
            f'<g transform="translate(256 256) scale({scale}) translate(-256 -256)">{part("art")}</g></svg>')


def favicon_svg():
    """The icon cropped close to the artwork (a 432 px window instead of 512), so the print fills more of a tab icon."""
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="40 40 432 432">{part("defs")}'
            f'<rect x="40" y="40" width="432" height="432" rx="84" fill="{PAGE}"/>{part("art")}</svg>')


def data_uri(mime, data):
    return f'data:{mime};base64,{base64.b64encode(data).decode()}'


def font(path):
    p = ROOT / 'node_modules' / path
    if not p.exists():
        raise SystemExit(f'missing {p}: run npm install first')
    return data_uri('font/woff2', p.read_bytes())


def social_html():
    """1200x630 preview card in the app's style: the print on the album page, the name, and one line about it."""
    hanken = font('@fontsource-variable/hanken-grotesk/files/hanken-grotesk-latin-wght-normal.woff2')
    caveat = font('@fontsource/caveat/files/caveat-latin-500-normal.woff2')
    art = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="60 100 392 316" width="510" height="411">'
           f'{part("defs")}{part("art")}</svg>')
    grain = ("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='240' height='240'%3E%3Cfilter id='n'%3E"
             "%3CfeTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='3' stitchTiles='stitch'/%3E%3CfeColorMatrix "
             "values='0 0 0 0 1 0 0 0 0 .96 0 0 0 0 .88 0 0 0 .05 0'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' "
             "filter='url(%23n)'/%3E%3C/svg%3E")
    return f'''<!DOCTYPE html><html><head><style>
@font-face{{font-family:H;src:url({hanken}) format('woff2');font-weight:100 900}}
@font-face{{font-family:C;src:url({caveat}) format('woff2');font-weight:500}}
html,body{{margin:0;width:1200px;height:630px;overflow:hidden}}
body{{background:{PAGE} url("{grain}");color:#e9e0ca;font-family:H,sans-serif;display:grid;grid-template-columns:560px 1fr;align-items:center}}
.pic{{display:grid;justify-items:center;padding-left:40px}}
.cap{{font-family:C,cursive;font-size:38px;margin-top:4px}}
h1{{font-size:140px;line-height:1;margin:0 0 22px;font-weight:760;letter-spacing:-.015em}}
p{{margin:0;font-size:38px;line-height:1.3;max-width:14em}}
.dim{{color:#a69c87;font-size:29px;margin-top:20px;max-width:19em}}
</style></head><body>
<div class="pic">{art}<div class="cap">faded, then fixed</div></div>
<div><h1>Fixer</h1><p>Old photo cleanup that runs in your browser.</p>
<p class="dim">Crops, straightens, removes dust and scratches, and brings back faded colour. Nothing is uploaded.</p></div>
</body></html>'''


async def shot(page, html, w, h, out, transparent):
    await page.set_viewport_size({'width': w, 'height': h})
    await page.set_content(html)
    await page.evaluate('document.fonts.ready')
    # PNG for icons (exact, transparent corners); JPEG for the preview card, whose paper grain makes a PNG large
    fmt = {'type': 'jpeg', 'quality': 88} if out.suffix == '.jpg' else {'omit_background': transparent}
    await page.screenshot(path=str(out), clip={'x': 0, 'y': 0, 'width': w, 'height': h}, **fmt)
    print('wrote', out.relative_to(ROOT))


def img_page(svg_text, size):
    uri = data_uri('image/svg+xml', svg_text.encode())
    return (f'<!DOCTYPE html><html><body style="margin:0;background:transparent">'
            f'<img src="{uri}" width="{size}" height="{size}" style="display:block"></body></html>')


async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch(executable_path=os.environ.get('CHROME') or None)
        page = await browser.new_page(device_scale_factor=1)
        for size in (192, 512):
            await shot(page, img_page(SVG, size), size, size, ICONS / f'icon-{size}.png', True)
        await shot(page, img_page(square_svg(MASKABLE_SCALE), 512), 512, 512, ICONS / 'icon-maskable-512.png', False)
        await shot(page, img_page(square_svg(1), 180), 180, 180, ICONS / 'apple-touch-icon.png', False)
        fav = favicon_svg()
        (ICONS / 'favicon.svg').write_text(fav + '\n', encoding='utf-8')
        print('wrote', (ICONS / 'favicon.svg').relative_to(ROOT))
        await shot(page, img_page(fav, 32), 32, 32, ICONS / 'favicon-32.png', True)
        await shot(page, social_html(), 1200, 630, ICONS / 'social.jpg', False)
        await browser.close()


if __name__ == '__main__':
    if len(sys.argv) > 1:
        sys.exit(__doc__)
    asyncio.run(main())
