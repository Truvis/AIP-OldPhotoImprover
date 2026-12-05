#!/usr/bin/env python3
"""Synthetic, ground-truthed test corpus for the photo-cleanup pipeline.

Usage: python3 tests/make_corpus.py [OUTDIR]        (default: tests/corpus)

Built only from public-domain sources: the scikit-image sample images (chelsea, astronaut, coffee, rocket, camera;
see the scikit-image data documentation for their licences) and a procedural sunset. A fixed random seed makes
the corpus reproducible; image libraries of other versions may still encode it slightly differently.

Cases (the prefix of each id):
  FF  full-frame scans: fading (two different models), dust and scratches, and "negative" cases that must come out
      unchanged (an intentional warm sunset, fine whiskers, neutral black-and-white, a dominant blue sky)
  PH  phone photos of a print on a table: perspective, borders, busy backgrounds, shadows, glare, curl, 12 MP
  GL  four phone shots of one glossy print with the glare in different places (for the multi-shot merge)
  FB  flatbed scans with several prints, low-contrast borders and a black lid

Every case writes:
  <id>.png        the input the app receives
  <id>_truth.png  the ideal output (clean print, neutral even lighting)
and one corpus.json with geometry truth (print corners), defect masks and expectations.

Fading is simulated with two deliberately different models so the restore step
cannot simply invert the simulator:
  * density model  - per-dye density scaling with nonlinearity, crosstalk, highlight stain
                     (after Gschwind & Frey's OD(faded)=f[OD(unfaded)] framing)
  * value model    - per-channel black/white point + gamma in sRGB value space, plus desaturation
"""
import sys, os, json, math
import numpy as np
import cv2
import skimage.data as sd

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, 'tests', 'corpus')
os.makedirs(OUT, exist_ok=True)
RNG = np.random.default_rng(20261129)
CORPUS = []


# ---------------------------------------------------------------- colour helpers
def s2l(u8):
    """sRGB 8-bit -> linear light (float32)."""
    x = u8.astype(np.float32) / 255.0
    return np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4).astype(np.float32)


def l2s(lin):
    """Linear light -> sRGB 8-bit."""
    y = np.clip(lin, 0, 1)
    v = np.where(y <= 0.0031308, 12.92 * y, 1.055 * np.power(y, 1 / 2.4) - 0.055)
    return np.clip(v * 255 + 0.5, 0, 255).astype(np.uint8)


def upscale(img, long_side):
    """Resize (bicubic) so the long side is long_side px."""
    h, w = img.shape[:2]
    s = long_side / max(h, w)
    return cv2.resize(img, (round(w * s), round(h * s)), interpolation=cv2.INTER_CUBIC)


def gray3(g):
    return np.repeat(g[..., None], 3, axis=2)


def save(name, rgb):
    cv2.imwrite(os.path.join(OUT, name), cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR))


# ---------------------------------------------------------------- sources
def sunset(w=1500, h=1000, seed=7):
    """Procedural sunset: warm highlights AND true blacks (silhouette). Must stay warm."""
    r = np.random.default_rng(seed)
    y = np.linspace(0, 1, h, dtype=np.float32)[:, None, None]
    x = np.linspace(0, 1, w, dtype=np.float32)[None, :, None]
    top = np.array([38, 28, 78], np.float32)
    mid = np.array([228, 104, 58], np.float32)
    hor = np.array([255, 192, 90], np.float32)
    t = np.clip(y / 0.66, 0, 1)
    sky = np.where(t < 0.6, top + (mid - top) * (t / 0.6), mid + (hor - mid) * ((t - 0.6) / 0.4))
    sky = np.broadcast_to(sky, (h, w, 3)).astype(np.float32).copy()
    d = np.sqrt(((x - 0.62) * w / h) ** 2 + (y - 0.6) ** 2)
    sky += np.exp(-(d / 0.2) ** 2) * np.array([40, 35, 12], np.float32)
    sky = np.where(d < 0.045, np.array([255, 244, 214], np.float32), sky)
    xs = np.linspace(0, 1, w)
    ridge = 0.68 + 0.05 * np.sin(xs * 9 + 1.3) + 0.025 * np.sin(xs * 23 + 0.4) + 0.012 * np.sin(xs * 61)
    yy = np.arange(h)[:, None] / h
    ground = yy > ridge[None, :]
    sky[ground] = np.array([16, 10, 12], np.float32)
    sky += r.normal(0, 2.5, sky.shape)
    return np.clip(sky, 0, 255).astype(np.uint8)


def sources():
    s = {}
    s['cat'] = upscale(sd.chelsea(), 1400)               # orange cat, fine whiskers
    s['astro'] = upscale(sd.astronaut(), 1300)            # saturated, skin, flag
    s['coffee'] = upscale(sd.coffee(), 1400)              # warm browns, specular highlights
    s['rocket'] = upscale(sd.rocket(), 1400)              # dominant blue sky
    s['camera'] = gray3(upscale(sd.camera(), 1300))       # neutral B&W
    s['sunset'] = sunset()
    return s


def add_border(img, frac=0.06, color=(238, 235, 226), inner_line=False):
    """Paper border of frac x the long side round img (optionally with a dark line inside it, a common trap).
    Returns the bordered print and the picture's corners inside it."""
    h, w = img.shape[:2]
    b = int(round(frac * max(h, w)))
    out = np.full((h + 2 * b, w + 2 * b, 3), color, np.uint8)
    out[b:b + h, b:b + w] = img
    inner = [[b, b], [b + w, b], [b + w, b + h], [b, b + h]]
    if inner_line:
        cv2.rectangle(out, (b - 2, b - 2), (b + w + 1, b + h + 1), (30, 28, 26), 2)
    return out, inner


# ---------------------------------------------------------------- degradations
def fade_density(img, a, b=(0, 0, 0), stain=(0, 0, 0), base=(0, 0, 0), mix=0.0):
    """Dye fading in density space: per-dye scale a and curvature b, cross-talk mix, a highlight stain and a base fog."""
    R = s2l(img)
    D = -np.log10(np.clip(R, 1e-3, 1.0))
    if mix:
        M = np.array([[1 - 2 * mix, mix, mix], [mix, 1 - 2 * mix, mix], [mix, mix, 1 - 2 * mix]], np.float32)
        D = D @ M.T
    a = np.array(a, np.float32); b = np.array(b, np.float32)
    Df = a * D + b * D * D
    hl = np.exp(-D.mean(axis=2, keepdims=True) / 0.35)
    Df = Df + np.array(stain, np.float32) * hl + np.array(base, np.float32)
    return l2s(10 ** (-Df))


def fade_value(img, lo, hi, gamma, desat=0.25):
    """Fading in sRGB value space: per-channel black/white points and gamma, then partial desaturation."""
    x = img.astype(np.float32) / 255
    lo = np.array(lo, np.float32); hi = np.array(hi, np.float32); g = np.array(gamma, np.float32)
    out = lo + (hi - lo) * np.power(x, g)
    luma = (out * np.array([0.299, 0.587, 0.114], np.float32)).sum(2, keepdims=True)
    out = out + (luma - out) * desat
    return np.clip(out + 0.5, 0, 255).astype(np.uint8)


def yellowed_bw(img):
    """A black-and-white print gone yellow: more density lost in blue, plus a warm highlight stain."""
    return fade_density(img, a=(0.86, 0.95, 1.12), stain=(0.0, 0.03, 0.16), base=(0.015, 0.03, 0.09))


def add_damage(img, seed, dust=110, dark=55, scratches=5, hairs=3):
    """White dust and dark specks (ellipses), long bright scratches and dark hairs (random walks).
    Returns the damaged image and the defect mask (the ground truth for dust detection)."""
    r = np.random.default_rng(seed)
    h, w = img.shape[:2]
    sc = max(h, w) / 1400.0
    mw = np.zeros((h, w), np.uint8)  # white defects (alpha)
    md = np.zeros((h, w), np.uint8)  # dark defects (alpha)
    S = 4  # sub-pixel shift bits for cv2 drawing (1/16 px)

    def ell(m, n, rmin, rmax):
        for _ in range(n):
            cx, cy = r.uniform(0, w), r.uniform(0, h)
            ax = r.uniform(rmin, rmax) * sc
            ay = ax * r.uniform(0.45, 1.0)
            cv2.ellipse(m, (int(cx * 16), int(cy * 16)), (max(1, int(ax * 16)), max(1, int(ay * 16))),
                        r.uniform(0, 180), 0, 360, int(r.uniform(190, 255)), -1, cv2.LINE_AA, S)

    def walk(m, n, lmin, lmax, wmin, wmax, curl):
        for _ in range(n):
            x, y = r.uniform(0, w), r.uniform(0, h)
            th = r.uniform(0, 2 * math.pi)
            L = r.uniform(lmin, lmax) * max(h, w)
            pts = []
            for _ in range(int(L / 3)):
                pts.append([int(x * 16), int(y * 16)])
                th += r.normal(0, curl)
                x += 3 * math.cos(th); y += 3 * math.sin(th)
            cv2.polylines(m, [np.array(pts, np.int32)], False, int(r.uniform(170, 245)),
                          max(1, int(round(r.uniform(wmin, wmax) * sc))), cv2.LINE_AA, S)

    ell(mw, dust, 0.8, 3.2)
    ell(md, dark, 0.8, 2.6)
    walk(mw, scratches, 0.12, 0.55, 1.0, 2.6, 0.015)
    walk(md, hairs, 0.04, 0.14, 1.0, 1.4, 0.12)
    out = img.astype(np.float32)
    aw = (mw.astype(np.float32) / 255)[..., None]
    ad = (md.astype(np.float32) / 255)[..., None]
    out = out * (1 - aw) + np.array([246, 244, 238], np.float32) * aw
    out = out * (1 - ad) + np.array([28, 24, 22], np.float32) * ad
    truth = ((mw > 40) | (md > 40)).astype(np.uint8) * 255
    return np.clip(out, 0, 255).astype(np.uint8), truth


# ---------------------------------------------------------------- scene rendering
def table(kind, W, H, r):
    """Background under a photographed print: wood grain, gingham cloth, a light or a dark table."""
    y, x = np.mgrid[0:H, 0:W].astype(np.float32)
    lowf = lambda cell, amp: cv2.resize(r.normal(0, 1, (H // cell + 2, W // cell + 2)).astype(np.float32),
                                        (W, H), interpolation=cv2.INTER_CUBIC) * amp
    if kind == 'wood':
        n = lowf(60, 1.0)
        grain = 0.5 + 0.5 * np.sin(x * 0.045 + 7.0 * n + 0.002 * y)
        fine = 0.5 + 0.5 * np.sin(x * 0.33 + 2.0 * lowf(12, 1.0))
        base = np.array([152, 100, 60], np.float32)
        img = base * (0.78 + 0.22 * grain[..., None]) * (0.94 + 0.06 * fine[..., None])
    elif kind == 'cloth':
        p = 46
        v = ((x // p) % 2).astype(np.float32)
        hz = ((y // p) % 2).astype(np.float32)
        k = (v + hz)[..., None]
        white = np.array([236, 232, 226], np.float32); red = np.array([196, 52, 48], np.float32)
        img = white + (red - white) * (k / 2.0) ** 0.8
    elif kind == 'light':
        img = np.array([226, 223, 216], np.float32) + lowf(80, 3.0)[..., None]
    elif kind == 'dark':
        img = np.array([44, 41, 38], np.float32) + lowf(50, 3.0)[..., None]
    else:
        raise ValueError(kind)
    img = img + r.normal(0, 2.0, img.shape)
    return np.clip(img, 0, 255).astype(np.uint8)


def rot(pitch, yaw, roll):
    """Camera rotation matrix from pitch, yaw and roll in degrees."""
    p, y, ro = map(math.radians, (pitch, yaw, roll))
    Rx = np.array([[1, 0, 0], [0, math.cos(p), -math.sin(p)], [0, math.sin(p), math.cos(p)]])
    Ry = np.array([[math.cos(y), 0, math.sin(y)], [0, 1, 0], [-math.sin(y), 0, math.cos(y)]])
    Rz = np.array([[math.cos(ro), -math.sin(ro), 0], [math.sin(ro), math.cos(ro), 0], [0, 0, 1]])
    return Rz @ Ry @ Rx


def project_print(pw, ph, W, H, pitch, yaw, roll, fill, offset, f_factor):
    """Corners of a pw x ph print seen by a pinhole camera (focal f_factor x W) at the given angles, with the distance
    found by bisection so the print covers `fill` of the frame. Returns (corners, focal length)."""
    X = np.array([[-pw / 2, -ph / 2, 0], [pw / 2, -ph / 2, 0], [pw / 2, ph / 2, 0], [-pw / 2, ph / 2, 0]], np.float64)
    R = rot(pitch, yaw, roll)
    f = f_factor * W
    cx, cy = W / 2, H / 2

    def proj(Z):
        tx, ty = offset[0] * W * Z / f, offset[1] * H * Z / f
        P = (R @ X.T).T + np.array([tx, ty, Z])
        return np.stack([f * P[:, 0] / P[:, 2] + cx, f * P[:, 1] / P[:, 2] + cy], 1)

    lo, hi = 0.05 * f, 50 * f
    for _ in range(80):
        Z = math.sqrt(lo * hi)
        area = abs(cv2.contourArea(proj(Z).astype(np.float32)))
        if area > fill * W * H:
            lo = Z
        else:
            hi = Z
    return proj(math.sqrt(lo * hi)), f


def render_phone(cid, print_img, truth_img, *, W=2400, H=1800, bg='wood', pitch=14, yaw=9, roll=4,
                 fill=0.5, offset=(0.0, 0.0), f_factor=0.85, grad=(0.12, -0.08), vignette=0.22,
                 shadow=None, glares=(), curl=0.0, noise=2.2, jpeg=88, table_glare=0.25, seed=0,
                 defect=None, expect=None, inner=None, note=''):
    """A phone photo of print_img lying on a table: perspective, optional curl, contact shadow, lighting gradient,
    vignetting, an optional hand or phone shadow and glare spots, sensor noise, slight blur and JPEG compression.
    Writes <cid>.png and <cid>_truth.png and records the print's true corners (and the picture's, for bordered
    prints) in the corpus list."""
    r = np.random.default_rng(seed)
    ph, pw = print_img.shape[:2]
    quad, f = project_print(pw, ph, W, H, pitch, yaw, roll, fill, offset, f_factor)
    src = np.float32([[0, 0], [pw, 0], [pw, ph], [0, ph]])
    Hm = cv2.getPerspectiveTransform(src, quad.astype(np.float32))

    pim = print_img
    alpha_src = np.full((ph, pw), 255, np.uint8)
    if curl:
        yy, xx = np.mgrid[0:ph, 0:pw].astype(np.float32)
        dy = curl * ph * np.sin(np.pi * xx / pw) * (1 - 0.0 * yy)
        mapy = yy - dy
        pim = cv2.remap(print_img, xx, mapy, cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0)
        alpha_src = cv2.remap(alpha_src, xx, mapy, cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0)

    tab = s2l(table(bg, W, H, r))
    warped = s2l(cv2.warpPerspective(pim, Hm, (W, H), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT))
    a = cv2.warpPerspective(alpha_src, Hm, (W, H), flags=cv2.INTER_LINEAR).astype(np.float32) / 255
    a3 = a[..., None]
    # contact shadow of a slightly raised print
    sh = cv2.GaussianBlur(np.roll(np.roll(a, 7, 0), 5, 1), (0, 0), 9)
    tab = tab * (1 - 0.38 * sh[..., None])
    scene = tab * (1 - a3) + warped * a3

    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    rr = ((xx - W / 2) ** 2 + (yy - H / 2) ** 2) / ((W / 2) ** 2 + (H / 2) ** 2)
    light = (1 + grad[0] * (xx / W - 0.5) * 2 + grad[1] * (yy / H - 0.5) * 2) * (1 - vignette * rr)
    if shadow:
        m = np.zeros((H, W), np.float32)
        cv2.fillPoly(m, [np.array(shadow['poly'], np.int32)], 1.0)
        m = cv2.GaussianBlur(m, (0, 0), shadow.get('soft', 35))
        light = light * (1 - shadow.get('depth', 0.45) * m)
    scene = scene * light[..., None] * 1.02
    for g in glares:
        u = (xx - g['x'] * W); v = (yy - g['y'] * H)
        c, s = math.cos(math.radians(g.get('ang', 0))), math.sin(math.radians(g.get('ang', 0)))
        uu, vv = c * u + s * v, -s * u + c * v
        q = (uu / (g['sx'] * W)) ** 2 + (vv / (g['sy'] * W)) ** 2
        G = g['k'] * np.exp(-np.power(q, g.get('p', 1.4)))
        scene = scene + (G * (a + (1 - a) * table_glare))[..., None] * np.array(g.get('col', [1.0, 0.98, 0.95]), np.float32)
    out = l2s(scene).astype(np.float32) + r.normal(0, noise, (H, W, 3))
    out = cv2.GaussianBlur(np.clip(out, 0, 255).astype(np.uint8), (0, 0), 0.6)
    ok, enc = cv2.imencode('.jpg', cv2.cvtColor(out, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, jpeg])
    out = cv2.cvtColor(cv2.imdecode(enc, cv2.IMREAD_COLOR), cv2.COLOR_BGR2RGB)
    save(f'{cid}.png', out)
    save(f'{cid}_truth.png', truth_img)
    rec = dict(id=cid, kind='phone', w=W, h=H, prints=[dict(quad=quad.round(2).tolist(), aspect=pw / ph)],
               truth=f'{cid}_truth.png', expect=expect or {}, note=note, focal=f)
    if inner is not None:
        Hi = [cv2.perspectiveTransform(np.float32([[p]]), Hm)[0, 0].round(2).tolist() for p in inner]
        rec['prints'][0]['inner_quad'] = Hi
    if defect is not None:
        save(f'{cid}_defects.png', gray3(defect)); rec['defects'] = f'{cid}_defects.png'
    CORPUS.append(rec)
    return quad


def render_flatbed(cid, items, *, W=1800, H=2400, bg=(250, 250, 249), noise=1.2, jpeg=95, seed=0, expect=None, note=''):
    """A flatbed scan with several prints, each rotated a little and casting a faint shadow on the lid colour bg."""
    r = np.random.default_rng(seed)
    canvas = np.full((H, W, 3), bg, np.float32) + r.normal(0, 0.8, (H, W, 3))
    lin = s2l(np.clip(canvas, 0, 255).astype(np.uint8))
    recs = []
    for it in items:
        img = it['img']; ph, pw = img.shape[:2]
        M = cv2.getRotationMatrix2D((pw / 2, ph / 2), it['angle'], 1.0)
        M[0, 2] += it['cx'] - pw / 2
        M[1, 2] += it['cy'] - ph / 2
        warped = s2l(cv2.warpAffine(img, M, (W, H), flags=cv2.INTER_LINEAR))
        a = cv2.warpAffine(np.full((ph, pw), 255, np.uint8), M, (W, H), flags=cv2.INTER_LINEAR).astype(np.float32) / 255
        sh = cv2.GaussianBlur(np.roll(np.roll(a, 2, 0), 2, 1), (0, 0), 1.3)
        lin = lin * (1 - 0.22 * np.clip(sh - a, 0, 1)[..., None])
        lin = lin * (1 - a[..., None]) + warped * a[..., None]
        corners = cv2.transform(np.float32([[[0, 0], [pw, 0], [pw, ph], [0, ph]]]), M)[0]
        recs.append(dict(quad=corners.round(2).tolist(), aspect=pw / ph, truth=it['truth_name'],
                         angle=it['angle']))
        save(it['truth_name'], it['truth'])
    out = np.clip(l2s(lin).astype(np.float32) + r.normal(0, noise, (H, W, 3)), 0, 255).astype(np.uint8)
    ok, enc = cv2.imencode('.jpg', cv2.cvtColor(out, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, jpeg])
    out = cv2.cvtColor(cv2.imdecode(enc, cv2.IMREAD_COLOR), cv2.COLOR_BGR2RGB)
    save(f'{cid}.png', out)
    CORPUS.append(dict(id=cid, kind='flatbed', w=W, h=H, prints=recs, expect=expect or {}, note=note))


def full_frame(cid, img, truth, *, defect=None, expect=None, note='', role='positive'):
    """An already-cropped scan. role 'negative' marks a case where the right result is (almost) no change."""
    save(f'{cid}.png', img)
    save(f'{cid}_truth.png', truth)
    h, w = img.shape[:2]
    rec = dict(id=cid, kind='full', w=w, h=h, prints=[dict(quad=[[0, 0], [w, 0], [w, h], [0, h]], aspect=w / h)],
               truth=f'{cid}_truth.png', expect=expect or {}, note=note, role=role)
    if defect is not None:
        save(f'{cid}_defects.png', gray3(defect)); rec['defects'] = f'{cid}_defects.png'
    CORPUS.append(rec)


# ---------------------------------------------------------------- build the corpus
# expect: checks score.py applies (crop False = must not crop; regions = prints to find; max_dE / min_ssim = limits
# against the truth; monochrome = must come out neutral)
S = sources()
F70 = dict(a=(0.45, 0.88, 0.62), b=(-0.03, 0.0, -0.02), stain=(0.0, 0.03, 0.12), base=(0.01, 0.02, 0.06), mix=0.03)
FGREEN = dict(a=(0.86, 0.52, 0.80), b=(0.0, -0.02, 0.0), stain=(0.0, 0.02, 0.08), base=(0.0, 0.01, 0.04), mix=0.02)

# --- full-frame colour / damage cases (already cropped scans)
full_frame('FF01_cat_70s_fade', fade_density(S['cat'], **F70), S['cat'], note='density-model 1970s cyan+yellow loss')
full_frame('FF02_astro_value_fade', fade_value(S['astro'], lo=(52, 30, 44), hi=(250, 236, 196), gamma=(0.82, 1.08, 1.3)),
           S['astro'], note='value-model fade + yellow stain (alt model)')
dmg, dm = add_damage(S['coffee'], seed=3)
full_frame('FF03_coffee_dust', dmg, S['coffee'], defect=dm, note='dust, hairs, scratches only')
full_frame('FF04_sunset_clean', S['sunset'], S['sunset'], role='negative', expect=dict(max_dE=4.0),
           note='NEGATIVE: intentional warm cast with true blacks')
full_frame('FF05_cat_clean', S['cat'], S['cat'], role='negative', expect=dict(max_dE=3.0, min_ssim=0.93),
           note='NEGATIVE: whiskers must survive dust removal')
full_frame('FF06_camera_clean', S['camera'], S['camera'], role='negative', expect=dict(max_dE=3.0, monochrome=True),
           note='NEGATIVE: neutral B&W must stay neutral')
yb, ym = add_damage(yellowed_bw(S['camera']), seed=11, dust=90, dark=40, scratches=4, hairs=2)
full_frame('FF07_camera_yellowed_dust', yb, S['camera'], defect=ym, expect=dict(monochrome=True),
           note='yellowed B&W + damage; truth is neutral')
full_frame('FF08_rocket_clean', S['rocket'], S['rocket'], role='negative', expect=dict(max_dE=4.0),
           note='NEGATIVE: dominant blue sky must not be neutralised')
full_frame('FF09_astro_green_fade', fade_density(S['astro'], **FGREEN), S['astro'], note='magenta-dye loss (green cast)')

# --- phone captures
p, inner = add_border(add_damage(fade_density(S['cat'], **F70), seed=5)[0], frac=0.055)
t, _ = add_border(S['cat'], frac=0.055)
render_phone('PH01_cat_border_wood', p, t, bg='wood', pitch=16, yaw=-8, roll=3, fill=0.42, seed=1, inner=inner,
             note='white-bordered faded print, wood table')
p = fade_density(S['astro'], **FGREEN)
render_phone('PH02_astro_dark_steepyaw', p, S['astro'], bg='dark', pitch=8, yaw=26, roll=-2, fill=0.40, seed=2,
             glares=[dict(x=0.56, y=0.42, sx=0.035, sy=0.02, k=1.6, ang=30)], note='steep yaw, small glare, dark table')
p, pm = add_damage(S['coffee'], seed=9)
render_phone('PH03_coffee_cloth', p, S['coffee'], bg='cloth', pitch=12, yaw=10, roll=15, fill=0.38, seed=3,
             defect=pm, note='busy gingham background, roll 15deg')
p, inner = add_border(yellowed_bw(S['camera']), frac=0.07)
t, _ = add_border(S['camera'], frac=0.07, color=(238, 238, 238))
render_phone('PH04_camera_border_lighttable', p, t, bg='light', pitch=10, yaw=6, roll=-3, fill=0.45, seed=4,
             inner=inner, expect=dict(monochrome=True), note='VARIATION: white border on light table (low contrast)')
p = fade_value(S['rocket'], lo=(40, 30, 50), hi=(245, 238, 210), gamma=(0.9, 1.05, 1.25))
render_phone('PH05_rocket_steep', p, S['rocket'], bg='wood', pitch=38, yaw=5, roll=2, fill=0.36, seed=5,
             note='VARIATION: steep 38deg pitch')
render_phone('PH06_astro_shadow', S['astro'], S['astro'], bg='wood', pitch=12, yaw=-6, roll=1, fill=0.45, seed=6,
             grad=(0.25, 0.18), shadow=dict(poly=[[700, 1800], [1500, 1800], [1450, 1150], [820, 1100]], depth=0.42, soft=45),
             note='VARIATION: phone shadow + strong gradient, clean print')
render_phone('PH07_cat_curl_glare', S['cat'], S['cat'], bg='wood', pitch=14, yaw=8, roll=-4, fill=0.42, seed=7, curl=0.02,
             glares=[dict(x=0.45, y=0.5, sx=0.09, sy=0.018, k=1.3, ang=-20)], note='VARIATION: curled print + glare streak')
render_phone('PH08_fill_frame', S['coffee'], S['coffee'], bg='wood', pitch=6, yaw=3, roll=1, fill=1.7, seed=8,
             expect=dict(crop=False), note='NEGATIVE: print overfills frame; no edges visible -> must not crop')
p, inner = add_border(S['astro'], frac=0.05, inner_line=True)
render_phone('PH09_astro_innerline', p, p, bg='light', pitch=12, yaw=-10, roll=2, fill=0.45, seed=9, inner=inner,
             note='VARIATION: dark inner line inside white border (inner-rectangle trap)')
render_phone('PH10_coffee_12mp', fade_density(S['coffee'], **F70), S['coffee'], W=4032, H=3024, bg='wood',
             pitch=12, yaw=7, roll=2, fill=0.45, seed=10, note='12 MP performance case')

# --- multi-shot glare set (same print, glare moves)
gp = fade_density(S['astro'], a=(0.8, 0.9, 0.85), stain=(0, 0.01, 0.05), base=(0, 0, 0.02))
for i, (gx, gy, pt, yw) in enumerate([(0.42, 0.40, 12, 6), (0.58, 0.55, 10, -4), (0.50, 0.35, 15, 2), (0.40, 0.60, 9, 8)]):
    render_phone(f'GL0{i+1}_astro_glare', gp, S['astro'], bg='dark', pitch=pt, yaw=yw, roll=1 + i, fill=0.42, seed=40 + i,
                 glares=[dict(x=gx, y=gy, sx=0.07, sy=0.05, k=2.4, ang=15 * i), dict(x=gx + 0.08, y=gy - 0.05, sx=0.02, sy=0.012, k=2.0)],
                 note='multi-shot glare set member')

# --- flatbed scans
c1 = fade_density(S['cat'], **F70); c1 = cv2.resize(c1, (700, 467), interpolation=cv2.INTER_AREA)
b2, _ = add_border(yellowed_bw(cv2.resize(S['camera'], (560, 560), interpolation=cv2.INTER_AREA)), frac=0.07)
b2t, _ = add_border(cv2.resize(S['camera'], (560, 560), interpolation=cv2.INTER_AREA), frac=0.07, color=(238, 238, 238))
r3 = cv2.resize(fade_value(S['rocket'], lo=(40, 30, 50), hi=(245, 238, 210), gamma=(0.9, 1.05, 1.25)), (720, 480), interpolation=cv2.INTER_AREA)
render_flatbed('FB01_three_prints', [
    dict(img=c1, truth=cv2.resize(S['cat'], (700, 467), interpolation=cv2.INTER_AREA), truth_name='FB01_p1_truth.png', angle=-4.0, cx=520, cy=420),
    dict(img=b2, truth=b2t, truth_name='FB01_p2_truth.png', angle=2.5, cx=1300, cy=1130),
    dict(img=r3, truth=cv2.resize(S['rocket'], (720, 480), interpolation=cv2.INTER_AREA), truth_name='FB01_p3_truth.png', angle=6.0, cx=620, cy=1850),
], seed=21, expect=dict(regions=3), note='three prints, one white-bordered (low contrast vs lid)')
a1, _ = add_border(cv2.resize(fade_density(S['astro'], **FGREEN), (640, 640), interpolation=cv2.INTER_AREA), frac=0.06, color=(244, 243, 238))
a1t, _ = add_border(cv2.resize(S['astro'], (640, 640), interpolation=cv2.INTER_AREA), frac=0.06, color=(244, 243, 238))
render_flatbed('FB02_border_lowcontrast', [
    dict(img=a1, truth=a1t, truth_name='FB02_p1_truth.png', angle=-1.5, cx=900, cy=700),
    dict(img=cv2.resize(S['coffee'], (780, 520), interpolation=cv2.INTER_AREA), truth=cv2.resize(S['coffee'], (780, 520), interpolation=cv2.INTER_AREA),
         truth_name='FB02_p2_truth.png', angle=0.8, cx=900, cy=1750),
], seed=22, expect=dict(regions=2), note='VARIATION: near-white border on white lid')
render_flatbed('FB03_black_lid', [
    dict(img=c1, truth=cv2.resize(S['cat'], (700, 467), interpolation=cv2.INTER_AREA), truth_name='FB03_p1_truth.png', angle=3.0, cx=900, cy=600),
    dict(img=r3, truth=cv2.resize(S['rocket'], (720, 480), interpolation=cv2.INTER_AREA), truth_name='FB03_p2_truth.png', angle=-5.0, cx=900, cy=1650),
], bg=(14, 14, 15), seed=23, expect=dict(regions=2), note='VARIATION: black scanner lid')

with open(os.path.join(OUT, 'corpus.json'), 'w') as fh:
    json.dump(CORPUS, fh, indent=1)
print(f'wrote {len(CORPUS)} cases to {OUT}')
