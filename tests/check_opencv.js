// Checks that the installed OpenCV.js build has every function and constant the pipeline uses. Run it after
// changing the OpenCV.js version in package.json: a missing name would otherwise only show up as an error on
// whichever photo first reaches that code.
//
// Usage: node tests/check_opencv.js     (or: npm run check:opencv)
// The list is read from src/pipeline.js itself (every "cv.<name>"), so it never goes stale.
'use strict';
const fs = require('fs');
const { CV_PATH, PIPELINE_PATH, loadCv } = require('./common');

const src = fs.readFileSync(PIPELINE_PATH, 'utf8');
const names = [...new Set([...src.matchAll(/\bcv\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]))].sort();
const t0 = Date.now();

loadCv().then((cv) => {
  const missing = names.filter((n) => cv[n] === undefined);
  const info = cv.getBuildInformation ? cv.getBuildInformation() : '';
  console.log(JSON.stringify({
    opencvJs: CV_PATH,
    version: (info.match(/General configuration for OpenCV ([^\s=]+)/) || [])[1] || 'unknown',
    loadMs: Date.now() - t0,
    namesUsedByPipeline: names.length,
    missing,
  }, null, 1));
  const mods = info.match(/To be built:\s*([^\n]+)/);
  if (mods) console.log('modules:', mods[1].trim());
  process.exit(missing.length ? 1 : 0);
}).catch((e) => { console.error(e); process.exit(1); });
