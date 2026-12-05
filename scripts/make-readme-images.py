#!/usr/bin/env python3
"""Figures for the README: how Fixer works, why each stage works, and before-and-after samples.

Usage (from the repository root, after npm install and with the Python packages from tests/requirements.txt plus
matplotlib):

    python tests/make_corpus.py            # synthetic test photos with known right answers
    python tests/make_negatives.py         # synthetic film negatives
    python scripts/make-readme-images.py   # writes assets/readme/

Every picture comes from the real pipeline (src/pipeline.js, run in Node by scripts/readme-renders.js) applied to
synthetic inputs made from public-domain images: the corpus from tests/make_corpus.py, the negatives from
tests/make_negatives.py, the app's own sample print (assets/demo.jpg) and one newspaper halftone made here from the
scikit-image "camera" image (CC0). No personal photos are used. Nothing is retouched: figures only crop, scale,
place and label the renders, and draw the outlines analyze() returned.

Intermediate files go to tests/out/readme/ (ignored by git). The app screenshots are made separately, by
scripts/make-readme-screens.py.
"""
import json
import os
import subprocess
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
WORK = ROOT / 'tests' / 'out' / 'readme'
CORPUS = ROOT / 'tests' / 'corpus'
OUT = ROOT / 'assets' / 'readme'

# the app's own palette (src/app.html :root) and fonts (node_modules, as the build uses them)
PAGE, RAISED, LINE = (38, 35, 32), (48, 44, 40), (75, 69, 62)
CREAM, DIM, CLOTH = (233, 224, 202), (166, 156, 135), (163, 58, 71)
OUTLINE = (94, 224, 160)          # detected outlines: bright enough on wood, cloth, dark and light tables
HANKEN = ROOT / 'node_modules' / '@fontsource-variable' / 'hanken-grotesk' / 'files' / 'hanken-grotesk-latin-wght-normal.woff2'
CAVEAT = ROOT / 'node_modules' / '@fontsource' / 'caveat' / 'files' / 'caveat-latin-500-normal.woff2'


def font(size, weight=400):
    f = ImageFont.truetype(str(HANKEN), size)
    f.set_variation_by_axes([weight])
    return f


def hand(size):
    return ImageFont.truetype(str(CAVEAT), size)


# ------------------------------------------------------------------ inputs prepared here
def make_halftone(path, period=6.0, angle=45.0, side=1500):
    """A newspaper-style halftone scan: the CC0 scikit-image "camera" picture as round black dots on a 45 degree
    screen of the given period (px), slightly blurred like ink spread and a scanner, on off-white newsprint."""
    import skimage.data as sd
    g = cv2.resize(sd.camera().astype(np.float32), (side, side), interpolation=cv2.INTER_CUBIC)
    g = np.clip(g, 0, 255) / 255.0
    yy, xx = np.mgrid[0:side, 0:side].astype(np.float32)
    t = np.deg2rad(angle)
    u = (xx * np.cos(t) + yy * np.sin(t)) * 2 * np.pi / period
    v = (-xx * np.sin(t) + yy * np.cos(t)) * 2 * np.pi / period
    screen = (np.cos(u) + np.cos(v)) / 4 + 0.5
    ink = cv2.GaussianBlur((g < screen).astype(np.float32), (0, 0), 0.9)
    paper, inkc = np.array([226, 220, 204], np.float32), np.array([38, 36, 40], np.float32)
    rgb = paper * (1 - ink[..., None]) + inkc * ink[..., None]
    rgb += np.random.default_rng(3).normal(0, 2.0, rgb.shape)
    cv2.imwrite(str(path), cv2.cvtColor(np.clip(rgb, 0, 255).astype(np.uint8), cv2.COLOR_RGB2BGR))


def prepare():
    for f, how in [(CORPUS / 'corpus.json', 'python tests/make_corpus.py'), (CORPUS / 'negatives' / 'negatives.json', 'python tests/make_negatives.py'),
                   (ROOT / 'node_modules' / '@techstark' / 'opencv-js', 'npm install')]:
        if not f.exists():
            sys.exit(f'missing {f.relative_to(ROOT)}: run {how} first')
    WORK.mkdir(parents=True, exist_ok=True)
    OUT.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(WORK / 'demo.png'), cv2.imread(str(ROOT / 'assets' / 'demo.jpg')))
    make_halftone(WORK / 'halftone.png')
    subprocess.run(['node', str(ROOT / 'scripts' / 'readme-renders.js'), str(WORK)], check=True)
    # corpus scores (the neutral settings npm test uses), for the chart and the detection captions
    if not (ROOT / 'tests' / 'out' / 'results.json').exists():
        subprocess.run(['node', str(ROOT / 'tests' / 'run_corpus.js'), '--neutral'], check=True)
    subprocess.run([sys.executable, str(ROOT / 'tests' / 'score.py'), '--json', str(WORK / 'scores.json')], check=True,
                   stdout=subprocess.DEVNULL)


# ------------------------------------------------------------------ drawing helpers
def load(p):
    return Image.open(p).convert('RGB')


def fit(im, w, h):
    """im scaled (down or up) to fit inside w x h; returns (scaled image, scale)."""
    s = min(w / im.width, h / im.height)
    return im.resize((max(1, round(im.width * s)), max(1, round(im.height * s))), Image.LANCZOS), s


def paste_center(canvas, im, x, y, w, h):
    canvas.paste(im, (x + (w - im.width) // 2, y + (h - im.height) // 2))
    return x + (w - im.width) // 2, y + (h - im.height) // 2


def draw_quads(im, quads, width=None):
    """Outlines (lists of 4 [x, y] corners) drawn on a copy of im: a dark halo under a bright line, corner dots."""
    im = im.copy()
    d = ImageDraw.Draw(im)
    lw = width or max(3, round(max(im.size) / 300))
    for q in quads:
        pts = [tuple(p) for p in q] + [tuple(q[0])]
        d.line(pts, fill=(20, 18, 16), width=lw * 3, joint='curve')
        d.line(pts, fill=OUTLINE, width=lw, joint='curve')
        for x, y in q:
            r = lw * 2.2
            d.ellipse([x - r, y - r, x + r, y + r], fill=OUTLINE, outline=(20, 18, 16), width=max(1, lw // 2))
    return im


def text(d, xy, s, f, fill=CREAM, anchor='la'):
    d.text(xy, s, font=f, fill=fill, anchor=anchor)


def badge(d, x, y, n, size=30):
    d.ellipse([x, y, x + size, y + size], fill=CLOTH)
    text(d, (x + size / 2, y + size / 2 + 1), str(n), font(int(size * 0.55), 700), fill=CREAM, anchor='mm')


def grid(cells, cols, cw, ch, title=None, pad=22, gap=18, cap_h=64, numbered=False):
    """cells: list of (image or None, caption, sub-caption). Each image is fitted into cw x ch on a raised panel,
    captions below. Returns the composed image."""
    rows = (len(cells) + cols - 1) // cols
    top = 64 if title else pad
    W = pad * 2 + cols * cw + (cols - 1) * gap
    H = top + rows * (ch + cap_h) + (rows - 1) * gap + pad
    canvas = Image.new('RGB', (W, H), PAGE)
    d = ImageDraw.Draw(canvas)
    if title:
        text(d, (pad, 20), title, font(26, 650))
    for i, (im, cap, sub) in enumerate(cells):
        r, c = divmod(i, cols)
        x, y = pad + c * (cw + gap), top + r * (ch + cap_h + gap)
        d.rounded_rectangle([x, y, x + cw - 1, y + ch - 1], radius=6, fill=RAISED)
        if im is not None:
            f, _ = fit(im, cw - 12, ch - 12)
            paste_center(canvas, f, x, y, cw, ch)
        tx = x
        if numbered:
            badge(d, x, y + ch + 12, i + 1, 26)
            tx = x + 36
        text(d, (tx, y + ch + 12), cap, font(19, 650))
        if sub:
            text(d, (tx, y + ch + 38), sub, font(15), fill=DIM)
    return canvas


def arrow(d, x0, y, x1, color=DIM, w=4):
    d.line([(x0, y), (x1 - 10, y)], fill=color, width=w)
    d.polygon([(x1, y), (x1 - 16, y - 10), (x1 - 16, y + 10)], fill=color)


def pair(before, after, label_b='Before', label_a='After', h=520, gap=70, pad=22, note=None):
    """Before and after side by side at the same height, with an arrow between and handwritten labels."""
    b, _ = fit(before, 10 ** 6, h)
    a, _ = fit(after, 10 ** 6, h)
    W = pad * 2 + b.width + gap + a.width
    H = pad + h + 54 + (30 if note else 0) + pad - 8
    canvas = Image.new('RGB', (W, H), PAGE)
    d = ImageDraw.Draw(canvas)
    canvas.paste(b, (pad, pad))
    canvas.paste(a, (pad + b.width + gap, pad))
    arrow(d, pad + b.width + 16, pad + h // 2, pad + b.width + gap - 14, color=CREAM)
    text(d, (pad + b.width / 2, pad + h + 10), label_b, hand(34), anchor='ma')
    text(d, (pad + b.width + gap + a.width / 2, pad + h + 10), label_a, hand(34), anchor='ma')
    if note:
        text(d, (W / 2, pad + h + 52), note, font(15), fill=DIM, anchor='ma')
    return canvas


def save(im, name, max_w=1600, q=84):
    if im.width > max_w:
        im = im.resize((max_w, round(im.height * max_w / im.width)), Image.LANCZOS)
    p = OUT / name
    im.save(p, quality=q, optimize=True, progressive=True)
    print(f'  {p.relative_to(ROOT)}  {im.width}x{im.height}  {p.stat().st_size / 1024:.0f} KiB')


def densest_window(mask, size):
    """Top-left corner of the size x size window holding the most mask pixels."""
    m = (mask > 0).astype(np.float32)
    box = cv2.boxFilter(m, -1, (size, size), normalize=False, anchor=(0, 0), borderType=cv2.BORDER_CONSTANT)
    box = box[:m.shape[0] - size + 1, :m.shape[1] - size + 1]
    y, x = np.unravel_index(np.argmax(box), box.shape)
    return int(x), int(y)


# ------------------------------------------------------------------ figures
def fig_hero(meta):
    s = meta['samples']['demo']
    inp = draw_quads(load(WORK / 'demo.png'), [r['quad'] for r in s['regions']])
    save(pair(inp, load(WORK / 'demo_out0.png'), 'Phone photo of an old print', 'Fixer, automatic', h=560,
              note='The sample print built into the app. Default settings, no manual steps; the green outline is the print Fixer found.'),
         'hero-before-after.jpg')


def fig_pipeline(meta):
    st = meta['stages']
    name = st['name']
    inp = draw_quads(load(CORPUS / f'{name}.png'), [st['quad']])
    s = [load(WORK / f"stage_{k['stage']}.png") for k in st['stages']]
    # detail: the same crop before and after the dust step (stages 4 and 5 in the figure), where most dust was found
    mask = cv2.imread(str(WORK / f'{name}_dust0.png'), cv2.IMREAD_GRAYSCALE)
    cs = 230
    detail = None
    if mask is not None and mask.shape[::-1] == s[2].size:
        x, y = densest_window(mask, cs)
        a, b = s[2].crop((x, y, x + cs, y + cs)), s[3].crop((x, y, x + cs, y + cs))
        detail = Image.new('RGB', (cs * 2 + 8, cs), RAISED)
        detail.paste(a, (0, 0))
        detail.paste(b, (cs + 8, 0))
    cells = [
        (inp, 'Find the print', 'outline scored on edges and table'),
        (s[0], 'Square it up', 'true shape (Zhang and He)'),
        (s[1], 'Even the lighting', 'light field from the white border'),
        (s[2], 'Crop to the picture', 'paper border cut off'),
        (s[3], 'Dust and scratches', 'specks gone; the wide scratch stays'),
        (s[4], 'Colour and tone', 'each dye re-stretched in density'),
        (s[5], 'Finish', 'local contrast, vibrance, sharpening'),
        (detail, 'Detail: step 4 and step 5', 'same crop, before and after the dust step'),
    ]
    g = grid(cells, 4, 380, 290, numbered=True)
    save(g, 'how-it-works.jpg')


DETECTORS = {'segment': 'background segmentation', 'grabcut': 'GrabCut', 'canny20': 'edge detector',
             'flatbed': 'scanner background', 'canny20+outer': 'edge detector'}


def detector_name(tag):
    return DETECTORS.get(tag, 'table colour model' if tag.startswith('table') else tag)


def fig_detect(meta, scores):
    by_id = {}
    for r in scores:
        by_id.setdefault(r['id'].split('#')[0], []).append(r)
    picks = [('PH02_astro_dark_steepyaw', 'Dark table, steep angle'), ('PH03_coffee_cloth', 'Busy checked cloth'),
             ('PH04_camera_border_lighttable', 'Light table, white border'), ('PH05_rocket_steep', 'Dark print, steep angle'),
             ('PH06_astro_shadow', 'Hand shadow across the print'), ('FB01_three_prints', 'Flatbed: three prints at once')]
    cells = []
    for pid, cap in picks:
        smp = meta['samples'][pid]
        im = draw_quads(load(ROOT / smp['input']), [r['quad'] for r in smp['regions']])
        errs = [r.get('corner_err_px') for r in by_id.get(pid, []) if r.get('corner_err_px') not in (None, '')]
        srcs = sorted({detector_name(r['source']) for r in smp['regions']})
        sub = f"found by {', '.join(srcs)}; corners within {max(errs):.1f} px" if errs else f"found by {', '.join(srcs)}"
        cells.append((im, cap, sub))
    save(grid(cells, 3, 470, 340), 'find-the-print.jpg')


def srgb_to_lin(u8):
    x = np.asarray(u8, np.float32) / 255.0
    return np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4)


def gain_field(off, on, block=24):
    """The light field applyGain() multiplied in, recovered from renders without and with it. The gain is applied
    in linear light, so on = off x k there; k is read from unclipped, well-exposed pixels, as block medians (which
    ignore rounding noise). Blocks with too few such pixels (black or blown-out areas) are filled from a smooth
    degree-4 polynomial fitted to the measured blocks; the field is a Coons patch on a 48-column grid, so it is smooth."""
    a, b = srgb_to_lin(off).sum(axis=2), srgb_to_lin(on).sum(axis=2)
    o8, n8 = np.asarray(off), np.asarray(on)
    ok = (o8.min(axis=2) >= 40) & (n8.max(axis=2) <= 245)
    k = b / np.maximum(a, 1e-6)
    gh, gw = k.shape[0] // block, k.shape[1] // block
    grid = np.full((gh, gw), np.nan, np.float32)
    for j in range(gh):
        for i in range(gw):
            sl = (slice(j * block, (j + 1) * block), slice(i * block, (i + 1) * block))
            v = k[sl][ok[sl]]
            if v.size >= block * block // 5:
                grid[j, i] = np.median(v)
    jj, ii = np.nonzero(np.isfinite(grid))
    terms = lambda x, y: np.stack([x ** p * y ** q for p in range(5) for q in range(5 - p)], 1)
    coef, *_ = np.linalg.lstsq(terms((ii + .5) / gw, (jj + .5) / gh), grid[jj, ii], rcond=None)
    mj, mi = np.nonzero(np.isnan(grid))
    grid[mj, mi] = terms((mi + .5) / gw, (mj + .5) / gh) @ coef
    grid = cv2.GaussianBlur(grid, (0, 0), 1.2)
    return cv2.resize(grid, (k.shape[1], k.shape[0]), interpolation=cv2.INTER_CUBIC)


def fig_lighting(meta):
    f = meta['flatten']
    name = f['name']
    smp = meta['samples'][name]
    inp = draw_quads(load(CORPUS / f'{name}.png'), [r['quad'] for r in smp['regions']])
    off, on = load(WORK / 'flatten_off.png'), load(WORK / 'flatten_on.png')
    gain = gain_field(off, on)
    g0, g1 = float(gain.min()), float(gain.max())
    print(f'    lighting: gain {g0:.2f} to {g1:.2f}')
    vis = np.clip((gain - g0) / max(1e-6, g1 - g0), 0, 1)
    # one-hue sequential ramp from the page colour to cream: brighter = more light added
    ramp = np.array(PAGE, np.float32) + vis[..., None] * (np.array(CREAM, np.float32) - np.array(PAGE, np.float32))
    gim = Image.fromarray(ramp.astype(np.uint8))
    cells = [(inp, 'Phone photo', 'a shadow falls across the print'),
             (off, 'Squared up, lighting as shot', 'shadowed part darker than the rest'),
             (gim, 'The correction, as a map', f'light multiplied by {g0:.2f} (dark) to {g1:.2f} (bright)'),
             (on, 'Lighting evened', 'measured on the table round the print')]
    save(grid(cells, 4, 360, 300), 'lighting.jpg')


def fig_dust(meta):
    name = 'FF07_camera_yellowed_dust'
    inp, out = load(CORPUS / f'{name}.png'), load(WORK / f'{name}_out0.png')
    mask = cv2.imread(str(WORK / f'{name}_dust0.png'), cv2.IMREAD_GRAYSCALE)
    cs = 360
    x, y = densest_window(mask, cs)
    box = (x, y, x + cs, y + cs)
    a = inp.crop(box)
    m = mask[y:y + cs, x:x + cs] > 0
    ov = np.asarray(a, np.float32) * 0.45
    ov[m] = np.array([235, 90, 104], np.float32)      # detected pixels, over the dimmed scan
    cells = [(a, 'Close-up of the scan', 'dust, specks and a long scratch'),
             (Image.fromarray(ov.astype(np.uint8)), 'What was detected', 'outliers from a small and a large median'),
             (out.crop(box), 'Finished', 'filled by Telea inpainting, then toned')]
    d = meta['samples'][name]['regions'][0]['info'].get('dust', {})
    g = grid(cells, 3, 420, 420, title=None)
    save(g, 'dust.jpg')
    return d


def spectrum(gray, T=256):
    """Log magnitude spectrum of the central T x T tile, windowed (as detectHalftone() looks at its tiles)."""
    h, w = gray.shape
    y0, x0 = (h - T) // 2, (w - T) // 2
    t = gray[y0:y0 + T, x0:x0 + T].astype(np.float32)
    win = np.outer(np.hanning(T), np.hanning(T)).astype(np.float32)
    f = np.fft.fftshift(np.abs(np.fft.fft2((t - t.mean()) * win)))
    lg = np.log1p(f)
    lo, hi = np.percentile(lg, [50, 99.97])
    return np.clip((lg - lo) / (hi - lo), 0, 1)


def peak_drop(a, b, ht, T=256):
    """How many times weaker the four fundamental screen peaks are after descreening: the mean, over the peaks, of
    the peak magnitude (largest in a 5x5 neighbourhood) of the central tile's spectrum before, divided by after."""
    def mag(g):
        h, w = g.shape
        t = g[(h - T) // 2:(h - T) // 2 + T, (w - T) // 2:(w - T) // 2 + T].astype(np.float32)
        win = np.outer(np.hanning(T), np.hanning(T)).astype(np.float32)
        return np.fft.fftshift(np.abs(np.fft.fft2((t - t.mean()) * win)))
    ma, mb, r, ratios = mag(a), mag(b), T / ht['period'], []
    for k in range(4):
        ang = np.deg2rad(ht['angle'] + 90 * k)
        x, y = int(round(T / 2 + r * np.cos(ang))), int(round(T / 2 - r * np.sin(ang)))
        ratios.append(ma[y - 2:y + 3, x - 2:x + 3].max() / max(1e-6, mb[y - 2:y + 3, x - 2:x + 3].max()))
    return float(np.mean(ratios))


def fig_halftone(meta):
    smp = meta['samples']['halftone']
    ht = smp['regions'][0]['info'].get('halftone') or {}
    inp, out = load(WORK / 'halftone.png'), load(WORK / 'halftone_out0.png')
    x, y, c = 560, 380, 300
    za = inp.crop((x, y, x + c, y + c)).resize((c * 2, c * 2), Image.NEAREST)
    zb = out.crop((x, y, x + c, y + c)).resize((c * 2, c * 2), Image.NEAREST)
    T = 256
    sa = spectrum(np.asarray(inp.convert('L')), T)
    sb = spectrum(np.asarray(out.convert('L')), T)
    weaker = peak_drop(np.asarray(inp.convert('L')), np.asarray(out.convert('L')), ht, T) if ht else None

    R = int(0.3 * T)              # show frequencies up to 0.3 cycles per pixel, where the screen and picture detail are
    Z = 3                         # enlargement

    def spec_img(s):
        c = s[T // 2 - R:T // 2 + R, T // 2 - R:T // 2 + R]
        v = (np.array(PAGE, np.float32) + c[..., None] * (np.array(CREAM, np.float32) - np.array(PAGE, np.float32))).astype(np.uint8)
        im = Image.fromarray(v).resize((2 * R * Z, 2 * R * Z), Image.NEAREST)
        if ht.get('period'):
            # the four fundamental peaks of the screen the pipeline found: frequency 1/period at its angle (and +90)
            d, r = ImageDraw.Draw(im), T / ht['period']
            for k in range(4):
                a = np.deg2rad(ht['angle'] + 90 * k)
                px, py = R * Z + Z * r * np.cos(a), R * Z - Z * r * np.sin(a)
                d.ellipse([px - 16, py - 16, px + 16, py + 16], outline=CLOTH, width=4)
        return im
    per = f"period {ht['period']:.1f} px at {ht['angle']:.0f}\u00b0" if ht else 'no screen found'
    cells = [(za, 'Newspaper print, 200%', 'synthetic: round dots, 45\u00b0 screen'),
             (spec_img(sa), 'Its spectrum', f'circled: the screen, {per}'),
             (spec_img(sb), 'After the low-pass', f'screen peaks {weaker:.0f}x weaker' if weaker else 'screen peaks removed'),
             (zb, 'Dots removed, 200%', 'a faint trace stays in flat light areas')]
    save(grid(cells, 4, 360, 360), 'halftone.jpg')
    print(f'    halftone: screen peaks {weaker:.1f}x weaker')
    return ht


def density_ranges(rgb):
    """0.5th and 99.5th percentile optical density per channel (as restoreColor() measures them)."""
    x = rgb.astype(np.float32) / 255.0
    lin = np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4)
    dens = -np.log10(np.maximum(lin, 6.3e-4))
    return [np.percentile(dens[..., c], [0.5, 99.5]) for c in range(3)]


def fig_colour(meta):
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    name = 'FF09_astro_green_fade'
    inp, out, tru = load(CORPUS / f'{name}.png'), load(WORK / f'{name}_out0.png'), load(CORPUS / f'{name}_truth.png')
    ri, ro, rt = (density_ranges(np.asarray(i)) for i in (inp, out, tru))
    # chart on the figure's own surface; one hue in two validated steps plus a neutral dashed outline
    BEFORE, AFTER = '#2370cd', '#9dc8f7'
    hx = lambda c: '#%02x%02x%02x' % c
    plt.rcParams.update({'font.family': 'DejaVu Sans', 'font.size': 11})
    fig, ax = plt.subplots(figsize=(11.4, 3.3), dpi=140)
    fig.patch.set_facecolor(hx(PAGE))
    ax.set_facecolor(hx(PAGE))
    rows = ['Red channel\n(cyan dye)', 'Green channel\n(magenta dye)', 'Blue channel\n(yellow dye)']
    for i, lab in enumerate(rows):
        yb = 2 - i
        for off, rng, col, txt in [(0.22, ri[i], BEFORE, 'faded'), (0.0, ro[i], AFTER, 'restored')]:
            ax.barh(yb + off, rng[1] - rng[0], left=rng[0], height=0.18, color=col, edgecolor=hx(PAGE), linewidth=2)
        ax.plot([rt[i][0], rt[i][1]], [yb - 0.22, yb - 0.22], color=hx(DIM), linewidth=1.6, linestyle=(0, (3, 2)))
        ax.plot([rt[i][0], rt[i][1]], [yb - 0.22, yb - 0.22], linestyle='', marker='|', markersize=11, markeredgewidth=1.6, color=hx(DIM))
    ax.set_yticks([2, 1, 0], rows, color=hx(CREAM))
    ax.set_xlim(0, 3.3)
    ax.set_xlabel('Optical density (0 = paper white, higher = more dye; past about 2.1 the pipeline treats it as black)', color=hx(DIM))
    ax.tick_params(colors=hx(DIM), length=0)
    ax.grid(axis='x', color=hx(LINE), linewidth=0.6)
    ax.set_axisbelow(True)
    for sp in ax.spines.values():
        sp.set_visible(False)
    # legend (also the direct labels' key): the three ranges per channel, top to bottom
    from matplotlib.patches import Patch
    from matplotlib.lines import Line2D
    ax.legend(handles=[Patch(color=BEFORE, label='Faded scan'), Patch(color=AFTER, label='Fixer'),
                       Line2D([], [], color=hx(DIM), linewidth=1.6, linestyle=(0, (3, 2)), marker='|', markersize=11, label='Clean original')],
              loc='lower right', frameon=False, labelcolor=hx(CREAM), ncol=3, bbox_to_anchor=(1, 1.0))
    ax.set_title('Range of each dye layer, 0.5th to 99.5th percentile', color=hx(CREAM), loc='left', fontsize=12, pad=10)
    fig.tight_layout()
    chart_p = WORK / 'colour_chart.png'
    fig.savefig(chart_p, facecolor=fig.get_facecolor())
    plt.close(fig)
    chart = load(chart_p)
    top = grid([(inp, 'Faded colour print', 'magenta dye faded: green cast, weak shadows'),
                (out, 'Fixer', 'each dye stretched back to a common range'),
                (tru, 'Clean original', 'for reference, not seen by the app')], 3, 420, 420)
    W = max(top.width, chart.width)
    canvas = Image.new('RGB', (W, top.height + chart.height + 10), PAGE)
    canvas.paste(top, ((W - top.width) // 2, 0))
    canvas.paste(chart, ((W - chart.width) // 2, top.height))
    save(canvas, 'colour.jpg')
    return ri, ro, rt


def fig_glare(meta):
    g = meta['glare']
    shots = [load(CORPUS / f'{s}.png') for s in g['shots']]
    single = load(WORK / 'GL01_astro_glare_out0.png')
    merged = load(WORK / 'glare_merged_out0.png')
    cells = [(s, f'Shot {i + 1}', 'glare in a different place') for i, s in enumerate(shots)]
    cells += [(single, 'Shot 1 cleaned alone', 'glare stays: it hides the picture'),
              (merged, f'{g["used"]} shots combined, then cleaned', 'aligned; mostly the darkest pixel kept')]
    save(grid(cells, 3, 400, 300), 'glare.jpg')


def fig_negatives(meta):
    a = pair(load(CORPUS / 'negatives' / 'NG01_cat_colourneg.png'), load(WORK / 'NG01_cat_colourneg_out0.png'),
             'Colour negative', 'Positive', h=380)
    b = pair(load(CORPUS / 'negatives' / 'NG05_camera_bwneg.png'), load(WORK / 'NG05_camera_bwneg_out0.png'),
             'B&W negative', 'Positive', h=380)
    W = a.width + b.width
    c = Image.new('RGB', (W, max(a.height, b.height)), PAGE)
    c.paste(a, (0, 0))
    c.paste(b, (a.width, 0))
    save(c, 'negatives.jpg')


SAMPLES = [
    ('FF01_cat_70s_fade', 'sample-faded-colour.jpg', 'Faded colour scan', 'Fixer'),
    ('FF07_camera_yellowed_dust', 'sample-yellowed-bw.jpg', 'Yellowed, dusty B&W', 'Fixer'),
    ('PH02_astro_dark_steepyaw', 'sample-phone-steep.jpg', 'Phone photo, steep angle', 'Fixer'),
    ('PH10_coffee_12mp', 'sample-phone-12mp.jpg', '12 MP phone photo', 'Fixer'),
    ('PH04_camera_border_lighttable', 'sample-bw-border.jpg', 'B&W print, white border', 'Fixer'),
    ('halftone', 'sample-halftone.jpg', 'Newspaper halftone', 'Fixer'),
]


def fig_samples(meta):
    for sid, fname, lb, la in SAMPLES:
        smp = meta['samples'][sid]
        inp = load(ROOT / smp['input'])
        if smp['scene'] != 'full':
            inp = draw_quads(inp, [r['quad'] for r in smp['regions']])
        save(pair(inp, load(WORK / f'{sid}_out0.png'), lb, la, h=420), fname, max_w=1200)
    # flatbed: one scan in, one picture per print out
    smp = meta['samples']['FB01_three_prints']
    inp = draw_quads(load(ROOT / smp['input']), [r['quad'] for r in smp['regions']])
    outs = [load(WORK / f'FB01_three_prints_out{k}.png') for k in range(len(smp['regions']))]
    h = 420
    left, _ = fit(inp, 10 ** 6, h)
    thumbs = [fit(o, 300, (h - 2 * 14) // 3)[0] for o in outs]
    W = 22 * 2 + left.width + 70 + max(t.width for t in thumbs)
    canvas = Image.new('RGB', (W, 22 + h + 54), PAGE)
    d = ImageDraw.Draw(canvas)
    canvas.paste(left, (22, 22))
    yy = 22
    for t in thumbs:
        canvas.paste(t, (22 + left.width + 70, yy))
        yy += t.height + 14
    arrow(d, 22 + left.width + 16, 22 + h // 2, 22 + left.width + 56, color=CREAM)
    text(d, (22 + left.width / 2, 22 + h + 10), 'Flatbed scan, 3 prints', hand(34), anchor='ma')
    text(d, (22 + left.width + 70 + max(t.width for t in thumbs) / 2, 22 + h + 10), '3 photos', hand(34), anchor='ma')
    save(canvas, 'sample-flatbed.jpg', max_w=1200)


LABELS = {
    'FF01_cat_70s_fade': 'Scan: 1970s colour fade', 'FF02_astro_value_fade': 'Scan: faded tones and colour',
    'FF03_coffee_dust': 'Scan: dust and scratches', 'FF07_camera_yellowed_dust': 'Scan: yellowed B&W with dust',
    'FF09_astro_green_fade': 'Scan: magenta dye faded', 'PH01_cat_border_wood': 'Phone: bordered print on wood',
    'PH02_astro_dark_steepyaw': 'Phone: dark table, steep angle', 'PH03_coffee_cloth': 'Phone: print on checked cloth',
    'PH04_camera_border_lighttable': 'Phone: B&W on light table', 'PH05_rocket_steep': 'Phone: dark print, steep angle',
    'PH06_astro_shadow': 'Phone: shadow across print', 'PH07_cat_curl_glare': 'Phone: curled print, glare',
    'PH09_astro_innerline': 'Phone: print with inner frame line', 'PH10_coffee_12mp': 'Phone: 12 MP photo',
    'GL01_astro_glare': 'Phone: glossy print, glare 1', 'GL02_astro_glare': 'Phone: glossy print, glare 2',
    'GL03_astro_glare': 'Phone: glossy print, glare 3', 'GL04_astro_glare': 'Phone: glossy print, glare 4',
    'FB01_three_prints': 'Flatbed: three prints', 'FB02_border_lowcontrast': 'Flatbed: low-contrast edges',
    'FB03_black_lid': 'Flatbed: black lid',
}


def fig_scores(scores):
    """Dumbbell chart, ΔE2000 to the clean original before and after, one row per faded or damaged case.
    Two variants, for GitHub's light and dark themes; each palette validated against its own surface."""
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    from matplotlib.lines import Line2D
    rows = [r for r in scores if r.get('role') == 'positive' and r.get('dE_before') not in (None, '')]
    rows.sort(key=lambda r: r['dE_before'])

    def label(rid):
        base, _, k = rid.partition('#')
        return LABELS.get(base, base) + (f', print {k}' if k else '')
    themes = {
        'light': dict(surface='#ffffff', text='#191919', dim='#666666', grid='#e6e6e6', before='#84b9f3', after='#1757ac', link='#b3b3b3'),
        'dark': dict(surface='#0d1117', text='#efefef', dim='#9c9c9c', grid='#30363d', before='#2370cd', after='#9dc8f7', link='#4b4f55'),
    }
    for mode, t in themes.items():
        plt.rcParams.update({'font.family': 'DejaVu Sans', 'font.size': 10})
        fig, ax = plt.subplots(figsize=(9.6, 0.27 * len(rows) + 1.6), dpi=160)
        fig.patch.set_facecolor(t['surface'])
        ax.set_facecolor(t['surface'])
        for i, r in enumerate(rows):
            b, a = r['dE_before'], r['dE_after']
            ax.plot([b, a], [i, i], color=t['link'], linewidth=2, zorder=1, solid_capstyle='round')
            ax.scatter([b], [i], s=58, facecolors=t['surface'], edgecolors=t['before'], linewidths=2.2, zorder=2)
            ax.scatter([a], [i], s=58, color=t['after'], edgecolors=t['surface'], linewidths=1.5, zorder=3)
            if r.get('fail'):
                ax.text(max(a, b) + 0.5, i, 'slightly worse', va='center', fontsize=8.5, color=t['dim'])
        ax.set_yticks(range(len(rows)), [label(r['id']) for r in rows], color=t['text'], fontsize=9)
        ax.set_xlim(0, max(r['dE_before'] for r in rows) + 3)
        ax.set_ylim(-0.7, len(rows) - 0.3)
        ax.set_xlabel('Colour difference from the clean original, CIEDE2000 (lower is closer)', color=t['dim'])
        ax.tick_params(colors=t['dim'], length=0)
        ax.grid(axis='x', color=t['grid'], linewidth=0.8)
        ax.set_axisbelow(True)
        for sp in ax.spines.values():
            sp.set_visible(False)
        mb, ma = np.mean([r['dE_before'] for r in rows]), np.mean([r['dE_after'] for r in rows])
        fig.text(0.012, 0.985, f'{len(rows)} faded or damaged test prints: mean {mb:.2f} before, {ma:.2f} after', ha='left', va='top', color=t['text'], fontsize=11.5)
        ax.legend(handles=[Line2D([], [], marker='o', linestyle='', markersize=8, markerfacecolor=t['surface'], markeredgecolor=t['before'], markeredgewidth=2.2, label='Input'),
                           Line2D([], [], marker='o', linestyle='', markersize=8, color=t['after'], label='After Fixer')],
                  loc='lower right', bbox_to_anchor=(1.0, 1.0), ncol=2, frameon=False, labelcolor=t['text'], handletextpad=0.3, borderaxespad=0.2)
        fig.tight_layout(rect=(0, 0, 1, 0.965))
        p = OUT / f'scores-{mode}.png'
        fig.savefig(p, facecolor=t['surface'])
        plt.close(fig)
        print(f'  {p.relative_to(ROOT)}  {p.stat().st_size / 1024:.0f} KiB')


def main():
    prepare()
    meta = json.loads((WORK / 'meta.json').read_text())
    scores = json.loads((WORK / 'scores.json').read_text())
    print('writing assets/readme/')
    fig_hero(meta)
    fig_pipeline(meta)
    fig_detect(meta, scores)
    fig_lighting(meta)
    fig_dust(meta)
    fig_halftone(meta)
    fig_colour(meta)
    fig_glare(meta)
    fig_negatives(meta)
    fig_samples(meta)
    fig_scores(scores)


if __name__ == '__main__':
    main()
