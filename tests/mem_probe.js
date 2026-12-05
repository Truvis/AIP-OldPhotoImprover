// How much engine memory one photo needs at a given working size. Used to choose the app's working size (MAX_SIDE
// in src/app.js): every engine has its own WebAssembly heap, which can only grow, up to the build's maximum.
//
// Usage: node tests/mem_probe.js photo.png LONG_SIDE
// Run it once per measurement: the heap never shrinks, so a second photo in the same process would read high.
// Prints JSON: the heap size before and after analysis and rendering (a high-water mark, in MiB, rounded up to the
// heap's growth steps), or the stage that failed.
'use strict';
const { loadPipeline, readPNG } = require('./common');

const [photo, longSide] = process.argv.slice(2);
if (!photo || !longSide) { console.error('usage: node tests/mem_probe.js photo.png LONG_SIDE'); process.exit(2); }

loadPipeline().then(({ cv, FP }) => {
  const heapMB = () => +(cv.HEAPU8.length / 2 ** 20).toFixed(0);
  const src = cv.matFromImageData(readPNG(photo));
  const s = +longSide / Math.max(src.cols, src.rows), dst = new cv.Mat();
  cv.resize(src, dst, new cv.Size(Math.round(src.cols * s), Math.round(src.rows * s)), 0, 0, s > 1 ? cv.INTER_CUBIC : cv.INTER_AREA);
  const img = { width: dst.cols, height: dst.rows, data: new Uint8ClampedArray(dst.data) };
  src.delete(); dst.delete();
  const base = { photo: photo.split(/[\\/]/).pop(), w: img.width, h: img.height, mp: +(img.width * img.height / 1e6).toFixed(2), startMB: heapMB() };
  const t0 = Date.now();
  let phase = 'analyze';
  try {
    const sess = new FP.Session(img);
    const an = sess.analyze({ mode: 'auto' });
    const afterAnalyzeMB = heapMB();
    phase = 'render';
    for (const r of an.regions) sess.render(r, {});
    sess.dispose();
    console.log(JSON.stringify({ ...base, regions: an.regions.length, scene: an.scene, afterAnalyzeMB, afterRenderMB: heapMB(), s: (Date.now() - t0) / 1000 }));
  } catch (e) {
    console.log(JSON.stringify({ ...base, failed: phase, error: String((e && e.message) || e).slice(0, 160), heapMB: heapMB() }));
  }
  process.exit(0);
}).catch((e) => { console.error(e); process.exit(1); });
