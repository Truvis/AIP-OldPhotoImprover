(function () {
  'use strict';
  if (document.documentElement.dataset.missing) return;      // set by the browser check in app.html
  /* Fixer interface. Runs on the page; every image operation goes to an engine (a Web Worker running worker.js, see
   * "engines" below). Sections, in order: helpers, engines, adding photos (decoding, TIFF), results, re-rendering after
   * edits, the album strip, selection and notes, the viewer (result, compare, crop and spots views), panel controls,
   * saving (single files and a zip), the server's photo folder, combining shots, input (picker, drag and drop, paste,
   * keys) and start-up.
   *
   * Data model, all in STATE:
   *   srcs    the photos the user added: {id, name, file, status: queued | working | done | error, mode, settings,
   *           engine (which engine holds it), preview, w, h, ...}. A photo in the server's folder has inFolder instead of
   *           a file, and combined shots have shots (the photos to merge) until the merged file exists.
   *   prints  results, one per print found in a photo and in the order of srcs: {id, srcId, index, count, region,
   *           settings, blob, preview, before, thumb, info, dirty (needs a render), pendingReq (render in flight),
   *           saved, ...}
   * Pictures are held as compressed Blobs, never as bitmaps, so an album of hundreds of photos stays small in memory;
   * bitmap() decodes the few that are on screen.
   *   sel     id of the selected print; view: 'result' | 'compare' | 'crop' | 'spots'
   * The whole file is one function, so nothing leaks into the page's global scope. (Not a bare { } block: Safari before
   * 17 loses track of the constants in one.) */
  const $ = (s) => document.querySelector(s);
  // every element the interface touches, looked up once
  const el = {
    well: $('#well'), mount: $('#mount'), canvas: $('#view'), empty: $('#empty'), emptyTitle: $('#emptyTitle'), emptyText: $('#emptyText'),
    busy: $('#busy'), caption: $('#caption'), notes: $('#notes'), croptools: $('#croptools'), strip: $('#strip'), sliders: $('#sliders'),
    mode: $('#mode'), mono: $('#mono'), neg: $('#neg'), trim: $('#trim'), tone: $('#tone'), fmt: $('#fmt'), dl: $('#dl'), dlAll: $('#dlAll'), steps: $('#steps'),
    spottools: $('#spottools'), spotUndo: $('#spotUndo'), spotClear: $('#spotClear'),
    rotate: $('#rotate'), folderAdd: $('#folderAdd'), folderSave: $('#folderSave'), folderSaveAll: $('#folderSaveAll'),
    file: $('#file'), drop: $('#drop'), toast: $('#toast'), mergebar: $('#mergebar'), mergeCount: $('#mergeCount'), albumTitle: $('#albumTitle'),
  };
  // Options from the page's config block: fixer.config.json at build time, or the server's copy (see README, Config).
  const CONFIG = (() => { try { return JSON.parse($('#config').textContent) || {}; } catch (e) { return {}; } })();
  // default settings for a new photo; mirrors DEFAULTS in pipeline.js (strengths 0..1)
  const DEF = { color: 0.85, fade: 0.7, contrast: 0.35, vibrance: 0.5, dust: 0.6, scratches: 0.5, descreen: 0.7, glare: 0, denoise: 0.25, sharpen: 0.35, brightness: 0, flatten: 0.8, mono: 'auto', tone: 0.7, trimBorder: true, negative: 'off' };
  const CHOICES = { mono: ['auto', 'mono', 'color'], negative: ['off', 'color', 'bw'] };
  /** Settings from outside (config, saved preferences): known names with sensible values; the rest from base. */
  function cleanSettings(from, base) {
    const out = { ...base };
    for (const k of Object.keys(DEF)) {
      const v = from ? from[k] : undefined;
      if (typeof v !== typeof DEF[k] || (CHOICES[k] && !CHOICES[k].includes(v))) continue;
      if (typeof v !== 'number') out[k] = v;
      else if (Number.isFinite(v)) out[k] = Math.min(k === 'brightness' ? 0.5 : 1, Math.max(k === 'brightness' ? -0.5 : 0, v));
    }
    return out;
  }
  const BASE = cleanSettings(CONFIG.defaults, DEF);
  // a number from the config, limited to lo..hi; anything else gives the fallback
  const configNumber = (v, lo, hi, fallback) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback);
  // Working size: the engine's memory is capped (1 GiB in this OpenCV.js build), so photos are cleaned at up to
  // 4096 px on the long side (about 12.6 MP) unless the config says otherwise; 6000 px is about the most that fits.
  // After a crash the photo is retried once at 2600 px.
  const MAX_SIDE = configNumber(CONFIG.maxSide, 1000, 6000, 4096), RETRY_SIDE = Math.min(2600, MAX_SIDE), MERGE_SIDE = 3200;
  // smallest side worth cleaning (the pipeline needs a few pixels of margin)
  const MIN_SIDE = 16, MAX_PIXELS = 3e8;      // and the largest opened: 300 MP, an A3 sheet at 1200 dpi
  const QUALITY = configNumber(CONFIG.quality, 0.5, 1, 0.92), PREVIEW = 1600;
  // scale that fits w x h within side px on the long side and 0.75 x side^2 pixels in all; never enlarges
  const fitScale = (w, h, side) => Math.min(1, side / Math.max(w, h), Math.sqrt(0.75 * side * side / (w * h)));
  // fine-tune sliders: [setting, label, help text, min, max]; min and max default to 0 and 100 (shown as percent)
  const SLIDERS = [
    ['brightness', 'Brightness', '', -50, 50],
    ['color', 'Colour and fading', 'Rebalances colour dyes that faded unevenly. On black-and-white prints it removes stains and colour blotches.'],
    ['fade', 'Blacks and whites', 'Brings back washed-out shadows and yellowed whites.'],
    ['contrast', 'Local contrast', 'Lifts detail in flat, low-contrast prints.'],
    ['dust', 'Dust and specks', ''],
    ['scratches', 'Scratches and cracks', 'Removes clear bright scratch lines. Faint hairline scratches are often missed, and high settings can also remove real thin details such as poles, wires or tripod legs.'],
    ['descreen', 'Newspaper dots', 'Only applied when a printed dot pattern is found.'],
    ['flatten', 'Uneven lighting', 'For phone photos: evens out shadows and light fall-off.'],
    ['glare', 'Glare spots', 'Small glare on a single photo. For large glare, combine several shots.'],
    ['denoise', 'Grain and noise', ''],
    ['sharpen', 'Sharpness', ''],
    ['tone', 'Original tone', 'For black-and-white prints: how much of the print\'s own warm tone is put back after cleaning.'],
  ];
  // all interface state; see the data model at the top
  const STATE = { srcs: [], prints: [], sel: null, view: 'result', split: 0.5, fmt: CONFIG.format === 'png' ? 'png' : 'jpeg', req: 0, defaults: { ...BASE }, layout: null, drag: null, hover: null, spotSize: 0.012 };
  // save service from a host page (see start-up); null in a normal browser
  let downloads = null;

  // ---------------------------------------------------------------- small helpers
  // unique ids for photos and prints
  let uidN = 0; const uid = () => `x${Date.now().toString(36)}${(uidN++).toString(36)}`;
  let toastT = 0;
  // a short message at the bottom of the page
  function toast(msg, ms = 3800) { el.toast.textContent = msg; el.toast.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => el.toast.classList.remove('on'), ms); }
  // file name without its extension, made safe for saving (cut by characters, so an emoji is never split)
  const baseName = (n) => Array.from((n || '').replace(/\.[^.]+$/, '').replace(/[\x00-\x1f\\/:*?"<>|]+/g, '-')).slice(0, 80).join('') || 'photo';
  const canvasBlob = (c, type, quality) => new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('Not enough memory to save this picture.'))), type, quality));
  // remembered defaults and file type (localStorage; skipped where storage is blocked)
  function loadPrefs() { try { const p = JSON.parse(localStorage.getItem('fixer.prefs2') || '{}'); STATE.defaults = cleanSettings(p.defaults, BASE); if (['jpeg', 'png'].includes(p.fmt)) STATE.fmt = p.fmt; } catch (e) { /* storage unavailable */ } }
  function savePrefs() { try { localStorage.setItem('fixer.prefs2', JSON.stringify({ defaults: STATE.defaults, fmt: STATE.fmt })); } catch (e) { /* storage unavailable */ } }
  // the selected print, a print's photo, and the options sent with every render
  const cur = () => STATE.prints.find((p) => p.id === STATE.sel) || null;
  const srcOf = (p) => STATE.srcs.find((s) => s.id === p.srcId);
  const opts = () => ({ format: STATE.fmt, quality: QUALITY, preview: PREVIEW });

  // ---------------------------------------------------------------- engines
  // Each image engine runs in its own worker. Machines with enough cores and memory start a second engine once there is
  // a queue, so batches finish about twice as fast, and big ones a third; phones and small machines keep one (each
  // engine may use up to 1 GiB). An engine keeps the photos it opened, so edits go back to the engine that holds the
  // photo.
  const ENGINE_MAX = (() => {
    if (CONFIG.engines) return Math.round(configNumber(CONFIG.engines, 1, 8, 1));
    const cores = navigator.hardwareConcurrency || 2, mem = navigator.deviceMemory;   // deviceMemory: Chromium only
    const mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || !!(navigator.userAgentData && navigator.userAgentData.mobile);
    return mobile || cores < 4 || (mem && mem < 8) ? 1 : cores < 8 ? 2 : 3;
  })();
  const engines = [];   // { w, ready, lastBeat, job: id of the photo it works on, settle: tells runOn the job is over }
  // workerURL: address of the engine code, made once; everReady: an engine has started at least once
  let workerURL = null, everReady = false;
  // true once any engine can take work
  const anyReady = () => engines.some((e) => e && e.ready);
  // an engine is busy while it runs a job or owes a render
  const engineBusy = (k) => !!engines[k].job || STATE.prints.some((p) => p.pendingReq && p.engine === k);
  // where an edit is rendered: the engine that holds the photo when it is free, else a free engine (which asks for
  // the photo), else the holder, which renders it after its current job
  function engineFor(s) {
    const ready = engines.map((e, k) => (e && e.ready ? k : -1)).filter((k) => k >= 0);
    if (!ready.length) return -1;
    const holder = s && ready.includes(s.engine) ? s.engine : -1;
    if (holder >= 0 && !engineBusy(holder)) return holder;
    const free = ready.find((k) => !engineBusy(k));
    return free !== undefined ? free : holder >= 0 ? holder : ready[0];
  }
  // bytes of a base64 block in the page
  function blockBytes(id) {
    const bin = atob(document.getElementById(id).textContent.trim()), u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }
  // Address of the engine code, unpacked from the page (gzip, then base64; see scripts/build.mjs). pako is here for TIFF
  // files anyway, and unlike the browser's own DecompressionStream it also works in Safari before 16.4.
  const engineURL = () => URL.createObjectURL(new Blob([pako.ungzip(blockBytes('engine-src'))], { type: 'text/javascript' }));
  // Why no engine can run, once that is certain; shown instead of the photo from then on.
  let startError = '';
  function cannotStart(why) { if (!anyReady()) { startError = why; refreshEmpty(); } }
  // a browser that blocks the worker may not say so: after a minute without an engine, the page does
  setTimeout(() => { if (!everReady && !startError) cannotStart('It has not answered for a minute. Reload the page, or try a current Chrome, Edge, Firefox or Safari.'); }, 60000);
  /** Starts engine k. It takes work once it has reported ready. */
  function startEngine(k) {
    const e = { w: null, ready: false, lastBeat: Date.now(), job: null, settle: null };
    engines[k] = e;
    try { workerURL = workerURL || engineURL(); e.w = new Worker(workerURL); } catch (err) { cannotStart(String(err.message || err)); return; }
    e.w.onmessage = (ev) => { if (engines[k] !== e) return; e.lastBeat = Date.now(); onWorker(ev, k); };
    e.w.onerror = (ev) => {
      if (engines[k] !== e) return;
      console.error(ev);
      if (!everReady) cannotStart('Your browser may block WebAssembly in this page. Try opening the file in a current Chrome, Edge, Firefox or Safari.');
      else engineCrashed(k, 'stopped');
    };
  }
  // send a message to engine k, transferring buffers instead of copying them; the watchdog counts from here
  const post = (k, msg, transfer) => { engines[k].lastBeat = Date.now(); engines[k].w.postMessage(msg, transfer || []); };
  // the engine has answered for its photo, or never will: runOn goes on to the next one
  function settle(e) { const done = e.settle; e.settle = null; if (done) done(); }
  // a render is over, whatever its outcome: whoever waits for this print goes on
  function endRender(p) { pendingNeed.delete(p.pendingReq); p.pendingReq = 0; const done = p.resolveWait; p.resolveWait = null; if (done) done(); }
  // a render that failed keeps the previous result
  function failRender(p, why) { endRender(p); p.dirty = false; setBusy(); renderStrip(); toast(`Could not apply the change. ${why}`, 6000); }
  // An engine is replaced after an out-of-memory abort or a hang. Its photo in progress is retried once, smaller; a
  // render is retried once, then the previous result is kept (otherwise it would crash every new engine in turn).
  function engineCrashed(k, why) {
    console.warn(`image engine ${k + 1} restarted:`, why);
    const old = engines[k];
    try { old.w.terminate(); } catch (e) { /* already gone */ }
    const s = STATE.srcs.find((x) => x.status === 'working' && x.engine === k);
    if (s && s.shots && !s.file) failSource(s, new Error('Ran out of memory while combining the shots. Try two or three shots instead.'));
    else if (s && (s.maxSide || MAX_SIDE) > RETRY_SIDE) { s.maxSide = RETRY_SIDE; s.retried = true; s.status = 'queued'; s.progress = ''; }
    else if (s) failSource(s, new Error('This photo is too large for the memory this browser allows. Try a smaller copy of it.'));
    startEngine(k);
    settle(old);
    for (const p of STATE.prints) {
      if (!p.pendingReq || p.engine !== k) continue;
      p.crashes = (p.crashes || 0) + 1;
      if (p.crashes > 1) failRender(p, 'It needs more memory than this browser allows.'); else { endRender(p); p.dirty = true; }
    }
    renderStrip(); setBusy();
  }
  // watchdog: an engine with work that has been silent for 4 minutes is taken to be hung and replaced
  setInterval(() => {
    engines.forEach((e, k) => {
      if (!e || !e.ready) return;
      if (engineBusy(k) && Date.now() - e.lastBeat > 240000) engineCrashed(k, 'no response for 4 minutes');
    });
  }, 10000);
  // renders by request id, kept in case the engine replies need-source and the photo must be sent again
  const pendingNeed = new Map();
  /** Handles every message from engine k (worker.js lists them). */
  async function onWorker(e, k) {
    const m = e.data;
    if (m.t === 'ready') {
      engines[k].ready = true; startError = '';
      const first = !everReady; everReady = true;
      // the first engine to start loads the sample print if the user has not added photos yet
      if (first && !STATE.srcs.length) addSample();
      else { refreshEmpty(); pump(); for (const p of STATE.prints) if (p.dirty && p.id === STATE.sel && !p.pendingReq) renderPrint(p); }
    } else if (m.t === 'crashed') {
      engineCrashed(k, m.message);
    } else if (m.t === 'fatal') {
      cannotStart(m.message);
    } else if (m.t === 'merged') {
      const s = STATE.srcs.find((x) => x.id === m.id); if (!s) return;
      const c = document.createElement('canvas'); c.width = m.width; c.height = m.height;
      // the combined image becomes this photo's file, so retries and re-renders decode it like any other photo
      c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(m.buffer), m.width, m.height), 0, 0);
      s.w = m.width; s.h = m.height;
      const skipped = m.notes.filter((n) => /skipped|unreliable/.test(n)); if (skipped.length) toast(skipped.join(' '), 7000);
      setPreview(s, await canvasBlob(shrink(c, 1400), 'image/jpeg', 0.9));
      s.file = await canvasBlob(c, 'image/png');
    } else if (m.t === 'progress') {
      const s = STATE.srcs.find((x) => x.id === m.id); if (s && m.total > 1) { s.progress = `${m.done} of ${m.total}`; renderStrip(); }
    } else if (m.t === 'result') {
      const e = engines[k];
      try { await onResult(m); } finally { settle(e); }   // also when the photo was removed meanwhile
    } else if (m.t === 'rendered') {
      await onRendered(m);
    } else if (m.t === 'need-source') {
      const s = STATE.srcs.find((x) => x.id === m.id), job = pendingNeed.get(m.req), p = STATE.prints.find((x) => x.pendingReq === m.req);
      if (!s || !job || !p) return;
      // the engine does not hold the photo (evicted, or another engine took the edit): decode it again and resend
      try { const d = await decode(await fileOf(s), s.maxSide || MAX_SIDE); if (p.pendingReq === m.req) { job.msg.img = d.img; post(k, job.msg, [d.img.buffer]); } }
      catch (err) { if (p.pendingReq === m.req) failRender(p, String(err.message || err)); }
    } else if (m.t === 'error') {
      console.warn('engine error:', m.message);
      const plain = 'Something went wrong while cleaning this photo.';
      if (m.req) { const p = STATE.prints.find((x) => x.pendingReq === m.req); if (p) failRender(p, plain); return; }
      const s = STATE.srcs.find((x) => x.id === m.id);
      if (s) failSource(s, new Error(plain));
      settle(engines[k]);
    }
  }

  // ---------------------------------------------------------------- adding photos
  /** Queues picked, dropped or pasted files; anything that is not a picture is skipped with a message. */
  function addFiles(files) {
    const all = Array.from(files || []).filter(Boolean);
    const list = all.filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|gif|bmp|tiff?|heic|heif|avif|dng)$/i.test(f.name));
    if (!list.length) {
      toast(all.some((f) => /pdf$/i.test(f.type) || /\.pdf$/i.test(f.name)) ? 'PDF scans cannot be opened here. Scan or save them as JPEG, PNG or TIFF.' : 'No photos found in that selection.');
      return;
    }
    addSources(list.map((f) => ({ name: f.name || 'Pasted photo', file: f })));
    const skipped = all.length - list.length;
    if (skipped) toast(`Skipped ${skipped === 1 ? 'one file that is' : `${skipped} files that are`} not a photo. PDF scans cannot be opened here; save them as JPEG, PNG or TIFF.`, 7000);
  }
  /** Adds photos {name, file} (or {name, inFolder}, or {name, shots}) to the queue; the sample print makes way. */
  function addSources(list) {
    const sample = STATE.srcs.find((s) => s.sample);
    if (sample) removeSource(sample);
    for (const x of list) STATE.srcs.push({ id: uid(), status: 'queued', mode: 'auto', settings: { ...STATE.defaults }, checked: false, ...x });
    renderStrip(); refreshEmpty(); pump();
  }
  /** Queues the built-in sample print, embedded in the page as base64. */
  function addSample() {
    if (CONFIG.sample === false) { refreshEmpty(); return; }
    addSources([{ name: 'Sample print', sample: true, file: new Blob([blockBytes('demo-src')], { type: 'image/jpeg' }) }]);
  }
  /** Canvas scaled down to fit max px; the same canvas when it is already small enough. */
  function shrink(canvas, max) {
    const s = Math.min(1, max / Math.max(canvas.width, canvas.height));
    if (s >= 1) return canvas;
    const c = document.createElement('canvas'); c.width = Math.round(canvas.width * s); c.height = Math.round(canvas.height * s);
    const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(canvas, 0, 0, c.width, c.height);
    return c;
  }
  /** Kind of file from its first bytes (and its name, for camera RAW): 'raw' | 'tiff' | 'heic' | 'pdf' | 'image'. */
  function fileKind(b, name) {
    if (/\.(dng|cr2|cr3|nef|arw|orf|rw2|raf|pef|srw)$/i.test(name)) return 'raw';
    if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0) || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0 && b[3] === 0x2a)) return 'tiff';
    if (/^ftyp(heic|heix|hevc|hevx|heim|heis|hevm|hevs|mif1|msf1)/.test(String.fromCharCode(...b.slice(4, 12)))) return 'heic';
    if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return 'pdf';
    return 'image';
  }
  /** New canvas and 2D context; throws a readable error when the picture is tiny or the browser cannot allocate it. */
  function canvas2d(w, h) {
    if (!(Math.min(w, h) >= MIN_SIDE)) throw new Error('This picture is too small to clean up.');
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Not enough memory to open this photo. Close other tabs and try again.');
    return [c, ctx];
  }
  /** Pixels to send to an engine, plus a 1400 px preview (a JPEG Blob) for the crop view. */
  async function packDecoded(c, ctx) {
    const w = c.width, h = c.height, data = ctx.getImageData(0, 0, w, h), small = shrink(c, 1400);
    if (small !== c) c.width = 0;                    // hands the canvas memory back now, not at some later clean-up
    const preview = await canvasBlob(small, 'image/jpeg', 0.9); small.width = 0;
    return { img: { width: w, height: h, buffer: data.data.buffer }, preview, w, h };
  }
  // a photo's preview, and the address its album tile uses until the first result is there
  function setPreview(s, blob) { if (s.previewUrl) URL.revokeObjectURL(s.previewUrl); s.preview = blob; s.previewUrl = URL.createObjectURL(blob); }
  /** Decodes a file to RGBA pixels at up to maxSide: the browser decodes JPEG, PNG, WebP, GIF, AVIF (and HEIC in
   *  Safari); tiff.js decodes TIFF. Errors are written for the user. */
  async function decode(file, maxSide = MAX_SIDE) {
    const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    const kind = fileKind(head, file.name || '');
    if (kind === 'raw') throw new Error('Camera RAW files cannot be opened here. Export the photo as JPEG or TIFF first.');
    if (kind === 'pdf') throw new Error('PDF scans cannot be opened here. Scan or save as JPEG, PNG or TIFF.');
    if (kind === 'tiff') return decodeTiff(file, maxSide);
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      try {
        // the size is known before the pixels are unpacked: a small file can claim a picture that would fill the memory
        await new Promise((ok, no) => { img.onload = ok; img.onerror = no; img.src = url; });
        if (img.naturalWidth * img.naturalHeight > MAX_PIXELS) throw new RangeError('This picture is too large to open here. Save a smaller copy and try again.');
        await img.decode();
      } catch (e) {
        if (e instanceof RangeError) throw e;
        if (kind === 'heic') throw new Error('This is an HEIC photo, which this browser cannot open. Open this page in Safari, or save the photo as JPEG first.');
        throw new Error('This file could not be read as a picture. It may be damaged or in a format this browser cannot open. Save it as JPEG or PNG and try again.');
      }
      const s = fitScale(img.naturalWidth, img.naturalHeight, maxSide);
      const w = Math.max(1, Math.round(img.naturalWidth * s)), h = Math.max(1, Math.round(img.naturalHeight * s));
      const [c, ctx] = canvas2d(w, h); ctx.imageSmoothingQuality = 'high';
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);   // transparent areas become paper white, not black
      ctx.drawImage(img, 0, 0, w, h); // drawImage applies EXIF orientation (CSS image-orientation: from-image)
      return packDecoded(c, ctx);
    } finally { URL.revokeObjectURL(url); }
  }
  // A TIFF is decoded by a worker of its own (tiff.js), stopped after a time that grows with the file.
  const tiffSeconds = (bytes) => 20 + bytes / 2e6;
  let tiffURL = null;
  /** TIFF file -> pixels, turned upright from its orientation tag. */
  async function decodeTiff(file, maxSide) {
    const buffer = await file.arrayBuffer(), seconds = tiffSeconds(file.size);
    tiffURL = tiffURL || URL.createObjectURL(new Blob([$('#pako').textContent, '\n;\n', $('#tiff-src').textContent], { type: 'text/javascript' }));
    const worker = new Worker(tiffURL); let timer;
    try {
      const r = await new Promise((resolve, reject) => {
        const fail = (why) => reject(new Error(why || 'This TIFF file could not be read. Save it as JPEG or PNG and try again.'));
        worker.onmessage = (e) => (e.data.error ? fail(e.data.error) : resolve(e.data));
        worker.onerror = (e) => { e.preventDefault(); fail(); };
        timer = setTimeout(() => fail('This TIFF file takes too long to open. Save it as JPEG or PNG and try again.'), seconds * 1000);
        worker.postMessage({ buffer, maxSide }, [buffer]);
      });
      const w = r.width, h = r.height, o = r.orientation, [c0, x0] = canvas2d(w, h);
      x0.putImageData(new ImageData(new Uint8ClampedArray(r.buffer), w, h), 0, 0);
      if (!(o > 1 && o <= 8)) return packDecoded(c0, x0);
      const swap = o >= 5, [c, ctx] = canvas2d(swap ? h : w, swap ? w : h);
      const T = { 2: [-1, 0, 0, 1, w, 0], 3: [-1, 0, 0, -1, w, h], 4: [1, 0, 0, -1, 0, h], 5: [0, 1, 1, 0, 0, 0], 6: [0, 1, -1, 0, h, 0], 7: [0, -1, -1, 0, h, w], 8: [0, -1, 1, 0, 0, w] }[o];
      ctx.setTransform(...T); ctx.drawImage(c0, 0, 0); ctx.setTransform(1, 0, 0, 1, 0, 0);
      return packDecoded(c, ctx);
    } finally { clearTimeout(timer); worker.terminate(); }
  }
  /** Starts queued photos on free engines, adding a second engine when photos wait and the machine allows it. */
  function pump() {
    const queued = STATE.srcs.filter((x) => x.status === 'queued');
    if (!queued.length) return;
    // start another engine when more photos wait than there are free (or starting) engines
    const avail = engines.filter((e) => e && (!e.ready || !e.job)).length;
    if (everReady && queued.length > avail && engines.length < ENGINE_MAX) startEngine(engines.length);
    engines.forEach((e, k) => {
      if (!e || !e.ready || e.job) return;
      const s = STATE.srcs.find((x) => x.status === 'queued');
      if (s) runOn(k, s);
    });
  }
  /** Decodes photo s (or the shots to combine) and has engine k process it; settles when the engine has answered or the
   *  photo failed, then starts the next one. */
  async function runOn(k, s) {
    const e = engines[k]; e.job = s.id; e.lastBeat = Date.now(); s.engine = k; s.status = 'working'; s.again = false; renderStrip(); setBusy();
    try {
      let msg, buffers;
      if (s.shots && !s.file) {
        const imgs = []; for (const x of s.shots) imgs.push((await decode(await fileOf(x), MERGE_SIDE)).img);
        msg = { t: 'merge', imgs }; buffers = imgs.map((d) => d.buffer);
      } else {
        const d = await decode(await fileOf(s), s.maxSide || MAX_SIDE);
        setPreview(s, d.preview); s.w = d.w; s.h = d.h;
        msg = { t: 'process', img: d.img }; buffers = [d.img.buffer];
      }
      // the photo may have been removed, or the engine replaced, while it was decoded
      if (engines[k] === e && STATE.srcs.includes(s)) {
        await new Promise((resolve) => { e.settle = resolve; post(k, { ...msg, id: s.id, mode: s.mode, settingsAll: s.settings, opts: opts() }, buffers); });
      }
    } catch (err) { if (STATE.srcs.includes(s)) failSource(s, err); }
    e.job = null;
    if (s.again && s.status === 'done') { s.status = 'queued'; renderStrip(); }   // asked for again while it was working
    setBusy(); pump();
  }
  // marks a photo as failed and tells the user why
  function failSource(s, err) { s.status = 'error'; s.error = String(err.message || err); renderStrip(); toast(`${s.name}: ${s.error}`, 7000); refreshEmpty(); }
  /** Finds the print in p's photo again, with p's settings (a new photo type, or "Detect the print again"). */
  function reanalyse(p) {
    const s = srcOf(p); dropSpots(p);
    s.settings = { ...p.settings, rotate: p.count > 1 ? 0 : p.settings.rotate };   // a turn belongs to one print only
    if (s.status === 'working') s.again = true; else s.status = 'queued';
    renderStrip(); pump();
  }

  // ---------------------------------------------------------------- results
  /** Builds a print record from one region of an engine result. For a picture-area crop, picture and outer keep both
   *  crops so "Crop to the picture" can switch between them without analysing again. */
  async function regionToPrint(r, base) {
    const region = { quad: r.quad, kind: r.kind, source: r.source, conf: r.conf, partial: r.partial, imageArea: r.imageArea, tilt: r.tilt };
    const p = Object.assign(base, { region, picture: r.imageArea ? region : null, outer: r.imageArea && r.outer ? r.outer : null, dirty: false });
    await absorb(p, r, beforeKey(p));
    return p;
  }
  // everything the "before" picture depends on; while it stays the same, edits do not render that picture again
  const beforeKey = (p) => JSON.stringify([p.region.quad, p.region.kind, p.region.imageArea, p.settings.trimBorder, p.settings.negative, p.settings.rotate]);
  // raw pixels from an engine without OffscreenCanvas (see encode in worker.js) -> canvas
  function rawCanvas(r) {
    const c = document.createElement('canvas'); c.width = r.width; c.height = r.height;
    c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(r.buffer), r.width, r.height), 0, 0);
    return c;
  }
  /** Takes a rendered result into print p: the file, the screen-sized copy, the before picture (when the engine made a
   *  new one, for key), the thumbnail and the info. */
  async function absorb(p, r, key) {
    let { blob, preview, thumb, before } = r;
    if (!(blob instanceof Blob)) {
      const c = rawCanvas(blob); blob = await canvasBlob(c, r.format === 'png' ? 'image/png' : 'image/jpeg', QUALITY);
      preview = await canvasBlob(shrink(c, PREVIEW), 'image/jpeg', 0.92); thumb = await canvasBlob(shrink(c, 264), 'image/jpeg', 0.8);
    }
    if (before && !(before instanceof Blob)) before = await canvasBlob(rawCanvas(before), 'image/jpeg', 0.92);
    if (before || p.beforeKey !== key) { p.before = before; p.beforeKey = key; }
    if (p.thumb) URL.revokeObjectURL(p.thumb);
    Object.assign(p, { blob, preview, thumb: URL.createObjectURL(thumb), info: r.info, w: r.w, h: r.h, fmt: r.format, saved: false });
  }
  /** A photo was processed: its old prints are replaced by the new ones, keeping the selection. */
  async function onResult(m) {
    const s = STATE.srcs.find((x) => x.id === m.id); if (!s) return;
    const fresh = [];
    for (let k = 0; k < m.regions.length; k++) {
      fresh.push(await regionToPrint(m.regions[k], { id: uid(), srcId: s.id, index: k, count: m.regions.length, settings: { ...s.settings }, notes: m.notes, scene: m.scene, shown: false }));
    }
    if (!STATE.srcs.includes(s)) { fresh.forEach(freePrint); return; }   // removed while the pictures were unpacked
    const old = STATE.prints.filter((p) => p.srcId === s.id), was = old.find((p) => p.id === STATE.sel);
    // a setting changed while the photo was being analysed again is kept, and rendered next
    if (was && JSON.stringify(was.settings) !== JSON.stringify(s.settings)) for (const p of fresh) { p.settings = { ...was.settings, spots: [] }; p.dirty = true; }
    old.forEach(freePrint);
    // prints stay in the order of their photos, whichever engine finishes first
    STATE.prints = STATE.srcs.flatMap((x) => (x === s ? fresh : STATE.prints.filter((p) => p.srcId === x.id)));
    s.status = 'done'; s.progress = '';
    if (was || !cur()) STATE.sel = fresh[0] ? fresh[0].id : STATE.sel;
    select(STATE.sel);
  }
  // a print is going away: free its thumbnail and let anyone waiting for its render go on
  function freePrint(p) { if (p.thumb) URL.revokeObjectURL(p.thumb); clearTimeout(timers.get(p.id)); timers.delete(p.id); endRender(p); }

  // ---------------------------------------------------------------- re-rendering after edits
  // edits are debounced per print, so a burst of slider moves becomes one render
  const timers = new Map();
  function schedule(p, delay = 320) { clearTimeout(timers.get(p.id)); timers.set(p.id, setTimeout(() => { timers.delete(p.id); renderPrint(p); }, delay)); }
  /** Re-renders print p with its current region and settings. At most one render per print is in flight; a change made
   *  meanwhile sets p.again and runs next. Returns a promise that settles when the print is up to date. */
  function renderPrint(p) {
    if (!p || !STATE.prints.includes(p)) return Promise.resolve();   // none, or removed meanwhile
    if (p.pendingReq) { p.again = true; return p.waiting || Promise.resolve(); }
    const s = srcOf(p), k = engineFor(s);
    if (k < 0) { p.dirty = true; return Promise.resolve(); }       // re-rendered when an engine is ready
    s.engine = k; p.engine = k;
    const req = ++STATE.req; p.pendingReq = req; p.again = false;
    const key = beforeKey(p);
    const msg = { t: 'render', id: p.srcId, req, index: p.index, region: p.region, settings: p.settings, opts: { ...opts(), before: key !== p.beforeKey } };
    pendingNeed.set(req, { msg, engine: k, key });
    p.waiting = new Promise((res) => { p.resolveWait = res; });
    post(k, msg);
    setBusy();
    return p.waiting;
  }
  /** An engine finished a re-render. The app's own region and settings stay as they are: they may have changed since. */
  async function onRendered(m) {
    const p = STATE.prints.find((x) => x.pendingReq === m.req); if (!p) return;
    await absorb(p, m.region, pendingNeed.get(m.req).key);
    if (p.pendingReq !== m.req) { URL.revokeObjectURL(p.thumb); return; }   // removed while the pictures were unpacked
    p.dirty = false; p.crashes = 0;
    if (p.again) {   // a change made while this render ran is applied next; whoever was waiting waits for that one too
      const done = p.resolveWait; p.resolveWait = null; endRender(p);
      const next = renderPrint(p); if (done) next.then(done);
    } else endRender(p);
    setBusy(); renderStrip();
    if (p.id === STATE.sel) { draw(); describe(p); }
  }
  // the progress bar runs while any photo or render is working
  function setBusy() {
    const working = STATE.srcs.some((s) => s.status === 'working') || STATE.prints.some((p) => p.pendingReq);
    el.busy.classList.toggle('on', working);
  }

  // ---------------------------------------------------------------- strip
  // album tiles by print (or by photo while it has none): {li, look: everything the tile shows, as text}
  let tiles = new Map();
  /** Brings the album strip up to date: one tile per print (or per photo while it waits, works or has failed), then the
   *  Add photos tile. Only tiles that look different are made again, so a large album stays quick to use. */
  function renderStrip() {
    const byPhoto = new Map(STATE.srcs.map((s) => [s.id, []])), next = new Map(), list = [];
    for (const p of STATE.prints) byPhoto.get(p.srcId).push(p);
    for (const s of STATE.srcs) {
      const prints = byPhoto.get(s.id);
      (prints.length ? prints : [null]).forEach((p, k) => {
        const state = s.status === 'queued' ? (s.retried ? 'Trying again, smaller' : 'Waiting') : s.status === 'working' ? `Cleaning up${s.progress ? `, ${s.progress}` : ''}` : s.status === 'error' ? 'Could not open (tap for why)' : p && p.pendingReq ? 'Updating' : '';
        const look = JSON.stringify([state, p ? p.thumb : s.previewUrl, p && p.id === STATE.sel, p && p.count, k, !!s.checked, combinable(s)]);
        const id = p ? p.id : s.id, old = tiles.get(id), tile = old && old.look === look ? old : { li: makeTile(s, p, k, state), look };
        next.set(id, tile); list.push(tile.li);
      });
    }
    tiles = next;
    const count = list.length, focused = el.strip.contains(document.activeElement) ? document.activeElement : null;
    list.push(addTile);
    let at = el.strip.firstChild;
    for (const li of list) { if (li === at) at = at.nextSibling; else el.strip.insertBefore(li, at); }
    while (at) { const gone = at; at = at.nextSibling; gone.remove(); }
    // a tile that was made again must not lose the keyboard focus
    if (focused && !focused.isConnected) { const b = el.strip.querySelector('[aria-current=true]'); if (b) b.focus({ preventScroll: true }); }
    el.albumTitle.textContent = count ? `Your photos (${STATE.prints.length || count})` : 'Your photos';
    el.dlAll.disabled = !STATE.prints.length || STATE.srcs.some((x) => x.status === 'working' || x.status === 'queued');
    el.dlAll.textContent = STATE.prints.length > 1 ? `Download all ${STATE.prints.length}` : 'Download all';
    el.folderSaveAll.disabled = el.dlAll.disabled;
    updateMerge();
  }
  /** One tile of the strip: photo s, or its print p (the k-th): the picture, name and state, and on a photo's first tile
   *  the Combine box and Remove button. */
  function makeTile(s, p, k, state) {
    const li = document.createElement('li');
    const b = document.createElement('button'); b.type = 'button'; b.className = 'thumb';
    b.setAttribute('aria-label', p ? `Show ${s.name}${p.count > 1 ? `, print ${p.index + 1} of ${p.count}` : ''}` : s.name);
    if (p && p.id === STATE.sel) b.setAttribute('aria-current', 'true');
    if (p && p.thumb) {
      const im = document.createElement('img'); im.alt = ''; im.onload = () => placeThumbCorners(b, im); im.src = p.thumb; b.append(im);
      b.onclick = () => select(p.id);
    } else if (s.previewUrl) { const im = document.createElement('img'); im.src = s.previewUrl; im.alt = ''; im.style.opacity = '.55'; b.append(im); }
    if (s.status === 'error') { b.title = s.error || ''; b.onclick = () => toast(`${s.name}: ${s.error}`, 7000); }
    const name = document.createElement('span'); name.className = 'name';
    name.textContent = s.sample ? 'Sample print' : baseName(s.name) + (p && p.count > 1 ? ` (${p.index + 1})` : '');
    const st = document.createElement('span'); st.className = 'state'; st.textContent = state;
    const tools = document.createElement('div'); tools.className = 'tools';
    if (k === 0 && combinable(s)) {
      const lab = document.createElement('label'); const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = !!s.checked;
      cb.onchange = () => { s.checked = cb.checked; updateMerge(); };
      lab.append(cb, document.createTextNode('Combine')); tools.append(lab);
    }
    if (k === 0) { const rm = document.createElement('button'); rm.type = 'button'; rm.textContent = 'Remove'; rm.setAttribute('aria-label', `Remove ${s.name}`); rm.onclick = () => removeSource(s); tools.append(rm); }
    li.append(b, name, st, tools);
    return li;
  }
  // the last tile of the strip
  const addTile = document.createElement('li');
  { const b = document.createElement('button'); b.type = 'button'; b.className = 'addtile'; b.textContent = 'Add photos, or drop them anywhere'; b.onclick = () => el.file.click(); addTile.append(b); }
  /** Places four photo corners round a thumbnail once its size is known. */
  function placeThumbCorners(b, im) {
    b.querySelectorAll('.c').forEach((n) => n.remove());
    const bw = b.clientWidth, bh = b.clientHeight, w = im.clientWidth, h = im.clientHeight;
    if (!w || !h) return;
    const x0 = (bw - w) / 2 - 3, y0 = (bh - h) / 2 - 3, x1 = (bw + w) / 2 + 3 - 13, y1 = (bh + h) / 2 + 3 - 13;
    const clips = ['polygon(0 0,100% 0,0 100%)', 'polygon(0 0,100% 0,100% 100%)', 'polygon(100% 0,100% 100%,0 100%)', 'polygon(0 0,100% 100%,0 100%)'];
    [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].forEach(([x, y], i) => { const c = document.createElement('i'); c.className = 'c'; c.style.left = `${x}px`; c.style.top = `${y}px`; c.style.clipPath = clips[i]; b.append(c); });
  }
  // shots can be combined once there is a file to read them from (a combined photo gets its file when it is made)
  const combinable = (s) => s.status !== 'error' && !!(s.file || s.inFolder);
  // shows Combine shots when two to five photos are ticked
  function updateMerge() {
    const n = STATE.srcs.filter((s) => s.checked && combinable(s)).length;
    el.mergebar.classList.toggle('on', n >= 2);
    el.mergeCount.textContent = n > 5 ? 'Choose up to five shots of the same print' : `${n} shots of the same print selected`;
    $('#mergeBtn').disabled = n < 2 || n > 5;
  }
  /** Removes a photo, its prints and any copy an engine holds. An engine that is working on it finishes first. */
  function removeSource(s) {
    if (s.previewUrl) URL.revokeObjectURL(s.previewUrl);
    STATE.prints.filter((p) => p.srcId === s.id).forEach(freePrint);
    STATE.prints = STATE.prints.filter((p) => p.srcId !== s.id);
    STATE.srcs = STATE.srcs.filter((x) => x !== s);
    engines.forEach((e, k) => { if (e.ready) post(k, { t: 'drop', id: s.id }); });   // any engine may still hold a copy
    if (!cur()) STATE.sel = STATE.prints[0] ? STATE.prints[0].id : null;
    select(STATE.sel);
  }

  // ---------------------------------------------------------------- selection, panel and notes
  /** Selects a print: the panel shows its settings (the defaults when there is none), and a pending edit is rendered. */
  function select(id) {
    STATE.sel = id; const p = cur();
    renderStrip(); refreshEmpty();
    el.dl.disabled = el.folderSave.disabled = el.rotate.disabled = !p;
    const set = p ? p.settings : STATE.defaults;
    el.mode.value = p ? srcOf(p).mode : 'auto'; el.mono.value = set.mono; el.neg.value = set.negative;
    el.trim.checked = set.trimBorder; el.tone.checked = set.tone > 0;
    for (const [k] of SLIDERS) { const inp = document.getElementById(`s-${k}`); inp.value = Math.round((set[k] || 0) * 100); document.getElementById(`o-${k}`).textContent = inp.value; }
    if (!p) { el.caption.textContent = ''; el.notes.textContent = ''; el.steps.textContent = ''; draw(); return; }
    if (p.dirty) renderPrint(p);
    describe(p); draw();
  }
  /** Fills the caption, the notes line and the "What was done to this photo" list from the render info. */
  function describe(p) {
    const s = srcOf(p), i = p.info || {};
    el.caption.textContent = s.sample ? 'Sample print' : baseName(s.name) + (p.count > 1 ? `, print ${p.index + 1} of ${p.count}` : '');
    // lines: everything worth telling; fixes: how many of them changed the picture
    const lines = [], st = new Set(i.steps || []), set = p.settings; let fixes = 0;
    const did = (t) => { lines.push(t); fixes++; };
    if (p.region.imageArea) did(`Cropped to the picture, removing the paper border and album page${Math.abs(p.region.tilt || 0) >= 0.3 ? ` and straightening it by ${Math.abs(p.region.tilt).toFixed(1)} degrees` : ''}`);
    else if (p.region.source === 'trim') did('Trimmed the album page from the edges (the print runs off the photo, so it was not squared up)');
    else if (st.has('rectify') && p.region.kind === 'scan') did(`Cut out and straightened from the scan${p.count > 1 ? ` (${p.count} prints found)` : ''}`);
    else if (st.has('rectify') && p.region.source !== 'full') did('Found the print, squared up the angle and cropped away the background');
    if (st.has('rotate')) did('Turned the picture');
    if (st.has('negative')) did(`Turned the ${i.negative && i.negative.kind === 'bw' ? 'black-and-white' : 'colour'} negative into a positive${st.has('rebate') ? ' and cut off the unexposed film edge' : ''}`);
    if ([...st].some((x) => x.startsWith('flatten'))) did('Evened out the lighting across the print');
    if (st.has('descreen') && i.halftone) did(`Removed the newspaper dot pattern (dots ${i.halftone.period.toFixed(1)} pixels apart)`);
    if (st.has('glare') && i.glare) did('Repaired small glare spots');
    const pl = (n, one, many) => `${n} ${n === 1 ? one : many}`;
    if (i.dust && i.dust.pixels) {
      const parts = [i.dust.specks && pl(i.dust.specks, 'dust speck', 'dust specks'), i.dust.scratches && pl(i.dust.scratches, 'scratch', 'scratches')].filter(Boolean);
      did(`Removed ${parts.join(' and ')}`);
    }
    if (i.color && i.color.mono && st.has('negative')) lines.push('Kept the black-and-white picture neutral grey');
    else if (i.color && i.color.mono && i.color.neutral) did(i.color.toned ? 'Black-and-white print: removed stains and colour blotches, then put back the print\'s own warm tone' : 'Black-and-white print: removed the yellow or sepia cast');
    else if (i.color && i.color.mono) lines.push('Black-and-white print: kept its tone');
    else if (i.color && set.color > 0 && i.color.evidence && i.color.evidence.E > 0.15) did('Rebalanced colours that had faded unevenly');
    else if (i.color && set.color > 0) lines.push('No uneven fading found, so colours were left as they were');
    if (set.fade > 0) did(`Restored the range from black to white${set.contrast > 0 ? ' and the local contrast' : ''}`);
    else if (set.contrast > 0) did('Restored the local contrast');
    if (st.has('trim-border')) did('Trimmed the white border');
    if (st.has('spots') && i.spots) did(`Removed ${pl(i.spots, 'mark', 'marks')} you pointed out`);
    if (s.retried) lines.push('Cleaned at a smaller size: the full-size photo needed more memory than this browser allows');
    el.steps.textContent = '';
    for (const t of lines) { const li = document.createElement('li'); li.textContent = t; el.steps.append(li); }
    const extra = (p.notes || []).filter((n) => !/trimmed the visible album/i.test(n) && !(/colour negative/i.test(n) && p.settings.negative && p.settings.negative !== 'off'));
    const sampleNote = s.sample ? 'Sample: a synthetic yellowed print photographed on an album page, made from a public-domain test image. Add your own photos to replace it. ' : '';
    el.notes.textContent = sampleNote + (extra.length ? extra.join(' ') : `${pl(fixes, 'fix', 'fixes')} applied. Compare before and after, or open Fine-tune this photo.`);
  }
  /** Builds the fine-tune sliders; moving one updates the selected print and schedules a render. */
  function buildSliders() {
    const frag = document.createDocumentFragment();
    for (const [k, label, help, lo = 0, hi = 100] of SLIDERS) {
      const lab = document.createElement('label'); lab.className = 'field';
      const top = document.createElement('span'); const t = document.createElement('span'); t.textContent = label;
      const out = document.createElement('output'); out.id = `o-${k}`; top.append(t, out);
      const inp = document.createElement('input'); inp.type = 'range'; inp.min = lo; inp.max = hi; inp.step = 1; inp.id = `s-${k}`;
      inp.addEventListener('input', () => {
        out.textContent = inp.value; const p = cur(); if (!p) return; p.settings[k] = inp.value / 100;
        if (k === 'tone') { el.tone.checked = p.settings.tone > 0; if (p.settings.tone > 0) p.settings.toneLevel = p.settings.tone; }
        schedule(p);
      });
      lab.append(top, inp);
      if (help) { const sm = document.createElement('small'); sm.textContent = help; lab.append(sm); }
      frag.append(lab);
    }
    el.sliders.append(frag);
  }

  // ---------------------------------------------------------------- viewer
  // the message shown in place of the photo
  function showEmpty(title, text) { el.emptyTitle.textContent = title; el.emptyText.textContent = text; el.empty.hidden = false; el.mount.hidden = true; }
  /** Picks the message for an empty stage (loading, cleaning up or add photos), or shows the photo. */
  function refreshEmpty() {
    if (startError) { showEmpty('The image engine failed to start', startError); return; }
    if (!anyReady()) { showEmpty('Loading the image engine', 'This takes a few seconds the first time.'); return; }
    if (cur()) { el.empty.hidden = true; el.mount.hidden = false; return; }
    if (STATE.srcs.some((s) => s.status === 'working' || s.status === 'queued')) showEmpty('Cleaning up your photo', 'Finding the print, squaring it up, and restoring tones.');
    else showEmpty('Add your old photos', 'Phone photos of prints or flatbed scans. Drop them anywhere on this page, paste them, or use Add photos.');
  }
  // display size that fits the stage, at most twice the image size
  function fitTo(w, h) {
    const r = el.well.getBoundingClientRect(), pad = r.width < 520 ? 16 : 30;
    const s = Math.min((r.width - 2 * pad) / w, (r.height - 2 * pad) / h, 2);
    return { cw: Math.max(10, Math.floor(w * s)), ch: Math.max(10, Math.floor(h * s)), s };
  }
  // Decoded pictures for drawing, most recently used last. Everything else in the album stays compressed.
  const decoded = new Map(), DECODED_MAX = 6;
  /** Blob -> something drawImage takes. Safari before 15 has no createImageBitmap, so there it is an <img>. */
  async function decodePicture(blob) {
    if (typeof createImageBitmap === 'function') return createImageBitmap(blob);
    const im = new Image(), url = URL.createObjectURL(blob);
    try { im.src = url; await im.decode(); return Object.assign(im, { close() {} }); } finally { URL.revokeObjectURL(url); }
  }
  /** Blob -> decoded picture when it is decoded already; otherwise null, and draw() runs again once it is. */
  function bitmap(blob) {
    if (!blob) return null;
    const hit = decoded.get(blob);
    if (hit !== undefined) { decoded.delete(blob); decoded.set(blob, hit); return hit; }
    decoded.set(blob, null);                       // being decoded
    decodePicture(blob).then((b) => {
      decoded.set(blob, b);
      for (const [k, v] of decoded) { if (decoded.size <= DECODED_MAX) break; if (v && k !== blob) { v.close(); decoded.delete(k); } }
      draw();
    }, () => decoded.delete(blob));
    return null;
  }
  /** Draws the selected print in the current view: the result; before and after with a divider; the original photo
   *  with the crop corners; or the result with the spot marks. */
  function draw() {
    const p = cur(); const c = el.canvas, ctx = c.getContext('2d');
    el.croptools.classList.toggle('on', !!p && STATE.view === 'crop');
    el.spottools.classList.toggle('on', !!p && STATE.view === 'spots');
    el.canvas.dataset.view = STATE.view;          // sets the cursor, and what a finger does (app.html)
    const ns = p && p.settings.spots ? p.settings.spots.length : 0;
    el.spotUndo.disabled = !ns; el.spotClear.disabled = !ns;
    if (!p) return;
    const s = srcOf(p), dpr = Math.min(2, window.devicePixelRatio || 1);
    const crop = STATE.view === 'crop' && s.preview;
    const src = bitmap(crop ? s.preview : p.preview); if (!src) return;   // the last picture stays until this one is decoded
    const before = STATE.view === 'compare' ? bitmap(p.before) : null;
    const { cw, ch } = fitTo(src.width, src.height);
    c.style.width = `${cw}px`; c.style.height = `${ch}px`; c.width = Math.round(cw * dpr); c.height = Math.round(ch * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.imageSmoothingQuality = 'high';
    el.mount.classList.toggle('bare', !!crop);
    STATE.layout = { cw, ch, crop: !!crop, ps: crop ? src.width / s.w : 1, dpr, id: p.id };
    ctx.drawImage(src, 0, 0, cw, ch);
    // a result shown for the first time plays the short "developing" animation (not with reduced motion)
    if (!crop && !p.shown && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      p.shown = true; c.classList.remove('develop'); void c.offsetWidth; c.classList.add('develop');
    }
    p.shown = true;
    // compare: the before picture left of the divider, with a round handle and labels
    if (before) {
      const x = Math.round(STATE.split * cw);
      ctx.save(); ctx.beginPath(); ctx.rect(0, 0, x, ch); ctx.clip(); ctx.drawImage(before, 0, 0, cw, ch); ctx.restore();
      ctx.fillStyle = '#e9e0ca'; ctx.fillRect(x - 1, 0, 2, ch);
      ctx.beginPath(); ctx.arc(x, ch / 2, 13, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#262320'; ctx.font = '600 12px "Hanken Grotesk", sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('< >', x, ch / 2 + 0.5);
      ctx.font = '600 13px "Hanken Grotesk", sans-serif'; ctx.textBaseline = 'top';
      const inset = Math.min(56, Math.max(30, cw * 0.05));
      label(ctx, 'Before', inset, 12, 'left'); label(ctx, 'After', cw - inset, 12, 'right');
    }
    // crop: dim everything outside the quad and draw corner handles (their positions are kept for hit tests)
    if (crop) {
      const q = p.region.quad.map(([x, y]) => [x * STATE.layout.ps * cw / src.width, y * STATE.layout.ps * ch / src.height]);
      ctx.save(); ctx.fillStyle = 'rgba(20,18,16,.55)'; ctx.beginPath(); ctx.rect(0, 0, cw, ch);
      ctx.moveTo(q[0][0], q[0][1]); for (let i = 3; i >= 0; i--) ctx.lineTo(q[i][0], q[i][1]); ctx.closePath(); ctx.fill('evenodd'); ctx.restore();
      ctx.strokeStyle = '#e9e0ca'; ctx.lineWidth = 2; ctx.beginPath(); q.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.closePath(); ctx.stroke();
      for (const [x, y] of q) { ctx.beginPath(); ctx.arc(x, y, 9, 0, Math.PI * 2); ctx.fillStyle = '#e9e0ca'; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = '#8e2f3b'; ctx.stroke(); }
      STATE.layout.q = q;
    }
    // spots: a ring for each mark, and a dashed ring at the chosen size that follows the mouse
    if (STATE.view === 'spots') {
      const R = (r) => r * Math.max(cw, ch);
      ctx.lineWidth = 1.5;
      for (const [x, y, r] of p.settings.spots || []) {
        ctx.beginPath(); ctx.arc(x * cw, y * ch, R(r), 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(20,18,16,.8)'; ctx.lineWidth = 3; ctx.stroke(); ctx.strokeStyle = '#e9e0ca'; ctx.lineWidth = 1.5; ctx.stroke();
      }
      if (STATE.hover) {
        ctx.beginPath(); ctx.arc(STATE.hover[0], STATE.hover[1], R(STATE.spotSize), 0, Math.PI * 2);
        ctx.setLineDash([4, 3]); ctx.strokeStyle = '#e9e0ca'; ctx.lineWidth = 1.5; ctx.stroke(); ctx.setLineDash([]);
      }
    }
  }
  // a small text label on a dark plate
  function label(ctx, text, x, y, align) {
    ctx.textAlign = align; const w = ctx.measureText(text).width + 12;
    ctx.fillStyle = 'rgba(38,35,32,.78)'; ctx.fillRect(align === 'left' ? x - 6 : x - w + 6, y - 4, w, 22);
    ctx.fillStyle = '#e9e0ca'; ctx.fillText(text, x, y);
  }
  // pointer position in canvas CSS pixels
  function pointerPos(e) { const r = el.canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
  // pointer down: move the compare divider, add a spot mark, or pick up the nearest crop corner
  el.canvas.addEventListener('pointerdown', (e) => {
    const p = cur(); if (!p || !STATE.layout || STATE.layout.id !== p.id) return;
    const [x, y] = pointerPos(e);
    if (STATE.view === 'compare') { STATE.drag = { type: 'split' }; STATE.split = Math.min(1, Math.max(0, x / STATE.layout.cw)); draw(); }
    else if (STATE.view === 'spots' && !STATE.layout.crop) {
      const L = STATE.layout;
      if (x < 0 || y < 0 || x > L.cw || y > L.ch) return;
      p.settings.spots = [...(p.settings.spots || []), [+(x / L.cw).toFixed(5), +(y / L.ch).toFixed(5), STATE.spotSize]];
      draw(); schedule(p, 450);
    }
    else if (STATE.view === 'crop' && STATE.layout.q) {
      let best = -1, bd = 26;
      STATE.layout.q.forEach(([qx, qy], i) => { const d = Math.hypot(qx - x, qy - y); if (d < bd) { bd = d; best = i; } });
      if (best >= 0) STATE.drag = { type: 'corner', i: best };
    }
    if (STATE.drag) el.canvas.setPointerCapture(e.pointerId);
  });
  // pointer move: the hover ring in the spots view, or dragging the divider or a corner (in photo pixels)
  el.canvas.addEventListener('pointermove', (e) => {
    const p = cur(); if (!p) return;
    if (STATE.view === 'spots' && e.pointerType === 'mouse') { STATE.hover = pointerPos(e); draw(); return; }
    if (!STATE.drag) return;
    const [x, y] = pointerPos(e), L = STATE.layout;
    if (STATE.drag.type === 'split') { STATE.split = Math.min(1, Math.max(0, x / L.cw)); draw(); }
    else if (STATE.drag.type === 'corner') {
      const s = srcOf(p), sx = s.w / L.cw, sy = s.h / L.ch;
      const q = p.region.quad.map((v) => v.slice());
      q[STATE.drag.i] = [Math.min(s.w, Math.max(0, x * sx)), Math.min(s.h, Math.max(0, y * sy))];
      p.region = { ...p.region, quad: q }; STATE.drag.moved = true; draw();
    }
  });
  // letting go of a moved corner makes it a hand-set crop and re-renders
  const endDrag = () => {
    const p = cur();
    if (p && STATE.drag && STATE.drag.type === 'corner' && STATE.drag.moved) {
      p.region = { ...p.region, kind: p.scene === 'flatbed' ? 'scan' : 'phone', source: 'manual', partial: false, imageArea: false };
      p.picture = null; p.outer = null;   // a hand-set crop is kept; the border option then trims inside it
      dropSpots(p); renderPrint(p);
    }
    STATE.drag = null;
  };
  el.canvas.addEventListener('pointerup', endDrag); el.canvas.addEventListener('pointercancel', endDrag);
  el.canvas.addEventListener('pointerleave', () => { if (STATE.hover) { STATE.hover = null; draw(); } });
  // spot marks are stored as fractions of the finished picture, so a new crop makes them point at the wrong place
  function dropSpots(p) {
    if (!p || !p.settings.spots || !p.settings.spots.length) return;
    p.settings.spots = []; toast('Spot marks were cleared because the crop changed.');
  }
  // spot size, undo and clear
  el.spottools.querySelectorAll('.sizes button').forEach((b) => b.addEventListener('click', () => {
    STATE.spotSize = +b.dataset.size;
    el.spottools.querySelectorAll('.sizes button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  }));
  el.spotUndo.onclick = () => { const p = cur(); if (!p || !p.settings.spots || !p.settings.spots.length) return; p.settings.spots = p.settings.spots.slice(0, -1); draw(); schedule(p, 0); };
  el.spotClear.onclick = () => { const p = cur(); if (!p || !p.settings.spots || !p.settings.spots.length) return; p.settings.spots = []; draw(); schedule(p, 0); };
  // arrow keys move the compare divider
  el.canvas.addEventListener('keydown', (e) => {
    if (STATE.view !== 'compare') return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { STATE.split = Math.min(1, Math.max(0, STATE.split + (e.key === 'ArrowLeft' ? -0.05 : 0.05))); draw(); e.preventDefault(); }
  });
  // view switcher
  document.querySelectorAll('.views button').forEach((b) => b.addEventListener('click', () => {
    STATE.view = b.dataset.view;
    document.querySelectorAll('.views button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    draw();
  }));
  // "Use the whole photo" and "Detect the print again"
  $('#cropWhole').onclick = () => { const p = cur(); if (!p) return; const s = srcOf(p); p.region = { quad: [[0, 0], [s.w, 0], [s.w, s.h], [0, s.h]], kind: 'full', source: 'full', partial: false, conf: 0 }; p.picture = null; p.outer = null; dropSpots(p); renderPrint(p); draw(); };
  $('#cropAuto').onclick = () => { const p = cur(); if (p) reanalyse(p); };
  // Rotate: a quarter turn clockwise; spot marks turn with the picture
  el.rotate.onclick = () => {
    const p = cur(); if (!p) return;
    p.settings.rotate = ((p.settings.rotate || 0) + 1) % 4;
    if (p.settings.spots) p.settings.spots = p.settings.spots.map(([x, y, r]) => [+(1 - y).toFixed(5), x, r]);
    schedule(p, 150);
  };
  // redraw when the stage changes size
  new ResizeObserver(() => draw()).observe(el.well);

  // ---------------------------------------------------------------- panel controls
  // "What is this photo?": the photo is analysed again in the chosen mode
  el.mode.onchange = () => { const p = cur(); if (!p) return; srcOf(p).mode = el.mode.value; reanalyse(p); };
  // colour, film negative, crop and tone settings re-render the selected print straight away
  el.mono.onchange = () => { const p = cur(); if (!p) return; p.settings.mono = el.mono.value; schedule(p, 0); };
  el.neg.onchange = () => { const p = cur(); if (!p) return; p.settings.negative = el.neg.value; schedule(p, 0); };
  el.trim.onchange = () => {
    const p = cur(); if (!p) return; p.settings.trimBorder = el.trim.checked; dropSpots(p);
    if (p.picture && p.outer) p.region = el.trim.checked ? { ...p.picture } : { ...p.outer };   // picture crop chosen when the photo was analysed
    schedule(p, 0);
  };
  // the tone box remembers the slider level, so ticking it again restores that level
  el.tone.onchange = () => {
    const p = cur(); if (!p) return;
    p.settings.tone = el.tone.checked ? (p.settings.toneLevel || BASE.tone || DEF.tone) : 0;
    const inp = document.getElementById('s-tone'); inp.value = Math.round(p.settings.tone * 100); document.getElementById('o-tone').textContent = inp.value;
    schedule(p, 0);
  };
  // "Use these settings for every photo": saved as defaults; other prints update when opened or downloaded
  $('#applyAll').onclick = () => {
    const p = cur(); if (!p) return;
    const shared = cleanSettings(p.settings, BASE);       // spot marks and turns belong to their own photo
    STATE.defaults = { ...shared }; savePrefs();
    for (const q of STATE.prints) if (q !== p) { q.settings = { ...shared, spots: q.settings.spots || [], rotate: q.settings.rotate || 0 }; q.dirty = true; }
    for (const s of STATE.srcs) s.settings = { ...shared, rotate: s.settings.rotate || 0 };
    toast('Settings saved. Other photos update when you open or download them.');
  };
  // Reset: default settings and the automatic picture crop (a turned picture stays turned)
  $('#reset').onclick = () => { const p = cur(); if (!p) return; p.settings = { ...BASE, rotate: p.settings.rotate || 0 }; if (p.picture) p.region = { ...p.picture }; select(p.id); schedule(p, 0); };
  // file type: prints are encoded again on download
  el.fmt.onchange = () => { STATE.fmt = el.fmt.value; savePrefs(); for (const p of STATE.prints) if (p.fmt !== STATE.fmt) p.dirty = true; };

  // ---------------------------------------------------------------- saving
  /** Saves a file through the host's save service when there is one, otherwise as a normal browser download.
   *  Returns false when nothing was saved. */
  async function save(blob, filename) {
    if (downloads) {
      try { await downloads.save({ filename, data: blob }); return true; }
      catch (err) {
        const code = err && err.code;
        if (code === 'declined') return false;
        if (code === 'rate_limited') { toast('A save is already waiting for your answer.'); return false; }
        if (code === 'host_unavailable') { toast('This app cannot save files here. Open the page in a browser to download.', 6000); return false; }
        toast('Saving is not available in this view.'); return false;
      }
    }
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename;
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    return true;
  }
  // file names: <photo>[-n]-fixed.jpg, or .png when it is one (whatever was asked for: not every browser can make JPEGs)
  function fileName(p) { const s = srcOf(p); return `${s.sample ? 'sample-print' : baseName(s.name)}${p.count > 1 ? `-${p.index + 1}` : ''}-fixed.${p.blob.type === 'image/png' ? 'png' : 'jpg'}`; }
  /** Brings a print's file up to date (settings and file type) before it is saved, waiting for an engine that is being
   *  replaced; a render that keeps failing leaves the last good result. */
  async function ensure(p) {
    if (timers.has(p.id)) { clearTimeout(timers.get(p.id)); timers.delete(p.id); p.dirty = true; }     // an edit not rendered yet
    for (let k = 0; k < 3 && (p.dirty || p.fmt !== STATE.fmt || p.pendingReq); k++) {
      while (!anyReady() && !startError) await new Promise((r) => setTimeout(r, 200));
      p.dirty = true; await renderPrint(p);
    }
  }
  /** Runs a save from a button: the button is off meanwhile, and an error becomes a message. */
  async function saving(button, work) {
    button.disabled = true;
    try { await work(); } catch (err) { toast(String((err && err.message) || err), 7000); } finally { renderStrip(); select(STATE.sel); }
  }
  /** Brings every print up to date (one lane per ready engine), showing progress on the button; returns the prints. */
  async function prepareAll(button) {
    const list = STATE.prints.slice(); let next = 0, done = 0;
    const show = () => { button.textContent = `Preparing ${Math.min(list.length, done + 1)} of ${list.length}`; };
    const lane = async () => { while (next < list.length) { await ensure(list[next++]); done++; show(); } };
    show();
    await Promise.all(Array.from({ length: Math.max(1, engines.filter((e) => e && e.ready).length) }, lane));
    return list.filter((p) => STATE.prints.includes(p));       // some may have been removed meanwhile
  }
  // Download this photo
  el.dl.onclick = () => { const p = cur(); if (p) saving(el.dl, async () => { await ensure(p); if (STATE.prints.includes(p) && await save(p.blob, fileName(p))) p.saved = true; }); };
  // Download all: one file, or a zip (several when they would pass the 4 GiB a plain zip can hold)
  const ZIP_MAX = 3.5e9;
  el.dlAll.onclick = () => saving(el.dlAll, async () => {
    const list = await prepareAll(el.dlAll);
    if (!list.length) return;
    if (list.length === 1) { if (await save(list[0].blob, fileName(list[0]))) list[0].saved = true; return; }
    // names must differ by more than upper and lower case, or unzipping on Windows and macOS overwrites files
    const used = new Set(), packs = [[]]; let size = 0;
    for (const p of list) {
      const n = fileName(p), dot = n.lastIndexOf('.'); let name = n;
      for (let k = 2; used.has(name.toLowerCase()); k++) name = `${n.slice(0, dot)}-${k}${n.slice(dot)}`;
      used.add(name.toLowerCase());
      if (size + p.blob.size > ZIP_MAX) { packs.push([]); size = 0; }
      size += p.blob.size; packs[packs.length - 1].push({ name, blob: p.blob, p });
    }
    for (const [k, files] of packs.entries()) {
      if (await save(await zip(files), packs.length > 1 ? `fixed-photos-${k + 1}.zip` : 'fixed-photos.zip')) for (const f of files) f.p.saved = true;
    }
  });
  // CRC-32 (the zip checksum), table-driven
  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  function crc32(u8) { let c = 0xffffffff; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
  /** Minimal zip writer: stored entries with UTF-8 names (flag 0x0800), a central directory and the end record. */
  async function zip(files) {
    // stored (no compression): JPEG/PNG data does not compress further
    const parts = [], central = [], enc = new TextEncoder(); let offset = 0;
    const d = new Date(), dt = ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff, dd = (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff;
    for (const f of files) {
      // each file is read once for its checksum; the zip itself refers to the Blobs, so they are never all in memory
      const name = enc.encode(f.name), crc = crc32(new Uint8Array(await f.blob.arrayBuffer())), length = f.blob.size;
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true); h.setUint16(10, dt, true); h.setUint16(12, dd, true);
      h.setUint32(14, crc, true); h.setUint32(18, length, true); h.setUint32(22, length, true); h.setUint16(26, name.length, true); h.setUint16(28, 0, true);
      parts.push(h.buffer, name, f.blob);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true); c.setUint16(12, dt, true); c.setUint16(14, dd, true);
      c.setUint32(16, crc, true); c.setUint32(20, length, true); c.setUint32(24, length, true); c.setUint16(28, name.length, true); c.setUint32(42, offset, true);
      central.push(c.buffer, name);
      offset += 30 + name.length + length;
    }
    const csize = central.reduce((a, b) => a + (b.byteLength !== undefined ? b.byteLength : b.length), 0);
    const e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, csize, true); e.setUint32(16, offset, true);
    return new Blob([...parts, ...central, e.buffer], { type: 'application/zip' });
  }

  // ---------------------------------------------------------------- the server's photo folder (optional)
  // When the page comes from the Fixer server with storage on (see server.mjs), photos can be added from its folder and
  // results saved into its "fixed" subfolder. Without it these buttons stay hidden and nothing leaves the page.
  async function api(path, init) {
    let r; try { r = await fetch(`api/${path}`, init); } catch (e) { throw new Error('The Fixer server could not be reached.'); }
    if (!r.ok) throw new Error((await r.text()).slice(0, 200) || `The server answered ${r.status}.`);
    return r;
  }
  // a photo's file; photos in the folder are fetched when their turn comes, not all at once
  const fileOf = async (s) => s.file || new File([await (await api(`photos/${encodeURIComponent(s.inFolder)}`)).blob()], s.name);
  const toFolder = async (p) => { await api(`fixed/${encodeURIComponent(fileName(p))}`, { method: 'PUT', body: p.blob }); p.saved = true; };
  if (CONFIG.storage) {
    for (const b of [el.folderAdd, el.folderSave, el.folderSaveAll]) b.hidden = false;
    document.querySelectorAll('[data-privacy]').forEach((n) => { n.textContent = 'Photos are cleaned in this browser. Only what you save to the folder is sent, and only to this server.'; });
    el.folderAdd.onclick = () => saving(el.folderAdd, async () => {
      const { photos, fixed } = await (await api('photos')).json();
      // A photo is done when the folder has its result: NAME-fixed, or NAME-1-fixed for a scan with several prints,
      // unless that number belongs to another photo (NAME-1.jpg).
      const names = new Set(photos.map((n) => baseName(n).toLowerCase())), results = fixed.map((n) => n.toLowerCase());
      const done = (n) => {
        const b = baseName(n).toLowerCase();
        return results.some((f) => { const m = f.startsWith(b) && f.slice(b.length).match(/^(-\d+)?-fixed/); return m && !(m[1] && names.has(b + m[1])); });
      };
      const open = new Set(STATE.srcs.map((s) => s.inFolder)), fresh = photos.filter((n) => !open.has(n) && !done(n));
      const old = photos.filter(done).length;
      if (fresh.length) addSources(fresh.map((n) => ({ name: n, inFolder: n })));
      toast(`${fresh.length ? `Added ${fresh.length === 1 ? 'one photo' : `${fresh.length} photos`} from the folder.` : 'No new photos in the folder.'}${old ? ` ${old} already ${old === 1 ? 'has' : 'have'} a result in "fixed".` : ''}`, 6000);
    }).finally(() => { el.folderAdd.disabled = false; });
    el.folderSave.onclick = () => { const p = cur(); if (p) saving(el.folderSave, async () => { await ensure(p); if (STATE.prints.includes(p)) { await toFolder(p); toast('Saved to the folder.'); } }); };
    el.folderSaveAll.onclick = () => saving(el.folderSaveAll, async () => {
      const text = el.folderSaveAll.textContent;
      try { const list = await prepareAll(el.folderSaveAll); for (const p of list) await toFolder(p); toast(`Saved ${list.length === 1 ? 'one photo' : `${list.length} photos`} to the folder.`); }
      finally { el.folderSaveAll.textContent = text; }
    });
  }

  // ---------------------------------------------------------------- combining shots (glare)
  // Combine shots: the ticked photos become one new photo in the queue; an engine merges them first, then cleans it
  $('#mergeBtn').onclick = () => {
    const shots = STATE.srcs.filter((s) => s.checked && combinable(s)).slice(0, 5);
    if (shots.length < 2) return;
    shots.forEach((s) => { s.checked = false; });
    addSources([{ name: `Combined from ${shots.length} shots`, shots }]);
    toast('Lining up the shots and keeping the glare-free parts of each.');
  };

  // ---------------------------------------------------------------- input: picker, drop, paste, keys
  // file picker
  $('#addBtn').onclick = () => el.file.click();
  el.file.onchange = () => { addFiles(el.file.files); el.file.value = ''; };
  // drag and drop anywhere on the page (dragDepth counts nested enter and leave events)
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) { dragDepth++; el.drop.classList.add('on'); e.preventDefault(); } });
  window.addEventListener('dragover', (e) => { if (el.drop.classList.contains('on')) e.preventDefault(); });
  window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) el.drop.classList.remove('on'); });
  window.addEventListener('drop', (e) => { e.preventDefault(); dragDepth = 0; el.drop.classList.remove('on'); if (e.dataTransfer) droppedFiles(e.dataTransfer).then(addFiles, () => toast('That folder could not be read.')); });
  /** The files of a drop; folders are opened, with everything inside them, in name order. */
  async function droppedFiles(dt) {
    const files = Array.from(dt.files), entries = Array.from(dt.items || []).map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
    if (!entries.some((e) => e.isDirectory)) return files;
    const out = [];
    const walk = async (e) => {
      if (e.name.startsWith('.')) return;                                      // .DS_Store and the like
      if (e.isFile) { out.push(await new Promise((ok, no) => e.file(ok, no))); return; }
      const reader = e.createReader(), inside = [];
      for (;;) {                                                               // a reader hands out about 100 at a time
        const some = await new Promise((ok, no) => reader.readEntries(ok, no));
        if (!some.length) break;
        inside.push(...some);
      }
      for (const x of inside.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))) await walk(x);
    };
    for (const e of entries) await walk(e);
    return out;
  }
  // paste photos from the clipboard
  window.addEventListener('paste', (e) => { const files = Array.from((e.clipboardData && e.clipboardData.files) || []); if (files.length) addFiles(files); });
  // arrow keys step through the strip
  el.strip.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const i = STATE.prints.findIndex((p) => p.id === STATE.sel), j = i + (e.key === 'ArrowRight' ? 1 : -1);
    if (STATE.prints[j]) { select(STATE.prints[j].id); const b = el.strip.querySelector('[aria-current=true]'); if (b) b.focus(); e.preventDefault(); }
  });

  // leaving the page loses results that were not saved: let the browser ask first
  window.addEventListener('beforeunload', (e) => { if (STATE.prints.some((p) => !p.saved && !srcOf(p).sample)) { e.preventDefault(); e.returnValue = ''; } });

  // ---------------------------------------------------------------- start
  // restore preferences, build the controls and start the first engine
  loadPrefs(); el.fmt.value = STATE.fmt; $('#maxSide').textContent = MAX_SIDE; buildSliders(); select(null);
  if (matchMedia('(min-width: 961px)').matches) $('#fine').open = true;   // adjustments in view on larger screens
  startEngine(0);
  // Optional host integration: inside a host page that offers a downloads service (Claude's artifact viewer does),
  // files are saved through it. In a normal browser window.claude is undefined and downloads work as usual.
  if (window.claude && typeof window.claude.use === 'function') {
    window.claude.use('downloads').then((d) => { downloads = d; }, () => { downloads = null; });
  }
  document.documentElement.dataset.started = '1';
})();
