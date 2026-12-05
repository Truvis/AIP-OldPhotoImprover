// Time per pipeline stage for some photos, each scaled to a given long side first (so runs are comparable).
//
// Usage: node tests/profile.js LONG_SIDE photo.png [photo.png ...]
//   e.g. node tests/profile.js 4096 tests/corpus/PH10_coffee_12mp.png
// Prints one line per photo (session set-up, analysis, each render stage, the "before" preview) and the totals.
'use strict';
const { loadPipeline, readPNG } = require('./common');

const [longSide, ...files] = process.argv.slice(2);
if (!longSide || !files.length) { console.error('usage: node tests/profile.js LONG_SIDE photo.png [...]'); process.exit(2); }

loadPipeline().then(({ cv, FP }) => {
  const tot = {};
  for (const f of files) {
    // scale with OpenCV first (cubic when enlarging, area when shrinking)
    const src = cv.matFromImageData(readPNG(f));
    const s = +longSide / Math.max(src.cols, src.rows), dst = new cv.Mat();
    cv.resize(src, dst, new cv.Size(Math.round(src.cols * s), Math.round(src.rows * s)), 0, 0, s > 1 ? cv.INTER_CUBIC : cv.INTER_AREA);
    const img = { width: dst.cols, height: dst.rows, data: new Uint8ClampedArray(dst.data) }; src.delete(); dst.delete();
    const t0 = Date.now(); const sess = new FP.Session(img); const t1 = Date.now();
    const an = sess.analyze({}); const t2 = Date.now();
    const r = sess.render(an.regions[0], {}); const t3 = Date.now();
    // the plain "before" picture the worker renders for the compare view (every correction off, 1600 px)
    sess.render(an.regions[0], { color: 0, fade: 0, contrast: 0, vibrance: 0, dust: 0, scratches: 0, descreen: 0, glare: 0, denoise: 0, sharpen: 0, flatten: 0, trimBorder: false, tone: 0, maxSide: 1600 });
    const t4 = Date.now();
    sess.dispose();
    const ms = { session: t1 - t0, analyze: t2 - t1, ...r.info.ms, renderTotal: t3 - t2, beforePreview: t4 - t3 };
    for (const [k, v] of Object.entries(ms)) tot[k] = (tot[k] || 0) + v;
    console.log(f.split(/[\\/]/).pop().slice(-24).padEnd(24), `${img.width}x${img.height}`, JSON.stringify(ms));
  }
  console.log('TOTAL', JSON.stringify(tot));
  process.exit(0);
}).catch((e) => { console.error(e); process.exit(1); });
