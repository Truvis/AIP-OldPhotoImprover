#!/usr/bin/env python3
"""Tile images into a labelled contact sheet, for looking over many results at once.

Usage: python3 tests/contact.py OUT.jpg TILE COLS image [image ...]
  TILE is the cell size in px, COLS the number of columns; each label is the file name without extension.
  e.g. python3 tests/contact.py sheet.jpg 320 6 tests/out/*_out0.png
"""
import os
import sys

import cv2
import numpy as np

if len(sys.argv) < 5:
    sys.exit(__doc__)
out, tile, cols = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
files = sys.argv[4:]
tiles = []
for f in files:
    im = cv2.imread(f, cv2.IMREAD_COLOR)
    c = np.full((tile + 22, tile, 3), 34, np.uint8)          # dark cell with a 22 px strip for the label
    if im is not None:
        h, w = im.shape[:2]
        s = min(tile / w, tile / h)
        t = cv2.resize(im, (max(1, int(w * s)), max(1, int(h * s))), interpolation=cv2.INTER_AREA)
        y0, x0 = (tile - t.shape[0]) // 2, (tile - t.shape[1]) // 2
        c[y0:y0 + t.shape[0], x0:x0 + t.shape[1]] = t
    label = os.path.splitext(os.path.basename(f))[0][:34]
    cv2.putText(c, label, (4, tile + 16), cv2.FONT_HERSHEY_SIMPLEX, 0.42, (80, 230, 255), 1, cv2.LINE_AA)
    tiles.append(c)
while len(tiles) % cols:                                     # pad the last row
    tiles.append(np.full((tile + 22, tile, 3), 34, np.uint8))
rows = [np.hstack(tiles[i:i + cols]) for i in range(0, len(tiles), cols)]
cv2.imwrite(out, np.vstack(rows), [cv2.IMWRITE_JPEG_QUALITY, 82])
print(out)
