// Edge cases for the pipeline, on small pictures made here (no corpus needed). Run with: node --test tests/edge_cases.test.js
//
//  - odd sizes and empty pictures go through every mode without an error
//  - an edit rendered from the checkpoint is the same, pixel for pixel, as a render from scratch
//  - results do not depend on when the engine's memory grows (each case runs in its own process, because the
//    WebAssembly heap never shrinks; this file starts itself with --heap=MB for that)
//  - quarter turns turn the picture, and very large spot marks work
// PIPELINE=path/to/pipeline.js tests another version of the pipeline.
'use strict';
const assert = require('node:assert');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { PIPELINE_PATH, loadPipeline } = require('./common');

const PIPELINE = process.env.PIPELINE || PIPELINE_PATH;
const hash = (img) => `${img.width}x${img.height}:${createHash('sha1').update(img.data).digest('hex').slice(0, 12)}`;

// a small repeatable random generator, and a picture from a function (x, y, random) -> [r, g, b]
const random = (seed) => () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
function picture(width, height, f, seed = 1) {
  const data = new Uint8ClampedArray(width * height * 4), rnd = random(seed);
  for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i += 4) { const c = f(x, y, rnd); data[i] = c[0]; data[i + 1] = c[1]; data[i + 2] = c[2]; data[i + 3] = 255; }
  return { width, height, data };
}

/** A phone photo of a print on a dark table: random blocks for picture, some dust, and a glare spot at (gx, gy). */
function phonePhoto(w, h, gx, gy) {
  const rnd = random(7), blocks = Array.from({ length: 1200 }, () => [70 + 90 * rnd(), 60 + 80 * rnd(), 50 + 70 * rnd()]);
  const x0 = 0.15 * w, x1 = 0.85 * w, y0 = 0.12 * h, y1 = 0.88 * h, r = 0.05 * w;
  return picture(w, h, (x, y, n) => {
    if (x < x0 || x > x1 || y < y0 || y > y1) return [30 + 30 * x / w + 9 * n(), 24 + 22 * x / w + 9 * n(), 20 + 18 * y / h + 9 * n()];
    const bx = Math.floor((x - x0) / (x1 - x0) * 39.99), by = Math.floor((y - y0) / (y1 - y0) * 29.99);
    const c = blocks[by * 40 + bx], dust = (x * 31 + y * 17) % 9973 < 2 ? 90 : 0;
    const g = 260 * Math.exp(-((x - gx * w) ** 2 + (y - gy * h) ** 2) / (r * r));
    return c.map((v) => v + dust + g);
  });
}

const child = process.argv.find((a) => a.startsWith('--heap='));
if (child) {
  // child process: take up some heap first so that it grows part-way through the work, then print result hashes
  loadPipeline(PIPELINE).then(({ cv, FP }) => {
    const mb = +child.slice(7), pad = new cv.Mat(1, Math.abs(mb) * 2 ** 20 + 1, cv.CV_8UC1);
    if (mb < 0) pad.delete();                      // negative: grow the heap up front and hand the space back
    const start = cv.HEAPU8.length, shots = [[0.3, 0.3], [0.6, 0.4], [0.45, 0.7]].map(([x, y]) => phonePhoto(1500, 1125, x, y));
    const merged = FP.mergeShots(shots), s = new FP.Session(shots[0]), an = s.analyze();
    const out = s.render(an.regions[0], { glare: 0.7 });
    console.log(JSON.stringify({ grew: cv.HEAPU8.length > start, used: merged.used, scene: an.scene, merge: hash(merged.image), render: hash(out.image) }));
    process.exit(0);
  }).catch((e) => { console.error(e); process.exit(1); });
} else {
  const { test, before } = require('node:test');
  let FP;
  before(async () => { ({ FP } = await loadPipeline(PIPELINE)); });

  test('odd sizes and empty pictures', () => {
    const fills = {
      black: () => [0, 0, 0], white: () => [255, 255, 255], grey: () => [128, 128, 128],
      noise: (x, y, n) => [255 * n(), 255 * n(), 255 * n()],
      stripes: (x) => (x % 8 < 4 ? [200, 180, 150] : [40, 30, 20]),
    };
    for (const [w, h] of [[16, 16], [17, 90], [79, 81], [300, 16], [16, 900], [701, 700]]) {
      // the one full-size picture goes through automatic mode only, which is enough to reach the large-picture stages
      for (const [name, f] of Object.entries(fills)) for (const mode of w > 700 ? ['auto'] : ['auto', 'phone', 'scan', 'cropped']) {
        const s = new FP.Session(picture(w, h, f));
        const what = `${w}x${h} ${name} ${mode}`;
        const an = s.analyze({ mode });
        assert.ok(an.regions.length, what);
        for (const r of an.regions) {
          const { image, info } = s.render(r, { glare: 0.5, spots: [[0.5, 0.5, 0.01], [0, 0, 0.2]], negative: mode === 'cropped' ? 'color' : 'off' });
          assert.ok(image.width > 0 && image.height > 0 && image.data.length === image.width * image.height * 4, what);
          const b = s.before(r, info, { rotate: 1 }, 200);
          assert.ok(Math.max(b.width, b.height) <= 200, what);
        }
        s.dispose();
      }
    }
  });

  test('an edit gives the same picture as a render from scratch', () => {
    const img = phonePhoto(900, 675, 0.3, 0.3), s = new FP.Session(img), region = s.analyze().regions[0];
    const edits = [
      {}, { contrast: 0.9 }, { color: 0.1 }, { fade: 0 }, { vibrance: 1 }, { brightness: 0.3 }, { sharpen: 0.9 }, { denoise: 1 }, { mono: 'mono' }, { mono: 'mono', tone: 0 },
      { spots: [[0.4, 0.4, 0.02]] }, { rotate: 1 }, { rotate: 3, spots: [[0.2, 0.7, 0.02]] }, { dust: 0 }, { scratches: 1 }, { flatten: 0 }, { trimBorder: false }, { descreen: 0 }, { glare: 1 }, { negative: 'color' }, {},
    ];
    for (const st of edits) {
      const fresh = new FP.Session(img), want = fresh.render(region, st), got = s.render(region, st);
      assert.strictEqual(hash(got.image), hash(want.image), JSON.stringify(st));
      assert.deepStrictEqual({ ...got.info, ms: 0 }, { ...want.info, ms: 0 }, JSON.stringify(st));
      fresh.dispose();
    }
    const moved = { ...region, quad: region.quad.map(([x, y]) => [x + 12, y]) }, fresh = new FP.Session(img);
    assert.strictEqual(hash(s.render(moved).image), hash(fresh.render(moved).image), 'moved crop');
    fresh.dispose(); s.dispose();
  });

  test('the before picture is framed like the result', () => {
    const s = new FP.Session(phonePhoto(900, 675, 0.3, 0.3)), region = s.analyze().regions[0];
    const plain = { color: 0, fade: 0, contrast: 0, vibrance: 0, dust: 0, scratches: 0, descreen: 0, denoise: 0, sharpen: 0, flatten: 0, tone: 0 };
    for (const st of [{}, { rotate: 1 }, { negative: 'color' }, { negative: 'bw', rotate: 2 }]) {
      const a = s.render(region, { ...plain, ...st }), b = s.before(region, a.info, st, 5000);
      assert.deepStrictEqual([b.width, b.height], [a.image.width, a.image.height], JSON.stringify(st));
      let diff = 0; for (let i = 0; i < b.data.length; i += 4) diff += Math.abs(a.image.data[i + 1] - b.data[i + 1]);
      assert.ok(diff / (b.data.length / 4) < 4, `${JSON.stringify(st)}: mean difference ${diff / (b.data.length / 4)}`);
    }
    s.dispose();
  });

  test('no white line is left where a paper border was cropped, and a bright sky is not taken for one', () => {
    // a bordered print filling the frame, turned a little: (u, v) are its own coordinates
    const W = 1500, H = 1050, paper = [236, 230, 214];
    const bordered = (border, degrees) => { const a = degrees * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), rnd = random(3), tones = Array.from({ length: 400 }, () => [30 + 130 * rnd(), 30 + 110 * rnd(), 20 + 100 * rnd()]);
      return picture(W, H, (x, y, n) => {
        const dx = x - W / 2, dy = y - H / 2, u = dx * c + dy * s + W / 2, v = -dx * s + dy * c + H / 2;
        const inside = u > border && u < W - border && v > border && v < H - border;
        return (inside ? tones[Math.floor(u / 75) * 20 + Math.floor(v / 53)] || tones[0] : paper).map((t) => t + 5 * n());
      }); };
    for (const [border, degrees] of [[40, 0], [57, 0], [73, 0], [60, 0.3], [90, 1]]) {
      const s = new FP.Session(bordered(border, degrees)), region = s.analyze().regions[0], { image: im } = s.render(region, { fade: 0, contrast: 0, sharpen: 0, denoise: 0 });
      const what = `border ${border}, ${degrees} degrees, ${im.width}x${im.height}`;
      assert.ok(im.width < W && im.height < H, `${what}: cropped`);
      const isPaper = (x, y) => { const i = 4 * (y * im.width + x); return im.data[i] > 200 && im.data[i + 1] > 195 && im.data[i + 2] > 175; };
      const share = (n, at) => { let k = 0; for (let t = 0; t < n; t++) if (isPaper(...at(t))) k++; return k / n; };
      const edges = [share(im.width, (t) => [t, 0]), share(im.width, (t) => [t, im.height - 1]), share(im.height, (t) => [0, t]), share(im.height, (t) => [im.width - 1, t])];
      assert.ok(Math.max(...edges) < 0.1, `${what}: paper left on an edge (${edges.map((e) => e.toFixed(2))})`);
      const tilt = degrees * Math.PI / 180 * 1500;           // what an upright crop of a turned print has to give up
      assert.ok(im.width >= W - 2 * border - tilt - 0.03 * W && im.height >= H - 2 * border - tilt - 0.03 * W, `${what}: cut too much`);
      s.dispose();
    }
    const sky = new FP.Session(picture(1200, 800, (x, y, n) => (y < 300 + 40 * Math.sin(x / 90) ? [232 + 8 * n(), 236 + 6 * n(), 240] : [60 + 60 * n(), 80 + 40 * n(), 40])));
    const out = sky.render(sky.analyze().regions[0]).image;
    assert.deepStrictEqual([out.width, out.height], [1200, 800]);
    sky.dispose();
  });

  test('quarter turns', () => {
    const s = new FP.Session(phonePhoto(800, 600, 0.5, 0.5)), region = s.analyze().regions[0];
    const a = s.render(region).image;
    for (const rotate of [1, 2, 3]) {
      const b = s.render(region, { rotate }).image, W = a.width, H = a.height;
      assert.deepStrictEqual([b.width, b.height], rotate === 2 ? [W, H] : [H, W]);
      let diff = 0;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const [u, v] = rotate === 1 ? [H - 1 - y, x] : rotate === 2 ? [W - 1 - x, H - 1 - y] : [y, W - 1 - x];
        diff += Math.abs(a.data[4 * (y * W + x) + 1] - b.data[4 * (v * b.width + u) + 1]);
      }
      assert.ok(diff / (W * H) < 2, `turn ${rotate}: mean difference ${diff / (W * H)}`);
    }
    s.dispose();
  });

  test('results do not depend on when the engine memory grows', { timeout: 120000 }, async () => {
    const run = async (mb) => JSON.parse((await promisify(execFile)(process.execPath, [__filename, `--heap=${mb}`], { env: process.env })).stdout);
    const [want, ...rest] = await Promise.all([-700, 20, 60, 90].map(run));
    assert.strictEqual(want.used, 3); assert.ok(!want.grew);
    assert.ok(rest.some((r) => r.grew), 'the heap grew in at least one run');
    for (const r of rest) { assert.strictEqual(r.merge, want.merge); assert.strictEqual(r.render, want.render); }
  });
}
