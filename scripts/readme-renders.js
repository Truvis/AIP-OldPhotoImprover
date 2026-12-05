#!/usr/bin/env node
// Renders the pictures behind the README figures with the real pipeline (src/pipeline.js), in Node.
//
// Usage: node scripts/readme-renders.js [WORK_DIR]          (default: tests/out/readme)
//   Run by scripts/make-readme-images.py, which first writes WORK_DIR/demo.png and WORK_DIR/halftone.png and needs
//   tests/corpus (python tests/make_corpus.py) and tests/corpus/negatives (python tests/make_negatives.py).
//
// Writes PNGs into WORK_DIR and WORK_DIR/meta.json: for every job the outlines analyze() found, the steps render()
// applied and its measurements, so the figure script can draw outlines and quote numbers without guessing.
//
// The stage strip ("how it works") renders one photo several times with the stages switched on one at a time
// through render() settings, starting from everything off. That is exact, not a mock-up: with color, fade, tone and
// every finishing strength at 0, the colour and Lab stages reduce to colour-space round trips. The last stage uses
// the default settings, and the script checks that it matches an ordinary default render pixel for pixel.
'use strict';
const fs = require('fs');
const path = require('path');
const { ROOT, loadPipeline, readPNG, writePNG, writeMask } = require('../tests/common');

const WORK = path.resolve(process.argv[2] || path.join(ROOT, 'tests', 'out', 'readme'));
const CORPUS = path.join(ROOT, 'tests', 'corpus');
const NEG = path.join(CORPUS, 'negatives');

// every stage that can be switched off through settings, switched off
const OFF = { flatten: 0, trimBorder: false, descreen: 0, glare: 0, dust: 0, scratches: 0, color: 0, fade: 0, contrast: 0, vibrance: 0, denoise: 0, sharpen: 0, brightness: 0, tone: 0 };

// default-settings samples: [name, input file, extra settings]
const SAMPLES = [
  ['demo', path.join(WORK, 'demo.png'), {}],
  ['FF01_cat_70s_fade', path.join(CORPUS, 'FF01_cat_70s_fade.png'), {}],
  ['FF09_astro_green_fade', path.join(CORPUS, 'FF09_astro_green_fade.png'), {}],
  ['FF07_camera_yellowed_dust', path.join(CORPUS, 'FF07_camera_yellowed_dust.png'), {}],
  ['FF03_coffee_dust', path.join(CORPUS, 'FF03_coffee_dust.png'), {}],
  ['PH01_cat_border_wood', path.join(CORPUS, 'PH01_cat_border_wood.png'), {}],
  ['PH02_astro_dark_steepyaw', path.join(CORPUS, 'PH02_astro_dark_steepyaw.png'), {}],
  ['PH03_coffee_cloth', path.join(CORPUS, 'PH03_coffee_cloth.png'), {}],
  ['PH04_camera_border_lighttable', path.join(CORPUS, 'PH04_camera_border_lighttable.png'), {}],
  ['PH05_rocket_steep', path.join(CORPUS, 'PH05_rocket_steep.png'), {}],
  ['PH06_astro_shadow', path.join(CORPUS, 'PH06_astro_shadow.png'), {}],
  ['PH10_coffee_12mp', path.join(CORPUS, 'PH10_coffee_12mp.png'), {}],
  ['FB01_three_prints', path.join(CORPUS, 'FB01_three_prints.png'), {}],
  ['GL01_astro_glare', path.join(CORPUS, 'GL01_astro_glare.png'), {}],
  ['halftone', path.join(WORK, 'halftone.png'), {}],
  ['NG01_cat_colourneg', path.join(NEG, 'NG01_cat_colourneg.png'), { negative: 'color' }],
  ['NG05_camera_bwneg', path.join(NEG, 'NG05_camera_bwneg.png'), { negative: 'bw' }],
];

// the measurements worth keeping from render()'s info (the rest is large or internal)
function keepInfo(info) {
  const out = { steps: info.steps, size: info.size, aspect: info.aspect };
  for (const k of ['dust', 'halftone', 'flatten', 'trim', 'negative', 'border']) if (info[k]) out[k] = info[k];
  if (info.color) out.color = { mono: info.color.mono, evidence: info.color.evidence, maps: info.color.maps, toned: info.color.toned };
  return out;
}

const round2 = (q) => q.map((p) => p.map((v) => +v.toFixed(2)));

function sameImage(a, b) {
  if (a.width !== b.width || a.height !== b.height) return { same: false, maxDiff: Infinity };
  let m = 0;
  for (let i = 0; i < a.data.length; i++) { const d = Math.abs(a.data[i] - b.data[i]); if (d > m) m = d; }
  return { same: m === 0, maxDiff: m };
}

loadPipeline().then(({ FP }) => {
  for (const f of [path.join(CORPUS, 'corpus.json'), path.join(NEG, 'negatives.json'), path.join(WORK, 'demo.png'), path.join(WORK, 'halftone.png')]) {
    if (!fs.existsSync(f)) throw new Error(`missing ${path.relative(ROOT, f)}: run python scripts/make-readme-images.py, which prepares it`);
  }
  fs.mkdirSync(WORK, { recursive: true });
  const D = FP.DEFAULTS;
  const meta = { pipeline: FP.VERSION, samples: {}, stages: null, flatten: null, glare: null };

  // ---- default-settings samples (dust masks kept for the dust figure)
  for (const [name, file, extra] of SAMPLES) {
    const s = new FP.Session(readPNG(file));
    const an = s.analyze({ mode: 'auto' });
    const regions = an.regions.map((r, k) => {
      const { image, info } = s.render(r, extra, true);
      writePNG(path.join(WORK, `${name}_out${k}.png`), image);
      if (info.dustMask) writeMask(path.join(WORK, `${name}_dust${k}.png`), info.dustMask);
      return { quad: round2(r.quad), source: r.source, kind: r.kind, imageArea: !!r.imageArea, outer: r.outer ? round2(r.outer.quad) : null, info: keepInfo(info) };
    });
    meta.samples[name] = { input: path.relative(ROOT, file), width: an.width, height: an.height, scene: an.scene, notes: an.notes, settings: extra, regions };
    s.dispose();
    console.log(`${name.padEnd(30)} ${an.scene.padEnd(7)} ${regions.map((r) => `[${r.source} ${r.info.steps.join('>')}]`).join(' ')}`);
  }

  // ---- stage strip: one phone photo, stages switched on one at a time
  {
    const name = 'PH01_cat_border_wood';
    const s = new FP.Session(readPNG(path.join(CORPUS, `${name}.png`)));
    const r = s.analyze({ mode: 'auto' }).regions[0];
    const stages = [
      ['1_rectify', {}],
      ['2_flatten', { flatten: D.flatten }],
      ['3_trim', { trimBorder: D.trimBorder }],
      ['4_clean', { descreen: D.descreen, dust: D.dust, scratches: D.scratches }],
      ['5_colour', { color: D.color, fade: D.fade }],
      ['6_finish', { contrast: D.contrast, vibrance: D.vibrance, denoise: D.denoise, sharpen: D.sharpen, tone: D.tone }],
    ];
    let st = { ...OFF };
    const out = [];
    let last = null;
    for (const [k, add] of stages) {
      st = { ...st, ...add };
      const { image, info } = s.render(r, st);
      writePNG(path.join(WORK, `stage_${k}.png`), image);
      out.push({ stage: k, steps: info.steps, size: info.size });
      last = image;
    }
    const check = sameImage(last, s.render(r, {}).image);
    if (!check.same) throw new Error(`stage strip: the last stage differs from a default render (max diff ${check.maxDiff})`);
    meta.stages = { name, quad: round2(r.quad), source: r.source, stages: out, lastEqualsDefault: true };
    console.log(`stages ${name}: ${out.map((o) => o.steps.join('>')).join(' | ')}; last stage = default render`);
    s.dispose();
  }

  // ---- lighting: the same print with only rectify, then with the lighting correction added
  {
    const name = 'PH06_astro_shadow';
    const s = new FP.Session(readPNG(path.join(CORPUS, `${name}.png`)));
    const r = s.analyze({ mode: 'auto' }).regions[0];
    const a = s.render(r, OFF), b = s.render(r, { ...OFF, flatten: D.flatten });
    writePNG(path.join(WORK, 'flatten_off.png'), a.image);
    writePNG(path.join(WORK, 'flatten_on.png'), b.image);
    meta.flatten = { name, steps: b.info.steps, stats: b.info.flatten || null };
    s.dispose();
  }

  // ---- glare: four shots combined, then cleaned like any other photo
  {
    const ids = ['GL01_astro_glare', 'GL02_astro_glare', 'GL03_astro_glare', 'GL04_astro_glare'];
    const m = FP.mergeShots(ids.map((id) => readPNG(path.join(CORPUS, `${id}.png`))));
    writePNG(path.join(WORK, 'glare_merged_raw.png'), m.image);
    const s = new FP.Session(m.image);
    const an = s.analyze({ mode: 'auto' });
    const { image, info } = s.render(an.regions[0], {});
    writePNG(path.join(WORK, 'glare_merged_out0.png'), image);
    meta.glare = { shots: ids, used: m.used, ref: m.ref, notes: m.notes, steps: info.steps };
    s.dispose();
    console.log(`glare merge: used ${m.used}, ref ${m.ref}`);
  }

  fs.writeFileSync(path.join(WORK, 'meta.json'), JSON.stringify(meta, null, 1));
  console.log(`wrote ${path.relative(ROOT, WORK)}/meta.json`);
  process.exit(0);
}).catch((e) => { console.error(e); process.exit(1); });
