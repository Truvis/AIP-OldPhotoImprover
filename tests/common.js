// Shared helpers for the Node test tools: load OpenCV.js and the pipeline from this repository, and read and write
// PNG files as the {data, width, height} RGBA images the pipeline takes.
'use strict';
const fs = require('fs');
const path = require('path');
const { PNG } = require('pngjs');

const ROOT = path.join(__dirname, '..');
// the same OpenCV.js file the build puts into the app
const CV_PATH = path.join(ROOT, 'node_modules', '@techstark', 'opencv-js', 'dist', 'opencv.js');
const PIPELINE_PATH = path.join(ROOT, 'src', 'pipeline.js');

/** Loads OpenCV.js and resolves with the initialised module. The build may hand over a ready module, an Emscripten
 *  thenable (whose then() is removed after use, so awaiting it cannot loop) or a module that is still starting. */
function loadCv(cvPath = CV_PATH) {
  if (!fs.existsSync(cvPath)) throw new Error(`missing ${cvPath}: run npm install first`);
  const mod = require(cvPath);
  return new Promise((resolve) => {
    if (mod && typeof mod.Mat === 'function') return resolve(mod);
    if (mod && typeof mod.then === 'function') {
      mod.then((m) => { try { delete m.then; } catch (e) { /* frozen */ } resolve(m); });
      return;
    }
    mod.onRuntimeInitialized = () => resolve(mod);
  });
}

/** OpenCV.js plus the pipeline bound to it: {cv, FP}. pipelinePath lets a test compare two pipeline versions. */
async function loadPipeline(pipelinePath = PIPELINE_PATH) {
  const cv = await loadCv();
  return { cv, FP: require(path.resolve(pipelinePath)).init(cv) };
}

/** PNG file -> RGBA image object. */
function readPNG(p) {
  const png = PNG.sync.read(fs.readFileSync(p));
  return { width: png.width, height: png.height, data: new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length) };
}

/** RGBA image object -> PNG file. */
function writePNG(p, img) {
  const png = new PNG({ width: img.width, height: img.height });
  png.data = Buffer.from(img.data.buffer, img.data.byteOffset, img.data.length);
  fs.writeFileSync(p, PNG.sync.write(png));
}

/** One-channel mask ({data, width, height}, 0..255) -> grey PNG file. */
function writeMask(p, m) {
  const rgba = new Uint8ClampedArray(m.width * m.height * 4);
  for (let i = 0; i < m.width * m.height; i++) { rgba[4 * i] = rgba[4 * i + 1] = rgba[4 * i + 2] = m.data[i]; rgba[4 * i + 3] = 255; }
  writePNG(p, { width: m.width, height: m.height, data: rgba });
}

/** Value of a --name=value command-line option, or fallback. */
function option(name, fallback = '') {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : fallback;
}

/** Command-line arguments that are not --options. */
const positional = () => process.argv.slice(2).filter((a) => !a.startsWith('--'));

module.exports = { ROOT, CV_PATH, PIPELINE_PATH, loadCv, loadPipeline, readPNG, writePNG, writeMask, option, positional };
