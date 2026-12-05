#!/usr/bin/env python3
"""Before-and-after sheet: each input beside the pipeline's result for it.

Usage: python3 tests/pairs.py OUT.jpg TILE COLS INPUT_DIR RESULT_DIR PREFIX name [name ...]
  Looks for INPUT_DIR/<name>.png and RESULT_DIR/<PREFIX><name>_out0.png (the naming of tests/run_corpus.js).
  e.g. python3 tests/pairs.py pairs.jpg 300 3 tests/corpus tests/out "" PH01_cat_border_wood PH03_coffee_cloth
"""
import sys

import cv2
import numpy as np

if len(sys.argv) < 8:
    sys.exit(__doc__)
out, tile, cols, src, outdir, prefix = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4], sys.argv[5], sys.argv[6]
names = sys.argv[7:]


def fit(im, t):
    """The image letterboxed into a t x t dark square (an empty square when missing)."""
    c = np.full((t, t, 3), 40, np.uint8)
    if im is None:
        return c
    h, w = im.shape[:2]
    s = min(t / w, t / h)
    r = cv2.resize(im, (max(1, int(w * s)), max(1, int(h * s))), interpolation=cv2.INTER_AREA)
    y0, x0 = (t - r.shape[0]) // 2, (t - r.shape[1]) // 2
    c[y0:y0 + r.shape[0], x0:x0 + r.shape[1]] = r
    return c


cells = []
for i, n in enumerate(names):
    a = cv2.imread(f'{src}/{n}.png')
    b = cv2.imread(f'{outdir}/{prefix}{n}_out0.png')
    pair = np.hstack([fit(a, tile), np.full((tile, 4, 3), 90, np.uint8), fit(b, tile)])
    lab = np.full((20, pair.shape[1], 3), 28, np.uint8)
    size = '' if b is None else f'{b.shape[1]}x{b.shape[0]}'
    cv2.putText(lab, f'{i + 1}. {n[-14:]}  {size}', (4, 15), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (90, 230, 255), 1, cv2.LINE_AA)
    cells.append(np.vstack([pair, lab]))
blank = np.full_like(cells[0], 28)
while len(cells) % cols:
    cells.append(blank)
rows = [np.hstack([np.hstack([c, np.full((c.shape[0], 10, 3), 28, np.uint8)]) for c in cells[i:i + cols]])
        for i in range(0, len(cells), cols)]
cv2.imwrite(out, np.vstack(rows), [cv2.IMWRITE_JPEG_QUALITY, 85])
print(out, np.vstack(rows).shape)
