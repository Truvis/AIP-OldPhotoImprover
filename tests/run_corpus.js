// Runs the Fixer pipeline in Node over the synthetic test corpus and writes every result, so tests/score.py can
// compare them with the ground truth.
//
// Usage: node tests/run_corpus.js [CORPUS_DIR] [OUT_DIR] [--neutral] [--only=ID,ID] [--settings=JSON] [--dir=MORE_PNGS]
//                                 [--pipeline=path/to/pipeline.js] [--jobs=N]
//   CORPUS_DIR   default tests/corpus (made by tests/make_corpus.py)
//   OUT_DIR      default tests/out: <id>_out<k>.png per print, <id>_dust<k>.png dust masks, results.json
//   --only       run only cases whose id starts with one of these prefixes (GLM = the multi-shot glare merge)
//   --neutral    settings that match the ground truth (no toning, no border trim); npm test uses this
//   --settings   render settings as JSON, e.g. --settings={"tone":0} (applied after --neutral)
//   --dir        also run every PNG in this folder (your own test photos; their results are named USER_*)
//   --pipeline   a different pipeline.js, to compare two versions on the same corpus
//   --jobs       processes to share the cases between (default: one per core, at most 4); use 1 to compare timings
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ROOT, PIPELINE_PATH, loadPipeline, readPNG, writePNG, writeMask, option, positional } = require('./common');

const [corpusDir = path.join(ROOT, 'tests', 'corpus'), outDir = path.join(ROOT, 'tests', 'out')] = positional();
const only = option('only').split(',').filter(Boolean);
// --neutral: no toning and no border trim, because the ground truth is neutral and keeps each print's border
const settings = { ...(process.argv.includes('--neutral') ? { tone: 0, trimBorder: false } : {}), ...JSON.parse(option('settings', '{}')) };
const extraDir = option('dir');
const pipelinePath = option('pipeline', PIPELINE_PATH);

const listFile = path.join(corpusDir, 'corpus.json');
if (!fs.existsSync(listFile)) { console.error(`no ${listFile}: run tests/make_corpus.py first`); process.exit(1); }
fs.mkdirSync(outDir, { recursive: true });
const corpus = JSON.parse(fs.readFileSync(listFile, 'utf8'));
const part = option('part');            // set in the processes started by share(): the results file to write
const jobs = +option('jobs', Math.min(4, os.cpus().length));

if (jobs > 1 && !part) share(); else run();

/** Shares the cases between several processes of this script, then joins their results in corpus order. */
async function share() {
  const ids = [...corpus.map((c) => c.id), 'GLM'].filter((id) => !only.length || only.some((o) => id.startsWith(o)));
  const parts = Array.from({ length: Math.min(jobs, ids.length) }, (_, k) => ({ ids: ids.filter((id, i) => i % jobs === k), file: path.join(outDir, `results.part${k}.json`) }));
  const codes = await Promise.all(parts.map((p, k) => new Promise((resolve) => {
    const rest = process.argv.slice(2).filter((a) => !/^--(only|jobs|dir)=/.test(a) || (k === 0 && a.startsWith('--dir=')));
    spawn(process.execPath, [__filename, ...rest, `--only=${p.ids.join(',')}`, `--part=${p.file}`], { stdio: 'inherit' }).on('exit', resolve);
  })));
  if (codes.some(Boolean)) { console.error('a process failed'); process.exit(1); }
  const place = (r) => { const i = ids.indexOf(r.id); return i < 0 ? ids.length : i; };
  const all = parts.flatMap((p) => JSON.parse(fs.readFileSync(p.file, 'utf8'))).sort((a, b) => place(a) - place(b));
  fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(all, null, 1));
  parts.forEach((p) => fs.unlinkSync(p.file));
}

function run() {
  loadPipeline(pipelinePath).then(({ FP }) => {
    const results = [];

    // analyse one photo, render every region found, and record what happened
    const runOne = (id, img) => {
      const t0 = Date.now();
      const s = new FP.Session(img);
      const an = s.analyze({ mode: 'auto' });
      const outs = [];
      an.regions.forEach((r, k) => {
        const t1 = Date.now();
        const { image, info } = s.render(r, settings, true);   // debug = true also returns the dust mask
        const outName = `${id}_out${k}.png`;
        writePNG(path.join(outDir, outName), image);
        if (info.dustMask) { writeMask(path.join(outDir, `${id}_dust${k}.png`), info.dustMask); delete info.dustMask; }
        outs.push({ file: outName, quad: r.quad.map((p) => p.map((v) => +v.toFixed(2))), conf: +(r.conf || 0).toFixed(3), source: r.source, kind: r.kind, refined: r.refined, info, ms: Date.now() - t1 });
      });
      s.dispose();
      const rec = { id, scene: an.scene, notes: an.notes, border: { uniform: an.border.uniform, bright: an.border.bright, dark: an.border.dark, noise: +an.border.noise.toFixed(2) }, analyzeMs: an.ms, totalMs: Date.now() - t0, outputs: outs };
      results.push(rec);
      // one line per case: scene, regions found, and for each region its detector, confidence, steps and aspect ratio
      console.log(`${id.padEnd(34)} scene=${an.scene.padEnd(7)} regions=${an.regions.length} ${outs.map((o) => `[${o.source} c=${o.conf} ${o.info.steps.join('>')} ${o.info.aspect ? o.info.aspect.method + ':' + o.info.aspect.ratio.toFixed(3) : ''}]`).join(' ')} ${rec.totalMs}ms ${an.notes.join(' ')}`);
    };

    for (const c of corpus) {
      if (only.length && !only.some((o) => c.id.startsWith(o))) continue;
      runOne(c.id, readPNG(path.join(corpusDir, `${c.id}.png`)));
    }
    // multi-shot glare merge: the GL0* cases are shots of the same print with the glare in different places
    const gl = corpus.filter((c) => c.id.startsWith('GL0'));
    if (gl.length && (!only.length || only.includes('GLM'))) {
      const t0 = Date.now();
      const m = FP.mergeShots(gl.map((c) => readPNG(path.join(corpusDir, `${c.id}.png`))));
      writePNG(path.join(outDir, 'GLM_merged.png'), m.image);
      console.log(`merge: used=${m.used} ref=${m.ref} ${Date.now() - t0}ms`, m.notes.join(' | '));
      runOne('GLM_astro_merged', m.image);
      results[results.length - 1].merge = { used: m.used, ref: m.ref, notes: m.notes };
    }
    if (extraDir) {
      for (const f of fs.readdirSync(extraDir).filter((x) => x.toLowerCase().endsWith('.png')).sort()) runOne(`USER_${f.replace(/\.png$/i, '')}`, readPNG(path.join(extraDir, f)));
    }
    fs.writeFileSync(part || path.join(outDir, 'results.json'), JSON.stringify(results, null, 1));
    process.exit(0);
  }).catch((e) => { console.error(e); process.exit(1); });
}
