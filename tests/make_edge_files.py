#!/usr/bin/env python3
"""Awkward files for the batch test (tests/e2e/batch.py): TIFF variants and files that must fail politely.

Usage: python3 tests/make_edge_files.py [CORPUS_DIR]     (default: tests/corpus; run tests/make_corpus.py first)

Writes CORPUS_DIR/edge/:
  tiff/scan_raw.tif, scan_lzw.tif, scan_deflate.tif, scan_packbits.tif, scan_jpeg.tif   8-bit RGB, each compression
  tiff/scan_gray_lzw.tif                                                               8-bit grey
  tiff/scan_16bit.tif                                                                  16 bits per channel
      all made from the corpus's three-print flatbed scan (FB01), so each should yield three prints
  bad/broken.jpg      text with a .jpg name             -> "could not be read as a picture"
  bad/phone.heic      an HEIC header and nothing else   -> "HEIC ... this browser cannot open" (outside Safari)
  bad/scan.pdf        a PDF header                      -> "PDF scans cannot be opened here"
  bad/truncated.jpg   the first 60 KB of a real JPEG    -> opens partly or fails, depending on the browser
"""
import os
import sys

import cv2
import numpy as np
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
C = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, 'tests', 'corpus')
SRC = os.path.join(C, 'FB01_three_prints.png')
if not os.path.exists(SRC):
    sys.exit(f'missing {SRC}: run tests/make_corpus.py first')
TIFF, BAD = os.path.join(C, 'edge', 'tiff'), os.path.join(C, 'edge', 'bad')
os.makedirs(TIFF, exist_ok=True)
os.makedirs(BAD, exist_ok=True)

rgb = Image.open(SRC).convert('RGB')
for name, comp in [('raw', 'raw'), ('lzw', 'tiff_lzw'), ('deflate', 'tiff_adobe_deflate'), ('packbits', 'packbits'), ('jpeg', 'jpeg')]:
    rgb.save(os.path.join(TIFF, f'scan_{name}.tif'), compression=comp)
rgb.convert('L').save(os.path.join(TIFF, 'scan_gray_lzw.tif'), compression='tiff_lzw')
# 16 bits per channel: Pillow cannot write 16-bit RGB, OpenCV can (BGR order, LZW by default)
bgr16 = cv2.imread(SRC, cv2.IMREAD_COLOR).astype(np.uint16) * 257
cv2.imwrite(os.path.join(TIFF, 'scan_16bit.tif'), bgr16)

# tiny samples of the packings the TIFF fuzz (tests/tiff.test.js) cannot make itself; it damages copies of these
FUZZ = os.path.join(C, 'edge', 'fuzz')
os.makedirs(FUZZ, exist_ok=True)
small = rgb.crop((100, 100, 292, 228))
for name, im, comp in [('plain', small, 'raw'), ('lzw', small, 'tiff_lzw'), ('jpeg', small, 'jpeg'), ('grey', small.convert('L'), 'tiff_lzw'), ('palette', small.convert('P'), 'tiff_lzw'),
                       ('fax4', small.convert('1'), 'group4'), ('fax3', small.convert('1'), 'group3')]:
    im.save(os.path.join(FUZZ, f'{name}.tif'), compression=comp)

with open(os.path.join(BAD, 'broken.jpg'), 'wb') as f:
    f.write(b'not a picture at all')
with open(os.path.join(BAD, 'phone.heic'), 'wb') as f:
    # an ISO-BMFF "ftyp" box naming the HEIC brand, padded with zeros: enough to be recognised, not decodable
    f.write((b'\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic').ljust(96, b'\x00'))
with open(os.path.join(BAD, 'scan.pdf'), 'wb') as f:
    f.write(b'%PDF-1.4\n%fake\n')
# a phone photo stored lying down, with the tag that says how to turn it upright (tests/browsers)
lying = Image.open(os.path.join(C, 'FF01_cat_70s_fade.png')).convert('RGB').resize((1000, 665)).rotate(90, expand=True)
turn = Image.Exif()
turn[0x0112] = 6
lying.save(os.path.join(C, 'edge', 'turned.jpg'), quality=90, exif=turn)

ok, jpg = cv2.imencode('.jpg', cv2.imread(SRC, cv2.IMREAD_COLOR), [cv2.IMWRITE_JPEG_QUALITY, 92])
with open(os.path.join(BAD, 'truncated.jpg'), 'wb') as f:
    f.write(jpg.tobytes()[:60000])
print(f'wrote {len(os.listdir(TIFF))} TIFF files to {TIFF}, {len(os.listdir(FUZZ))} to {FUZZ} and {len(os.listdir(BAD))} problem files to {BAD}')
