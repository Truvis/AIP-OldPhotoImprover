#!/usr/bin/env python3
"""Synthetic film negatives with known positives, for the Film negative setting.

Usage: python3 tests/make_negatives.py [CORPUS_DIR]      (default: tests/corpus; run tests/make_corpus.py first)

Makes orange-masked colour negatives and black-and-white negatives from the corpus's clean pictures, as flat scans,
plus one phone photo of a colour negative on a light box (perspective, bright surround, clear film rebate round the
frame). Writes <id>.png, <id>_truth.png and negatives.json into CORPUS_DIR/negatives.

The film model: exposure E (linear light) gives density D = Dmin + gamma x (log10 E + 2.7) per channel. Colour film
has a higher Dmin in green and blue (the orange mask) and slightly different gammas per layer; a scan records the
transmission 10^-D relative to the clearest film. tests/e2e/negative.py loads these into the app.
"""
import json
import os
import sys

import cv2
import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
C = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, 'tests', 'corpus')
OUT = os.path.join(C, 'negatives')
os.makedirs(OUT, exist_ok=True)


def s2l(u8):
    """sRGB 8-bit -> linear light."""
    c = u8.astype(np.float64) / 255
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def l2s(x):
    """Linear light -> sRGB 8-bit."""
    x = np.clip(x, 0, 1)
    return np.clip(np.round(255 * np.where(x <= 0.0031308, 12.92 * x, 1.055 * x ** (1 / 2.4) - 0.055)), 0, 255).astype(np.uint8)


def colour_negative(rgb, dmin=(0.30, 0.65, 0.95), gamma=(0.58, 0.62, 0.66), seed=0):
    """Orange-masked colour negative of an sRGB picture, scanned, with a little scanner noise."""
    E = np.maximum(s2l(rgb), 0.002)
    logE = np.log10(E) + 2.7
    D = np.stack([dmin[c] + gamma[c] * logE[..., c] for c in range(3)], -1)
    T = 10 ** (-D)
    v = 0.92 * T / 10 ** (-dmin[0])
    r = np.random.default_rng(seed)
    out = l2s(v).astype(np.float32) + r.normal(0, 1.5, rgb.shape)
    return np.clip(out, 0, 255).astype(np.uint8)


def bw_negative(rgb, seed=0):
    """Black-and-white negative of the picture's luminance, scanned as grey in all three channels."""
    Y = np.maximum(s2l(rgb) @ np.array([0.2126, 0.7152, 0.0722]), 0.002)
    D = 0.15 + 0.62 * (np.log10(Y) + 2.7)
    T = 10 ** (-D)
    v = 0.92 * T / 10 ** (-0.15)
    g = l2s(v).astype(np.float32) + np.random.default_rng(seed).normal(0, 1.5, Y.shape)
    g = np.clip(g, 0, 255).astype(np.uint8)
    return np.stack([g, g, g], -1)


def on_lightbox(neg, W=2400, H=1800, seed=0):
    """Phone photo of a negative on a light box: bright surround, clear film rebate round the frame, perspective.
    Returns the photo, the film's corners and the picture's corners."""
    r = np.random.default_rng(seed)
    h, w = neg.shape[:2]
    pad = int(0.06 * w)
    film = np.zeros((h + 2 * pad, w + 2 * pad, 3), np.uint8)
    film[:] = neg[2:6, 2:6].reshape(-1, 3).max(0)    # rebate = clear film base, the brightest part of a negative
    film[pad:pad + h, pad:pad + w] = neg
    fh, fw = film.shape[:2]
    s = 0.62 * min(W / fw, H / fh)
    q = np.float32([[W / 2 - fw * s / 2 + 40, H / 2 - fh * s / 2 + 25], [W / 2 + fw * s / 2 - 10, H / 2 - fh * s / 2 - 30],
                    [W / 2 + fw * s / 2 + 30, H / 2 + fh * s / 2 + 10], [W / 2 - fw * s / 2 - 20, H / 2 + fh * s / 2 + 35]])
    M = cv2.getPerspectiveTransform(np.float32([[0, 0], [fw, 0], [fw, fh], [0, fh]]), q)
    box = np.full((H, W, 3), 246, np.uint8)
    warped = cv2.warpPerspective(film, M, (W, H))
    a = cv2.warpPerspective(np.full((fh, fw), 255, np.uint8), M, (W, H)).astype(np.float32)[..., None] / 255
    out = box * (1 - a) + warped * a + r.normal(0, 2.0, (H, W, 3))
    inner = cv2.perspectiveTransform(np.float32([[[pad, pad]], [[pad + w, pad]], [[pad + w, pad + h]], [[pad, pad + h]]]), M).reshape(-1, 2)
    return np.clip(out, 0, 255).astype(np.uint8), q.tolist(), inner.tolist()


def save(name, rgb):
    cv2.imwrite(os.path.join(OUT, name), cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR))


def load(path):
    if not os.path.exists(path):
        sys.exit(f'missing {path}: run tests/make_corpus.py first')
    return cv2.cvtColor(cv2.imread(path), cv2.COLOR_BGR2RGB)


cases = []
for cid, src, kind in [('NG01_cat_colourneg', 'FF05_cat_clean.png', 'color'),
                       ('NG02_coffee_colourneg', 'FF03_coffee_dust_truth.png', 'color'),
                       ('NG03_sunset_colourneg', 'FF04_sunset_clean.png', 'color'),
                       ('NG04_astro_bwneg', 'FF02_astro_value_fade_truth.png', 'bw'),
                       ('NG05_camera_bwneg', 'FF06_camera_clean.png', 'bw')]:
    pos = load(os.path.join(C, src))
    if kind == 'bw':   # the truth for a black-and-white negative is the grey positive
        g = l2s(s2l(pos) @ np.array([0.2126, 0.7152, 0.0722]))
        pos = np.stack([g, g, g], -1)
    neg = colour_negative(pos, seed=len(cases)) if kind == 'color' else bw_negative(pos, seed=len(cases))
    save(f'{cid}.png', neg)
    save(f'{cid}_truth.png', pos)
    cases.append(dict(id=cid, kind=kind, truth=f'{cid}_truth.png', capture='flat'))

pos = load(os.path.join(C, 'FF08_rocket_clean.png'))
shot, q, inner = on_lightbox(colour_negative(pos, seed=9), seed=9)
save('NG06_rocket_colourneg_lightbox.png', shot)
save('NG06_rocket_colourneg_lightbox_truth.png', pos)
cases.append(dict(id='NG06_rocket_colourneg_lightbox', kind='color', truth='NG06_rocket_colourneg_lightbox_truth.png',
                  capture='phone', quad=q, inner=inner))

with open(os.path.join(OUT, 'negatives.json'), 'w') as fh:
    json.dump(cases, fh, indent=1)
print(f'wrote {len(cases)} negatives to {OUT}')
