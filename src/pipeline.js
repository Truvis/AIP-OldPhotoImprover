/* Fixer pipeline: automatic cleanup for photographed and scanned prints.
 *
 * Runs unchanged in a browser Web Worker (worker.js) and in Node (tests/run_corpus.js). Needs OpenCV.js 4.x and is
 * validated against @techstark/opencv-js 4.12.0-release.1. Images cross the API as
 * {data: Uint8ClampedArray RGBA, width, height}; inside, they are 8-bit RGB cv.Mat objects.
 *
 * Public API (returned by init(cv)):
 *   new Session(img)                  holds one decoded photo for repeated analysis and rendering
 *   session.analyze({mode})           finds the print or prints: corner quads, scene type and notes for the user
 *   session.render(region, settings)  produces the cleaned picture for one region
 *   session.before(region, info, ...)  the same region as it was, framed exactly like that result
 *   mergeShots(imgs)                  combines several shots of one glossy print into one image without glare
 *
 * Order of work in render(): rectify > film negative > lighting > border trim > halftone dots > glare >
 * dust and scratches > quarter turns > marked spots > colour and tone > Lab finishing (denoise, local contrast, vibrance,
 * sharpening, toning).
 *
 * Methods (full references in README.md, under "How it works"):
 *   rectify  - quad detection + Zhang & He rectangle aspect-ratio recovery
 *   flatten  - illumination profiles from the print border or the surrounding table, Coons-patch interpolation
 *   dust     - median-residual outlier detection (the Dust & Scratches idea) + Telea inpainting
 *   colour   - per-dye density re-normalisation (Gschwind & Frey framing) + Simplest Color Balance style
 *              percentile endpoints, with capped highlight correction to protect intentional casts
 *   glare    - multi-shot registration (ORB + RANSAC homography) and soft-minimum compositing (after PhotoScan)
 *
 * Memory: OpenCV.js allocates Mats on its own WebAssembly heap, which the JavaScript garbage collector cannot
 * see. Every Mat must be deleted; scope() below collects them so a single finally block frees them all.
 * mat.data is a view straight into that heap, and when the heap grows every existing view turns empty without an
 * error. So: allocate first, then take views, and take them again after any call that may allocate.
 */
// Universal module wrapper: module.exports in Node (tests), a global FixerPipeline in the worker.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.FixerPipeline = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  // The OpenCV.js module, bound once by init(); every function below uses it.
  let cv = null;
  // Pipeline version, reported by the worker in its ready message.
  const VERSION = '1.2.0';

  /* Default settings for render(). Strengths run 0..1 unless noted. app.js keeps its own copy (DEF) for the
   * controls, so keep the two in step. Settings not listed here:
   *   spots    [[x, y, r], ...] marks from the Spots tool, as fractions of the finished picture (r of its long side) */
  const DEFAULTS = Object.freeze({
    mode: 'auto',        // auto | phone | scan | cropped
    negative: 'off',     // off | color | bw: film negatives are turned into positives first
    color: 0.85,         // dye-fade colour re-balance
    fade: 0.7,           // global tone (black/white point) restoration
    contrast: 0.35,      // local contrast (CLAHE on L)
    vibrance: 0.5,       // adaptive chroma recovery for washed-out prints
    dust: 0.6,           // dust and speck removal
    scratches: 0.5,      // long thin scratch / crack removal
    descreen: 0.7,       // newspaper / magazine halftone dot removal (only when a screen is detected)
    glare: 0,            // single-shot glare repair (phone captures only; off by default - use multi-shot merge)
    denoise: 0.25,
    sharpen: 0.35,
    brightness: 0,       // -0.5..0.5: mid-tone brightness after restoration (black and white points stay put)
    flatten: 0.8,        // uneven-lighting correction (phone captures only)
    mono: 'auto',        // auto | mono (black-and-white, tone per `tone`) | color
    tone: 0.7,           // black-and-white prints: share of the print's own tone (sepia, warm black) put back after clean-up
    trimBorder: true,    // crop off white paper borders where a full-length band is found
    rotate: 0,           // quarter turns clockwise (0..3)
  });

  // ------------------------------------------------------------------ colour LUTs
  // sRGB value (0..255) -> linear light, using the IEC 61966-2-1 transfer function.
  const S2L = new Float32Array(256);
  for (let i = 0; i < 256; i++) { const x = i / 255; S2L[i] = x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }
  // Linear light -> sRGB value, as a 4097-entry table; lin2s() looks up the nearest entry and clamps to 0..255.
  const L2S_N = 4096;
  const L2S = new Uint8Array(L2S_N + 1);
  for (let i = 0; i <= L2S_N; i++) {
    const y = i / L2S_N; const v = y <= 0.0031308 ? 12.92 * y : 1.055 * Math.pow(y, 1 / 2.4) - 0.055;
    L2S[i] = Math.max(0, Math.min(255, Math.round(v * 255)));
  }
  const lin2s = (y) => (y > 0 ? (y >= 1 ? 255 : L2S[(y * L2S_N + 0.5) | 0]) : 0);
  // Optical density of each sRGB value: -log10(linear reflectance), floored at 6.3e-4 (density 3.2) so black is finite.
  // Fading and toning act on dye density, so colour and tone are corrected in this space.
  const DENS = new Float32Array(256);
  for (let i = 0; i < 256; i++) DENS[i] = -Math.log10(Math.max(S2L[i], 6.3e-4));
  // Settings used by the stages before the checkpoint in render(); a change to any other setting starts from there.
  const EARLY = ['negative', 'flatten', 'trimBorder', 'descreen', 'glare', 'dust', 'scratches'];
  // clamp(x, a, b): x limited to a..b; lerp(a, b, t): the value a fraction t of the way from a to b
  const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
  const lerp = (a, b, t) => a + (b - a) * t;
  // odd(n): n rounded, then raised to the next odd number if even (OpenCV kernel sizes must be odd); at least 1.
  const odd = (n) => { n = Math.max(1, Math.round(n)); return n % 2 ? n : n + 1; };

  // ------------------------------------------------------------------ Mat lifetime
  /** Mat tracker for one block of work. Wrap each new Mat as S(mat), which returns it; S.free() deletes them all,
   *  newest first, usually in a finally block. Deleting a Mat twice is harmless. */
  function scope() {
    const list = [];
    const t = (m) => { list.push(m); return m; };
    t.free = () => { while (list.length) { const m = list.pop(); try { m.delete(); } catch (e) { /* already freed */ } } };
    return t;
  }

  /** Binds an initialised OpenCV.js module and returns the public API. */
  function init(cvModule) { cv = cvModule; return api; }

  /** RGBA image object -> new 3-channel RGB Mat, owned by the caller. */
  function toRGB(img) {
    const rgba = new cv.Mat(img.height, img.width, cv.CV_8UC4);
    rgba.data.set(img.data);
    const rgb = new cv.Mat();
    cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB);
    rgba.delete();
    return rgb;
  }

  /** RGB Mat -> RGBA image object with its own copy of the pixels; the Mat stays with the caller. */
  function toImageData(rgb) {
    const rgba = new cv.Mat();
    cv.cvtColor(rgb, rgba, cv.COLOR_RGB2RGBA);
    const out = { width: rgba.cols, height: rgba.rows, data: new Uint8ClampedArray(rgba.data) };
    rgba.delete();
    return out;
  }

  /** New copy of m, scaled down (never up) so its long side is at most maxSide. Area interpolation by default.
   *  Returns {mat, scale}; scale is new width / old width. */
  function resizeMax(m, maxSide, interp) {
    const s = Math.min(1, maxSide / Math.max(m.cols, m.rows));
    const out = new cv.Mat();
    if (s >= 1) { m.copyTo(out); return { mat: out, scale: 1 }; }
    cv.resize(m, out, new cv.Size(Math.max(1, Math.round(m.cols * s)), Math.max(1, Math.round(m.rows * s))), 0, 0, interp ?? cv.INTER_AREA);
    return { mat: out, scale: out.cols / m.cols };
  }

  /** RGB Mat -> new grey Mat. */
  function grayOf(rgb) { const g = new cv.Mat(); cv.cvtColor(rgb, g, cv.COLOR_RGB2GRAY); return g; }
  /** A real copy with its own continuous pixels. In OpenCV.js mat.clone() is the bindings' handle clone: it shares the
   *  pixels (and a region of interest stays strided), so writing to it changes the original. */
  function copyOf(m) { const o = new cv.Mat(); m.copyTo(o); return o; }

  /** Mat turned clockwise by a number of quarter turns, as a new Mat in scope S (m itself for no turn). */
  function turn(m, quarters, S) {
    const k = ((Math.round(quarters) % 4) + 4) % 4; if (!k) return m;
    const out = S(new cv.Mat()); cv.rotate(m, out, [cv.ROTATE_90_CLOCKWISE, cv.ROTATE_180, cv.ROTATE_90_COUNTERCLOCKWISE][k - 1]);
    return out;
  }

  /** First histogram bin at which the running count reaches p * total. */
  function histPercentile(hist, total, p) {
    const target = p * total; let acc = 0;
    for (let i = 0; i < hist.length; i++) { acc += hist[i]; if (acc >= target) return i; }
    return hist.length - 1;
  }

  /** Median of a list of numbers (sorted copy; 0 for an empty list). sort() stands alone because on typed arrays it
   *  returns nothing in Safari before 15.4. */
  function median(arr) { if (!arr.length) return 0; const a = Float64Array.from(arr); a.sort(); const m = a.length >> 1; return a.length % 2 ? a[m] : 0.5 * (a[m - 1] + a[m]); }

  // ------------------------------------------------------------------ geometry helpers
  /** Puts four corners in the order used everywhere here: top-left, top-right, bottom-right, bottom-left
   *  (clockwise on screen, starting from the corner with the smallest x + y). */
  function orderQuad(pts) {
    const cx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
    const cy = pts.reduce((s, p) => s + p[1], 0) / pts.length;
    const s = pts.slice().sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
    let k = 0, best = Infinity;
    s.forEach((p, i) => { const v = p[0] + p[1]; if (v < best) { best = v; k = i; } });
    return [0, 1, 2, 3].map((i) => s[(k + i) % 4].slice());
  }
  // Distance between two points (plain Euclidean distance, despite the name).
  const dist2 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  /** Area of a polygon (shoelace formula). */
  function polyArea(q) { let a = 0; for (let i = 0; i < q.length; i++) { const p = q[i], r = q[(i + 1) % q.length]; a += p[0] * r[1] - r[0] * p[1]; } return Math.abs(a) / 2; }
  /** True when a quad turns the same way at every corner and has no straight (degenerate) corner. */
  function isConvex(q) {
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
      const z = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
      if (Math.abs(z) < 1e-9) return false;
      if (!sign) sign = Math.sign(z); else if (Math.sign(z) !== sign) return false;
    }
    return true;
  }
  /** Interior angle at each corner of a quad, in degrees. */
  function interiorAngles(q) {
    return q.map((p, i) => {
      const a = q[(i + 3) % 4], c = q[(i + 1) % 4];
      const v1 = [a[0] - p[0], a[1] - p[1]], v2 = [c[0] - p[0], c[1] - p[1]];
      const cs = (v1[0] * v2[0] + v1[1] * v2[1]) / (Math.hypot(...v1) * Math.hypot(...v2) + 1e-12);
      return Math.acos(clamp(cs, -1, 1)) * 180 / Math.PI;
    });
  }
  // every corner of a quad multiplied by s (to move between the small working copy and full resolution)
  const scaleQuad = (q, s) => q.map((p) => [p[0] * s, p[1] * s]);
  /** Point-in-quad test (even-odd ray casting). */
  function pointInQuad(p, q) {
    let inside = false;
    for (let i = 0, j = 3; i < 4; j = i++) {
      const xi = q[i][0], yi = q[i][1], xj = q[j][0], yj = q[j][1];
      if (((yi > p[1]) !== (yj > p[1])) && (p[0] < (xj - xi) * (p[1] - yi) / (yj - yi + 1e-12) + xi)) inside = !inside;
    }
    return inside;
  }

  /** Points of a CV_32SC2 contour Mat as [[x, y], ...]. */
  function matPoints(m) { const d = m.data32S, out = []; for (let i = 0; i < m.rows; i++) out.push([d[2 * i], d[2 * i + 1]]); return out; }

  /** The four corners of an OpenCV RotatedRect ({center, size, angle in degrees}). */
  function rotatedRectCorners(r) {
    const a = r.angle * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), w = r.size.width / 2, h = r.size.height / 2;
    const cx = r.center.x, cy = r.center.y;
    return [[-w, -h], [w, -h], [w, h], [-w, h]].map(([x, y]) => [cx + x * c - y * s, cy + x * s + y * c]);
  }

  /** Zhang & He (2007): aspect ratio of a rectangle seen in perspective. Corner convention:
   *  m1=(0,0)=TL, m2=(w,0)=TR, m3=(0,h)=BL, m4=(w,h)=BR; principal point assumed at image centre.
   *  The focal length is solved from the quad itself. Returns {ratio: width / height, method: 'zhang', f}, or the
   *  mean ratio of opposite sides ({method: 'sides', why}) when the view is nearly head-on (affine), the focal
   *  length is implausible, or the result disagrees too much with the sides. */
  function zhangAspect(q, W, H) {
    const u0 = W / 2, v0 = H / 2;
    const m1 = [q[0][0], q[0][1], 1], m2 = [q[1][0], q[1][1], 1], m3 = [q[3][0], q[3][1], 1], m4 = [q[2][0], q[2][1], 1];
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const sideRatio = (dist2(q[0], q[1]) + dist2(q[3], q[2])) / (dist2(q[0], q[3]) + dist2(q[1], q[2]));
    const c14 = cross(m1, m4);
    const k2 = dot(c14, m3) / dot(cross(m2, m4), m3);
    const k3 = dot(c14, m2) / dot(cross(m3, m4), m2);
    const n2 = m2.map((v, i) => k2 * v - m1[i]);
    const n3 = m3.map((v, i) => k3 * v - m1[i]);
    const den = n2[2] * n3[2];
    const fallback = (why) => ({ ratio: sideRatio, method: 'sides', why });
    if (Math.abs(n2[2]) < 1e-6 || Math.abs(n3[2]) < 1e-6 || Math.abs(den) < 1e-12) return fallback('near-affine');
    const f2 = -((n2[0] * n3[0] - (n2[0] * n3[2] + n2[2] * n3[0]) * u0 + n2[2] * n3[2] * u0 * u0) +
                 (n2[1] * n3[1] - (n2[1] * n3[2] + n2[2] * n3[1]) * v0 + n2[2] * n3[2] * v0 * v0)) / den;
    if (!(f2 > 0)) return fallback('f^2<=0');
    const f = Math.sqrt(f2), M = Math.max(W, H);
    if (f < 0.3 * M || f > 6 * M) return fallback('implausible f');
    const qn = (n) => { const x = (n[0] - u0 * n[2]) / f, y = (n[1] - v0 * n[2]) / f, z = n[2]; return x * x + y * y + z * z; };
    const ratio = Math.sqrt(qn(n2) / qn(n3));
    if (!isFinite(ratio) || ratio <= 0) return fallback('nan');
    // perspective changes the apparent shape, but not by more than this for a print photographed from in front
    if (ratio < 0.25 || ratio > 4 || ratio / sideRatio > 1.6 || sideRatio / ratio > 1.6) return fallback('disagrees with sides');
    return { ratio, method: 'zhang', f };
  }

  /** A print photographed in perspective keeps every corner within about 28 degrees of square and opposite sides
   *  within 1.8x of each other. Background shapes (a coat, a bed edge, a patch of grass) usually do not. */
  function plausibleQuad(q) {
    if (!isConvex(q)) return false;
    if (interiorAngles(q).some((a) => a < 62 || a > 118)) return false;
    const L = [0, 1, 2, 3].map((i) => dist2(q[i], q[(i + 1) % 4]));
    return Math.min(L[0], L[2]) / Math.max(L[0], L[2]) >= 0.55 && Math.min(L[1], L[3]) / Math.max(L[1], L[3]) >= 0.55;
  }

  // Common print shapes (square, 5x4, 4x3, 7x5, 10x7, 3x2, 5x3, 16x9). A measured ratio within 2% of one of them,
  // either way round, is snapped to it, which removes the last few percent of perspective error.
  const PRINT_RATIOS = [1, 5 / 4, 4 / 3, 7 / 5, 10 / 7, 3 / 2, 5 / 3, 16 / 9];
  function snapRatio(r) {
    for (const base of PRINT_RATIOS) for (const t of [base, 1 / base]) if (Math.abs(r / t - 1) < 0.02) return { ratio: t, snapped: true };
    return { ratio: r, snapped: false };
  }

  /** Size of the rectified picture for quad q at the given width / height ratio. The side that is relatively longer
   *  keeps its photographed length and the other follows the ratio; neither axis may exceed 1.3x what was
   *  photographed (no invented detail). */
  function outputSize(q, ratio) {
    const Wmax = Math.max(dist2(q[0], q[1]), dist2(q[3], q[2]));
    const Hmax = Math.max(dist2(q[0], q[3]), dist2(q[1], q[2]));
    let W, H;
    if (Wmax / Hmax >= ratio) { W = Wmax; H = W / ratio; } else { H = Hmax; W = ratio * H; }
    const over = Math.max(W / (1.3 * Wmax), H / (1.3 * Hmax));   // never invent much more detail than was photographed
    if (over > 1) { W /= over; H /= over; }
    return [Math.max(8, Math.round(W)), Math.max(8, Math.round(H))];
  }

  // ------------------------------------------------------------------ edge refinement (full resolution)
  /** Bilinear sample of a one-channel pixel buffer; NaN outside the image (callers test v === v). */
  function bilinear(d, w, h, x, y) {
    if (x < 0 || y < 0 || x > w - 1.001 || y > h - 1.001) return NaN;
    const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i = y0 * w + x0;
    return (d[i] * (1 - fx) + d[i + 1] * fx) * (1 - fy) + (d[i + w] * (1 - fx) + d[i + w + 1] * fx) * fy;
  }

  /** Robust straight-line fit: total least squares, re-weighted 8 times with Tukey's biweight (c = 4.685 x the
   *  median-absolute-deviation scale), so stray points stop pulling the line. Returns {p: a point on the line,
   *  d: unit direction, inl: share of points close to the line, s: residual scale}, or null for under 6 points. */
  function fitLineRobust(pts) {
    if (pts.length < 6) return null;
    let w = new Float64Array(pts.length).fill(1), line = null;
    for (let it = 0; it < 8; it++) {
      let sw = 0, mx = 0, my = 0;
      for (let i = 0; i < pts.length; i++) { sw += w[i]; mx += w[i] * pts[i][0]; my += w[i] * pts[i][1]; }
      if (sw < 1e-9) return null;
      mx /= sw; my /= sw;
      let sxx = 0, sxy = 0, syy = 0;
      for (let i = 0; i < pts.length; i++) { const dx = pts[i][0] - mx, dy = pts[i][1] - my; sxx += w[i] * dx * dx; sxy += w[i] * dx * dy; syy += w[i] * dy * dy; }
      const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
      const dir = [Math.cos(th), Math.sin(th)], nrm = [-dir[1], dir[0]];
      const res = pts.map((p) => (p[0] - mx) * nrm[0] + (p[1] - my) * nrm[1]);
      const s = Math.max(0.35, 1.4826 * median(res.map(Math.abs)));
      const c = 4.685 * s;
      w = Float64Array.from(res, (r) => (Math.abs(r) < c ? (1 - (r / c) ** 2) ** 2 : 0));
      const inl = res.filter((r) => Math.abs(r) < Math.max(2.5 * s, 1.5)).length / pts.length;
      line = { p: [mx, my], d: dir, inl, s };
    }
    return line;
  }

  /** Intersection of two lines given as {p, d}; null when they are nearly parallel. */
  function intersect(l1, l2) {
    const det = l1.d[0] * (-l2.d[1]) - l1.d[1] * (-l2.d[0]);
    if (Math.abs(det) < 1e-9) return null;
    const bx = l2.p[0] - l1.p[0], by = l2.p[1] - l1.p[1];
    const t = (bx * (-l2.d[1]) - by * (-l2.d[0])) / det;
    return [l1.p[0] + t * l1.d[0], l1.p[1] + t * l1.d[1]];
  }

  /** Snap each side of a coarse quad to the strongest nearby edge in the full-res gray image.
   *  Along each side (one sample about every 5 px) it reads the brightness profile across the side, takes the
   *  strongest step within +-radius (favouring the coarse position) to sub-pixel accuracy, fits a robust line through
   *  those points and intersects neighbouring lines. A side with too few or inconsistent edge points keeps its
   *  coarse position, and a corner that would move more than 2.2 x radius stays put.
   *  Returns {quad, refined, moved, sideStats}; sideStats tell analyze() how well each side was confirmed. */
  function refineQuad(gray, q, radius) {
    const d = gray.data, w = gray.cols, h = gray.rows, R = Math.max(4, Math.round(radius));
    const lines = [], sideStats = [];
    for (let i = 0; i < 4; i++) {
      const p0 = q[i], p1 = q[(i + 1) % 4];
      const L = dist2(p0, p1); if (L < 10) return { quad: q, refined: false };
      const dir = [(p1[0] - p0[0]) / L, (p1[1] - p0[1]) / L], nrm = [dir[1], -dir[0]];
      const n = clamp(Math.round(L / 5), 24, 600), pts = [];
      const prof = new Float64Array(2 * R + 3);
      for (let k = 0; k < n; k++) {
        const t = 0.05 + 0.9 * (k / (n - 1));
        const sx = p0[0] + t * (p1[0] - p0[0]), sy = p0[1] + t * (p1[1] - p0[1]);
        let ok = true;
        for (let j = -R - 1; j <= R + 1; j++) {
          let acc = 0, cnt = 0;
          for (let a = -1; a <= 1; a++) {
            const v = bilinear(d, w, h, sx + j * nrm[0] + a * 1.5 * dir[0], sy + j * nrm[1] + a * 1.5 * dir[1]);
            if (v === v) { acc += v; cnt++; }
          }
          if (!cnt) { ok = false; break; }
          prof[j + R + 1] = acc / cnt;
        }
        if (!ok) continue;
        let best = -1, bj = 0, bg = 0;
        for (let j = -R; j <= R; j++) {
          const g = Math.abs(prof[j + R + 2] - prof[j + R]);
          const sc = g * Math.exp(-0.5 * (j / (0.6 * R)) ** 2);
          if (sc > best) { best = sc; bj = j; bg = g; }
        }
        if (bg < 4) continue;
        const gm = Math.abs(prof[bj + R + 1] - prof[bj + R - 1]), gp = Math.abs(prof[bj + R + 3] - prof[bj + R + 1]);
        const den = gm - 2 * bg + gp, off = Math.abs(den) > 1e-9 ? clamp(0.5 * (gm - gp) / den, -0.5, 0.5) : 0;
        pts.push([sx + (bj + off) * nrm[0], sy + (bj + off) * nrm[1]]);
      }
      const line = fitLineRobust(pts);
      sideStats.push({ samples: n, edges: pts.length, inl: line ? line.inl : 0 });
      if (!line || pts.length < 0.3 * n || line.inl < 0.45) {
        lines.push({ p: p0.slice(), d: dir, inl: 0, keep: true });
      } else lines.push(line);
    }
    const out = [];
    for (let i = 0; i < 4; i++) {
      const c = intersect(lines[(i + 3) % 4], lines[i]);
      out.push(c && dist2(c, q[i]) <= 2.2 * R ? c : q[i].slice());
    }
    const moved = out.map((p, i) => dist2(p, q[i]));
    if (!isConvex(out)) return { quad: q, refined: false, sideStats };
    return { quad: out, refined: true, moved, sideStats };
  }

  // ------------------------------------------------------------------ scene analysis
  /** Statistics of a strip round the frame (2% wide) of the small image: its median colour and spread (noise), how
   *  well each side agrees with the median, its brightness, and how even the lighting is across eight background
   *  patches. A flatbed scan has a uniform, evenly lit surround; a phone photo usually does not.
   *  Returns {uniform, bright, dark, median, noise, lum, perSide, spread, flat}. */
  function borderStats(small) {
    const S = scope();
    try {
      const b = S(new cv.Mat()); cv.GaussianBlur(small, b, new cv.Size(5, 5), 1.2);
      const w = b.cols, h = b.rows, d = b.data, s = Math.max(3, Math.round(0.02 * Math.min(w, h)));
      const step = Math.max(1, Math.round(Math.min(w, h) / 400));
      const sides = [[], [], [], []];
      const push = (k, x, y) => { const i = (y * w + x) * 3; sides[k].push([d[i], d[i + 1], d[i + 2]]); };
      for (let y = 0; y < s; y += step) for (let x = 0; x < w; x += step) { push(0, x, y); push(2, x, h - 1 - y); }
      for (let x = 0; x < s; x += step) for (let y = 0; y < h; y += step) { push(3, x, y); push(1, w - 1 - x, y); }
      const all = sides.flat();
      const med = [0, 1, 2].map((c) => median(all.map((p) => p[c])));
      const dist = (p, m) => Math.max(Math.abs(p[0] - m[0]), Math.abs(p[1] - m[1]), Math.abs(p[2] - m[2]));
      const noise = 1.4826 * median(all.map((p) => dist(p, med)));
      const perSide = sides.map((arr) => {
        const m = [0, 1, 2].map((c) => median(arr.map((p) => p[c])));
        return { median: m, frac: arr.filter((p) => dist(p, med) <= Math.max(14, 3 * noise)).length / arr.length, off: dist(m, med) };
      });
      const lum = 0.299 * med[0] + 0.587 * med[1] + 0.114 * med[2];
      const uniform = perSide.every((p) => p.frac >= 0.9 && p.off <= 14);
      // illumination flatness: background-coloured patches at corners and mid-sides (scanners are flat, phones vignette)
      const pw = Math.max(4, Math.round(0.04 * Math.min(w, h))), lums = [];
      for (const [fx, fy] of [[0, 0], [0.5, 0], [1, 0], [1, 0.5], [1, 1], [0.5, 1], [0, 1], [0, 0.5]]) {
        const x0 = Math.round(fx * (w - pw)), y0 = Math.round(fy * (h - pw)), vals = [];
        for (let y = y0; y < y0 + pw; y += 2) for (let x = x0; x < x0 + pw; x += 2) {
          const i = (y * w + x) * 3;
          if (dist([d[i], d[i + 1], d[i + 2]], med) <= Math.max(14, 3 * noise)) vals.push(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
        }
        if (vals.length > 4) lums.push(median(vals));
      }
      const spread = lums.length >= 5 ? Math.max(...lums) - Math.min(...lums) : 99;
      return { uniform, bright: lum >= 175, dark: lum <= 70, median: med, noise, lum, perSide, spread, flat: spread <= 5 };
    } finally { S.free(); }
  }

  /** Separates prints from a uniform background (scanner lid, plain table). Pixels unlike the background colour are
   *  kept when they connect to clearly different "core" pixels (a hysteresis threshold), joined with edges and
   *  cleaned up; each remaining blob becomes a region with shape 'rect' (a rotated rectangle, as on a flatbed),
   *  'persp' (a general quadrilateral, as in a photo) or 'irregular' (its bounding box). Sorted in reading order. */
  function detectFlatbed(small, bs) {
    const S = scope(), regions = [];
    try {
      const w = small.cols, h = small.rows, N = w * h;
      const blur = S(new cv.Mat()); cv.GaussianBlur(small, blur, new cv.Size(5, 5), 1.2);
      const bd = blur.data, [mr, mg, mb] = bs.median;
      const tlo = Math.max(5, Math.round(2.5 * bs.noise + 3)), thi = Math.max(16, Math.round(6 * bs.noise + 8));
      const low = S(new cv.Mat(h, w, cv.CV_8UC1)), core = S(new cv.Mat(h, w, cv.CV_8UC1));
      const ld = low.data, cd = core.data;
      for (let i = 0, j = 0; i < N; i++, j += 3) {
        const dd = Math.max(Math.abs(bd[j] - mr), Math.abs(bd[j + 1] - mg), Math.abs(bd[j + 2] - mb));
        ld[i] = dd > tlo ? 255 : 0; cd[i] = dd > thi ? 255 : 0;
      }
      const g = S(grayOf(blur)), edges = S(new cv.Mat());
      cv.Canny(g, edges, 10, 30);
      cv.bitwise_or(low, edges, low);
      const labels = S(new cv.Mat()), stats = S(new cv.Mat()), cents = S(new cv.Mat());
      const n = cv.connectedComponentsWithStats(low, labels, stats, cents, 8, cv.CV_32S);
      const mask = S(new cv.Mat(h, w, cv.CV_8UC1)), md = mask.data;
      const keep = new Uint8Array(n), lab = labels.data32S, cd2 = core.data;
      for (let i = 0; i < N; i++) if (cd2[i] && lab[i]) keep[lab[i]] = 1;
      for (let i = 0; i < N; i++) md[i] = keep[lab[i]] ? 255 : 0;
      const k = odd(Math.max(3, 0.012 * Math.min(w, h)));
      const ker = S(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(k, k)));
      cv.morphologyEx(mask, mask, cv.MORPH_CLOSE, ker);
      const opk = S(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3)));
      cv.morphologyEx(mask, mask, cv.MORPH_OPEN, opk);
      const cs = S(new cv.MatVector()), hier = S(new cv.Mat());
      cv.findContours(mask, cs, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
      for (let i = 0; i < cs.size(); i++) {
        const c = cs.get(i);
        const area = cv.contourArea(c);
        if (area < 0.012 * N || area > 0.97 * N) { c.delete(); continue; }
        const hull = new cv.Mat(); cv.convexHull(c, hull, false, true);
        const hullArea = cv.contourArea(hull);
        const rr = cv.minAreaRect(hull);
        const rectArea = rr.size.width * rr.size.height;
        const rectangularity = hullArea / Math.max(1, rectArea);
        // general 4-gon (perspective) versus rotated rectangle (flatbed)
        let q4 = null; const peri = cv.arcLength(hull, true);
        for (const eps of [0.01, 0.02, 0.03, 0.05]) {
          const ap = new cv.Mat(); cv.approxPolyDP(hull, ap, eps * peri, true);
          const rows = ap.rows; if (rows === 4) q4 = orderQuad(matPoints(ap)); ap.delete();
          if (rows <= 4) break;
        }
        let quad, shape;
        const angDev = q4 && isConvex(q4) ? Math.max(...interiorAngles(q4).map((a) => Math.abs(a - 90))) : 0;
        const fit4 = q4 ? Math.min(polyArea(q4), hullArea) / Math.max(polyArea(q4), hullArea) : 0;
        if (q4 && isConvex(q4) && angDev > 2.0 && fit4 >= rectangularity - 0.002) { quad = q4; shape = 'persp'; }
        else if (rectangularity >= 0.9) { quad = orderQuad(rotatedRectCorners(rr)); shape = 'rect'; }
        else if (q4 && isConvex(q4) && fit4 >= 0.92) { quad = q4; shape = 'persp'; }
        else { const br = cv.boundingRect(c); quad = [[br.x, br.y], [br.x + br.width, br.y], [br.x + br.width, br.y + br.height], [br.x, br.y + br.height]]; shape = 'irregular'; }
        regions.push({ quad, conf: clamp(0.5 + 0.5 * (Math.max(rectangularity, fit4) - 0.8) / 0.2, 0, 1), source: 'segment', shape, rectangularity, angDev });
        hull.delete(); c.delete();
      }
      regions.sort((a, b) => {
        const ay = Math.min(...a.quad.map((p) => p[1])), by = Math.min(...b.quad.map((p) => p[1]));
        if (Math.abs(ay - by) > 0.1 * h) return ay - by;
        return Math.min(...a.quad.map((p) => p[0])) - Math.min(...b.quad.map((p) => p[0]));
      });
      return regions;
    } finally { S.free(); }
  }

  /** Turns each large contour of a binary mask into a four-corner candidate: its convex hull is simplified with a
   *  growing tolerance until it has four corners (or fewer, then it is dropped). Pushes {quad, tag} onto out. */
  function quadCandidatesFromContours(binary, minArea, out, tag) {
    const cs = new cv.MatVector(), hier = new cv.Mat();
    cv.findContours(binary, cs, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
    for (let i = 0; i < cs.size(); i++) {
      const c = cs.get(i);
      if (cv.contourArea(c) >= minArea) {
        const hull = new cv.Mat(); cv.convexHull(c, hull, false, true);
        const peri = cv.arcLength(hull, true);
        for (const eps of [0.008, 0.015, 0.025, 0.04, 0.06]) {
          const ap = new cv.Mat(); cv.approxPolyDP(hull, ap, eps * peri, true);
          const rows = ap.rows;
          if (rows === 4) out.push({ quad: orderQuad(matPoints(ap)), tag });
          ap.delete();
          if (rows <= 4) break;
        }
        hull.delete();
      }
      c.delete();
    }
    cs.delete(); hier.delete();
  }

  /** Background ("table") likelihood per pixel: colour-histogram back-projection of the frame border.
   *  Colours in a 3% strip round the frame are counted in a 16x16x16 histogram, spread a little to neighbouring
   *  bins and scaled by the 90th percentile. Returns {P: 0..1 per pixel, w, h}. */
  function tableProb(small) {
    const S = scope();
    try {
      const b = S(new cv.Mat()); cv.GaussianBlur(small, b, new cv.Size(7, 7), 2.0);
      const w = b.cols, h = b.rows, d = b.data, N = w * h, s = Math.max(3, Math.round(0.03 * Math.min(w, h)));
      const B = 16, H3 = new Float32Array(B * B * B);
      const bin = (i) => ((d[i] >> 4) * B + (d[i + 1] >> 4)) * B + (d[i + 2] >> 4);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        if (y < s || y >= h - s || x < s || x >= w - s) H3[bin((y * w + x) * 3)]++;
      }
      // spread each count over neighbouring bins so unseen-but-similar colours still count as table
      const Hs = new Float32Array(B * B * B);
      for (let r = 0; r < B; r++) for (let g = 0; g < B; g++) for (let bb = 0; bb < B; bb++) {
        let acc = 0;
        for (let dr = -1; dr <= 1; dr++) for (let dg = -1; dg <= 1; dg++) for (let db = -1; db <= 1; db++) {
          const rr = r + dr, gg = g + dg, b2 = bb + db;
          if (rr < 0 || gg < 0 || b2 < 0 || rr >= B || gg >= B || b2 >= B) continue;
          acc += H3[(rr * B + gg) * B + b2] * (dr || dg || db ? 0.35 : 1);
        }
        Hs[(r * B + g) * B + bb] = acc;
      }
      const vals = Array.from(Hs).filter((v) => v > 0).sort((a, c) => a - c);
      const ref = vals.length ? vals[Math.floor(0.9 * (vals.length - 1))] : 1;
      const P = new Float32Array(N);
      for (let p = 0, i = 0; p < N; p++, i += 3) P[p] = Math.min(1, Hs[bin(i)] / ref);
      return { P, w, h };
    } finally { S.free(); }
  }

  /** Scores a candidate print outline on the small image, or returns null for an implausible shape: area outside
   *  6-98.5% of the frame, a corner outside 40-140 degrees, a side under 10% of the short side, opposite sides more
   *  than 2.6x apart, or a side running along the frame edge. The score mixes how much of each side lies on a strong
   *  edge across it (mean and weakest side), the colour contrast across the sides, and how much more table-like the
   *  outside is than the inside; quads under 20% of the frame are scaled down.
   *  Returns {score, area, supMean, supMin, con, table}. */
  function scoreQuad(q, gx, gy, img3, W, H, magTau, tp) {
    const area = polyArea(q) / (W * H);
    if (area < 0.06 || area > 0.985 || !isConvex(q)) return null;
    const ang = interiorAngles(q);
    if (ang.some((a) => a < 40 || a > 140)) return null;
    const sides = [0, 1, 2, 3].map((i) => dist2(q[i], q[(i + 1) % 4]));
    if (Math.min(...sides) < 0.1 * Math.min(W, H)) return null;
    if (Math.max(sides[0], sides[2]) / Math.min(sides[0], sides[2]) > 2.6) return null;
    if (Math.max(sides[1], sides[3]) / Math.min(sides[1], sides[3]) > 2.6) return null;
    const gxd = gx.data32F, gyd = gy.data32F, id = img3.data;
    const sup = [], con = [], tab = [];
    let borderHug = 0;
    for (let i = 0; i < 4; i++) {
      const p0 = q[i], p1 = q[(i + 1) % 4], L = sides[i];
      const dir = [(p1[0] - p0[0]) / L, (p1[1] - p0[1]) / L], nrm = [dir[1], -dir[0]];
      let hit = 0, tot = 0, cIn = [0, 0, 0], cOut = [0, 0, 0], cn = 0, hug = 0, pIn = 0, pOut = 0;
      const n = 48;
      for (let k = 0; k < n; k++) {
        const t = 0.08 + 0.84 * k / (n - 1);
        const x = p0[0] + t * (p1[0] - p0[0]), y = p0[1] + t * (p1[1] - p0[1]);
        if (x < 3 || y < 3 || x > W - 4 || y > H - 4) hug++;
        tot++;
        let ok = false;
        for (let j = -2; j <= 2 && !ok; j++) {
          const xx = Math.round(x + j * nrm[0]), yy = Math.round(y + j * nrm[1]);
          if (xx < 1 || yy < 1 || xx >= W - 1 || yy >= H - 1) continue;
          const o = yy * W + xx, a = gxd[o], b = gyd[o], m = Math.hypot(a, b);
          if (m >= magTau && Math.abs(a * nrm[0] + b * nrm[1]) >= 0.72 * m) ok = true;
        }
        if (ok) hit++;
        const off = 5;
        const xi = Math.round(x - off * nrm[0]), yi = Math.round(y - off * nrm[1]);
        const xo = Math.round(x + off * nrm[0]), yo = Math.round(y + off * nrm[1]);
        if (xi >= 0 && yi >= 0 && xi < W && yi < H && xo >= 0 && yo >= 0 && xo < W && yo < H) {
          const ii = (yi * W + xi) * 3, oo = (yo * W + xo) * 3;
          for (let c = 0; c < 3; c++) { cIn[c] += id[ii + c]; cOut[c] += id[oo + c]; }
          if (tp) { pIn += tp.P[yi * W + xi]; pOut += tp.P[yo * W + xo]; }
          cn++;
        }
      }
      if (hug > 0.5 * n) borderHug++;
      sup.push(hit / tot);
      con.push(cn ? Math.hypot(cIn[0] - cOut[0], cIn[1] - cOut[1], cIn[2] - cOut[2]) / cn : 0);
      tab.push(cn ? (pOut - pIn) / cn : 0);
    }
    if (borderHug) return null;
    const supMean = sup.reduce((a, b) => a + b, 0) / 4, supMin = Math.min(...sup);
    const conN = clamp(con.reduce((a, b) => a + b, 0) / 4 / 45, 0, 1);
    const T = tp ? clamp(tab.reduce((a, b) => a + b, 0) / 4, 0, 1) : 0.5;
    const areaW = clamp((area - 0.06) / 0.14, 0, 1);
    const score = areaW * (0.38 * supMean + 0.22 * supMin + 0.15 * conN + 0.25 * T);
    return { score, area, supMean, supMin, con: conN, table: T };
  }

  /** Finds the most likely print outline in a phone photo. Candidates come from several detectors: Canny edges at
   *  four threshold pairs, Otsu brightness segmentation (both ways round), "not table" masks from tableProb and,
   *  only when nothing else scores 0.8, GrabCut. They are scored with scoreQuad and near-duplicates dropped; an
   *  enclosing candidate that is nearly as good wins (the outer edge of a bordered print rather than its picture).
   *  opts.skipGrabCut turns GrabCut off. Returns {best, candidates (up to 8), magTau}. */
  function detectPhoneQuad(small, tp, opts = {}) {
    const S = scope();
    try {
      const W = small.cols, H = small.rows, A = W * H;
      const gray = S(grayOf(small)), blur = S(new cv.Mat());
      cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 1.4);
      const gx = S(new cv.Mat()), gy = S(new cv.Mat());
      cv.Sobel(blur, gx, cv.CV_32F, 1, 0, 3); cv.Sobel(blur, gy, cv.CV_32F, 0, 1, 3);
      const mags = []; const gxd = gx.data32F, gyd = gy.data32F;
      for (let i = 0; i < gxd.length; i += 7) mags.push(Math.hypot(gxd[i], gyd[i]));
      const magTau = clamp(2.2 * median(mags), 22, 90);
      const cands = [];
      const hist = new Float64Array(256); const bd = blur.data; for (let i = 0; i < bd.length; i++) hist[bd[i]]++;
      const med = histPercentile(hist, bd.length, 0.5);
      const pairs = [[Math.max(8, 0.4 * med), Math.max(24, 1.0 * med)], [20, 60], [45, 130], [10, 30]];
      const edges = S(new cv.Mat()), closed = S(new cv.Mat());
      const k3 = S(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3)));
      for (const [lo, hi] of pairs) {
        cv.Canny(blur, edges, lo, hi);
        cv.morphologyEx(edges, closed, cv.MORPH_CLOSE, k3, new cv.Point(-1, -1), 2);
        quadCandidatesFromContours(closed, 0.05 * A, cands, `canny${Math.round(lo)}`);
      }
      // brightness segmentation (white-bordered prints on dark tables and vice versa)
      const th = S(new cv.Mat());
      cv.threshold(blur, th, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
      const k7 = S(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(7, 7)));
      cv.morphologyEx(th, th, cv.MORPH_OPEN, k7);
      quadCandidatesFromContours(th, 0.05 * A, cands, 'otsu+');
      cv.bitwise_not(th, th);
      quadCandidatesFromContours(th, 0.05 * A, cands, 'otsu-');
      // "not table" segmentation from the border colour model (textured tables)
      if (tp) {
        const nt = S(new cv.Mat(H, W, cv.CV_8UC1));
        for (const thr of [0.06, 0.15]) {
          const nd = nt.data;
          for (let i = 0; i < A; i++) nd[i] = tp.P[i] < thr ? 255 : 0;
          cv.morphologyEx(nt, nt, cv.MORPH_OPEN, k3, new cv.Point(-1, -1), 2);
          const kc = S(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(odd(0.02 * Math.min(W, H)), odd(0.02 * Math.min(W, H)))));
          cv.morphologyEx(nt, nt, cv.MORPH_CLOSE, kc);
          quadCandidatesFromContours(nt, 0.05 * A, cands, `table${thr}`);
        }
      }

      const scoreAll = (list) => { const out = []; for (const c of list) { const sc = scoreQuad(c.quad, gx, gy, small, W, H, magTau, tp); if (sc) out.push({ ...c, ...sc }); } return out; };
      let scored = scoreAll(cands);
      // GrabCut colour segmentation is the slowest detector (about a second in this engine), so it runs only when
      // edges and brightness found no clear print. Reduced copy: prints are usually away from the frame edge.
      if (!opts.skipGrabCut && scored.reduce((m, c) => Math.max(m, c.score), 0) < 0.8) {
        try {
          const g = S(resizeMax(small, 320).mat), gs = g.cols / W;
          const mask = S(new cv.Mat()), bgd = S(new cv.Mat()), fgd = S(new cv.Mat());
          const ins = Math.round(0.04 * Math.min(g.cols, g.rows));
          // GrabCut seeds its colour models from OpenCV's global random generator: reseed so a photo comes out the
          // same whatever the engine processed before it (batches are split across engines)
          if (cv.setRNGSeed) cv.setRNGSeed(20260611);
          cv.grabCut(g, mask, new cv.Rect(ins, ins, g.cols - 2 * ins, g.rows - 2 * ins), bgd, fgd, 2, cv.GC_INIT_WITH_RECT);
          const fg = S(new cv.Mat(g.rows, g.cols, cv.CV_8UC1)); const mdd = mask.data, fd = fg.data;
          for (let i = 0; i < fd.length; i++) fd[i] = (mdd[i] === 1 || mdd[i] === 3) ? 255 : 0;
          cv.morphologyEx(fg, fg, cv.MORPH_OPEN, k3, new cv.Point(-1, -1), 2);
          const gc = [];
          quadCandidatesFromContours(fg, 0.05 * g.cols * g.rows, gc, 'grabcut');
          scored = scored.concat(scoreAll(gc.map((c) => ({ quad: scaleQuad(c.quad, 1 / gs), tag: c.tag }))));
        } catch (e) { /* grabCut unavailable in this build: skip */ }
      }
      // de-duplicate near-identical quads (keep best score)
      scored.sort((a, b) => b.score - a.score);
      const uniq = [];
      for (const c of scored) if (!uniq.some((u) => c.quad.every((p, i) => dist2(p, u.quad[i]) < 0.015 * Math.max(W, H)))) uniq.push(c);
      let best = uniq[0] || null;
      if (best) {
        // prefer an enclosing quad (outer print edge vs inner image edge) when it is nearly as well supported
        let changed = true;
        while (changed) {
          changed = false;
          for (const c of uniq) {
            if (c === best || c.area < best.area * 1.06) continue;
            if (best.quad.every((p) => pointInQuad(p, c.quad)) && c.score >= 0.8 * best.score && c.supMin >= 0.5) { best = c; changed = true; break; }
          }
        }
      }
      return { best, candidates: uniq.slice(0, 8), magTau };
    } finally { S.free(); }
  }

  /** For prints that run off the frame: from each frame edge that is dark (album page), walk inward along
   *  row/column brightness profiles until the rows are print, then inset a little to clear deckled scallops.
   *  Returns {quad, sides, area} on the small image, or null when no edge qualifies or under 40% would remain. */
  function trimMargins(small) {
    const S = scope();
    try {
      const W = small.cols, H = small.rows;
      const g = S(grayOf(small)), b = S(new cv.Mat()); cv.GaussianBlur(g, b, new cv.Size(5, 5), 1.4);
      const d = b.data;
      const hist = new Float64Array(256);
      for (let y = Math.round(0.3 * H); y < 0.7 * H; y += 2) for (let x = Math.round(0.3 * W); x < 0.7 * W; x += 2) hist[d[y * W + x]]++;
      const tot = hist.reduce((a, v) => a + v, 0), printLvl = histPercentile(hist, tot, 0.5);
      // profile value at offset k from side `side`: fraction of dark pixels across the central 80% of that row/col
      const darkFrac = (side, k, thr) => {
        let dark = 0, n = 0;
        const len = side % 2 === 0 ? W : H;
        for (let t = Math.round(0.1 * len); t < 0.9 * len; t += 2) {
          const x = side === 0 ? t : side === 1 ? W - 1 - k : side === 2 ? t : k;
          const y = side === 0 ? k : side === 1 ? t : side === 2 ? H - 1 - k : t;
          if (d[y * W + x] < thr) dark++; n++;
        }
        return dark / n;
      };
      const offs = [0, 0, 0, 0];
      for (let side = 0; side < 4; side++) {
        const depth = side % 2 === 0 ? H : W, edgeLvl = (() => { let a = 0, c = 0; const len = side % 2 === 0 ? W : H;
          for (let k = 0; k < Math.max(2, Math.round(0.012 * depth)); k++) for (let t = Math.round(0.1 * len); t < 0.9 * len; t += 3) {
            const x = side === 0 ? t : side === 1 ? W - 1 - k : side === 2 ? t : k, y = side === 0 ? k : side === 1 ? t : side === 2 ? H - 1 - k : t;
            a += d[y * W + x]; c++; } return a / c; })();
        if (edgeLvl > 95 || printLvl - edgeLvl < 45) continue;           // this edge is not a dark album/background band
        const thr = edgeLvl + 0.5 * (printLvl - edgeLvl);
        let k = 0, maxK = Math.round(0.3 * depth);
        while (k < maxK && darkFrac(side, k, thr) > 0.12) k++;
        if (k >= maxK || k < 2) continue;
        // transition width: from first mostly-print row back to last mostly-dark row -> inset past the scallops
        let k0 = k; while (k0 > 0 && darkFrac(side, k0, thr) < 0.6) k0--;
        if (k - k0 > 0.05 * depth) continue;                         // wavy transition (horizon, silhouette): not an album edge
        // a print edge shows paper just inside the cut (white/cream border), not scene content
        let paperN = 0, paperT = 0; const len = side % 2 === 0 ? W : H, kk = k + Math.round(0.012 * depth);
        for (let t = Math.round(0.1 * len); t < 0.9 * len; t += 3) {
          const x = side === 0 ? t : side === 1 ? W - 1 - kk : side === 2 ? t : kk, y = side === 0 ? kk : side === 1 ? t : side === 2 ? H - 1 - kk : t;
          if (x < 0 || y < 0 || x >= W || y >= H) continue;
          const i = (y * W + x) * 3, sd = small.data, mx = Math.max(sd[i], sd[i + 1], sd[i + 2]), mn = Math.min(sd[i], sd[i + 1], sd[i + 2]);
          if (d[y * W + x] > 140 && mx - mn < 70) paperN++; paperT++;
        }
        if (paperN < 0.6 * paperT) continue;
        offs[side] = k + Math.max(2, Math.round(0.5 * (k - k0))) + Math.round(0.008 * depth);
      }
      if (!offs.some(Boolean)) return null;
      const q = [[offs[3], offs[0]], [W - offs[1], offs[0]], [W - offs[1], H - offs[2]], [offs[3], H - offs[2]]];
      const area = polyArea(q) / (W * H);
      if (area < 0.4) return null;
      return { quad: q, sides: offs, area };
    } finally { S.free(); }
  }

  // ------------------------------------------------------------------ session (holds the decoded source)
  /** One decoded photo: the full-resolution RGB Mat plus working copies built on first use (a 1000 px copy for
   *  detection and a lightly blurred grey copy for edge refinement), and the checkpoint of the last render (see
   *  render). Call dispose() to free the engine memory;
   *  worker.js keeps a small most-recently-used set of sessions. */
  class Session {
    constructor(img) {
      if (!cv) throw new Error('FixerPipeline.init(cv) first');
      this.src = toRGB(img);
      this.width = this.src.cols; this.height = this.src.rows;
      this._small = null; this._gray = null; this._point = null;
    }
    // frees every Mat this session holds; safe to call twice
    dispose() { this.forget(); for (const k of ['src', '_small', '_gray']) if (this[k]) { try { this[k].delete(); } catch (e) {} this[k] = null; } }
    // drops the render checkpoint
    forget() { if (this._point) { this._point.mat.delete(); this._point = null; } }
    // 1000 px working copy for detection; this._sscale = small size / full size
    small() { if (!this._small) { const r = resizeMax(this.src, 1000); this._small = r.mat; this._sscale = r.scale; } return this._small; }
    // full-resolution grey, blurred 3x3 (sigma 0.8), for sub-pixel edge refinement
    gray() { if (!this._gray) { this._gray = grayOf(this.src); cv.GaussianBlur(this._gray, this._gray, new cv.Size(3, 3), 0.8); } return this._gray; }

    /** Decides what to crop. opts.mode: 'auto' | 'phone' | 'scan' | 'cropped'.
     *  Returns {width, height, scene ('flatbed' | 'phone' | 'full'), regions, border, notes, ms}. Each region is
     *  {quad (full-resolution corners TL, TR, BR, BL), kind ('scan' | 'phone' | 'full'), source (which detector),
     *  conf, ...}. A region with imageArea: true is the picture inside a print's border or album band, with the
     *  outline it came from kept in `outer` so the interface can switch the border crop off again.
     *  Order of decisions:
     *   1. mode 'cropped': the whole photo.
     *   2. mode 'scan', or a uniform, flat, very bright or very dark surround with only rectangular blobs: every blob
     *      is a print (flatbed scan).
     *   3. Otherwise a phone photo: blobs on a plain table are verified like phone outlines; failing that, the best
     *      phone outline is used if confirm() accepts it; failing that, dark album or table margins are trimmed;
     *      failing that, the whole photo is kept.
     *   4. A print that was not cut out whole (trimmed or full) is cropped to the picture inside its paper border.
     *  notes are plain-language messages for the user. */
    analyze(opts = {}) {
      const t0 = Date.now(), mode = opts.mode || 'auto', notes = [];
      const small = this.small(), s = this._sscale, W = this.width, H = this.height;
      const full = { quad: [[0, 0], [W, 0], [W, H], [0, H]], conf: 0, source: 'full', kind: 'full' };
      let scene = 'full', regions = [];
      // statistics of the surround, and on a uniform surround the blobs that stand out from it
      const bs = borderStats(small);
      const seg = bs.uniform && mode !== 'cropped' ? detectFlatbed(small, bs) : [];
      const allRect = seg.length > 0 && seg.every((r) => r.shape !== 'persp');
      // flatbed scan: uniform, evenly lit, very bright or very dark surround, and only rectangular blobs
      const scanLike = bs.uniform && (bs.bright || bs.dark) && bs.flat && allRect;
      const diagFull = Math.hypot(W, H);
      // A print's outline encloses its own paper border, so a shape found inside the framed picture of the photo is part
      // of the scene (a window, a frame on a wall). borderLinesOfFrame() finds the frame's border lines once;
      // insidePicture(q) is true when q sits inside that framed picture.
      let framePQ, frameBL;
      const borderLinesOfFrame = () => { if (frameBL === undefined) frameBL = findBorderLines(this.src); return frameBL; };
      const insidePicture = (q) => {
        if (polyArea(q) >= 0.7 * W * H) return false;      // passes the size test below whatever the frame: skip the search
        if (framePQ === undefined) {
          const bl = borderLinesOfFrame();
          framePQ = bl && bl.sides.some((c) => c && c.kind === 'paper') ? pictureQuad(bl, W, H) : null;
        }
        if (!framePQ || polyArea(q) >= 0.7 * polyArea(framePQ.quad)) return false;
        // a real outline contains the framed picture; allow a little slack for corner refinement
        const cx = q.reduce((a, p) => a + p[0], 0) / 4, cy = q.reduce((a, p) => a + p[1], 0) / 4;
        const big = q.map((p) => [cx + 1.04 * (p[0] - cx), cy + 1.04 * (p[1] - cy)]);
        return framePQ.quad.filter((p) => pointInQuad(p, big)).length < 3;
      };
      // A refined outline is accepted only when it is plausible, not inside the picture, and its sides were confirmed as
      // straight edges at full resolution: all four, or three when the score is at least 0.7 or the unconfirmed side
      // runs along the frame edge (a print touching the edge of the photo).
      const confirm = (ref, score) => {
        if (!plausibleQuad(ref.quad) || insidePicture(ref.quad)) return false;
        if (!ref.refined || !ref.sideStats) return score >= 0.8;
        const okSide = ref.sideStats.map((t) => t.edges >= 0.5 * t.samples && t.inl >= 0.6);
        const good = okSide.filter(Boolean).length;
        if (good === 4 || (good === 3 && score >= 0.7)) return true;
        if (good !== 3) return false;
        const k = okSide.indexOf(false), a = ref.quad[k], b = ref.quad[(k + 1) % 4];
        const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        const edgeDist = Math.min(mid[0] / W, (W - mid[0]) / W, mid[1] / H, (H - mid[1]) / H);
        return edgeDist < 0.04;
      };
      // 1. Already cropped: keep the whole photo.
      if (mode === 'cropped') { regions = [full]; notes.push('Treated as already cropped.'); }
      // 2. Flatbed scan: each blob is a print; corners are refined at full resolution unless the shape is irregular.
      else if (mode === 'scan' || (mode === 'auto' && scanLike)) {
        scene = 'flatbed';
        regions = seg.map((r) => {
          const q = scaleQuad(r.quad, 1 / s);
          const ref = r.shape !== 'irregular' ? refineQuad(this.gray(), q, Math.max(6, 3.5 / s)) : { quad: q, refined: false };
          return { ...r, quad: ref.quad, refined: ref.refined, kind: 'scan', source: 'flatbed' };
        });
        if (!regions.length) { regions = [{ ...full, kind: 'scan' }]; notes.push('Could not separate the prints from the scanner background, so the whole scan was kept. Use Crop to set the corners yourself.'); }
      } else {
        // 3. Phone photo, or anything else: look for the print outline against the table.
        const tp = tableProb(small);
        if (seg.length) {
          // plain table: background segmentation already isolates the prints; verify each like a phone quad
          const S = scope();
          try {
            const g = S(grayOf(small)), b = S(new cv.Mat()); cv.GaussianBlur(g, b, new cv.Size(5, 5), 1.4);
            const gx = S(new cv.Mat()), gy = S(new cv.Mat());
            cv.Sobel(b, gx, cv.CV_32F, 1, 0, 3); cv.Sobel(b, gy, cv.CV_32F, 0, 1, 3);
            for (const r of seg.filter((x) => x.shape !== 'irregular')) {
              const sc = scoreQuad(r.quad, gx, gy, small, small.cols, small.rows, 22, tp);
              if (!sc || sc.score < 0.45) continue;
              const q = scaleQuad(r.quad, 1 / s);
              const ref = refineQuad(this.gray(), q, Math.max(8, 0.012 * diagFull));
              if (!confirm(ref, sc.score)) continue;
              regions.push({ quad: ref.quad, conf: clamp(sc.score, 0, 1), source: 'segment', kind: 'phone', refined: ref.refined, coarse: q, smallQuad: r.quad, score: sc.score });
            }
          } finally { S.free(); }
          if (regions.length === 1) {
            // one print found this way may be the picture inside a bordered print: prefer an enclosing outline that is
            // nearly as well supported
            const det = detectPhoneQuad(small, tp), r0 = regions[0];
            const enc = det.candidates.filter((c) => c.area > polyArea(r0.smallQuad) / (small.cols * small.rows) * 1.04
              && r0.smallQuad.every((p) => pointInQuad(p, c.quad)) && c.score >= 0.8 * r0.score && c.supMin >= 0.5)
              .sort((a, b) => b.area - a.area)[0];
            if (enc) {
              const q = scaleQuad(enc.quad, 1 / s), ref = refineQuad(this.gray(), q, Math.max(8, 0.012 * diagFull));
              if (confirm(ref, enc.score)) regions[0] = { quad: ref.quad, conf: clamp(enc.score, 0, 1), source: enc.tag + '+outer', kind: 'phone', refined: ref.refined, coarse: q };
            }
          }
        }
        if (!regions.length) {
          // when the framed picture of a single print fills most of the photo (an album print shot close up),
          // there is no whole print on a background to segment, so the slow colour segmentation is skipped
          const fbl = borderLinesOfFrame();
          const fpq = fbl && fbl.sides.some((c) => c && c.kind === 'paper') ? pictureQuad(fbl, W, H) : null;
          const det = detectPhoneQuad(small, tp, { skipGrabCut: !!fpq && polyArea(fpq.quad) >= 0.75 * W * H });
          let ok = false;
          if (det.best && det.best.score >= 0.5) {
            const q = scaleQuad(det.best.quad, 1 / s);
            const ref = refineQuad(this.gray(), q, Math.max(8, 0.012 * diagFull));
            if (confirm(ref, det.best.score)) {
              ok = true;
              regions = [{ quad: ref.quad, conf: clamp(det.best.score, 0, 1), source: det.best.tag, kind: 'phone', refined: ref.refined, coarse: q }];
            } else notes.push('The print edges were not clear enough to crop safely, so the whole photo was kept. Use Crop to set the corners yourself.');
          }
          if (!ok) {
            // no outline good enough: trim dark album or table margins if there are any, else keep the whole photo
            const tm = trimMargins(small);
            if (tm) {
              regions = [{ quad: scaleQuad(tm.quad, 1 / s), conf: 0.5, source: 'trim', kind: 'phone', partial: true }];
              notes.push('Print runs off the frame; trimmed the visible album/table margins only.');
            } else {
              regions = [{ ...full, kind: mode === 'phone' ? 'phone' : 'full' }];
              if (!notes.length) notes.push(det.best ? 'The print edges were not clear enough to crop safely, so the whole photo was kept. Use Crop to set the corners yourself.' : 'No print edges were found, so the whole photo was kept. Use Crop to set the corners yourself.');
            }
          }
        }
        // prints that were not cut out whole: crop to the picture inside any paper border or album band
        if (regions.length === 1 && (regions[0].source === 'trim' || regions[0].source === 'full')) {
          const r0 = regions[0], xs = r0.quad.map((p) => p[0]), ys = r0.quad.map((p) => p[1]);
          const bx = clamp(Math.floor(Math.min(...xs)), 0, W - 8), by = clamp(Math.floor(Math.min(...ys)), 0, H - 8);
          const bw = clamp(Math.ceil(Math.max(...xs)) - bx, 8, W - bx), bh = clamp(Math.ceil(Math.max(...ys)) - by, 8, H - by);
          let bl = null;
          if (bx === 0 && by === 0 && bw === W && bh === H) bl = borderLinesOfFrame();          // same image: reuse
          else { const roi = this.src.roi(new cv.Rect(bx, by, bw, bh)); try { bl = findBorderLines(roi); } finally { roi.delete(); } }
          const pq = bl && bl.sides.some(Boolean) ? pictureQuad(bl, bw, bh) : null;
          if (pq) {
            regions = [{ quad: pq.quad.map(([x, y]) => [x + bx, y + by]), conf: 0.6, source: 'border', kind: 'phone', partial: true, imageArea: true,
              tilt: +pq.phi.toFixed(2), sides: bl.sides.map((c) => (c ? c.kind : null)),
              outer: { quad: r0.quad, kind: r0.kind, source: r0.source, conf: r0.conf, partial: !!r0.partial } }];
            notes.length = 0;
          }
        }
        if (regions.some((r) => r.kind === 'phone' && r.source !== 'full')) scene = 'phone';
      }
      // a colour negative is only suggested, never assumed: the user switches the Film negative setting
      if (regions.length === 1 && looksLikeColourNegative(small, regions[0].quad.map(([x, y]) => [x * s, y * s])))
        notes.push('This looks like a colour negative. Open Fine-tune this photo and set Film negative to Colour negative.');
      return { width: W, height: H, scene, regions, border: bs, notes, ms: Date.now() - t0 };
    }

    /** Render one region with the given settings. Returns {image, info}.
     *  Missing settings fall back to DEFAULTS. image is RGBA; info.steps lists what was applied, in order, info.ms
     *  the time per stage, and the other info fields carry the measurements behind the interface's "What was done
     *  to this photo" list. debug = true also returns the dust mask (used by the tests).
     *  The picture after the early stages is kept as a checkpoint, so an edit to the marks, colour or finishing starts
     *  there and skips the slow half of the work. The result is the same either way (tests/edge_cases.test.js). */
    render(region, settings = {}, debug = false) {
      const st = { ...DEFAULTS, ...settings }, S = scope();
      // records how long a stage took, in info.ms
      const tick = (k, t) => { info.ms[k] = Date.now() - t; };
      let info = { steps: [], ms: {} };
      try {
        const key = JSON.stringify([region.quad, region.kind, region.source, !!region.partial, !!region.imageArea, EARLY.map((k) => st[k])]);
        let rect, border, halftone;
        if (!debug && this._point && this._point.key === key) {
          ({ border, halftone } = this._point); info = JSON.parse(this._point.info); rect = S(copyOf(this._point.mat));
        } else {
          ({ rect, border, halftone } = this._early(region, st, info, S, debug));
          if (!debug) { this.forget(); this._point = { key, mat: copyOf(rect), border, halftone, info: JSON.stringify(info) }; }
        }

        let t = Date.now();
        // 8. Quarter turns, then the marks the user tapped in the Spots view (placed on the turned picture).
        if (st.rotate) { rect = turn(rect, st.rotate, S); info.steps.push('rotate'); }
        if (Array.isArray(st.spots) && st.spots.length) {
          const n = healSpots(rect, st.spots);
          if (n) { info.spots = n; info.steps.push('spots'); }
          tick('spots', t);
        }

        t = Date.now();
        // 9. Colour and tone. The white border is the paper-white reference only while it is still in the picture.
        const cres = restoreColor(rect, st, border);
        cres.halftonePeriod = halftone ? halftone.period : 0;
        info.color = cres; info.steps.push(cres.mono ? 'mono' : 'colour');
        tick('color', t);

        t = Date.now();
        // 10. Lab finishing: denoise, local contrast, brightness, vibrance, sharpening, and the print's tone put back.
        finishLab(rect, st, cres);
        delete cres.toneTable; if (cres.tint) delete cres.tint.curve;   // large tables stay in the engine
        info.steps.push('finish');
        tick('finish', t);

        const image = toImageData(rect);
        info.size = [image.width, image.height];
        return { image, info };
      } finally { S.free(); }
    }

    /** The plain "before" picture for a render: nothing corrected, but cropped, squared up and turned exactly like the
     *  result, whose info and settings are given, so a before/after slider lines up. A negative is shown as its plain
     *  inversion. At most maxSide pixels on the long side. */
    before(region, info, settings, maxSide) {
      const S = scope();
      try {
        const { size: [ow, oh], box: [x0, y0, x1, y1] } = info.frame, s = Math.min(1, maxSide / Math.max(x1 - x0, y1 - y0));
        // shrinking by more than about half in one warp would skip pixels: start from a half-size copy
        const f = s < 0.6 ? 0.5 : 1; let src = this.src;
        if (f < 1) { src = S(new cv.Mat()); cv.resize(this.src, src, new cv.Size(0, 0), f, f, cv.INTER_AREA); }
        const q = region.quad.map((p) => [f * clamp(p[0], 0, this.width), f * clamp(p[1], 0, this.height)]);
        const to = [[0, 0], [ow, 0], [ow, oh], [0, oh]].map(([x, y]) => [(x - x0) * s, (y - y0) * s]);
        const M = S(cv.getPerspectiveTransform(S(cv.matFromArray(4, 1, cv.CV_32FC2, q.flat())), S(cv.matFromArray(4, 1, cv.CV_32FC2, to.flat()))));
        let out = S(new cv.Mat());
        cv.warpPerspective(src, out, M, new cv.Size(Math.max(1, Math.round((x1 - x0) * s)), Math.max(1, Math.round((y1 - y0) * s))), cv.INTER_LINEAR, cv.BORDER_REPLICATE);
        if (info.negative) applyNegative(out, info.negative);
        if (settings.rotate) out = turn(out, settings.rotate, S);
        return toImageData(out);
      } finally { S.free(); }
    }

    /** Stages 1 to 7 of render(): everything up to dust and scratches. Adds to info, and collects its Mats in scope S.
     *  Returns {rect: the picture so far, border: the print's white border while it is still in the picture (or null),
     *  halftone: the screen that was removed (or null)}. Of the settings it may use only EARLY. info.frame records which
     *  part of the squared-up print was kept, for before(). */
    _early(region, st, info, S, debug) {
      const tick = (k, t) => { info.ms[k] = Date.now() - t; };
      const W = this.width, H = this.height;
      let t = Date.now();
      // 1. Rectify: warp the quad to an upright rectangle. The shape comes from Zhang & He for whole prints in phone
      //    photos (snapped to common print sizes) and from the mean side lengths otherwise. A full-frame region at
      //    native size is a plain copy.
      const q = region.quad.map((p) => [clamp(p[0], 0, W), clamp(p[1], 0, H)]);
      const isFull = region.kind === 'full' || region.source === 'full', isPhone = region.kind === 'phone' && !isFull;
      let rect;
      if (isFull) { rect = S(copyOf(this.src)); info.aspect = { ratio: W / H, method: 'full' }; }
      else {
        const whole = isPhone && !region.partial;
        const asp = whole ? zhangAspect(q, W, H)
          : { ratio: (dist2(q[0], q[1]) + dist2(q[3], q[2])) / (dist2(q[0], q[3]) + dist2(q[1], q[2])), method: 'sides' };
        const sn = whole ? snapRatio(asp.ratio) : { ratio: asp.ratio, snapped: false };
        info.aspect = { ...asp, ratio: sn.ratio, raw: asp.ratio, snapped: sn.snapped };
        const [ow, oh] = outputSize(q, sn.ratio);
        const srcPts = S(cv.matFromArray(4, 1, cv.CV_32FC2, q.flat()));
        const dstPts = S(cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, ow, 0, ow, oh, 0, oh]));
        const M = S(cv.getPerspectiveTransform(srcPts, dstPts));
        rect = S(new cv.Mat());
        cv.warpPerspective(this.src, rect, M, new cv.Size(ow, oh), cv.INTER_CUBIC, cv.BORDER_REPLICATE);
        info.steps.push('rectify');
      }
      const frame = info.frame = { size: [rect.cols, rect.rows], box: [0, 0, rect.cols, rect.rows] };
      const crop = (x0, y0, x1, y1) => {
        const roi = rect.roi(new cv.Rect(x0, y0, x1 - x0, y1 - y0)); rect = S(copyOf(roi)); roi.delete();
        const [a, b] = frame.box; frame.box = [a + x0, b + y0, a + x1, b + y1];
      };
      tick('rectify', t);

      // 2. Film negative (only when the user chooses it): invert, and crop the unexposed film rebate if one is found.
      if (st.negative === 'color' || st.negative === 'bw') {
        t = Date.now();
        const neg = invertNegative(rect, st.negative);
        if (neg) {
          info.negative = neg; info.steps.push('negative');
          const c = neg.crop;
          if (c && (c.x || c.y || c.w < rect.cols || c.h < rect.rows)) { crop(c.x, c.y, c.x + c.w, c.y + c.h); info.steps.push('rebate'); }
        }
        tick('negative', t);
      }

      t = Date.now();
      // 3. The print's white border (a reference for lighting and paper white), then even lighting for phone photos.
      //    A picture-area crop has no border or table left to measure, so it is not flattened.
      const pb = detectPrintBorder(rect), border = pb && !pb.partial ? pb : null;
      info.border = pb ? { width: pb.width || 0, lum: pb.lum || 0, sides: pb.sides, partial: !!pb.partial } : null;
      if (st.flatten > 0 && isPhone && !region.imageArea) {
        const field = border ? fieldFromBorder(rect, border) : fieldFromSurround(this.small(), this._sscale, q, rect.cols, rect.rows);
        if (field) { applyGain(rect, field, st.flatten); info.steps.push(border ? 'flatten:border' : 'flatten:surround'); info.flatten = field.stats; }
      }
      tick('flatten', t);

      // 4. Crop off the paper border now, so tone and colour are judged on the picture alone.
      let trimmed = false;
      t = Date.now();
      if (st.trimBorder && !region.imageArea) {
        const bl = findBorderLines(rect);
        const pq = bl && bl.sides.some(Boolean) ? pictureQuad(bl, rect.cols, rect.rows, true) : null;
        if (pq) {
          const qx = pq.quad.map((p) => p[0]), qy = pq.quad.map((p) => p[1]);
          const x0 = Math.ceil(Math.max(qx[0], qx[3])), x1 = Math.floor(Math.min(qx[1], qx[2]));
          const y0 = Math.ceil(Math.max(qy[0], qy[1])), y1 = Math.floor(Math.min(qy[2], qy[3]));
          if (x1 - x0 >= 0.4 * rect.cols && y1 - y0 >= 0.4 * rect.rows) {
            crop(x0, y0, x1, y1); trimmed = true;
            info.steps.push('trim-border'); info.trim = { sides: bl.sides.map((c) => (c ? c.kind : null)), box: [x0, y0, x1, y1] };
          }
        }
      }
      if (region.imageArea) info.steps.push('picture-area');
      if (region.imageArea || (st.trimBorder && (trimmed || !isFull))) {
        // border crops may be out by a few pixels of the 700 px copy; other outlines were refined at full size
        const [t0, r0, b0, l0] = paperSlivers(rect, trimmed || region.imageArea ? 0.01 : 0.003);
        if (t0 || r0 || b0 || l0) { crop(l0, t0, rect.cols - r0, rect.rows - b0); info.sliver = [t0, r0, b0, l0]; }
      }
      tick('trim', t);

      t = Date.now();
      // 5. Newspaper and magazine dots, only when a halftone screen is detected.
      let halftone = null;
      if (st.descreen > 0) {
        halftone = detectHalftone(rect);
        if (halftone) { info.halftone = { ...halftone, ...descreen(rect, halftone.period, st.descreen) }; info.steps.push('descreen'); }
      }
      tick('descreen', t);

      t = Date.now();
      // 6. Single-shot glare repair (off by default; phone photos without a halftone screen).
      if (st.glare > 0 && isPhone && !halftone) {
        const g = repairGlare(rect, st.glare);
        if (g) { info.glare = g; if (g.repaired) info.steps.push('glare'); }
      }
      tick('glare', t);

      t = Date.now();
      // 7. Dust, specks and scratches.
      if (st.dust > 0 || st.scratches > 0) {
        const dres = removeDust(rect, st.dust, st.scratches, debug);
        info.dust = dres.stats; if (dres.stats.pixels) info.steps.push('dust');
        if (debug && dres.mask) info.dustMask = dres.mask;
      }
      tick('dust', t);
      return { rect, border: trimmed || region.imageArea ? null : border, halftone };
    }
  }

  // ------------------------------------------------------------------ print border (white margin) detection
  /** Measures a white paper border round a rectified print, on a 700 px copy. Walking in from each side, rows that
   *  are bright, low in colour and even are paper. Returns {width, lum, depths, sides} when all four sides have a
   *  similar border, {partial: true, sides} when only some do, or null. sides are border depths in full-resolution
   *  pixels, plus a small safety margin (0 where there is no border). */
  function detectPrintBorder(rgb) {
    const S = scope();
    try {
      const sm = S(resizeMax(rgb, 700).mat), w = sm.cols, h = sm.rows, d = sm.data, s = sm.cols / rgb.cols;
      const lum = (i) => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      const chroma = (i) => Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]);
      // walk inward from each side; border = run of bright, low-chroma, low-variance rows/cols.
      // The outermost rows may be ragged (deckled edge, album remnant, shadow): up to 4% may be skipped first.
      // A run that never ends inside maxDepth is scene content (sky, wall), not a paper border.
      const runs = [];
      const maxDepth = Math.round(0.14 * Math.min(w, h)), skipMax = Math.round(0.04 * Math.min(w, h));
      const rowStats = (side, k) => {
        const vals = [], len = side % 2 === 0 ? w : h;
        for (let t = Math.round(0.12 * len); t < 0.88 * len; t += 2) {
          const x = side === 0 ? t : side === 1 ? w - 1 - k : side === 2 ? t : k;
          const y = side === 0 ? k : side === 1 ? t : side === 2 ? h - 1 - k : t;
          const i = (y * w + x) * 3; vals.push([lum(i), chroma(i)]);
        }
        const ml = vals.reduce((a, v) => a + v[0], 0) / vals.length;
        const mc = vals.reduce((a, v) => a + v[1], 0) / vals.length;
        const sd = Math.sqrt(vals.reduce((a, v) => a + (v[0] - ml) ** 2, 0) / vals.length);
        return { ml, mc, sd, paper: ml > 150 && mc < 60 && sd < 16 };
      };
      for (let side = 0; side < 4; side++) {
        let start = -1;
        for (let k = 0; k <= skipMax; k++) if (rowStats(side, k).paper) { start = k; break; }
        let depth = 0, sumL = 0, n = 0, ended = false;
        if (start >= 0) {
          for (let k = start; k < maxDepth; k++) {
            const r = rowStats(side, k);
            if (r.paper) { depth = k; sumL += r.ml; n++; } else { ended = true; break; }
          }
        }
        if (!ended || n < 0.012 * Math.min(w, h)) depth = 0;
        runs.push({ depth, lum: n ? sumL / n : 0 });
      }
      const depths = runs.map((r) => r.depth);
      const minD = Math.min(...depths), maxD = Math.max(...depths);
      const sides = depths.map((x) => (x >= 0.012 * Math.min(w, h) ? Math.round((x + 1) / s + 0.004 * Math.max(rgb.cols, rgb.rows)) : 0));
      if (minD < 0.012 * Math.min(w, h) || maxD > 3.5 * Math.max(minD, 1) + 4) return sides.some(Boolean) ? { partial: true, sides } : null;
      const lumsOk = runs.every((r) => Math.abs(r.lum - runs[0].lum) < 30); if (!lumsOk) return { partial: true, sides };
      const width = Math.max(1, Math.round((minD - 1) / s));
      const lumAvg = runs.reduce((a, r) => a + r.lum, 0) / 4;
      return { width, lum: lumAvg, depths: depths.map((x) => Math.round(x / s)), sides };
    } finally { S.free(); }
  }


  // ------------------------------------------------------------------ picture area: paper border and album lines
  /** On each side, finds the straight line where the picture starts. Walking in from the edge it considers strong
   *  straight step edges within +-4 degrees of that side. A paper border (bright, uniform outside; darker picture
   *  inside) ends the walk. An album band (dark outside, lighter inside) is remembered and used when no paper border
   *  follows it. Bright scenery is protected by requiring a long, straight edge and uniform paper outside it.
   *  Returns {sides:[top,right,bottom,left], s, w, h} on a 700 px copy, each side null or {kind,d0,th,cov,Lp}. */
  function findBorderLines(rgb) {
    const S = scope();
    try {
      const r = resizeMax(rgb, 700), sm = S(r.mat), w = sm.cols, h = sm.rows, N = w * h;
      if (Math.min(w, h) < 80) return null;
      const lab = S(new cv.Mat()); cv.cvtColor(sm, lab, cv.COLOR_RGB2Lab);
      const Lf = S(new cv.Mat(h, w, cv.CV_32FC1)); { const d = Lf.data32F, ld = lab.data; for (let i = 0; i < N; i++) d[i] = ld[3 * i]; }
      cv.GaussianBlur(Lf, Lf, new cv.Size(0, 0), 1.0);
      const lap = S(new cv.Mat()); cv.Laplacian(Lf, lap, cv.CV_32F, 3);
      const L = Float32Array.from(Lf.data32F), T = Float32Array.from(lap.data32F).map(Math.abs);
      const A = new Uint8Array(N), B = new Uint8Array(N), ld = lab.data; for (let i = 0; i < N; i++) { A[i] = ld[3 * i + 1]; B[i] = ld[3 * i + 2]; }
      const view = (src, side) => {
        const Wv = side % 2 === 0 ? w : h, Hv = side % 2 === 0 ? h : w, out = new src.constructor(N);
        // index of the turned copy's first pixel in src, and the steps along its rows and columns
        const o = [0, w - 1, N - 1, N - w][side], dx = [1, w, -1, -w][side], dy = [w, -1, -w, 1][side];
        for (let y = 0, k = 0; y < Hv; y++) for (let x = 0, i = o + y * dy; x < Wv; x++, i += dx) out[k++] = src[i];
        return out;
      };
      const sides = [0, 1, 2, 3].map((side) => borderWalk(view(L, side), view(A, side), view(B, side), view(T, side), side % 2 === 0 ? w : h, side % 2 === 0 ? h : w));
      return { sides, s: r.scale, w, h };
    } finally { S.free(); }
  }

  /** One side of findBorderLines, on a copy turned so that side is at the top (L = lightness, A/B = Lab colour,
   *  T = texture). Returns the chosen line {sign, d0: depth in px, cov: share of columns on the edge, th: tilt in
   *  degrees, kind: 'paper' | 'album', Lp: paper lightness}, or null. */
  function borderWalk(L, A, B, T, W, H) {
    const D = Math.floor(0.38 * H), N = W * H;
    // step edges across rows: hitP where it is brighter above (paper outside, picture inside), hitN where it is darker
    // above (album page or table outside)
    const hitP = new Uint8Array(N), hitN = new Uint8Array(N);
    for (let y = 2; y < H - 2; y++) for (let x = 0; x < W; x++) {
      const e = L[(y - 2) * W + x] - L[(y + 2) * W + x];
      if (e > 7) hitP[y * W + x] = 1; else if (e < -7) hitN[y * W + x] = 1;
    }
    const dil = (hm) => { const o = new Uint8Array(N); for (let i = W; i < N - W; i++) o[i] = hm[i] | hm[i - W] | hm[i + W]; return o; };
    const hp = dil(hitP), hn = dil(hitN);
    const ts = []; for (let x = Math.ceil(0.05 * W); x < 0.95 * W; x += 2) ts.push(x);
    const found = new Map();
    // every tilt from -4 to +4 degrees (0.25 steps) at every depth: lines where at least half the columns are on an edge
    for (const [sign, hm] of [[1, hp], [-1, hn]]) {
      for (let ai = 0; ai <= 32; ai++) {
        const th = -4 + 0.25 * ai, tn = Math.tan(th * Math.PI / 180);
        const off = ts.map((x) => Math.round((x - W / 2) * tn)), mn = Math.min(...off), mx = Math.max(...off);
        for (let d0 = 3; d0 < D; d0++) {
          if (d0 + mn < 1 || d0 + mx >= H - 1) continue;
          let c = 0; for (let k = 0; k < ts.length; k++) c += hm[(d0 + off[k]) * W + ts[k]];
          const cov = c / ts.length;
          if (cov >= 0.5) { const key = sign * (d0 + 1), f = found.get(key); if (!f || f.cov < cov) found.set(key, { sign, d0, cov, th }); }
        }
      }
    }
    const cands = [];
    for (const c of [...found.values()].sort((a, b) => b.cov - a.cov)) if (!cands.some((k) => k.sign === c.sign && Math.abs(k.d0 - c.d0) <= 5)) cands.push(c);
    cands.sort((a, b) => a.d0 - b.d0);
    const x0 = Math.ceil(0.05 * W), x1 = Math.floor(0.95 * W), bandIn = Math.max(4, 0.04 * H);
    const med = (hist, n) => { let acc = 0; for (let v = 0; v < 256; v++) { acc += hist[v]; if (2 * acc >= n) return v; } return 128; };
    let albumEnd = null, chosen = null;
    // check the candidates from the frame edge inward
    for (const c of cands) {
      const tn = Math.tan(c.th * Math.PI / 180);
      let iS = 0, iN = 0, iDark = 0; const hL = new Uint32Array(256), hA = new Uint32Array(256), hB = new Uint32Array(256); let oN = 0;
      const oVals = [];
      for (let x = x0; x <= x1; x++) {
        const yl = c.d0 + (x - W / 2) * tn;
        for (let y = Math.max(0, Math.floor(yl + 2) + 1); y < yl + 2 + bandIn && y < H; y++) { const v = L[y * W + x]; iS += v; iN++; if (v < 60) iDark++; }
        for (let y = Math.max(0, Math.floor(yl - 12) + 1); y < yl - 2 && y < H; y++) { const i = y * W + x; hL[clamp(Math.round(L[i]), 0, 255)]++; hA[A[i]]++; hB[B[i]]++; oN++; oVals.push(L[i]); }
      }
      if (!iN || !oN) continue;
      const iL = iS / iN;
      // darker outside: remember the innermost confident album edge and keep looking for a paper border
      if (c.sign < 0) {
        let dark = 0; for (const v of oVals) if (v < iL - 40) dark++;
        if (dark / oN >= 0.7 && c.cov >= 0.6) albumEnd = c;
        continue;
      }
      // brighter outside: paper only when everything outside the line is even paper of that colour (or dark background)
      const Lp = med(hL, oN), ap = med(hA, oN), bp = med(hB, oN);
      let ob = 0, on = 0;
      for (let x = x0; x <= x1; x++) {
        const yl = c.d0 + (x - W / 2) * tn;
        for (let y = 0; y < yl - 2 && y < H; y++) {
          const i = y * W + x, l = L[i];
          if (l < Lp - 55 || (Math.abs(l - Lp) < 20 && Math.abs(A[i] - ap) < 7 && Math.abs(B[i] - bp) < 9 && T[i] < 12)) ob++;
          on++;
        }
      }
      ob /= Math.max(1, on);
      const idark = iDark / iN, dL = Lp - iL;
      if (idark >= 0.6) continue;                                  // entering an album band between prints
      const thin = c.d0 <= 0.07 * H && ob >= 0.85 && dL >= 20;     // narrow white edge right at the frame
      const after = albumEnd && c.d0 - albumEnd.d0 <= 0.10 * H && dL >= 10;
      const need = thin || after ? 0.5 : 0.75;
      if (c.cov >= need && ob >= 0.85 && dL >= 5 && Lp >= 110) {
        chosen = { ...c, kind: 'paper', Lp };
        for (const c2 of cands) if (c2.sign > 0 && c2.d0 - c.d0 > 0 && c2.d0 - c.d0 <= 8 && c2.cov > chosen.cov + 0.15) chosen = { ...c2, kind: 'paper', Lp };
        break;
      }
      if (ob < 0.6) break;                                         // scenery outside this line: stop looking
    }
    if (!chosen && albumEnd) chosen = { ...albumEnd, kind: 'album' };
    return chosen;
  }

  /** Picture rectangle from border lines, in the input's pixels: detected edges follow their lines (straightened by
   *  their common tilt when they agree), undetected sides go as far out as the frame allows.
   *  noTilt keeps the rectangle axis-aligned. Returns {quad, phi: tilt in degrees (0 when not straightened)} or null
   *  when the result is implausible (a single wide bright band, not convex, or under 30% of the frame). */
  function pictureQuad(bl, W, H, noTilt) {
    const det = [0, 1, 2, 3].filter((i) => bl.sides[i]);
    if (!det.length) return null;
    // a wide bright band on one side only is far more often sky, a wall or a blank page than a print margin
    if (det.length === 1) { const c = bl.sides[det[0]]; if (c.kind === 'paper' && c.d0 > 0.15 * (det[0] % 2 === 0 ? bl.h : bl.w)) return null; }
    const ths = det.map((i) => bl.sides[i].th), wts = det.map((i) => bl.sides[i].cov);
    let phi = ths.reduce((a, t, k) => a + t * wts[k], 0) / wts.reduce((a, b) => a + b, 0);
    if (noTilt || Math.max(...ths.map((t) => Math.abs(t - phi))) > 1.0 || Math.abs(phi) < 0.3) phi = 0;
    const w = bl.w, h = bl.h, f = phi * Math.PI / 180, cs = Math.cos(f), sn = Math.sin(f);
    const U = (p) => p[0] * cs + p[1] * sn, V = (p) => -p[0] * sn + p[1] * cs, X = (u, v) => [u * cs - v * sn, u * sn + v * cs];
    const ends = (side) => {
      const c = bl.sides[side], Wv = side % 2 === 0 ? w : h, tn = Math.tan(c.th * Math.PI / 180);
      return [0, Wv - 1].map((xv) => { const yv = c.d0 + (xv - Wv / 2) * tn; return side === 0 ? [xv, yv] : side === 1 ? [w - 1 - yv, xv] : side === 2 ? [w - 1 - xv, h - 1 - yv] : [yv, h - 1 - xv]; });
    };
    const fr = [[0, 0], [w, 0], [w, h], [0, h]], ins = 2.0, fixed = [0, 1, 2, 3].map((i) => !!bl.sides[i]);
    let vT = Math.min(...fr.map(V)), vB = Math.max(...fr.map(V)), uL = Math.min(...fr.map(U)), uR = Math.max(...fr.map(U));
    if (fixed[0]) vT = Math.max(...ends(0).map(V)) + ins;
    if (fixed[2]) vB = Math.min(...ends(2).map(V)) - ins;
    if (fixed[3]) uL = Math.max(...ends(3).map(U)) + ins;
    if (fixed[1]) uR = Math.min(...ends(1).map(U)) - ins;
    const adj = [[0, 3], [0, 1], [2, 1], [2, 3]];
    for (let it = 0; it < 600; it++) {
      const q = [X(uL, vT), X(uR, vT), X(uR, vB), X(uL, vB)];
      const out = q.map(([x, y]) => x < -0.5 || y < -0.5 || x > w + 0.5 || y > h + 0.5);
      if (!out.some(Boolean)) break;
      out.forEach((o, k) => {
        if (!o) return;
        const free = adj[k].filter((sd) => !fixed[sd]);
        for (const sd of free.length ? free : adj[k]) { if (sd === 0) vT += 0.5; else if (sd === 2) vB -= 0.5; else if (sd === 3) uL += 0.5; else uR -= 0.5; }
      });
    }
    const q = [X(uL, vT), X(uR, vT), X(uR, vB), X(uL, vB)].map(([x, y]) => [clamp(x / bl.s, 0, W), clamp(y / bl.s, 0, H)]);
    if (!isConvex(q) || polyArea(q) < 0.3 * W * H) return null;
    return { quad: q, phi };
  }

  /** Paper (or white scanner lid) left along the edges of a cropped picture. Border lines are found on a 700 px copy, so
   *  at full size a crop can be a few pixels short and leave a thin white line, or a thin wedge when the print is
   *  turned a little. For each
   *  side: when part of the outermost line is one bright paper colour, and that colour is gone within reach (a share of
   *  the picture's size), the lines up to there are cut. A bright sky or wall carries on further in and is left alone.
   *  Returns the lines to cut: [top, right, bottom, left]. */
  function paperSlivers(rgb, reach) {
    const W = rgb.cols, H = rgb.rows, d = rgb.data, K = Math.max(3, Math.round(reach * Math.max(W, H))), far = Math.max(8, K);
    if (Math.min(W, H) < 12 * far) return [0, 0, 0, 0];
    return [0, 1, 2, 3].map((side) => {
      const len = side % 2 ? H : W, step = Math.max(1, Math.round(0.9 * len / 500)), at = [];
      for (let t = Math.round(0.05 * len); t < 0.95 * len; t += step) at.push(t);
      const line = (k) => at.map((t) => 3 * (side === 0 ? k * W + t : side === 1 ? t * W + W - 1 - k : side === 2 ? (H - 1 - k) * W + t : t * W + k));
      const bright = line(0).filter((i) => { const hi = Math.max(d[i], d[i + 1], d[i + 2]), lo = Math.min(d[i], d[i + 1], d[i + 2]); return hi >= 150 && lo >= 120 && hi - lo <= 60; });
      if (bright.length < 0.08 * at.length) return 0;
      const paper = [0, 1, 2].map((c) => median(bright.map((i) => d[i + c])));
      // share of a line that is this paper colour, against the picture's own share of it further in
      const share = (k) => line(k).filter((i) => Math.max(Math.abs(d[i] - paper[0]), Math.abs(d[i + 1] - paper[1]), Math.abs(d[i + 2] - paper[2])) <= 24).length / at.length;
      const own = median([1.5, 2, 2.5, 3].map((f) => share(Math.round(f * far))));
      if (share(0) - own < 0.07) return 0;
      let k = 1; while (k <= K && share(k) > own + 0.04) k++;
      return k > K ? 0 : k + Math.max(1, Math.round(K / 7));      // and the blurred step between paper and picture
    });
  }

  // ------------------------------------------------------------------ halftone (printed screen) removal
  /** AM halftone screens put isolated peaks in the spectrum at one pitch and one screen angle everywhere.
   *  Each tile of a 3x3 grid votes with its most prominent peak; a screen is declared only when several distant
   *  tiles agree on both pitch (+-15%) and angle (+-12 deg, modulo 90).
   *  Returns {period: dot pitch in px, prominence, tiles, angle} or null (also for pictures under 700 px). */
  function detectHalftone(rgb) {
    const S = scope();
    try {
      const gray = S(grayOf(rgb)), W = gray.cols, H = gray.rows, T = 256;
      if (Math.min(W, H) < 700) return null;
      const win = new Float32Array(T * T);
      for (let y = 0; y < T; y++) for (let x = 0; x < T; x++) win[y * T + x] = (0.5 - 0.5 * Math.cos(2 * Math.PI * x / (T - 1))) * (0.5 - 0.5 * Math.cos(2 * Math.PI * y / (T - 1)));
      const rLo = T / 11, rHi = T / 4, rmax = T / 2, votes = [];
      for (const fy of [0.2, 0.5, 0.8]) for (const fx of [0.2, 0.5, 0.8]) {
        const x0 = clamp(Math.round(fx * W - T / 2), 0, W - T), y0 = clamp(Math.round(fy * H - T / 2), 0, H - T);
        const roi = gray.roi(new cv.Rect(x0, y0, T, T)), f = S(new cv.Mat()); roi.convertTo(f, cv.CV_32F); roi.delete();
        const fd = f.data32F; let mean = 0; for (let i = 0; i < fd.length; i++) mean += fd[i]; mean /= fd.length;
        for (let i = 0; i < fd.length; i++) fd[i] = (fd[i] - mean) * win[i];
        const cplx = S(new cv.Mat()); cv.dft(f, cplx, cv.DFT_COMPLEX_OUTPUT);
        const cd = cplx.data32F, mag = new Float32Array(T * T);
        for (let i = 0; i < T * T; i++) mag[i] = Math.hypot(cd[2 * i], cd[2 * i + 1]);
        const bins = Array.from({ length: rmax + 1 }, () => []);
        for (let y = 0; y < T; y++) for (let x = 0; x < T; x++) {
          const u = x < T / 2 ? x : x - T, v = y < T / 2 ? y : y - T, r = Math.round(Math.hypot(u, v));
          if (r <= rmax && (y * 7 + x) % 3 === 0) bins[r].push(mag[y * T + x]);
        }
        const prof = bins.map((b) => (b.length ? median(b) : 0));
        const prom = (x, y) => {
          const u = x, v = y < T / 2 ? y : y - T, r = Math.hypot(u, v), ri = Math.round(r);
          return { pr: mag[y * T + x] / (0.5 * (prof[Math.max(0, ri - 2)] + prof[Math.min(rmax, ri + 2)]) + 1e-6), r, ang: Math.atan2(v, u) };
        };
        let best = null;
        for (let y = 0; y < T; y++) for (let x = 0; x < T / 2 + 1; x++) {
          const u = x, v = y < T / 2 ? y : y - T, r = Math.hypot(u, v);
          if (r < rLo || r > rHi) continue;
          const c = prom(x, y); if (!best || c.pr > best.pr) best = c;
        }
        if (!best || best.pr < 5.5) continue;
        // fundamental = lowest-frequency peak that is nearly as strong (harmonics sit further out)
        let fund = best;
        for (let y = 0; y < T; y++) for (let x = 0; x < T / 2 + 1; x++) {
          const u = x, v = y < T / 2 ? y : y - T, r = Math.hypot(u, v);
          if (r < rLo || r >= fund.r) continue;
          const c = prom(x, y); if (c.pr >= 0.45 * best.pr && c.pr >= 5) fund = c;
        }
        const a90 = ((fund.ang * 180 / Math.PI) % 90 + 90) % 90;
        votes.push({ period: T / fund.r, pr: best.pr, a90 });
      }
      let bestGroup = [];
      for (const v0 of votes) {
        const g = votes.filter((v) => Math.abs(v.period / v0.period - 1) < 0.15 && Math.min(Math.abs(v.a90 - v0.a90), 90 - Math.abs(v.a90 - v0.a90)) < 12);
        if (g.length > bestGroup.length) bestGroup = g;
      }
      const prMed = bestGroup.length ? median(bestGroup.map((v) => v.pr)) : 0;
      const angMed = bestGroup.length ? median(bestGroup.map((v) => v.a90)) : 0;
      const offAxis = angMed >= 12 && angMed <= 78; // rejects brick, weaves, JPEG block grids (axis-aligned)
      const ok = offAxis && ((bestGroup.length >= 4 && prMed >= 15) || (bestGroup.length >= 3 && prMed >= 25));
      if (!ok) return null;
      return { period: median(bestGroup.map((v) => v.period)), prominence: +prMed.toFixed(1), tiles: bestGroup.length, angle: +median(bestGroup.map((v) => v.a90)).toFixed(1) };
    } finally { S.free(); }
  }

  /** Butterworth low-pass on L just below the screen frequency (no real detail is finer than the screen),
   *  chroma blurred at the dot scale. Large images are processed at reduced scale (band-limited anyway).
   *  Works in place on rgb; returns {fc: cut-off in cycles per pixel, scale}. */
  function descreen(rgb, period, strength) {
    const S = scope();
    try {
      const lab = S(new cv.Mat()); cv.cvtColor(rgb, lab, cv.COLOR_RGB2Lab);
      const ch = S(new cv.MatVector()); cv.split(lab, ch);
      const L = S(ch.get(0)), A = S(ch.get(1)), B = S(ch.get(2));
      const W = L.cols, H = L.rows;
      let work = L, sc = 1;
      // the low-pass removes everything above half-size Nyquist anyway, so coarse screens are filtered at half size
      if (period / 2 >= 2.6) { sc = 0.5; work = S(new cv.Mat()); cv.resize(L, work, new cv.Size(Math.round(W * sc), Math.round(H * sc)), 0, 0, cv.INTER_AREA); }
      const w = work.cols, h = work.rows, ow = cv.getOptimalDFTSize(w + 16), oh = cv.getOptimalDFTSize(h + 16);
      const pad = S(new cv.Mat()); cv.copyMakeBorder(work, pad, 0, oh - h, 0, ow - w, cv.BORDER_REFLECT);
      const f = S(new cv.Mat()); pad.convertTo(f, cv.CV_32F);
      const cplx = S(new cv.Mat()); cv.dft(f, cplx, cv.DFT_COMPLEX_OUTPUT);
      const fc = (0.72 - 0.14 * strength) / (period * sc), cd = cplx.data32F, ifc2 = 1 / (fc * fc);
      const fx2 = new Float32Array(ow); for (let x = 0; x < ow; x++) { const f = (x < ow / 2 ? x : x - ow) / ow; fx2[x] = f * f * ifc2; }
      for (let y = 0; y < oh; y++) {
        const f = (y < oh / 2 ? y : y - oh) / oh, fy2 = f * f * ifc2;
        for (let x = 0, i = 2 * y * ow; x < ow; x++, i += 2) {
          const q = fx2[x] + fy2, q2 = q * q, g = 1 / (1 + q2 * q2);   // Butterworth, order 4: 1 / (1 + (r/fc)^8)
          cd[i] *= g; cd[i + 1] *= g;
        }
      }
      const back = S(new cv.Mat()); cv.dft(cplx, back, cv.DFT_INVERSE | cv.DFT_REAL_OUTPUT | cv.DFT_SCALE);
      const backRoi = back.roi(new cv.Rect(0, 0, w, h)), crop = S(copyOf(backRoi)), out8 = S(new cv.Mat()); backRoi.delete();
      crop.convertTo(out8, cv.CV_8U);
      if (sc !== 1) cv.resize(out8, L, new cv.Size(W, H), 0, 0, cv.INTER_CUBIC); else out8.copyTo(L);
      const sg = 0.5 * period, hs = new cv.Size(Math.max(1, W >> 1), Math.max(1, H >> 1)), t2 = S(new cv.Mat());
      for (const C of [A, B]) { cv.resize(C, t2, hs, 0, 0, cv.INTER_AREA); cv.GaussianBlur(t2, t2, new cv.Size(0, 0), sg / 2); cv.resize(t2, C, new cv.Size(W, H), 0, 0, cv.INTER_LINEAR); }
      const mv = S(new cv.MatVector()); mv.push_back(L); mv.push_back(A); mv.push_back(B);
      cv.merge(mv, lab); cv.cvtColor(lab, rgb, cv.COLOR_Lab2RGB);
      return { fc: +fc.toFixed(4), scale: sc };
    } finally { S.free(); }
  }

  // ------------------------------------------------------------------ illumination flattening
  /** Fills gaps (NaN) in a profile by linear interpolation, extending the ends, then smooths it with a running median
   *  and a running mean over +-8% of its length. Returns null when every value is missing. */
  function smoothProfile(arr) {
    const n = arr.length, out = new Float64Array(n);
    const filled = Array.from(arr);
    // fill gaps by linear interpolation
    let last = -1;
    for (let i = 0; i < n; i++) {
      if (filled[i] === filled[i]) { if (last >= 0 && i - last > 1) for (let j = last + 1; j < i; j++) filled[j] = lerp(filled[last], filled[i], (j - last) / (i - last)); last = i; }
    }
    const first = filled.findIndex((v) => v === v); if (first < 0) return null;
    for (let i = 0; i < first; i++) filled[i] = filled[first];
    for (let i = n - 1; i >= 0 && !(filled[i] === filled[i]); i--) filled[i] = filled[last];
    const r = Math.max(2, Math.round(n * 0.08));
    for (let i = 0; i < n; i++) { const win = []; for (let j = Math.max(0, i - r); j <= Math.min(n - 1, i + r); j++) win.push(filled[j]); out[i] = median(win); }
    const out2 = new Float64Array(n);
    for (let i = 0; i < n; i++) { let a = 0, c = 0; for (let j = Math.max(0, i - r); j <= Math.min(n - 1, i + r); j++) { a += out[j]; c++; } out2[i] = a / c; }
    return out2;
  }

  /** Coons patch over the unit square from four log-illumination edge profiles (T,R,B,L).
   *  All four must run left to right or top to bottom; each corner is the mean of the two profiles meeting there.
   *  Returns a gw x gh grid. */
  function coons(T, R, B, L, gw, gh) {
    const at = (p, t) => { const x = t * (p.length - 1), i = Math.min(p.length - 2, Math.floor(x)), f = x - i; return p[i] * (1 - f) + p[i + 1] * f; };
    const c00 = 0.5 * (at(T, 0) + at(L, 0)), c10 = 0.5 * (at(T, 1) + at(R, 0));
    const c11 = 0.5 * (at(R, 1) + at(B, 1)), c01 = 0.5 * (at(B, 0) + at(L, 1));
    const g = new Float32Array(gw * gh);
    for (let y = 0; y < gh; y++) {
      const v = y / (gh - 1);
      for (let x = 0; x < gw; x++) {
        const u = x / (gw - 1);
        g[y * gw + x] = (1 - v) * at(T, u) + v * at(B, u) + (1 - u) * at(L, v) + u * at(R, v)
          - ((1 - u) * (1 - v) * c00 + u * (1 - v) * c10 + (1 - u) * v * c01 + u * v * c11);
      }
    }
    return g;
  }

  /** Mean and range of an illumination grid. */
  function fieldStats(g) {
    let mn = Infinity, mx = -Infinity, s = 0; for (const v of g) { mn = Math.min(mn, v); mx = Math.max(mx, v); s += v; }
    return { mean: s / g.length, range: mx - mn };
  }

  /** Lighting across a print that has a white border: the log luminance of the middle half of the border, read at 40
   *  points along each side and smoothed, is spread over the print with a Coons patch (the border is taken to be
   *  evenly white paper). Returns {grid, gw, gh, stats} or null. */
  function fieldFromBorder(rgb, border) {
    const S = scope();
    try {
      const sm = S(resizeMax(rgb, 600).mat), w = sm.cols, h = sm.rows, d = sm.data, sc = w / rgb.cols;
      const b = Math.max(1, Math.round(border.width * sc)), lo = Math.max(1, Math.round(0.25 * b)), hi = Math.max(lo + 1, Math.round(0.75 * b));
      const K = 40;
      const prof = (side) => {
        const out = new Float64Array(K);
        for (let k = 0; k < K; k++) {
          const t = (k + 0.5) / K, vals = [];
          for (let dd = lo; dd <= hi; dd++) {
            for (let j = -2; j <= 2; j++) {
              let x, y;
              if (side === 0) { x = Math.round(t * (w - 1)) + j; y = dd; }
              else if (side === 1) { x = w - 1 - dd; y = Math.round(t * (h - 1)) + j; }
              else if (side === 2) { x = Math.round((1 - t) * (w - 1)) + j; y = h - 1 - dd; }
              else { x = dd; y = Math.round((1 - t) * (h - 1)) + j; }
              if (x < 0 || y < 0 || x >= w || y >= h) continue;
              const i = (y * w + x) * 3;
              const Y = 0.2126 * S2L[d[i]] + 0.7152 * S2L[d[i + 1]] + 0.0722 * S2L[d[i + 2]];
              vals.push(Math.log(Math.max(Y, 1e-4)));
            }
          }
          out[k] = vals.length ? median(vals) : NaN;
        }
        return smoothProfile(out);
      };
      const P = [0, 1, 2, 3].map(prof);
      if (P.some((p) => !p)) return null;
      // B runs right->left and L bottom->top: flip so all run in +u / +v
      const T = P[0], R = P[1], B = Array.from(P[2]).reverse(), L = Array.from(P[3]).reverse();
      const gw = 48, gh = Math.max(8, Math.round(48 * h / w));
      const g = coons(T, R, B, L, gw, gh);
      return { grid: g, gw, gh, stats: { ...fieldStats(g), source: 'border' } };
    } finally { S.free(); }
  }

  /** The same for a print without a border, read from the table just outside the print (1.8-5% of the diagonal out),
   *  skipping clipped highlights; the table is taken to be evenly coloured. One unreadable side copies the opposite
   *  side; with more, returns null. */
  function fieldFromSurround(small, sscale, qFull, ow, oh) {
    const w = small.cols, h = small.rows, d = small.data;
    const q = scaleQuad(qFull, sscale), diag = Math.hypot(w, h);
    const d1 = 0.018 * diag, d2 = 0.05 * diag, K = 36;
    const P = [];
    let missingSides = 0;
    for (let side = 0; side < 4; side++) {
      const p0 = q[side], p1 = q[(side + 1) % 4], L = dist2(p0, p1);
      const dir = [(p1[0] - p0[0]) / L, (p1[1] - p0[1]) / L], nrm = [dir[1], -dir[0]];
      const prof = new Float64Array(K); let miss = 0;
      for (let k = 0; k < K; k++) {
        const t = (k + 0.5) / K, vals = [];
        for (let dd = d1; dd <= d2; dd += Math.max(1, (d2 - d1) / 10)) {
          for (let j = -2; j <= 2; j++) {
            const x = Math.round(p0[0] + t * (p1[0] - p0[0]) + dd * nrm[0] + j * 1.5 * dir[0]);
            const y = Math.round(p0[1] + t * (p1[1] - p0[1]) + dd * nrm[1] + j * 1.5 * dir[1]);
            if (x < 0 || y < 0 || x >= w || y >= h) continue;
            const i = (y * w + x) * 3;
            if (Math.min(d[i], d[i + 1], d[i + 2]) >= 248) continue;
            const Y = 0.2126 * S2L[d[i]] + 0.7152 * S2L[d[i + 1]] + 0.0722 * S2L[d[i + 2]];
            vals.push(Math.log(Math.max(Y, 1e-4)));
          }
        }
        if (vals.length < 6) { prof[k] = NaN; miss++; } else prof[k] = median(vals);
      }
      if (miss > 0.45 * K) { missingSides++; P.push(null); } else P.push(smoothProfile(prof));
    }
    if (missingSides > 1) return null;
    // a single missing side: replace with the opposite side (planar-ish assumption)
    for (let i = 0; i < 4; i++) if (!P[i]) P[i] = Array.from(P[(i + 2) % 4]).reverse();
    const T = P[0], R = P[1], B = Array.from(P[2]).reverse(), L = Array.from(P[3]).reverse();
    const gw = 48, gh = Math.max(8, Math.round(48 * oh / ow));
    const g = coons(T, R, B, L, gw, gh);
    return { grid: g, gw, gh, stats: { ...fieldStats(g), source: 'surround' } };
  }

  /** Divide out the log-illumination field (strength-scaled, clamped) in linear light. The coarse grid is
   *  interpolated per pixel, so no full-resolution float map is needed. The gain is limited to e^+-0.45
   *  (about 0.65 of a stop either way). Works in place. */
  function applyGain(rgb, field, strength) {
    const { grid, gw, gh } = field, st = fieldStats(grid);
    const gain = new Float32Array(grid.length);
    for (let i = 0; i < grid.length; i++) gain[i] = Math.exp(clamp((st.mean - grid[i]) * strength, -0.45, 0.45));
    const W = rgb.cols, H = rgb.rows, d = rgb.data, sx = (gw - 1) / Math.max(1, W - 1), sy = (gh - 1) / Math.max(1, H - 1);
    for (let y = 0, i = 0; y < H; y++) {
      const gy = y * sy, y0 = Math.min(gh - 2, gy | 0), fy = gy - y0;
      for (let x = 0; x < W; x++, i += 3) {
        const gx = x * sx, x0 = Math.min(gw - 2, gx | 0), fx = gx - x0, o = y0 * gw + x0;
        const k = (gain[o] * (1 - fx) + gain[o + 1] * fx) * (1 - fy) + (gain[o + gw] * (1 - fx) + gain[o + gw + 1] * fx) * fy;
        d[i] = lin2s(S2L[d[i]] * k); d[i + 1] = lin2s(S2L[d[i + 1]] * k); d[i + 2] = lin2s(S2L[d[i + 2]] * k);
      }
    }
  }

  // ------------------------------------------------------------------ single-shot glare repair
  /** Single-photo glare repair, in place. Seeds are blobs of near-white pixels (every channel at least 246) of
   *  moderate size, away from the edge, with a halo that is brighter and less saturated than the area further out (a
   *  veiling reflection, unlike a white object). The mask grows into the halo and the holes are inpainted.
   *  Returns {repaired, frac: share of the area, blobs, large}. */
  function repairGlare(rgb, strength) {
    const S = scope();
    try {
      const w = rgb.cols, h = rgb.rows, N = w * h;
      const core = S(new cv.Mat(h, w, cv.CV_8UC1)), cd = core.data; let d = rgb.data;
      let cnt = 0;
      for (let p = 0, i = 0; p < N; p++, i += 3) { const mn = Math.min(d[i], d[i + 1], d[i + 2]); if (mn >= 246) { cd[p] = 255; cnt++; } else cd[p] = 0; }
      if (!cnt) return { repaired: false, frac: 0 };
      const labels = S(new cv.Mat()), stats = S(new cv.Mat()), cents = S(new cv.Mat());
      const n = cv.connectedComponentsWithStats(core, labels, stats, cents, 8, cv.CV_32S);
      d = rgb.data;
      const sd = stats.data32S, keep = new Uint8Array(n);
      const minA = Math.max(12, 0.00012 * N), maxA = 0.03 * N;
      let kept = 0, keptArea = 0;
      const cen = cents.data64F;
      const ringStats = (cx, cy, r0, r1) => {
        let sv = 0, ss = 0, c = 0; const step = Math.max(1, Math.round(r1 / 40));
        for (let yy = Math.max(0, Math.floor(cy - r1)); yy < Math.min(h, cy + r1); yy += step) for (let xx = Math.max(0, Math.floor(cx - r1)); xx < Math.min(w, cx + r1); xx += step) {
          const dd = Math.hypot(xx - cx, yy - cy); if (dd < r0 || dd > r1) continue;
          const j = (yy * w + xx) * 3, mx = Math.max(d[j], d[j + 1], d[j + 2]), mn = Math.min(d[j], d[j + 1], d[j + 2]);
          sv += mn; ss += mx > 0 ? (mx - mn) / mx : 0; c++;
        }
        return c ? { v: sv / c, sat: ss / c } : null;
      };
      for (let i = 1; i < n; i++) {
        const x = sd[i * 5], y = sd[i * 5 + 1], bw = sd[i * 5 + 2], bh = sd[i * 5 + 3], a = sd[i * 5 + 4];
        const touches = x <= 1 || y <= 1 || x + bw >= w - 1 || y + bh >= h - 1;
        if (a < minA || a > maxA || touches) continue;
        // glare is a veiling reflection: a bright, desaturated halo that fades outward
        const r = Math.max(bw, bh) / 2, cx = cen[2 * i], cy = cen[2 * i + 1];
        const r1 = ringStats(cx, cy, 1.15 * r, 1.9 * r), r2 = ringStats(cx, cy, 2.6 * r, 3.6 * r);
        if (!r1 || !r2) continue;
        if (r1.v - r2.v >= 7 && r1.sat <= 0.92 * r2.sat + 0.02) { keep[i] = 1; kept++; keptArea += a; }
      }
      const frac = keptArea / N;
      if (!kept) return { repaired: false, frac: 0 };
      const mask = S(new cv.Mat(h, w, cv.CV_8UC1)), gray = S(new cv.Mat(h, w, cv.CV_8UC1));
      let md = mask.data, gr = gray.data; const lab = labels.data32S; d = rgb.data;
      for (let p = 0; p < N; p++) md[p] = keep[lab[p]] ? 255 : 0;
      // grow into the halo: pixels much brighter (min channel) than their wide neighbourhood
      for (let p = 0, i = 0; p < N; p++, i += 3) gr[p] = Math.min(d[i], d[i + 1], d[i + 2]);
      const gsm = S(resizeMax(gray, 400).mat), bgs = S(new cv.Mat()), bg = S(new cv.Mat());
      cv.medianBlur(gsm, bgs, odd(0.06 * Math.min(gsm.cols, gsm.rows)));
      cv.resize(bgs, bg, new cv.Size(w, h), 0, 0, cv.INTER_LINEAR);
      const inv = S(new cv.Mat()); cv.threshold(mask, inv, 0, 255, cv.THRESH_BINARY_INV);
      const dtm = S(new cv.Mat()); cv.distanceTransform(inv, dtm, cv.DIST_L2, 3);
      const dd2 = dtm.data32F, bgd = bg.data, R = Math.sqrt(keptArea / kept) * 0.6 + 3;
      const thr = 26 - 14 * strength;
      md = mask.data; gr = gray.data;
      for (let p = 0; p < N; p++) if (!md[p] && dd2[p] <= R && gr[p] - bgd[p] > thr) md[p] = 255;
      const k3 = S(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(5, 5)));
      cv.dilate(mask, mask, k3);
      inpaintScaled(rgb, mask, Math.sqrt(keptArea / kept));
      return { repaired: true, frac, blobs: kept, large: frac > 0.006 };
    } finally { S.free(); }
  }

  /** Telea inpainting; large holes are filled on a reduced copy (cost grows with area x radius^2) and pasted back.
   *  Works in place on rgb; mask is 8-bit, non-zero where pixels are filled. */
  function inpaintScaled(rgb, mask, holeSize) {
    const S = scope();
    try {
      const f = clamp(6 / Math.max(6, holeSize * 0.5), 0.2, 1);
      if (f >= 0.99) { const out = S(new cv.Mat()); cv.inpaint(rgb, mask, out, 5, cv.INPAINT_TELEA); out.copyTo(rgb); return; }
      const sz = new cv.Size(Math.max(8, Math.round(rgb.cols * f)), Math.max(8, Math.round(rgb.rows * f)));
      const sm = S(new cv.Mat()), smk = S(new cv.Mat()), fill = S(new cv.Mat()), up = S(new cv.Mat());
      cv.resize(rgb, sm, sz, 0, 0, cv.INTER_AREA);
      cv.resize(mask, smk, sz, 0, 0, cv.INTER_NEAREST);
      const k = S(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(3, 3))); cv.dilate(smk, smk, k);
      cv.inpaint(sm, smk, fill, 5, cv.INPAINT_TELEA);
      cv.resize(fill, up, new cv.Size(rgb.cols, rgb.rows), 0, 0, cv.INTER_CUBIC);
      // feathered paste
      const fm = S(new cv.Mat()); mask.convertTo(fm, cv.CV_32F, 1 / 255);
      cv.GaussianBlur(fm, fm, new cv.Size(0, 0), Math.max(1.5, 2 / f));
      const md = mask.data, fd = fm.data32F, ud = up.data, d = rgb.data, N = rgb.cols * rgb.rows;
      for (let p = 0, i = 0; p < N; p++, i += 3) {
        const a = md[p] ? 1 : Math.min(1, fd[p] * 1.6); if (a <= 0.001) continue;
        d[i] = d[i] + (ud[i] - d[i]) * a; d[i + 1] = d[i + 1] + (ud[i + 1] - d[i + 1]) * a; d[i + 2] = d[i + 2] + (ud[i + 2] - d[i + 2]) * a;
      }
    } finally { S.free(); }
  }

  // ------------------------------------------------------------------ dust, specks and scratches
  /** Specks: residual against a small median (Dust & Scratches idea), kept only if compact and isolated.
   *  Scratches: residual against a large median (removes lines up to ~k2/2 wide), kept only if long, thin,
   *  high-contrast and lying on smooth surroundings. Accepted pixels are Telea-inpainted. */
  function removeDust(rgb, sDust, sScratch, debug) {
    const S = scope();
    try {
      const w = rgb.cols, h = rgb.rows, N = w * h, maxS = Math.max(w, h), sc = Math.max(1, maxS / 1400);
      const gray = S(grayOf(rgb));
      // median sizes grow with the image: k1 (5-9 px) isolates specks, k2 (11-21 px) also removes thin lines
      const k1 = clamp(odd(maxS / 600 + 3), 5, 9), k2 = clamp(odd(maxS / 280 + 7), 11, 21);
      const med1 = S(new cv.Mat()); cv.medianBlur(gray, med1, k1);
      // the large median is a defect-free background estimate: on big images it is computed at half size
      // (a quarter of the work) and interpolated back; the residual still uses the full-resolution pixels
      const hw = Math.max(1, w >> 1), hh = Math.max(1, h >> 1);
      const med2 = S(new cv.Mat()), m2h = S(new cv.Mat());
      if (maxS > 1800) {
        const gh2 = S(new cv.Mat()); cv.resize(gray, gh2, new cv.Size(hw, hh), 0, 0, cv.INTER_AREA);
        cv.medianBlur(gh2, m2h, Math.max(3, odd(k2 / 2)));
        cv.resize(m2h, med2, new cv.Size(w, h), 0, 0, cv.INTER_LINEAR);
      } else { cv.medianBlur(gray, med2, k2); cv.resize(med2, m2h, new cv.Size(hw, hh), 0, 0, cv.INTER_AREA); }
      // typed-array views into the engine's heap go stale if an allocation grows it: allocate first, then take views
      const absr = S(new cv.Mat(h, w, cv.CV_8UC1));
      let g = gray.data, m1 = med1.data, m2 = med2.data;
      { const ad = absr.data; for (let i = 0; i < N; i++) ad[i] = Math.min(255, Math.abs(g[i] - m1[i])); }
      // robust local noise: median of |residual| (a thin defect is a minority of its window, so it cannot
      // inflate its own threshold the way a box mean would); computed at half size for speed
      const loc = S(new cv.Mat()); const bk = odd(0.0125 * Math.min(w, h)) | 1;
      const ahalf = S(new cv.Mat()); cv.resize(absr, ahalf, new cv.Size(Math.max(1, w >> 2), Math.max(1, h >> 2)), 0, 0, cv.INTER_AREA);
      const lhalf = S(new cv.Mat()); cv.medianBlur(ahalf, lhalf, Math.max(3, odd(bk / 2)));
      cv.resize(lhalf, loc, new cv.Size(w, h), 0, 0, cv.INTER_LINEAR);
      // local structure of the defect-free (large-median) image, at half resolution (smooth context maps)
      const m2f = S(new cv.Mat()); m2h.convertTo(m2f, cv.CV_32F);
      const sq = S(new cv.Mat()); cv.multiply(m2f, m2f, sq);
      const mu = S(new cv.Mat()), mu2 = S(new cv.Mat()), sk = odd(2 * sc + 3);
      cv.blur(m2f, mu, new cv.Size(sk, sk)); cv.blur(sq, mu2, new cv.Size(sk, sk));
      const ex = S(new cv.Mat()), ey = S(new cv.Mat());
      cv.Sobel(m2h, ex, cv.CV_32F, 1, 0, 3); cv.Sobel(m2h, ey, cv.CV_32F, 0, 1, 3);
      const cand = S(new cv.Mat(h, w, cv.CV_8UC1));
      g = gray.data; m1 = med1.data; m2 = med2.data;
      let ld = loc.data;
      const hidx = (i) => { const y = (i / w) | 0, x = i - y * w; return Math.min(hh - 1, y >> 1) * hw + Math.min(hw - 1, x >> 1); };
      // scratches on prints are usually bright (emulsion scraped away); dark lines are more often real detail, so they are
      // only removed at a high scratch setting
      const darkLines = sScratch >= 0.8;
      // absolute gates scale with the print's own tonal range: faded prints compress every residual
      const gh = new Float64Array(256); for (let i = 0; i < N; i += 3) gh[g[i]]++;
      const gt = Math.ceil(N / 3), range = Math.max(40, histPercentile(gh, gt, 0.99) - histPercentile(gh, gt, 0.01));
      const rs = clamp(range / 200, 0.35, 1.2);
      // gates: an absolute residual (scaled by the tonal range) and a multiple of local noise; a higher strength lowers both
      const tD = (26 - 12 * sDust) * rs, kD = 5.2 - 1.6 * sDust;
      const tL = (34 - 14 * sScratch) * rs, kL = 5.5 - 1.5 * sScratch;
      const cd = cand.data;
      for (let i = 0; i < N; i++) {
        // candidate pixels: far from the small median (specks) or above the large median (scratches)
        const sig = 1.48 * ld[i] + 1.0;
        const d1 = sDust > 0 && Math.abs(g[i] - m1[i]) > Math.max(tD, kD * sig);
        const r2 = g[i] - m2[i];
        const d2 = sScratch > 0 && (darkLines ? Math.abs(r2) : r2) > Math.max(tL, kL * sig);
        cd[i] = d1 || d2 ? 255 : 0;
      }
      const labels = S(new cv.Mat()), stats = S(new cv.Mat()), cents = S(new cv.Mat());
      const n = cv.connectedComponentsWithStats(cand, labels, stats, cents, 8, cv.CV_32S);
      // per component: half-width (distance transform), contrast against each median, and how smooth its surroundings
      // are (local spread and gradient of the defect-free image)
      const dt = S(new cv.Mat()); cv.distanceTransform(cand, dt, cv.DIST_L2, 3);
      g = gray.data; m1 = med1.data; m2 = med2.data;
      const sd = stats.data32S, dtd = dt.data32F, mud = mu.data32F, mu2d = mu2.data32F, exd = ex.data32F, eyd = ey.data32F;
      let lab = labels.data32S;
      const maxHalf = new Float32Array(n), c1 = new Float32Array(n), c2 = new Float32Array(n), stc = new Float32Array(n), egc = new Float32Array(n);
      for (let i = 0; i < N; i++) {
        const l = lab[i]; if (!l) continue;
        if (dtd[i] > maxHalf[l]) maxHalf[l] = dtd[i];
        c1[l] += Math.abs(g[i] - m1[i]); c2[l] += Math.abs(g[i] - m2[i]);
        const j = hidx(i);
        stc[l] += Math.sqrt(Math.max(0, mu2d[j] - mud[j] * mud[j]));
        egc[l] += Math.hypot(exd[j], eyd[j]) / 4; // half-res gradient is ~2x per pixel; /4 keeps the full-res scale
      }
      // a speck is small, compact, contrasting and on smooth surroundings; a scratch is long, thin, stretched or sparse,
      // contrasting and on smooth surroundings
      const dustArea = Math.PI * (3.6 * sc + 1) ** 2 * (0.7 + 0.6 * sDust);
      const lineHalf = (1.8 + 1.6 * sScratch) * sc;
      const minLine = (0.07 - 0.035 * sScratch) * maxS;
      const keep = new Uint8Array(n);
      let nd = 0, ns = 0, px = 0;
      for (let i = 1; i < n; i++) {
        const bw = sd[i * 5 + 2], bh = sd[i * 5 + 3], a = sd[i * 5 + 4];
        const con1 = c1[i] / a, con2 = c2[i] / a, struct = stc[i] / a, edge = egc[i] / a;
        const len = Math.hypot(bw, bh), fill = a / Math.max(1, bw * bh);
        if (sDust > 0 && a <= dustArea && Math.max(bw, bh) <= 3.2 * Math.sqrt(a) + 2 && con1 >= tD && struct <= 0.4 * con1 + 3 && edge <= 0.5 * con1 + 2) {
          keep[i] = 1; nd++; px += a; continue;
        }
        if (sScratch > 0 && len >= minLine && maxHalf[i] <= lineHalf && (fill < 0.3 || Math.max(bw, bh) > 6 * Math.min(bw, bh))
            && con2 >= 1.3 * tL && struct <= 0.45 * con2) {
          keep[i] = 2; ns++; px += a;
        }
      }
      if (!px) return { stats: { pixels: 0, specks: 0, scratches: 0 } };
      const mask = S(new cv.Mat(h, w, cv.CV_8UC1));
      { const md = mask.data; lab = labels.data32S; for (let i = 0; i < N; i++) md[i] = keep[lab[i]] ? 255 : 0; }
      const k3 = S(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(3, 3)));
      cv.dilate(mask, mask, k3);
      const out = S(new cv.Mat());
      cv.inpaint(rgb, mask, out, Math.min(5, Math.round(3 * sc)), cv.INPAINT_TELEA);
      out.copyTo(rgb);
      const res = { stats: { pixels: px, frac: +(px / N).toFixed(5), specks: nd, scratches: ns, k1, k2, rangeScale: +rs.toFixed(2) } };
      if (debug) res.mask = { width: w, height: h, data: new Uint8Array(mask.data) };
      return res;
    } finally { S.free(); }
  }

  /** Marks the user points at. Inside each circle only the pixels that stand out from a median three times wider
   *  are filled (so the texture around a small mark survives); a mark with no clear outline is filled whole.
   *  (OpenCV's 8-bit median counts in 16 bits, so its window is kept under 256 px.) */
  function healSpots(rgb, spots) {
    const S = scope();
    try {
      const w = rgb.cols, h = rgb.rows, M = Math.max(w, h);
      const gray = S(grayOf(rgb)), mask = S(cv.Mat.zeros(h, w, cv.CV_8UC1));
      let n = 0, rmax = 0;
      for (const sp of spots.slice(0, 400)) {
        const [nx, ny, nr] = sp.map(Number); if (![nx, ny, nr].every(Number.isFinite)) continue;
        const cx = nx * w, cy = ny * h, r = clamp(nr * M, 2, 0.2 * M);
        if (cx < -r || cy < -r || cx > w + r || cy > h + r) continue;
        const pad = Math.ceil(3 * r) + 2;
        const x0 = clamp(Math.floor(cx - pad), 0, w - 1), y0 = clamp(Math.floor(cy - pad), 0, h - 1);
        const x1 = clamp(Math.ceil(cx + pad), x0 + 1, w), y1 = clamp(Math.ceil(cy + pad), y0 + 1, h);
        const rw = x1 - x0, rh = y1 - y0; if (rw < 3 || rh < 3) continue;
        const roi = gray.roi(new cv.Rect(x0, y0, rw, rh)), med = new cv.Mat();
        try {
          cv.medianBlur(roi, med, clamp(odd(2 * r + 1), 3, clamp(odd(Math.min(rw, rh) - 2), 3, 255)));
          const g = copyOf(roi); const gd = g.data, md = med.data, kd = mask.data;   // views taken after the allocations
          const inC = [], dev = [];
          for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) {
            const dx = x0 + x + 0.5 - cx, dy = y0 + y + 0.5 - cy;
            if (dx * dx + dy * dy <= r * r) { const i = y * rw + x; inC.push(i); dev.push(Math.abs(gd[i] - md[i])); }
          }
          g.delete();
          if (!inC.length) continue;
          const sorted = Float32Array.from(dev); sorted.sort(); const p95 = sorted[Math.floor(0.95 * (sorted.length - 1))];
          const thr = Math.max(10, 0.35 * p95);
          let hit = 0; for (let k = 0; k < inC.length; k++) if (dev[k] > thr) hit++;
          const whole = hit < 0.04 * inC.length;
          for (let k = 0; k < inC.length; k++) if (whole || dev[k] > thr) { const i = inC[k], y = (i / rw) | 0, x = i - y * rw; kd[(y0 + y) * w + x0 + x] = 255; }
          n++; rmax = Math.max(rmax, r);
        } finally { roi.delete(); med.delete(); }
      }
      if (!n) return 0;
      const k5 = S(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(5, 5)));
      cv.dilate(mask, mask, k5);
      const out = S(new cv.Mat());
      cv.inpaint(rgb, mask, out, clamp(Math.round(0.5 * rmax), 3, 15), cv.INPAINT_TELEA);
      out.copyTo(rgb);
      return n;
    } finally { S.free(); }
  }

  // ------------------------------------------------------------------ film negatives
  /** Negative to positive, the way an enlarger prints it. Each channel's transmission is divided by the film base
   *  (the clearest film; on colour film it carries the orange mask) and turned into density. Density is stretched per
   *  channel between the base and the densest 0.5%, which also balances the mask and the colour, and is then printed
   *  through a fixed 1.8 log-exposure range. Everything is a per-channel lookup table, so it costs one pass.
   *  Black-and-white negatives are done on luminance. The film base is read from the unexposed rebate around the
   *  frame when there is one (and the rebate is cropped off), otherwise from the clearest 0.5% of the frame.
   *  Works in place; returns {kind, channels: the base and densest value of each, crop, rebate}, or null for a flat
   *  picture. */
  function invertNegative(rgb, kind) {
    const S = scope();
    try {
      const w = rgb.cols, h = rgb.rows, bw = kind === 'bw';
      const src = bw ? S(grayOf(rgb)) : rgb;
      const nc = bw ? 1 : 3, d = src.data;
      const reb = findRebate(d, w, h, nc);
      const cx = reb ? reb.crop.x : 0, cy = reb ? reb.crop.y : 0, cw = reb ? reb.crop.w : w, ch = reb ? reb.crop.h : h;
      // statistics from the inner 90% of the frame (sprocket holes and the light box stay out)
      const mx = Math.round(0.05 * cw), my = Math.round(0.05 * ch);
      const hist = Array.from({ length: nc }, () => new Float64Array(256)); let n = 0;
      for (let y = cy + my; y < cy + ch - my; y += 2) for (let x = cx + mx; x < cx + cw - mx; x += 2) { const i = (y * w + x) * nc; for (let c = 0; c < nc; c++) hist[c][d[i + c]]++; n++; }
      if (n < 100) return null;
      const channels = [];
      for (let c = 0; c < nc; c++) {
        const p995 = histPercentile(hist[c], n, 0.995);
        const base = Math.max(1, reb ? Math.max(reb.base[c], p995) : p995), dense = Math.min(base - 1, histPercentile(hist[c], n, 0.005));
        const range = negativeRange(base, dense);
        if (!(range > 0.05)) return null;                                    // flat: nothing to print
        channels.push({ base, dense, range: +range.toFixed(2) });
      }
      const neg = { kind, channels, crop: reb ? reb.crop : null, rebate: !!reb };
      applyNegative(rgb, neg);
      return neg;
    } finally { S.free(); }
  }
  // linear light of an 8-bit value, floored so its density is finite; and the density range from film base to densest
  const negLin = (v) => { const c = v / 255; return Math.max(1e-4, c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4); };
  const negativeRange = (base, dense) => -Math.log10(negLin(Math.max(0, dense)) / negLin(base));
  /** Prints a negative through the tables given by its measured channels (see invertNegative). In place. */
  function applyNegative(rgb, { kind, channels }) {
    const enc = (x) => { const c = x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055; return clamp(Math.round(255 * c), 0, 255); };
    const luts = channels.map(({ base, dense }) => {
      const lb = negLin(base), range = negativeRange(base, dense);
      return Uint8Array.from({ length: 256 }, (_, v) => enc(10 ** ((clamp(Math.max(0, -Math.log10(negLin(v) / lb)) / range, 0, 1) - 1) * 1.8)));
    });
    if (kind === 'bw') {
      const grey = grayOf(rgb), L = luts[0], g = grey.data; for (let i = 0; i < g.length; i++) g[i] = L[g[i]];
      cv.cvtColor(grey, rgb, cv.COLOR_GRAY2RGB); grey.delete();
    } else {
      const d = rgb.data; for (let i = 0; i < d.length; i += 3) { d[i] = luts[0][d[i]]; d[i + 1] = luts[1][d[i + 1]]; d[i + 2] = luts[2][d[i + 2]]; }
    }
  }
  /** The rebate: from an edge inward, rows (or columns) that are mostly one uniform colour, brighter than the
   *  picture on average, ending abruptly within 12% of the size. */
  function findRebate(d, w, h, nc) {
    const sides = [];
    const lineAt = (side, k) => {                                   // pixel indices of row/column k from an edge
      const idx = [];
      if (side === 0 || side === 2) { const y = side === 0 ? k : h - 1 - k; for (let x = 0; x < w; x += 2) idx.push((y * w + x) * nc); }
      else { const x = side === 3 ? k : w - 1 - k; for (let y = 0; y < h; y += 2) idx.push((y * w + x) * nc); }
      return idx;
    };
    const median = (idx, c) => { const v = idx.map((i) => d[i + c]).sort((a, b) => a - b); return v[v.length >> 1]; };
    let lumAll = 0, nAll = 0; for (let i = 0; i < w * h; i += 97) { lumAll += d[i * nc]; nAll++; }
    const meanFrame = lumAll / Math.max(1, nAll);
    for (let side = 0; side < 4; side++) {
      const len = side % 2 === 0 ? h : w, lim = Math.floor(0.12 * len);
      if (lim < 4) continue;
      // a sliver of light box outside the film (near white) may lead the crop: step over it
      let s0 = 0;
      while (s0 < 0.03 * len) { const l = lineAt(side, s0); let white = true; for (let c = 0; c < nc; c++) if (median(l, c) < 236) white = false; if (!white) break; s0++; }
      const ref = []; const l0 = lineAt(side, s0 + 2); for (let c = 0; c < nc; c++) ref.push(median(l0, c));
      if (ref[0] < meanFrame) continue;                              // film base is clearer (brighter) than the picture
      const frac = (k) => { const idx = lineAt(side, k); let m = 0; for (const i of idx) { let ok = true; for (let c = 0; c < nc; c++) if (Math.abs(d[i + c] - ref[c]) > 14) { ok = false; break; } if (ok) m++; } return m / idx.length; };
      if (frac(s0 + 2) < 0.7) continue;
      let k = s0 + 2; while (k < lim && frac(k) >= 0.6) k++;             // from the reference line (edge pixels are blended)
      if (k - s0 < 5 || k >= lim) continue;
      // a flat band (no drift from its first line to its last), then an abrupt drop in how much of each line is
      // film base (a dark sky or shadow fades out over many lines instead)
      const lastRow = lineAt(side, k - 1); let flat = true;
      for (let c = 0; c < nc; c++) if (Math.abs(median(lastRow, c) - ref[c]) > 6) flat = false;
      let after = 0; for (let j = k + 1; j <= Math.min(len - 1, k + 5); j++) after = Math.max(after, frac(j));
      if (!flat || frac(k - 2) - after < 0.35) continue;
      sides[side] = { cut: k + 1, ref };
    }
    if (!sides.some(Boolean)) return null;
    const top = sides[0] ? sides[0].cut : 0, right = sides[1] ? sides[1].cut : 0, bottom = sides[2] ? sides[2].cut : 0, left = sides[3] ? sides[3].cut : 0;
    const cw = w - left - right, ch = h - top - bottom;
    if (cw < 0.6 * w || ch < 0.6 * h) return null;
    const found = sides.filter(Boolean), base = [];
    for (let c = 0; c < nc; c++) { const v = found.map((f) => f.ref[c]).sort((a, b) => a - b); base.push(v[v.length >> 1]); }
    return { crop: { x: left, y: top, w: cw, h: ch }, base };
  }
  /** Orange-masked colour film: even the clearest film (the brightest part of a negative) is strongly orange,
   *  where a print's brightest part is paper, near neutral. Checked inside the found region of the small image. */
  function looksLikeColourNegative(small, quad) {
    const S = scope();
    try {
      const xs = quad.map((p) => p[0]), ys = quad.map((p) => p[1]);
      const x0 = clamp(Math.floor(Math.min(...xs)), 0, small.cols - 2), y0 = clamp(Math.floor(Math.min(...ys)), 0, small.rows - 2);
      const x1 = clamp(Math.ceil(Math.max(...xs)), x0 + 2, small.cols), y1 = clamp(Math.ceil(Math.max(...ys)), y0 + 2, small.rows);
      const roi = small.roi(new cv.Rect(x0, y0, x1 - x0, y1 - y0)), lab = S(new cv.Mat());
      cv.cvtColor(roi, lab, cv.COLOR_RGB2Lab); roi.delete();
      const d = lab.data, n = lab.rows * lab.cols, hl = new Float64Array(256);
      for (let i = 0; i < n; i++) hl[d[3 * i]]++;
      const lTop = histPercentile(hl, n, 0.97);
      let sa = 0, sb = 0, k = 0, ma = 0, mb = 0;
      for (let i = 0; i < n; i++) { ma += d[3 * i + 1] - 128; mb += d[3 * i + 2] - 128; if (d[3 * i] >= lTop) { sa += d[3 * i + 1] - 128; sb += d[3 * i + 2] - 128; k++; } }
      if (!k) return false;
      const ta = sa / k, tb = sb / k, hue = Math.atan2(tb, ta) * 180 / Math.PI;
      return ta >= 12 && tb >= 22 && Math.hypot(ta, tb) >= 30 && hue >= 35 && hue <= 75 && ma / n >= 8 && mb / n >= 14;
    } catch (e) { return false; } finally { S.free(); }
  }

  // ------------------------------------------------------------------ colour and tone restoration
  /** A 640 px copy of the picture and the box to measure inside it: 2.5% in from each edge, plus the white border when
   *  there is one. Returns {sm, x0, y0, x1, y1, s}; the caller deletes sm. */
  function interiorSample(rgb, border) {
    const sm = resizeMax(rgb, 640).mat, w = sm.cols, h = sm.rows, s = w / rgb.cols;
    const m = Math.round(0.025 * Math.min(w, h)) + (border ? Math.round(border.width * s) + 2 : 0);
    return { sm, x0: m, y0: m, x1: w - m, y1: h - m, s };
  }

  /** Toned or stained black-and-white prints have a tint that is a function of tone (sepia, yellowing, selenium);
   *  colour photographs do not. Residual chroma after removing the per-tone median tint separates the two.
   *  Returns {res50, res90: residual chroma percentiles, c99: 99th percentile chroma, hueR: how concentrated the hue
   *  is (0..1), hue: degrees, far6: share of pixels more than 6 units off their tone's tint, curve: per-tone median
   *  tint, used by toneTable}. */
  function toneTintResidual(rgb, border) {
    const r = resizeMax(rgb, 320), sm = r.mat;
    cv.GaussianBlur(sm, sm, new cv.Size(0, 0), 1.0);
    const lab = new cv.Mat(); cv.cvtColor(sm, lab, cv.COLOR_RGB2Lab);
    const w = lab.cols, h = lab.rows, d = lab.data;
    const m = Math.round(0.04 * Math.min(w, h)) + (border ? Math.round(border.width * r.scale) + 1 : 0);
    const NB = 16, ha = Array.from({ length: NB }, () => new Uint32Array(256)), hb = Array.from({ length: NB }, () => new Uint32Array(256)), cnt = new Uint32Array(NB);
    const hl = new Uint32Array(256);
    for (let y = m; y < h - m; y++) for (let x = m; x < w - m; x++) { const i = (y * w + x) * 3, k = Math.min(NB - 1, d[i] >> 4); ha[k][d[i + 1]]++; hb[k][d[i + 2]]++; cnt[k]++; hl[d[i]]++; }
    const medOf = (hh, n) => { let acc = 0; for (let v = 0; v < 256; v++) { acc += hh[v]; if (acc * 2 >= n) return v; } return 128; };
    const ma = ha.map((hh, k) => medOf(hh, cnt[k])), mb = hb.map((hh, k) => medOf(hh, cnt[k]));
    const hr = new Uint32Array(257); let n = 0;
    for (let y = m; y < h - m; y++) for (let x = m; x < w - m; x++) {
      const i = (y * w + x) * 3, k = Math.min(NB - 1, d[i] >> 4);
      hr[Math.min(256, Math.round(4 * Math.hypot(d[i + 1] - ma[k], d[i + 2] - mb[k])))]++; n++;
    }
    // chroma level and how concentrated its hue is (chroma-weighted circular mean over clearly tinted pixels)
    const hc = new Uint32Array(257); let zx = 0, zy = 0, zw = 0, nc = 0, far = 0;
    for (let y = m; y < h - m; y++) for (let x = m; x < w - m; x++) {
      const i = (y * w + x) * 3, a = d[i + 1] - 128, b = d[i + 2] - 128, C = Math.hypot(a, b), k = Math.min(NB - 1, d[i] >> 4);
      hc[Math.min(256, Math.round(4 * C))]++; nc++;
      if (C > 6) { zx += a; zy += b; zw += C; }
      if (Math.hypot(d[i + 1] - ma[k], d[i + 2] - mb[k]) > 6) far++;
    }
    lab.delete(); sm.delete();
    const pct = (p) => { let acc = 0; for (let v = 0; v <= 256; v++) { acc += hr[v]; if (acc >= p * n) return v / 4; } return 64; };
    const pctC = (p) => { let acc = 0; for (let v = 0; v <= 256; v++) { acc += hc[v]; if (acc >= p * nc) return v / 4; } return 64; };
    const R = zw > 0 ? Math.hypot(zx, zy) / zw : 1, hue = ((Math.atan2(zy, zx) * 180 / Math.PI) + 360) % 360;
    const nl = hl.reduce((a, v) => a + v, 0);
    const curve = { ma, mb, cnt: Array.from(cnt), llo: histPercentile(hl, nl, 0.005), lhi: histPercentile(hl, nl, 0.995) };
    return { res50: pct(0.5), res90: pct(0.9), c99: pctC(0.99), hueR: +R.toFixed(3), hue: Math.round(hue), far6: +(far / Math.max(1, n)).toFixed(3), curve };
  }

  /** The print's own tone as a function of brightness, measured before clean-up and reduced to its dominant hue,
   *  so phone-camera blotches and stains are not brought back. Toning is strongest in the mid-tones; paper white
   *  stays nearly clean and black stays black. Indexed by the cleaned image's 8-bit Lab L. */
  function toneTable(tt) {
    if (!tt || !tt.curve) return null;
    const { ma, mb, cnt, llo, lhi } = tt.curve, total = cnt.reduce((a, b) => a + b, 0);
    const hu = tt.hue * Math.PI / 180, ux = Math.cos(hu), uy = Math.sin(hu);
    const pts = [];
    for (let k = 0; k < ma.length; k++) {
      if (cnt[k] < 0.003 * total) continue;
      const t = clamp((k * 16 + 8 - llo) / Math.max(1, lhi - llo), 0, 1);
      pts.push([t, Math.max(0, (ma[k] - 128) * ux + (mb[k] - 128) * uy)]);
    }
    if (pts.length < 2) return null;
    pts.sort((p, q) => p[0] - q[0]);
    const at = (t) => {
      if (t <= pts[0][0]) return pts[0][1];
      for (let i = 1; i < pts.length; i++) if (t <= pts[i][0]) { const [t0, c0] = pts[i - 1], [t1, c1] = pts[i]; return c0 + (c1 - c0) * (t - t0) / Math.max(1e-6, t1 - t0); }
      return pts[pts.length - 1][1];
    };
    const ss = (a, b, x) => { const u = clamp((x - a) / (b - a), 0, 1); return u * u * (3 - 2 * u); };
    const a = new Float32Array(256), b = new Float32Array(256);
    for (let L = 0; L < 256; L++) {
      const t = L / 255, env = Math.min(1, t / 0.12) * (1 - 0.55 * ss(0.7, 1, t));
      const c = Math.min(18, at(t)) * env;
      a[L] = c * ux; b[L] = c * uy;
    }
    return { a, b, hue: tt.hue, peak: Math.max(...pts.map((p) => p[1])) };
  }

  /** Colour and tone restoration, in place. Decides black-and-white or colour (automatically unless st.mono says),
   *  then:
   *   black-and-white: one density tone curve on luminance (toward paper white and black, only ever expanding the
   *     range); the stain or tint is removed in proportion to st.color, and a toneTable is prepared so finishLab
   *     can put the print's own tone back;
   *   colour: per-dye density re-normalisation that undoes uneven dye fading, applied only as far as the shadow-side
   *     imbalance between the dyes shows fading (E), then the same kind of tone stretch.
   *  border, when given, supplies paper white. Returns the decision and measurements (used by finishLab and shown to
   *  the user). */
  function restoreColor(rgb, st, border) {
    const smp = interiorSample(rgb, border), sm = smp.sm, d = sm.data, w = sm.cols;
    const hist = [new Float64Array(256), new Float64Array(256), new Float64Array(256)];
    let n = 0, sx = [0, 0, 0], sxx = [0, 0, 0], sxy = [0, 0, 0]; // RG, RB, GB
    for (let y = smp.y0; y < smp.y1; y++) for (let x = smp.x0; x < smp.x1; x++) {
      const i = (y * w + x) * 3, r = d[i], g = d[i + 1], b = d[i + 2];
      hist[0][r]++; hist[1][g]++; hist[2][b]++; n++;
      sx[0] += r; sx[1] += g; sx[2] += b; sxx[0] += r * r; sxx[1] += g * g; sxx[2] += b * b;
      sxy[0] += r * g; sxy[1] += r * b; sxy[2] += g * b;
    }
    // border reference (paper white) measured before releasing the sample
    let paper = null;
    if (border) {
      const bw = Math.max(1, Math.round(border.width * smp.s)), vals = [[], [], []];
      for (let y = Math.round(bw * 0.3); y < Math.round(bw * 0.7); y++) for (let x = Math.round(0.1 * w); x < 0.9 * w; x += 2) {
        const i = (y * w + x) * 3; vals[0].push(d[i]); vals[1].push(d[i + 1]); vals[2].push(d[i + 2]);
      }
      paper = vals.map(median);
    }
    sm.delete();
    if (n < 100) return { skipped: true };
    const mean = sx.map((v) => v / n), varc = sxx.map((v, c) => Math.max(1e-6, v / n - mean[c] ** 2));
    const cov = (k, a, b) => sxy[k] / n - mean[a] * mean[b];
    const corr = [cov(0, 0, 1) / Math.sqrt(varc[0] * varc[1]), cov(1, 0, 2) / Math.sqrt(varc[0] * varc[2]), cov(2, 1, 2) / Math.sqrt(varc[1] * varc[2])];
    const corrMin = Math.min(...corr);
    const tt = toneTintResidual(rgb, border);
    // Toned black-and-white: tint explained by tone, or only a weak warm (sepia/yellowed) tint with one dominant hue.
    // The second test keeps old prints black-and-white when a phone camera adds bluish blotches (or there is ink) in the
    // shadows; pale early colour (autochromes) has more of its area off the dominant hue and stays colour.
    const warmLowChroma = tt.c99 < 28 && tt.hue >= 40 && tt.hue <= 115 && tt.hueR >= 0.8 && tt.far6 < 0.2;
    const autoMono = corrMin >= 0.985 || (tt.res90 < 4.6 && tt.res50 <= 2.05) || warmLowChroma;
    const mono = st.mono === 'mono' ? true : st.mono === 'color' ? false : autoMono;
    const pLo = 0.005, pHi = 0.995;
    const vlo = hist.map((hh) => histPercentile(hh, n, pLo)), vhi = hist.map((hh) => histPercentile(hh, n, pHi));
    const info = { mono, corrMin: +corrMin.toFixed(4), tint: tt, vlo, vhi, paper };
    const sC = st.color, sF = st.fade;
    // Densities beyond DCAP (~v=22) are "black enough": near-black values are too noisy to compare channels.
    const DCAP = 2.1, DOUT_LO = DENS[246], DOUT_HI = DCAP;
    const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

    // black-and-white: one tone curve; each channel moves toward the toned luminance by the stain-removal amount
    if (mono) {
      // luminance histogram for the tone curve
      const hy = new Float64Array(256); let ny = 0;
      const sm2 = resizeMax(rgb, 640).mat, d2 = sm2.data;
      for (let i = 0; i < d2.length; i += 3) { hy[lin2s(0.2126 * S2L[d2[i]] + 0.7152 * S2L[d2[i + 1]] + 0.0722 * S2L[d2[i + 2]])]++; ny++; }
      sm2.delete();
      const ylo = histPercentile(hy, ny, pLo), yhi = histPercentile(hy, ny, pHi);
      let Dlo = DENS[yhi]; const Dhi = Math.min(DENS[ylo], DCAP);
      if (paper) Dlo = DENS[lin2s(0.2126 * S2L[paper[0]] + 0.7152 * S2L[paper[1]] + 0.0722 * S2L[paper[2]])];
      const F = Math.max(smooth(0.1, 0.6, DCAP - Dhi), paper ? 1 : 0, smooth(4, 14, Math.max(...mean) - Math.min(...mean)));
      const tone = toneMap(Dlo, Dhi, DOUT_LO, DOUT_HI, paper ? 9 : 0.03 + 0.3 * F, 2.6);
      info.evidence = { F: +F.toFixed(3) };
      const lut = new Uint8Array(256);
      for (let v = 0; v < 256; v++) { const D = DENS[v]; lut[v] = lin2s(Math.pow(10, -lerp(D, tone(D), sF))); }
      const amt = st.mono === 'auto' ? clamp(sC / 0.8, 0, 1) : 1; // share of the stain/tint removed
      if (st.tone > 0) { info.toneTable = toneTable(tt); info.toneK = st.tone; }
      const dd = rgb.data, N = rgb.cols * rgb.rows;
      for (let p = 0, i = 0; p < N; p++, i += 3) {
        const Y = lin2s(0.2126 * S2L[dd[i]] + 0.7152 * S2L[dd[i + 1]] + 0.0722 * S2L[dd[i + 2]]);
        const yv = lut[Y];
        for (let c = 0; c < 3; c++) dd[i + c] = Math.round(lerp(lut[dd[i + c]], yv, amt));
      }
      info.tone = { Dlo: +Dlo.toFixed(3), Dhi: +Dhi.toFixed(3) };
      info.neutral = amt >= 0.999;
      return info;
    }

    // colour: per-dye density re-normalisation, gated by evidence of dye fading
    const Dlo = vhi.map((v) => DENS[v]), Dhi = vlo.map((v) => Math.min(DENS[v], DCAP));
    const DhiU = vlo.map((v) => Math.min(DENS[v], 2.5));     // for targets: deeper, but clear of the noise floor
    const imb = Math.max(...Dhi) - Math.min(...Dhi);          // shadow-side dye imbalance (capped: near-black is noise)
    const E = smooth(0.08, 0.4, imb);                          // evidence that a dye layer faded
    const lift = DOUT_HI - Math.max(...Dhi);                   // blacks lifted in every channel
    const F = Math.max(E, smooth(0.1, 0.6, lift));
    const DhiT = Math.max(...DhiU);
    // Highlight anchor per channel: fading scales dye density toward the paper base (Beer-Lambert), so every channel is
    // anchored at a common base and scaled by its shadow ratio. A white border, when present, is the true paper base.
    const base = paper ? paper.map((v) => DENS[v]) : null;
    const commonBase = Math.min(DOUT_LO + 0.02, ...Dlo);
    const maps = [0, 1, 2].map((c) => {
      const hi = DhiU[c], lo = base ? base[c] : commonBase, tgtLo = base ? Math.min(...base) : commonBase;
      const span = Math.max(0.05, hi - lo);
      const a = (DhiT - tgtLo) / span, b = tgtLo - a * lo;
      return { a: clamp(a, 0.5, 3.2), b };
    });
    const DloT = base ? Math.min(...base) : Math.min(...Dlo);
    const tone = toneMap(DloT, DhiT, DOUT_LO, DOUT_HI, paper ? 9 : 0.03 + 0.3 * F);
    const amtC = sC * (paper ? Math.max(E, 0.6) : E);
    info.evidence = { imb: +imb.toFixed(3), E: +E.toFixed(3), F: +F.toFixed(3), amtC: +amtC.toFixed(3) };
    const luts = [0, 1, 2].map((c) => {
      const lut = new Uint8Array(256), { a, b } = maps[c];
      for (let v = 0; v < 256; v++) {
        const D = DENS[v];
        const D1 = lerp(D, a * D + b, amtC);
        const D2 = lerp(D1, tone(D1), sF);
        lut[v] = lin2s(Math.pow(10, -Math.max(0, D2)));
      }
      return lut;
    });
    const dd = rgb.data, N = rgb.cols * rgb.rows;
    const l0 = luts[0], l1 = luts[1], l2 = luts[2];
    for (let i = 0; i < 3 * N; i += 3) { dd[i] = l0[dd[i]]; dd[i + 1] = l1[dd[i + 1]]; dd[i + 2] = l2[dd[i + 2]]; }
    info.maps = maps.map((m) => ({ a: +m.a.toFixed(3), b: +m.b.toFixed(3) }));
    info.target = { lo: +DloT.toFixed(3), hi: +DhiT.toFixed(3) };
    return info;
  }

  /** Global tone stretch in density space: only ever expands the range. Highlights move toward paper white
   *  by at most hlMax density (evidence-gated), shadows toward black with the slope capped at kMax (1.9x).
   *  Returns a function from input density to output density. */
  function toneMap(lo, hi, outLo, outHi, hlMax, kMax = 1.9) {
    const L0 = lo > outLo ? Math.max(outLo, lo - hlMax) : lo, H0 = Math.max(hi, outHi);
    const k = Math.min((H0 - L0) / Math.max(0.05, hi - lo), kMax);
    return (D) => L0 + (D - lo) * k;
  }

  /** Lab pass: luminance denoise, CLAHE, adaptive vibrance, chroma denoise, unsharp mask. */
  function finishLab(rgb, st, cres) {
    const S = scope();
    try {
      const lab = S(new cv.Mat()); cv.cvtColor(rgb, lab, cv.COLOR_RGB2Lab);
      const ch = S(new cv.MatVector()); cv.split(lab, ch);
      const L = S(ch.get(0)), A = S(ch.get(1)), B = S(ch.get(2));
      const w = rgb.cols, h = rgb.rows, maxS = Math.max(w, h), N = w * h;
      // denoise: edge-preserving bilateral filter on L, blended by strength; colour blurred (at half size on large images)
      if (st.denoise > 0) {
        const t = S(new cv.Mat());
        cv.bilateralFilter(L, t, 5, 6 + 18 * st.denoise, 2.5, cv.BORDER_REFLECT);
        cv.addWeighted(L, 1 - st.denoise, t, st.denoise, 0, L);
        const sg = 0.6 + 2.2 * st.denoise;
        if (maxS > 1800) {
          const hs = new cv.Size(Math.max(1, w >> 1), Math.max(1, h >> 1)), t2 = S(new cv.Mat());
          for (const C of [A, B]) { cv.resize(C, t2, hs, 0, 0, cv.INTER_AREA); cv.GaussianBlur(t2, t2, new cv.Size(0, 0), Math.max(0.5, sg / 2)); cv.resize(t2, C, new cv.Size(w, h), 0, 0, cv.INTER_LINEAR); }
        } else { cv.GaussianBlur(A, A, new cv.Size(0, 0), sg); cv.GaussianBlur(B, B, new cv.Size(0, 0), sg); }
      }
      // local contrast: CLAHE on L, applied more to flat pictures (low lightness spread)
      if (st.contrast > 0) {
        const ld = L.data; let s1 = 0, s2 = 0;
        for (let i = 0; i < N; i += 7) { s1 += ld[i]; s2 += ld[i] * ld[i]; }
        const cnt = Math.ceil(N / 7), sd = Math.sqrt(Math.max(0, s2 / cnt - (s1 / cnt) ** 2));
        const need = clamp((58 - sd) / 26, 0, 1);
        const amt = st.contrast * need;
        const tiles = new cv.Size(Math.max(2, Math.round(8 * w / maxS)), Math.max(2, Math.round(8 * h / maxS)));
        const clahe = new cv.CLAHE(1.8, tiles), t = S(new cv.Mat());
        clahe.apply(L, t); clahe.delete();
        cv.addWeighted(L, 1 - amt, t, amt, 0, L);
        cres.contrast = { sd: +sd.toFixed(1), amt: +amt.toFixed(3) };
      }
      // brightness: a gamma curve on L, so mid-tones move while black and white stay put
      if (st.brightness) {
        const g = Math.pow(2, -1.2 * clamp(st.brightness, -0.5, 0.5)), lut = new Uint8Array(256), ld = L.data;
        for (let v = 0; v < 256; v++) lut[v] = Math.round(255 * Math.pow(v / 255, g));
        for (let i = 0; i < N; i++) ld[i] = lut[ld[i]];
      }
      // vibrance: lifts weak colours most, and only in washed-out pictures (mean chroma under 20)
      if (st.vibrance > 0 && !cres.mono) {
        const ad = A.data, bd = B.data; let cs = 0;
        for (let i = 0; i < N; i += 5) cs += Math.hypot(ad[i] - 128, bd[i] - 128);
        const meanC = cs / Math.ceil(N / 5);
        const boost = st.vibrance * clamp((20 - meanC) / 20, 0, 0.6);
        if (boost > 0.01) {
          // one table entry per (a, b) pair: 65536 roots instead of one per pixel
          const ta = new Uint8Array(65536), tb = new Uint8Array(65536);
          for (let j = 0; j < 65536; j++) {
            const a = (j >> 8) - 128, b = (j & 255) - 128, k = 1 + boost * clamp(1 - Math.hypot(a, b) / 60, 0, 1);
            ta[j] = clamp(Math.round(128 + a * k), 0, 255); tb[j] = clamp(Math.round(128 + b * k), 0, 255);
          }
          for (let i = 0; i < N; i++) { const j = (ad[i] << 8) | bd[i]; ad[i] = ta[j]; bd[i] = tb[j]; }
        }
        cres.vibrance = { meanC: +meanC.toFixed(1), boost: +boost.toFixed(3) };
      }
      // neutral black-and-white: clear any colour left
      if (cres.mono && cres.neutral) { A.setTo(new cv.Scalar(128)); B.setTo(new cv.Scalar(128)); }
      // sharpen: unsharp mask on L; the blur radius grows with the image and stays wider than a removed halftone screen,
      // so the dots are not sharpened back
      if (st.sharpen > 0) {
        const sg = Math.max(0.8, maxS / 2200, 0.9 * (cres.halftonePeriod || 0)), bl = S(new cv.Mat());
        if (sg > 2.5) {   // a wide blur only keeps low frequencies, so half size loses nothing and costs a quarter
          const t2 = S(new cv.Mat()); cv.resize(L, t2, new cv.Size(Math.max(1, w >> 1), Math.max(1, h >> 1)), 0, 0, cv.INTER_AREA);
          cv.GaussianBlur(t2, t2, new cv.Size(0, 0), sg / 2); cv.resize(t2, bl, new cv.Size(w, h), 0, 0, cv.INTER_LINEAR);
        } else cv.GaussianBlur(L, bl, new cv.Size(0, 0), sg);
        const amt = 0.9 * st.sharpen;
        cv.addWeighted(L, 1 + amt, bl, -amt, 0, L);
      }
      // toning: the print's own tone put back as a function of final lightness
      if (cres.mono && cres.neutral && cres.toneTable && cres.toneK > 0) {
        const T = cres.toneTable, k = cres.toneK, ld = L.data, ad = A.data, bd = B.data;
        const ta = Uint8Array.from(T.a, (v) => clamp(Math.round(128 + k * v), 0, 255)), tb = Uint8Array.from(T.b, (v) => clamp(Math.round(128 + k * v), 0, 255));
        for (let i = 0; i < N; i++) { const l = ld[i]; ad[i] = ta[l]; bd[i] = tb[l]; }
        cres.toned = { strength: k, hue: T.hue, peak: +T.peak.toFixed(1) };
      }
      const mv = S(new cv.MatVector()); mv.push_back(L); mv.push_back(A); mv.push_back(B);
      cv.merge(mv, lab);
      cv.cvtColor(lab, rgb, cv.COLOR_Lab2RGB);
    } finally { S.free(); }
  }

  // ------------------------------------------------------------------ multi-shot glare merge
  /** Combines several photos of one glossy print (the interface allows two to five) into one without glare. The shot
   *  with the least clipped area is the reference; the others are aligned to it with ORB features (glare masked
   *  out), a ratio test and a RANSAC homography, then matched in exposure (median gain per channel). Each output
   *  pixel is a weighted mean that strongly favours the darkest aligned shot (glare only ever adds light), feathered
   *  toward each shot's edges. opts: maxSide (working size, default 2400), ref (force the reference shot).
   *  Returns {image, used: shots combined, ref, notes}. */
  function mergeShots(imgs, opts = {}) {
    if (!cv) throw new Error('init first');
    const S = scope(), notes = [];
    try {
      const work = opts.maxSide || 2400;
      const mats = imgs.map((im) => { const m = toRGB(im); const r = resizeMax(m, work); m.delete(); return S(r.mat); });
      // reference = frame with the least saturated area
      const satFrac = mats.map((m) => { const d = m.data; let c = 0; for (let i = 0; i < d.length; i += 9) if (Math.min(d[i], d[i + 1], d[i + 2]) >= 246) c++; return c / (d.length / 9); });
      let ref = opts.ref ?? satFrac.indexOf(Math.min(...satFrac));
      const R = mats[ref], W = R.cols, H = R.rows;
      // ORB features on an 1100 px grey copy, with near-white (glare) areas masked out
      const featOf = (m) => {
        const r = resizeMax(m, 1100), g = grayOf(r.mat); r.mat.delete();
        const msk = new cv.Mat(); cv.threshold(g, msk, 244, 255, cv.THRESH_BINARY_INV);
        const kk = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(15, 15)); cv.erode(msk, msk, kk); kk.delete();
        const orb = new cv.ORB(4000), kp = new cv.KeyPointVector(), des = new cv.Mat();
        orb.detectAndCompute(g, msk, kp, des); orb.delete(); g.delete(); msk.delete();
        return { kp, des, s: r.scale };
      };
      const fr = featOf(R); S(fr.kp); S(fr.des);
      const warped = [], valid = [];
      for (let i = 0; i < mats.length; i++) {
        if (i === ref) { warped.push(R); const v = S(new cv.Mat(H, W, cv.CV_8UC1, new cv.Scalar(255))); valid.push(v); continue; }
        const fi = featOf(mats[i]); S(fi.kp); S(fi.des);
        if (fi.des.rows < 20 || fr.des.rows < 20) { notes.push(`Shot ${i + 1}: too few features; skipped.`); continue; }
        const bf = S(new cv.BFMatcher(cv.NORM_HAMMING, false)), mm = S(new cv.DMatchVectorVector());
        bf.knnMatch(fi.des, fr.des, mm, 2);
        const sp = [], dp = [];
        for (let k = 0; k < mm.size(); k++) {
          const pair = mm.get(k);
          if (pair.size() >= 2) {
            const a = pair.get(0), b = pair.get(1);
            if (a.distance < 0.75 * b.distance) { const p = fi.kp.get(a.queryIdx).pt, q = fr.kp.get(a.trainIdx).pt; sp.push(p.x, p.y); dp.push(q.x, q.y); }
          }
          pair.delete();
        }
        if (sp.length / 2 < 25) { notes.push(`Shot ${i + 1}: could not align (${sp.length / 2} matches); skipped.`); continue; }
        const sm = S(cv.matFromArray(sp.length / 2, 1, cv.CV_32FC2, sp)), dm = S(cv.matFromArray(dp.length / 2, 1, cv.CV_32FC2, dp));
        const inl = S(new cv.Mat());
        const Hs = S(cv.findHomography(sm, dm, cv.RANSAC, 3.0, inl));
        let ninl = 0; for (let k = 0; k < inl.rows; k++) if (inl.data[k]) ninl++;
        if (Hs.empty() || ninl < 20) { notes.push(`Shot ${i + 1}: alignment unreliable (${ninl} inliers); skipped.`); continue; }
        // feature coords -> work coords: H_work = diag(1/s_ref) * Hs * diag(s_i)
        const h = Hs.data64F, a = 1 / fr.s, b = fi.s;
        const Hw = S(cv.matFromArray(3, 3, cv.CV_64F, [
          a * h[0] * b, a * h[1] * b, a * h[2], a * h[3] * b, a * h[4] * b, a * h[5], h[6] * b, h[7] * b, h[8]]));
        const wm = S(new cv.Mat()); cv.warpPerspective(mats[i], wm, Hw, new cv.Size(W, H), cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar(0, 0, 0));
        const one = S(new cv.Mat(mats[i].rows, mats[i].cols, cv.CV_8UC1, new cv.Scalar(255))), vm = S(new cv.Mat());
        cv.warpPerspective(one, vm, Hw, new cv.Size(W, H), cv.INTER_NEAREST, cv.BORDER_CONSTANT, new cv.Scalar(0));
        warped.push(wm); valid.push(vm);
        notes.push(`Shot ${i + 1}: aligned (${ninl} inliers).`);
      }
      if (warped.length < 2) return { image: toImageData(R), used: 1, ref, notes: notes.concat('Need at least two aligned shots.') };
      // photometric normalisation to the reference
      const N = W * H, rd = R.data;
      const gains = warped.map((m, k) => {
        if (m === R) return [1, 1, 1];
        const d = m.data, v = valid[k].data, rat = [[], [], []];
        for (let p = 0, i = 0; p < N; p += 13, i = 3 * p) {
          if (!v[p]) continue;
          let ok = true; for (let c = 0; c < 3; c++) if (d[i + c] < 25 || d[i + c] > 235 || rd[i + c] < 25 || rd[i + c] > 235) ok = false;
          if (ok) for (let c = 0; c < 3; c++) rat[c].push(rd[i + c] / d[i + c]);
        }
        return rat.map((r) => (r.length > 200 ? clamp(median(r), 0.7, 1.4) : 1));
      });
      // soft minimum of blurred luminance, edge-feathered
      const K = warped.length, Y = [], E = [];
      const diag = Math.hypot(W, H), ramp = 0.02 * diag;
      for (let k = 0; k < K; k++) {
        const g = S(new cv.Mat(H, W, cv.CV_8UC1)), gd = g.data, d = warped[k].data, gn = gains[k];
        for (let p = 0, i = 0; p < N; p++, i += 3) gd[p] = Math.min(255, 0.299 * d[i] * gn[0] + 0.587 * d[i + 1] * gn[1] + 0.114 * d[i + 2] * gn[2]);
        cv.GaussianBlur(g, g, new cv.Size(0, 0), 2.0); Y.push(g);
        const dt = S(new cv.Mat()); cv.distanceTransform(valid[k], dt, cv.DIST_L2, 3); E.push(dt);
      }
      // weight per shot: exp(-(Y - Ymin - m) / tau) where its blurred luminance Y is above the darkest shot's, times a
      // ramp near the shot's edge so seams fade in
      const out = S(new cv.Mat(H, W, cv.CV_8UC3)), od = out.data, ref8 = R.data;
      const Yd = Y.map((y) => y.data), Ed = E.map((e) => e.data32F), Wd = warped.map((x) => x.data);   // after the last allocation
      const m = 4, tau = 4;
      for (let p = 0, i = 0; p < N; p++, i += 3) {
        let ymin = 1e9;
        for (let k = 0; k < K; k++) if (Ed[k][p] > 0 && Yd[k][p] < ymin) ymin = Yd[k][p];
        let sw = 0, r = 0, g = 0, b = 0;
        for (let k = 0; k < K; k++) {
          if (!(Ed[k][p] > 0)) continue;
          const ex = Math.max(0, Yd[k][p] - ymin - m);
          const wv = Math.exp(-ex / tau) * Math.min(1, Ed[k][p] / ramp + 0.02);
          const d = Wd[k], gn = gains[k];
          r += wv * d[i] * gn[0]; g += wv * d[i + 1] * gn[1]; b += wv * d[i + 2] * gn[2]; sw += wv;
        }
        if (sw > 0) { od[i] = Math.min(255, r / sw); od[i + 1] = Math.min(255, g / sw); od[i + 2] = Math.min(255, b / sw); }
        else { od[i] = ref8[i]; od[i + 1] = ref8[i + 1]; od[i + 2] = ref8[i + 2]; }
      }
      return { image: toImageData(out), used: K, ref, notes };
    } finally { S.free(); }
  }

  // Public API. _internal exposes helpers to the tests and is not a stable interface.
  const api = { VERSION, DEFAULTS, init, Session, mergeShots, _internal: { zhangAspect, snapRatio, orderQuad, refineQuad, detectPrintBorder, findBorderLines, pictureQuad } };
  return api;
});
