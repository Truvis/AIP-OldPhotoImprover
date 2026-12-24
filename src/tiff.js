/* Fixer TIFF worker: turns one TIFF file into pixels. app.js starts it for a file and stops it afterwards, so a damaged
 * or hostile file can neither freeze the page nor outlive its time limit. It runs after pako (inflate) and UTIF.js.
 *
 * UTIF.js decompresses the pixels, but its file parser follows page links in circles and believes any size it reads, so
 * a 4 KB file can hang it. This file therefore reads the page directory itself: every offset is checked against the file,
 * only the tags needed for the picture are read, and a page UTIF.js cannot draw correctly is refused, not shown wrong.
 *
 * Message in: {buffer, maxSide}. Message out: {width, height, buffer (RGBA), orientation}, or {error}. Texts are for the
 * user. In Node (tests) the same function is exported as decodeTiff. */
(function (root) {
  'use strict';
  const node = typeof module === 'object' && module.exports;
  const UTIF = node ? require('utif') : root.UTIF, pako = node ? require('pako') : root.pako;

  const BAD = 'This TIFF file could not be read. Save it as JPEG or PNG and try again.';
  const OTHER = 'This kind of TIFF cannot be opened here. Save it as JPEG or PNG, or as an ordinary RGB or grey TIFF, and try again.';
  const LARGE = 'This picture is too large to open here. Save a smaller copy and try again.';
  // most pixels in a page, and most bytes for its unpacked data and RGBA copy together
  const MAX_PIXELS = 3e8, MAX_BYTES = 1.6e9, MAX_PAGES = 200;
  // the tags UTIF.js uses to draw a page, plus 274 (orientation) and 338 (what an extra channel means)
  const TAGS = new Set([256, 257, 258, 259, 262, 266, 273, 274, 277, 278, 279, 284, 317, 320, 322, 323, 324, 325, 338, 347, 513, 514, 515, 519, 530]);
  const SIZE = { 1: 1, 3: 2, 4: 4, 7: 1 };       // bytes per value of the types these tags use: byte, short, long, raw

  /** The pages of a TIFF as UTIF.js wants them: [{t256: [width], t257: [height], ...}]. Throws when it is not a TIFF. */
  function readPages(buffer) {
    const v = new DataView(buffer), le = v.getUint16(0) === 0x4949, u16 = (o) => v.getUint16(o, le), u32 = (o) => v.getUint32(o, le);
    const pages = [], seen = new Set();
    for (let at = u32(4); at && !seen.has(at) && seen.size < MAX_PAGES;) {
      seen.add(at);
      const page = {}, n = u16(at);
      for (let e = at + 2; e < at + 2 + 12 * n; e += 12) {
        const tag = u16(e), type = u16(e + 2), count = u32(e + 4), size = SIZE[type] * count, from = size <= 4 ? e + 8 : u32(e + 8);
        if (!TAGS.has(tag) || !SIZE[type] || !count || from + size > buffer.byteLength) continue;
        page[`t${tag}`] = SIZE[type] === 1 ? new Uint8Array(buffer, from, count) : Array.from({ length: count }, (_, k) => (type === 3 ? u16(from + 2 * k) : u32(from + 4 * k)));
      }
      pages.push(page);
      try { at = u32(at + 2 + 12 * n); } catch (e) { at = 0; }       // a file cut off after its last page
    }
    return pages;
  }

  /** Throws unless UTIF.js can draw this page correctly within the limits. fileSize is in bytes. */
  function check(p, fileSize) {
    const w = p.t256[0], h = p.t257[0], bits = p.t258 ? p.t258[0] : 1, samples = p.t277 ? p.t277[0] : (p.t258 || [1]).length;
    const kind = p.t262 ? p.t262[0] : 2, packing = p.t259 ? p.t259[0] : 1, jpeg = packing === 6 || packing === 7;
    if (!w || !h) throw new Error(BAD);
    const tiled = p.t322 && p.t323, tw = tiled ? p.t322[0] : 1, th = tiled ? p.t323[0] : 1, tiles = tiled ? Math.ceil(w / tw) * Math.ceil(h / th) : 0;
    if (w * h > MAX_PIXELS || w * h * (4 + bits * samples / 8) > MAX_BYTES || tw * th > MAX_PIXELS || tiles > 1e6) throw new Error(LARGE);
    // a file far too small for the picture it claims: plain data may be cut off, but not by nine tenths, and no packing used
    // in TIFFs shrinks a picture 4000 times
    if (w * h * bits * samples / 8 > fileSize * (packing === 1 ? 10 : 4000)) throw new Error(BAD);
    const draws = { 0: [1, 4, 8], 1: [1, 2, 8, 16], 2: [8, 16], 3: [8], 5: [8], 6: jpeg ? [8] : [] }[kind] || [];
    const channels = { 0: [1], 1: [1], 2: [3, 4], 3: [1], 5: [4, 5], 6: [3] }[kind] || [];
    if (!draws.includes(bits) || !channels.includes(samples) || (p.t284 && p.t284[0] === 2 && samples > 1)) throw new Error(OTHER);
    if (![1, 3, 4, 5, 6, 7, 8, 32773].includes(packing)) throw new Error(OTHER);
    if (kind === 3 && (!p.t320 || p.t320.length < 768)) throw new Error(BAD);
    const parts = p.t273 || p.t324, sizes = p.t279 || p.t325;
    if (!parts || (packing !== 1 && !sizes) || (tiled && parts.length < tiles) || (sizes && sizes.length < parts.length)) throw new Error(BAD);
    // no piece of the picture reaches past the end of the file (UTIF.js would read on for billions of steps)
    if (sizes) for (let k = 0; k < parts.length; k++) sizes[k] = Math.max(0, Math.min(sizes[k], fileSize - parts[k]));
  }

  /** LZW as TIFF uses it (codes of 9 to 12 bits, highest bit first, widened one code early), from data[at] up to end into
   *  out[to]. UTIF.js's own version reads on for ever when the end mark is missing; this one stops at the end of the data,
   *  at the end of the picture, or at a code that cannot be right. */
  function unpackLZW(data, at, end, out, to) {
    const before = new Uint16Array(4096), last = new Uint8Array(4096), length = new Uint16Array(4096);   // the strings, each as another plus one byte
    for (let i = 0; i < 256; i++) { last[i] = i; length[i] = 1; }
    let bits = 0, held = 0, width = 9, next = 258, old = -1, first = 0;
    while (to < out.length) {
      while (held < width) { if (at >= end) return; bits = ((bits << 8) | data[at++]) & 0xffffff; held += 8; }
      held -= width;
      const code = (bits >>> held) & ((1 << width) - 1);
      if (code === 257) return;
      if (code === 256) { width = 9; next = 258; old = -1; continue; }
      if (code > next || (old < 0 && code > 255)) return;
      // a code not in the table yet stands for the previous string plus that string's own first byte
      const fresh = code === next, from = fresh ? old : code, n = length[from] + (fresh ? 1 : 0);
      let p = to + n - 1; if (fresh) out[p--] = first;
      let c = from; while (length[c] > 1) { out[p--] = last[c]; c = before[c]; }
      out[p] = first = last[c]; to += n;
      if (old >= 0 && next < 4096) { before[next] = old; last[next] = first; length[next] = length[old] + 1; next++; if (next + 1 === 1 << width && width < 12) width++; }
      old = code;
    }
  }

  /** Inflate that stops as soon as the result passes limit bytes; UTIF.js calls it as pako.inflate. */
  function limitedInflate(limit) {
    return (data) => {
      const z = new pako.Inflate(), out = []; let size = 0;
      z.onData = (chunk) => { size += chunk.length; if (size > limit) throw new Error(LARGE); out.push(chunk); };
      z.push(data, true);
      if (z.err) throw new Error(BAD);
      const all = new Uint8Array(size); let at = 0; for (const c of out) { all.set(c, at); at += c.length; }
      return all;
    };
  }

  // Area-average downscale of an RGBA buffer.
  function boxResize(src, W, H, w, h) {
    const out = new Uint8ClampedArray(w * h * 4), acc = new Float32Array(w * 4), fx = W / w, fy = H / h;
    const xs0 = new Int32Array(w), xs1 = new Int32Array(w), wl = new Float32Array(w), wr = new Float32Array(w);
    for (let x = 0; x < w; x++) {
      const a = x * fx, b = a + fx; xs0[x] = Math.floor(a); xs1[x] = Math.min(W - 1, Math.ceil(b) - 1);
      wl[x] = xs0[x] === xs1[x] ? b - a : xs0[x] + 1 - a; wr[x] = b - xs1[x];
    }
    for (let y = 0; y < h; y++) {
      const a = y * fy, b = a + fy, y0 = Math.floor(a), y1 = Math.min(H - 1, Math.ceil(b) - 1);
      acc.fill(0); let ws = 0;
      for (let sy = y0; sy <= y1; sy++) {
        const wy = y0 === y1 ? b - a : sy === y0 ? y0 + 1 - a : sy === y1 ? b - y1 : 1, base = sy * W * 4;
        for (let x = 0; x < w; x++) {
          let r = 0, g = 0, bl = 0, al = 0, wsum = 0;
          for (let sx = xs0[x]; sx <= xs1[x]; sx++) {
            const wx = sx === xs0[x] ? wl[x] : sx === xs1[x] ? wr[x] : 1, i = base + sx * 4;
            r += src[i] * wx; g += src[i + 1] * wx; bl += src[i + 2] * wx; al += src[i + 3] * wx; wsum += wx;
          }
          const j = x * 4, k = wy / wsum; acc[j] += r * k; acc[j + 1] += g * k; acc[j + 2] += bl * k; acc[j + 3] += al * k;
        }
        ws += wy;
      }
      const o = y * w * 4; for (let j = 0; j < w * 4; j++) out[o + j] = acc[j] / ws;
    }
    return out;
  }

  /** Decodes the largest page of a TIFF, at most maxSide on the long side (the same limit as fitScale in app.js). */
  function decodeTiff(buffer, maxSide) {
    let pages; try { pages = readPages(buffer); } catch (e) { throw new Error(BAD); }
    pages = pages.filter((p) => p.t256 && p.t257 && !(p.t262 && p.t262[0] > 32000));        // no raw sensor pages
    if (!pages.length) throw new Error(BAD);
    const page = pages.reduce((a, b) => (b.t256[0] * b.t257[0] > a.t256[0] * a.t257[0] ? b : a));
    if (page.t259 && page.t259[0] === 32946) page.t259 = [8];                              // an older number for deflate
    check(page, buffer.byteLength);
    const w0 = page.t256[0], h0 = page.t257[0], inflate = pako.inflate, parts = page.t273 || page.t324, sizes = page.t279 || page.t325;
    UTIF.decode._decodeLZW = (data, off, out, to) => unpackLZW(data, off, off + sizes[parts.indexOf(off)], out, to);
    let px;
    try {
      pako.inflate = limitedInflate(Math.ceil(w0 * (page.t258 || [1]).length * 32 / 8 + 64) * h0 + 1e6);
      UTIF.decodeImage(buffer, page, [page]); px = UTIF.toRGBA8(page);
    } catch (e) { throw new Error([LARGE, OTHER].includes(e && e.message) ? e.message : BAD); } finally { pako.inflate = inflate; page.data = null; }
    if (page.width !== w0 || page.height !== h0 || px.length !== w0 * h0 * 4) throw new Error(BAD);
    // a fourth channel is transparency only when the file says so; scanners also store infrared there
    if (!(page.t338 && page.t338[0])) for (let i = 3; i < px.length; i += 4) px[i] = 255;
    const s = Math.min(1, maxSide / Math.max(w0, h0), Math.sqrt(0.75 * maxSide * maxSide / (w0 * h0)));
    const width = Math.max(1, Math.round(w0 * s)), height = Math.max(1, Math.round(h0 * s));
    if (s < 1) px = boxResize(px, w0, h0, width, height);
    for (let i = 0; i < px.length; i += 4) {                                               // transparent areas on white
      const a = px[i + 3]; if (a === 255) continue;
      for (let c = 0; c < 3; c++) px[i + c] = Math.round((px[i + c] * a + 255 * (255 - a)) / 255);
      px[i + 3] = 255;
    }
    return { width, height, buffer: px.buffer, orientation: page.t274 ? page.t274[0] : 1 };
  }

  if (node) module.exports = { decodeTiff };
  else root.onmessage = (e) => {
    try { const r = decodeTiff(e.data.buffer, e.data.maxSide); root.postMessage(r, [r.buffer]); } catch (err) { root.postMessage({ error: String(err && err.message || BAD) }); }
  };
})(typeof self !== 'undefined' ? self : this);
