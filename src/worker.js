/* Fixer engine worker. app.js starts it from one blob holding OpenCV.js, then pipeline.js (FixerPipeline), then this
 * file, so all image work runs off the page's main thread. Each "engine" in app.js is one of these workers.
 *
 * Messages from the page:
 *   process {id, img, mode, settingsAll, opts}               analyse a photo and render every print found in it
 *   merge   {id, imgs, settingsAll, opts}                    combine shots of a glossy print, then process the result
 *   render  {id, req, index, region, settings, opts[, img]}  re-render one print after an edit
 *   drop    {id}                                             forget a photo
 * Messages to the page: ready, fatal, progress, merged, result, rendered, need-source (this engine no longer holds
 * the photo, so the page sends it again), error, and crashed (this engine must be replaced).
 * Images arrive as {width, height, buffer}; buffers are transferred, not copied. Finished pictures leave as encoded
 * files (Blobs), which the browser can keep out of memory, unlike bitmaps. */
'use strict';
// the FixerPipeline API, once OpenCV.js is ready
let FP = null;
const sessions = new Map(); // sourceId -> Session (small LRU: full-res sources are large)

// OpenCV.js may arrive initialised (cv.Mat exists), as a thenable (Emscripten MODULARIZE builds) or still loading
// (onRuntimeInitialized). The thenable's then() is deleted after use so awaiting the module cannot loop forever.
const ready = new Promise((resolve, reject) => {
  const m = self.cv;
  const go = (cv) => { try { FP = self.FixerPipeline.init(cv); resolve(); } catch (e) { reject(e); } };
  if (!m) { reject(new Error('OpenCV did not load')); return; }
  if (typeof m.Mat === 'function') go(m);
  else if (typeof m.then === 'function') m.then((mm) => { try { delete mm.then; } catch (e) { /* frozen */ } go(mm); });
  else m.onRuntimeInitialized = () => go(m);
});
// tell the page the engine is ready, or why it cannot start
ready.then(() => postMessage({ t: 'ready', version: FP.VERSION, defaults: FP.DEFAULTS }), (e) => postMessage({ t: 'fatal', message: String(e && e.message || e) }));

/** Remembers a session as the most recently used and disposes the oldest beyond the limit. */
function keep(id, s) {
  if (sessions.has(id)) sessions.delete(id);
  sessions.set(id, s);
  // The engine's heap is capped (1 GiB in this OpenCV.js build): keep one decoded source when images are large.
  const limit = s.width * s.height > 8e6 ? 1 : 2;
  while (sessions.size > limit) { const [k, v] = sessions.entries().next().value; try { v.dispose(); } catch (e) { /* ignore */ } sessions.delete(k); }
}
/** Readable text for an error; OpenCV.js throws C++ exceptions as numeric pointers. */
function errText(err) {
  if (typeof err === 'number' && self.cv && self.cv.exceptionFromPtr) { try { return 'OpenCV: ' + self.cv.exceptionFromPtr(err).msg; } catch (e) { /* fall through */ } }
  return String((err && err.message) || err);
}
// errors after which the WebAssembly instance is unusable (memory exhausted or aborted); any other OpenCV exception
// only fails the photo it happened on
const FATAL = /abort|out of memory|insufficient memory|failed to allocate|\bOOM\b|memory access out of bounds|cannot enlarge memory|unreachable|RuntimeError/i;
// set after a fatal error: every later message is answered with 'crashed' so the page replaces this engine
let dead = false;
/** Image object for the pipeline from a transferred {width, height, buffer}. */
function asImage(img) { return { width: img.width, height: img.height, data: new Uint8ClampedArray(img.buffer) }; }
// Whether this worker can make JPEG files. Safari before 16.4 has no OffscreenCanvas, and some WebKit builds have one that
// makes a PNG whatever it is asked for.
const canEncode = (async () => {
  try { const c = new OffscreenCanvas(8, 8); c.getContext('2d').fillRect(0, 0, 8, 8); return (await c.convertToBlob({ type: 'image/jpeg' })).type === 'image/jpeg'; } catch (e) { return false; }
})();
/** Encodes a picture {width, height, data} once per size in sizes (long side in pixels, 0 = full size), in the given
 *  type and quality. Returns Blobs; when this worker cannot encode, it returns the pixels at full size ({width, height,
 *  buffer}), and the page encodes them. */
async function encode(image, sizes, type, quality, transfers) {
  if (!await canEncode) { transfers.push(image.data.buffer); return [{ width: image.width, height: image.height, buffer: image.data.buffer }]; }
  const full = new OffscreenCanvas(image.width, image.height);
  full.getContext('2d').putImageData(new ImageData(image.data, image.width, image.height), 0, 0);
  const out = [];
  let from = full;                                   // each size is made from the one before it, largest first
  for (const max of sizes) {
    const s = max ? Math.min(1, max / Math.max(image.width, image.height)) : 1;
    let c = from;
    if (s < 1) {
      c = new OffscreenCanvas(Math.max(1, Math.round(image.width * s)), Math.max(1, Math.round(image.height * s)));
      const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(from, 0, 0, c.width, c.height);
    }
    out.push(await c.convertToBlob(max ? { type: 'image/jpeg', quality: 0.92 } : { type, quality }));
    if (from !== c) from.width = 0;                  // hands the canvas memory back now, not at some later clean-up
    from = c;
  }
  from.width = 0;
  return out;
}

/** Renders one region: the finished file, a screen-sized copy and a thumbnail, and (unless opts.before is false, when
 *  the page still has it) the matching "before" picture. Returns {msg, transfers}: the region part of a 'result' or
 *  'rendered' message. */
async function renderOne(s, region, settings, opts) {
  const transfers = [];
  const { image, info } = s.render(region, settings);
  const { width: w, height: h } = image;
  const [blob, preview, thumb] = await encode(image, [0, opts.preview, 264], opts.format === 'png' ? 'image/png' : 'image/jpeg', opts.quality, transfers);
  let before = null;
  if (opts.before !== false) {
    try { [before] = await encode(s.before(region, info, settings, opts.preview), [opts.preview], '', 0, transfers); }
    catch (e) { /* compare view will show only the result */ }
  }
  return { msg: { blob, preview, thumb, before, w, h, info, format: opts.format, quad: region.quad, kind: region.kind, source: region.source, conf: region.conf || 0, partial: !!region.partial,
    imageArea: !!region.imageArea, outer: region.outer || null, tilt: region.tilt || 0 }, transfers };
}

// Messages are handled strictly one at a time: an async handler would otherwise interleave at each await
// (encoding, bitmap creation) and two renders could share or evict the same session mid-flight.
let chain = Promise.resolve();
onmessage = (e) => { chain = chain.then(() => handle(e.data)); };

/** Handles one message from the page (see the list at the top). */
async function handle(m) {
  if (dead) { postMessage({ t: 'crashed', id: m.id, req: m.req, message: 'engine stopped' }); return; }
  try {
    await ready;
    // a new photo, or shots to merge first: analyse, then render every region found, reporting progress
    if (m.t === 'process' || m.t === 'merge') {
      let img;
      if (m.t === 'merge') {
        const merged = FP.mergeShots(m.imgs.map(asImage));
        img = merged.image;
        postMessage({ t: 'merged', id: m.id, notes: merged.notes, used: merged.used, width: img.width, height: img.height, buffer: img.data.slice().buffer });
      } else img = asImage(m.img);
      const s = new FP.Session(img);
      keep(m.id, s);
      const an = s.analyze({ mode: m.mode || 'auto' });
      const regions = [], transfers = [];
      for (let k = 0; k < an.regions.length; k++) {
        const r = await renderOne(s, an.regions[k], m.settingsAll || {}, m.opts);
        regions.push(r.msg); transfers.push(...r.transfers);
        postMessage({ t: 'progress', id: m.id, done: k + 1, total: an.regions.length });
      }
      postMessage({ t: 'result', id: m.id, scene: an.scene, notes: an.notes, width: an.width, height: an.height, regions, ms: an.ms }, transfers);
    } else if (m.t === 'render') {
      // an edit: re-render one region; if this engine no longer holds the photo, ask the page for it (need-source)
      let s = sessions.get(m.id);
      if (!s && m.img) { s = new FP.Session(asImage(m.img)); keep(m.id, s); }
      if (!s) { postMessage({ t: 'need-source', id: m.id, req: m.req }); return; }
      keep(m.id, s);
      const r = await renderOne(s, m.region, m.settings || {}, m.opts);
      postMessage({ t: 'rendered', id: m.id, req: m.req, index: m.index, region: r.msg }, r.transfers);
    } else if (m.t === 'drop') {
      // the photo was removed on the page
      const s = sessions.get(m.id); if (s) { s.dispose(); sessions.delete(m.id); }
    }
  } catch (err) {
    const message = errText(err);
    // after a WebAssembly abort (usually out of memory) every later call fails: ask to be replaced
    if (FATAL.test(message) || /^\d+$/.test(message)) { dead = true; postMessage({ t: 'crashed', id: m.id, req: m.req, message }); }
    else postMessage({ t: 'error', id: m.id, req: m.req, message });
  }
}
