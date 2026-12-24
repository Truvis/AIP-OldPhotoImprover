// Tests for src/tiff.js, the TIFF decoder that faces files from strangers. Run with: node --test tests/tiff.test.js
//
//  - ordinary TIFFs of every supported kind come out right, whatever their byte order and packing
//  - kinds it cannot draw are refused with a reason, never shown wrong
//  - files made to hang it or fill the memory are refused at once
//  - thousands of randomly damaged TIFFs either open or are refused, each within a time limit; with the small LZW, fax
//    and JPEG samples of tests/make_edge_files.py when they are there (FUZZ=20000 for a long run)
// The fuzz runs in a worker thread (this file again), so that a hang is caught instead of hanging the test.
'use strict';
const assert = require('node:assert');
const { isMainThread, parentPort, Worker, workerData } = require('node:worker_threads');
const zlib = require('node:zlib');
const { decodeTiff } = require('../src/tiff');

/** A TIFF file. tags: {number: [type, values]} (type 1 byte, 3 short, 4 long); strips: the packed picture data. */
function tiff(tags, strips, { le = true, next = 0, raw = [] } = {}) {
  const size = { 1: 1, 3: 2, 4: 4 }, list = { ...tags, 273: [4, strips.map(() => 0)], 279: [4, strips.map((s) => s.length)] };
  const ids = [...new Set([...Object.keys(list).map(Number)])].sort((a, b) => a - b), n = ids.length + raw.length;
  let end = 8 + 2 + 12 * n + 4; const extra = {};
  for (const id of ids) { const b = list[id][1].length * size[list[id][0]]; if (b > 4) { extra[id] = end; end += b + (b & 1); } }
  list[273][1] = strips.map((s) => { const at = end; end += s.length; return at; });
  const f = Buffer.alloc(end), w16 = (v, o) => (le ? f.writeUInt16LE(v, o) : f.writeUInt16BE(v, o)), w32 = (v, o) => (le ? f.writeUInt32LE(v, o) : f.writeUInt32BE(v, o));
  f.write(le ? 'II' : 'MM', 0); w16(42, 2); w32(8, 4); w16(n, 8);
  let e = 10;
  for (const id of ids) {
    const [type, v] = list[id]; w16(id, e); w16(type, e + 2); w32(v.length, e + 4); if (extra[id]) w32(extra[id], e + 8);
    v.forEach((x, k) => { const o = (extra[id] || e + 8) + k * size[type]; if (type === 1) f[o] = x; else if (type === 3) w16(x, o); else w32(x, o); });
    e += 12;
  }
  for (const [id, type, count, value] of raw) { w16(id, e); w16(type, e + 2); w32(count, e + 4); w32(value, e + 8); e += 12; }
  w32(next, e);
  strips.forEach((s, k) => s.copy(f, list[273][1][k]));
  return f;
}
const buffer = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
const open = (f, max = 4096) => decodeTiff(buffer(f), max);
const W = 40, H = 30, LARGE = /too large/, OTHER = /kind of TIFF/, BAD = /could not be read/;
const base = (bits, samples, kind, packing = 1) => ({ 256: [4, [W]], 257: [4, [H]], 258: [3, Array(samples).fill(bits)], 259: [3, [packing]], 262: [3, [kind]], 277: [3, [samples]], 278: [4, [H]] });
// a picture with a different value everywhere: red along x, green along y
const rgb = Buffer.from(Array.from({ length: W * H }, (_, i) => [(i % W) * 6, Math.floor(i / W) * 8, 90]).flat());
const packbits = (d) => Buffer.concat(Array.from({ length: Math.ceil(d.length / 100) }, (_, k) => { const c = d.subarray(100 * k, 100 * k + 100); return Buffer.concat([Buffer.from([c.length - 1]), c]); }));
const wide = (d, le) => { const o = Buffer.alloc(2 * d.length); d.forEach((v, i) => (le ? o.writeUInt16LE(v * 257, 2 * i) : o.writeUInt16BE(v * 257, 2 * i))); return o; };

if (!isMainThread) {
  // the fuzz: damage good files at random; report each case before it starts, so the parent can name one that hangs
  const good = [tiff(base(8, 3, 2), [rgb]), tiff(base(8, 3, 2, 8), [zlib.deflateSync(rgb)]), tiff(base(8, 3, 2, 32773), [packbits(rgb)]), tiff(base(16, 3, 2), [wide(rgb, false)], { le: false }),
    ...workerData.files.map((f) => Buffer.from(f))];
  let seed = workerData.seed; const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const odd = [0, 1, 2, 7, 8, 255, 256, 65535, 65536, 0x7fffffff, 0xffffffff], count = { opened: 0, refused: 0 };
  const packings = [1, 2, 3, 4, 5, 6, 7, 8, 32773, 32809, 32767, 34713, 32946];
  for (let i = 0; i < workerData.count; i++) {
    parentPort.postMessage({ start: i });
    const f = Buffer.from(good[rnd(good.length)]), le = f[0] === 0x49, at = le ? f.readUInt32LE(4) : f.readUInt32BE(4), n = le ? f.readUInt16LE(at) : f.readUInt16BE(at);
    for (let k = 0; k <= rnd(4); k++) {
      const entry = at + 2 + 12 * rnd(n), v = odd[rnd(odd.length)];
      const put = (o, x, two) => { if (o + 4 <= f.length) { if (two) { if (le) f.writeUInt16LE(x & 65535, o); else f.writeUInt16BE(x & 65535, o); } else if (le) f.writeUInt32LE(x, o); else f.writeUInt32BE(x, o); } };
      [() => { f[rnd(f.length)] = rnd(256); }, () => put(entry + 8, v), () => put(entry + 4, v), () => put(entry + 2, rnd(14), true), () => put(entry, 256 + rnd(90), true), () => put(at + 2 + 12 * n, rnd(f.length)),
        () => put(entry + 8, packings[rnd(packings.length)], true), () => put(entry + 8, rnd(f.length))][rnd(8)]();
    }
    const cut = rnd(5) ? f : f.subarray(0, 8 + rnd(f.length - 8)), t = Date.now();
    try { const r = open(cut, 600); if (r.buffer.byteLength !== r.width * r.height * 4) throw new Error('wrong size'); count.opened++; } catch (e) {
      if (!LARGE.test(e.message) && !OTHER.test(e.message) && !BAD.test(e.message)) throw new Error(`case ${i}: ${e.message}`);
      count.refused++;
    }
    if (Date.now() - t > 5000) throw new Error(`case ${i} took ${Date.now() - t} ms`);
  }
  parentPort.postMessage({ count });
} else {
  const { test } = require('node:test');
  const fs = require('node:fs'), path = require('node:path');
  const pixel = (r, x, y) => [...new Uint8Array(r.buffer, 4 * (y * r.width + x), 4)];

  test('ordinary TIFFs come out right', () => {
    const cases = {
      plain: tiff(base(8, 3, 2), [rgb]), 'big-endian': tiff(base(8, 3, 2), [rgb], { le: false }), deflate: tiff(base(8, 3, 2, 8), [zlib.deflateSync(rgb)]),
      'old deflate number': tiff(base(8, 3, 2, 32946), [zlib.deflateSync(rgb)]), packbits: tiff(base(8, 3, 2, 32773), [packbits(rgb)]),
      '16 bit': tiff(base(16, 3, 2), [wide(rgb, true)]), '16 bit big-endian': tiff(base(16, 3, 2), [wide(rgb, false)], { le: false }),
      'two strips': tiff({ ...base(8, 3, 2), 278: [4, [15]] }, [rgb.subarray(0, 15 * W * 3), rgb.subarray(15 * W * 3)]),
      'tags in any order, with strangers among them': tiff(base(8, 3, 2), [rgb], { raw: [[34665, 4, 1, 8], [330, 4, 1, 8], [37500, 7, 90000, 8], [700, 1, 0xffffffff, 8]] }),
    };
    for (const [name, f] of Object.entries(cases)) {
      const r = open(f);
      assert.deepStrictEqual([r.width, r.height, ...pixel(r, 25, 10)], [W, H, 150, 80, 90, 255], name);
    }
    const grey = open(tiff(base(8, 1, 0), [Buffer.alloc(W * H, 55)]));
    assert.deepStrictEqual(pixel(grey, 3, 3), [200, 200, 200, 255], 'white-is-zero grey');
    assert.strictEqual(open(tiff({ ...base(8, 3, 2), 274: [3, [6]] }, [rgb])).orientation, 6);
    const small = open(tiff(base(8, 3, 2), [rgb]), 20); assert.deepStrictEqual([small.width, small.height], [20, 15]);
  });

  test('LZW', () => {
    // codes of 9 bits only, with the table cleared before it grows: plain bytes, so the picture is known
    const codes = [], bits = []; rgb.forEach((b, i) => { if (i % 200 === 0) codes.push(256); codes.push(b); }); codes.push(257);
    for (const c of codes) for (let k = 8; k >= 0; k--) bits.push((c >> k) & 1);
    const packed = Buffer.from(Array.from({ length: Math.ceil(bits.length / 8) }, (_, i) => bits.slice(8 * i, 8 * i + 8).reduce((a, b, k) => a | (b << (7 - k)), 0)));
    assert.deepStrictEqual(pixel(open(tiff(base(8, 3, 2, 5), [packed])), 25, 10), [150, 80, 90, 255]);
    assert.strictEqual(open(tiff(base(8, 3, 2, 5), [packed.subarray(0, 900)])).width, W, 'cut off, with no end mark');
    // a real one, with codes of every width, against the same picture unpacked
    const at = path.join(__dirname, 'corpus', 'edge', 'fuzz'), file = (n) => new Uint8Array(open(fs.readFileSync(path.join(at, n))).buffer);
    if (fs.existsSync(path.join(at, 'plain.tif'))) assert.deepStrictEqual(file('lzw.tif'), file('plain.tif'));
  });

  test('a fourth channel is transparency only when the file says so', () => {
    const four = Buffer.from(Array.from({ length: W * H }, () => [100, 50, 20, 0]).flat());
    assert.deepStrictEqual(pixel(open(tiff(base(8, 4, 2), [four])), 5, 5), [100, 50, 20, 255], 'infrared from a scanner');
    assert.deepStrictEqual(pixel(open(tiff({ ...base(8, 4, 2), 338: [3, [2]] }, [four])), 5, 5), [255, 255, 255, 255], 'transparent becomes white');
  });

  test('kinds it cannot draw are refused, not shown wrong', () => {
    const kinds = { planar: { ...base(8, 3, 2), 284: [3, [2]] }, '32 bit': base(32, 3, 2), 'grey with alpha': base(8, 2, 1), '16-bit white-is-zero': base(16, 1, 0), 'Lab colour': base(8, 3, 8), JPEG2000: base(8, 3, 2, 34712), zstd: base(8, 3, 2, 50000) };
    for (const [name, tags] of Object.entries(kinds)) assert.throws(() => open(tiff(tags, [Buffer.alloc(W * H * 12)])), OTHER, name);
    for (const f of [Buffer.from('II*\0'), Buffer.from('II*\0\0\0\0\0'), Buffer.from('II*\0\xff\xff\xff\xff', 'latin1'), tiff({ 256: [4, [W]] }, [rgb])]) assert.throws(() => open(f), BAD);
  });

  test('files made to hang it or fill the memory', () => {
    const t = Date.now(), bomb = zlib.deflateSync(Buffer.alloc(2 ** 28));
    assert.strictEqual(open(tiff(base(8, 3, 2), [rgb], { next: 8 })).width, W, 'a page that follows itself');
    assert.strictEqual(open(tiff(base(8, 3, 2), [rgb], { raw: [[320, 4, 0xfffffff0, 8]] })).width, W, 'a tag with four billion values');
    assert.throws(() => open(tiff({ ...base(8, 3, 2), 256: [4, [60000]], 257: [4, [60000]] }, [rgb])), LARGE);
    assert.throws(() => open(tiff({ ...base(8, 3, 2), 256: [4, [0xffffffff]], 257: [4, [0xffffffff]] }, [rgb])), LARGE);
    assert.throws(() => open(tiff({ ...base(8, 3, 2), 256: [4, [9000]], 257: [4, [9000]], 322: [3, [1]], 323: [3, [1]] }, [rgb])), LARGE, 'eighty million tiles');
    assert.throws(() => open(tiff({ ...base(8, 3, 2), 257: [4, [4000000]] }, [rgb])), BAD, '160 megapixels in 4 KB');
    assert.throws(() => open(tiff(base(8, 3, 2, 8), [bomb])), LARGE, `${bomb.length} bytes that unpack to 256 MB`);
    assert.ok(Date.now() - t < 3000, `${Date.now() - t} ms`);
  });

  test('randomly damaged TIFFs open or are refused, in time', { timeout: 120000 }, async () => {
    const dir = path.join(__dirname, 'corpus', 'edge', 'fuzz'), files = fs.existsSync(dir) ? fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f))) : [];
    const run = (seed) => new Promise((resolve, reject) => {
      const w = new Worker(__filename, { workerData: { seed, count: +process.env.FUZZ || 500, files }, resourceLimits: { maxOldGenerationSizeMb: 1024 } });
      let at = -1, timer; const alarm = () => { clearTimeout(timer); timer = setTimeout(() => { w.terminate(); reject(new Error(`seed ${seed}, case ${at} hangs`)); }, 20000); };
      w.on('message', (m) => { if (m.count) { clearTimeout(timer); resolve(m.count); } else { at = m.start; alarm(); } }).on('error', (e) => { clearTimeout(timer); reject(new Error(`seed ${seed}: ${e.message}`)); });
    });
    const all = await Promise.all([1, 2, 3, 4].map(run));
    for (const c of all) assert.ok(c.opened > 20 && c.refused > 20, JSON.stringify(all));
  });
}
