#!/usr/bin/env python3
"""Score pipeline outputs against the corpus ground truth.

Usage: python3 tests/score.py [CORPUS_DIR] [OUT_DIR] [--json SCORES.json] [--check]
       (defaults: tests/corpus and tests/out; run tests/run_corpus.js first)
       --check exits with an error when a case fails that is not in KNOWN below, or the mean gets clearly worse

For every print in the corpus it reports:
  geometry   IoU of the found outline with the true one, worst corner error, aspect-ratio error
  quality    mean and 95th-percentile CIEDE2000 colour difference and SSIM against the truth, before and after
             (before = the input simply cropped to the true corners)
  dust       recall and precision of the dust mask against the true defect mask
  fail       which of the case's expectations failed (see `expect` in make_corpus.py), plus two general rules:
             outlines need IoU >= 0.95, and a positive case must not get worse in colour
The summary line gives the mean colour difference before and after over the positive cases.
"""
import sys, os, json, math
import numpy as np
import cv2
from skimage.color import rgb2lab, deltaE_ciede2000
from skimage.metrics import structural_similarity as ssim

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ARGS = [a for i, a in enumerate(sys.argv[1:], 1) if not a.startswith('--') and sys.argv[i - 1] != '--json']
CD = ARGS[0] if len(ARGS) > 0 else os.path.join(ROOT, 'tests', 'corpus')
OD = ARGS[1] if len(ARGS) > 1 else os.path.join(ROOT, 'tests', 'out')
corpus = {c['id']: c for c in json.load(open(os.path.join(CD, 'corpus.json')))}
results = {r['id']: r for r in json.load(open(os.path.join(OD, 'results.json')))}


def rd(p):
    """Read an image as RGB (None if missing)."""
    im = cv2.imread(p, cv2.IMREAD_COLOR)
    return None if im is None else cv2.cvtColor(im, cv2.COLOR_BGR2RGB)


def quad_iou(a, b, W, H):
    """Intersection over union of two quadrilaterals, rasterised at 1000 px."""
    s = 1000.0 / max(W, H)
    w, h = int(W * s) + 2, int(H * s) + 2
    ma = np.zeros((h, w), np.uint8); mb = np.zeros((h, w), np.uint8)
    cv2.fillPoly(ma, [np.round(np.array(a) * s).astype(np.int32)], 1)
    cv2.fillPoly(mb, [np.round(np.array(b) * s).astype(np.int32)], 1)
    inter = np.logical_and(ma, mb).sum(); uni = np.logical_or(ma, mb).sum()
    return inter / max(uni, 1)


def corner_err(a, b):
    """Largest distance between corresponding corners, in px."""
    a, b = np.array(a, float), np.array(b, float)
    return float(np.max(np.linalg.norm(a - b, axis=1)))


def quality(out, truth):
    """dE2000 mean and SSIM after matching sizes; mild blur to tolerate sub-pixel misalignment."""
    th, tw = truth.shape[:2]
    o = cv2.resize(out, (tw, th), interpolation=cv2.INTER_AREA)
    ob = cv2.GaussianBlur(o, (0, 0), 1.0); tb = cv2.GaussianBlur(truth, (0, 0), 1.0)
    # crop 2% margin (warp edges)
    m = int(0.02 * min(th, tw))
    ob, tb = ob[m:th - m, m:tw - m], tb[m:th - m, m:tw - m]
    s = 600 / max(ob.shape[:2])
    if s < 1:
        ob = cv2.resize(ob, None, fx=s, fy=s, interpolation=cv2.INTER_AREA); tb = cv2.resize(tb, None, fx=s, fy=s, interpolation=cv2.INTER_AREA)
    de = deltaE_ciede2000(rgb2lab(ob), rgb2lab(tb))
    ss = ssim(cv2.cvtColor(ob, cv2.COLOR_RGB2GRAY), cv2.cvtColor(tb, cv2.COLOR_RGB2GRAY), data_range=255)
    return float(de.mean()), float(np.percentile(de, 95)), float(ss)


def chroma(img):
    """Mean Lab chroma; near 0 for a neutral black-and-white picture."""
    lab = rgb2lab(cv2.resize(img, None, fx=0.25, fy=0.25, interpolation=cv2.INTER_AREA))
    return float(np.hypot(lab[..., 1], lab[..., 2]).mean())


def baseline_rect(inp, quad, tw, th):
    """The input warped by the true corners: what a perfect crop alone would give (the "before" for scoring)."""
    M = cv2.getPerspectiveTransform(np.float32(quad), np.float32([[0, 0], [tw, 0], [tw, th], [0, th]]))
    return cv2.warpPerspective(inp, M, (tw, th), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)


rows = []
for cid, c in corpus.items():
    r = results.get(cid)
    if r is None:
        continue
    inp = rd(os.path.join(CD, f'{cid}.png'))
    W, H = c['w'], c['h']
    exp = c.get('expect', {})
    outs = r['outputs']
    for pi, pr in enumerate(c['prints']):
        row = dict(id=cid if len(c['prints']) == 1 else f'{cid}#{pi + 1}', kind=c['kind'], scene=r['scene'], role=c.get('role', 'positive' if not cid.startswith(('FF04', 'FF05', 'FF06', 'FF08', 'PH08')) else 'negative'))
        # geometry
        best, biou = None, -1
        for o in outs:
            iou = quad_iou(o['quad'], pr['quad'], W, H)
            if iou > biou: best, biou = o, iou
        row['iou'] = round(biou, 4)
        diag = math.hypot(W, H)
        if c['kind'] != 'full':
            row['corner_err_px'] = round(corner_err(orderable := best['quad'], pr['quad']), 1)
            row['corner_err_pct'] = round(100 * row['corner_err_px'] / diag, 3)
            if 'inner_quad' in pr:
                ii = quad_iou(best['quad'], pr['inner_quad'], W, H)
                row['matched'] = 'inner' if ii > biou else 'outer'
            asp = best['info'].get('aspect', {})
            row['aspect_err_pct'] = round(100 * abs(asp.get('ratio', 0) / pr['aspect'] - 1), 2) if asp else None
            row['aspect_method'] = asp.get('method')
        row['source'] = best['source']
        # quality vs truth
        tname = pr.get('truth') or c.get('truth')
        truth = rd(os.path.join(CD, tname))
        out = rd(os.path.join(OD, best['file']))
        th, tw = truth.shape[:2]
        before = inp if c['kind'] == 'full' else baseline_rect(inp, pr['quad'], tw, th)
        de0, de0p, ss0 = quality(before, truth)
        de1, de1p, ss1 = quality(out, truth)
        row.update(dE_before=round(de0, 2), dE_after=round(de1, 2), dE95_after=round(de1p, 2), ssim_before=round(ss0, 3), ssim_after=round(ss1, 3))
        row['chroma_out'] = round(chroma(out), 2)
        row['steps'] = '>'.join(best['info']['steps'])
        row['ms'] = r['totalMs']
        # dust metrics
        if c.get('defects') and os.path.exists(os.path.join(OD, best['file'].replace('_out', '_dust'))):
            dm = cv2.imread(os.path.join(OD, best['file'].replace('_out', '_dust')), cv2.IMREAD_GRAYSCALE) > 127
            tm = cv2.imread(os.path.join(CD, c['defects']), cv2.IMREAD_GRAYSCALE)
            tm = cv2.resize(tm, (dm.shape[1], dm.shape[0]), interpolation=cv2.INTER_NEAREST) > 127
            tmd = cv2.dilate(tm.astype(np.uint8), np.ones((5, 5), np.uint8)) > 0
            dmd = cv2.dilate(dm.astype(np.uint8), np.ones((3, 3), np.uint8)) > 0
            row['dust_recall'] = round(float(np.logical_and(tm, dmd).sum() / max(tm.sum(), 1)), 3)
            row['dust_precision'] = round(float(np.logical_and(dm, tmd).sum() / max(dm.sum(), 1)), 3)
        elif c.get('defects'):
            row['dust_recall'] = 0.0
        # expectations
        fails = []
        if exp.get('crop') is False and best['source'] != 'full':
            fails.append('cropped-but-should-not')
        if 'regions' in exp and len(outs) != exp['regions']:
            fails.append(f"regions {len(outs)}!={exp['regions']}")
        if 'max_dE' in exp and de1 > exp['max_dE']:
            fails.append(f"dE {de1:.2f}>{exp['max_dE']}")
        if 'min_ssim' in exp and ss1 < exp['min_ssim']:
            fails.append(f"ssim {ss1:.3f}<{exp['min_ssim']}")
        if exp.get('monochrome') and row['chroma_out'] > 2.5:
            fails.append(f"not mono (C={row['chroma_out']})")
        if c['kind'] != 'full' and exp.get('crop') is not False and biou < 0.95:
            fails.append(f'iou {biou:.3f}<0.95')
        if row['role'] == 'positive' and de1 > de0 + 0.5:
            fails.append('made colour worse')
        row['fail'] = '; '.join(fails)
        rows.append(row)

# extra: the multi-shot glare merge, scored against the glare-free truth and compared with a single shot
if 'GLM_astro_merged' in results:
    r = results['GLM_astro_merged']; o = r['outputs'][0]
    truth = rd(os.path.join(CD, 'GL01_astro_glare_truth.png'))
    out = rd(os.path.join(OD, o['file']))
    de1, de1p, ss1 = quality(out, truth)
    # single-shot comparison (GL01 alone)
    single = results.get('GL01_astro_glare')
    sde = None
    if single:
        sde = quality(rd(os.path.join(OD, single['outputs'][0]['file'])), truth)
    th, tw = truth.shape[:2]
    oo = cv2.resize(out, (tw, th), interpolation=cv2.INTER_AREA)
    glare_px = float(((cv2.cvtColor(oo, cv2.COLOR_RGB2GRAY).astype(int) - cv2.cvtColor(truth, cv2.COLOR_RGB2GRAY).astype(int)) > 45).mean())
    rows.append(dict(id='GLM_astro_merged', kind='merge', scene=r['scene'], role='positive', dE_after=round(de1, 2), dE95_after=round(de1p, 2),
                     ssim_after=round(ss1, 3), residual_glare_frac=round(glare_px, 4),
                     single_shot_dE=round(sde[0], 2) if sde else None, single_shot_dE95=round(sde[1], 2) if sde else None,
                     steps='>'.join(o['info']['steps']), source=o['source'], ms=r['totalMs'], fail=''))

cols = ['id', 'scene', 'source', 'iou', 'corner_err_px', 'aspect_err_pct', 'aspect_method', 'dE_before', 'dE_after', 'dE95_after', 'ssim_before', 'ssim_after', 'chroma_out', 'dust_recall', 'dust_precision', 'ms', 'fail']
print(' | '.join(cols))
for row in rows:
    print(' | '.join(str(row.get(k, '')) for k in cols))
pos = [r for r in rows if r.get('role') == 'positive' and 'dE_before' in r]
neg = [r for r in rows if r.get('role') == 'negative']
print(f"\nPOSITIVE mean dE before {np.mean([r['dE_before'] for r in pos]):.2f} -> after {np.mean([r['dE_after'] for r in pos]):.2f}; "
      f"improved {sum(r['dE_after'] < r['dE_before'] for r in pos)}/{len(pos)}")
print(f"NEGATIVE mean dE after {np.mean([r['dE_after'] for r in neg]):.2f}; failures: {sum(bool(r['fail']) for r in rows)} of {len(rows)} rows")
if '--json' in sys.argv:
    json.dump(rows, open(sys.argv[sys.argv.index('--json') + 1], 'w'), indent=1)
if '--check' in sys.argv:
    # prints that start close to the truth and end slightly further from it (README, How well it works)
    KNOWN = {'PH03_coffee_cloth', 'PH09_astro_innerline', 'FB02_border_lowcontrast#2'}
    WORST_MEAN = 5.4                                # 5.18 here; other library versions make a slightly different corpus
    new = [f"{r['id']}: {r['fail']}" for r in rows if r['fail'] and r['id'] not in KNOWN]
    mean = np.mean([r['dE_after'] for r in pos])
    if mean > WORST_MEAN:
        new.append(f'mean colour difference {mean:.2f}, over {WORST_MEAN}')
    if len(rows) < 31:
        new.append(f'only {len(rows)} of 31 results')
    print('CHECK', 'failed: ' + '; '.join(new) if new else 'passed')
    sys.exit(1 if new else 0)
