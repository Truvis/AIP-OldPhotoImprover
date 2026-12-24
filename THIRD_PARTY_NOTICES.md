# Third-party notices

The built app (`docs/index.html` and `dist/fixer.html`) contains the software and fonts below. `scripts/build.mjs` inlines them from the
npm packages pinned in `package.json` / `package-lock.json`. Their licence texts are in [`licenses/`](licenses/).

| Component | Version | Licence | Used for | Licence text |
| --- | --- | --- | --- | --- |
| [OpenCV.js](https://opencv.org/), packaged as [@techstark/opencv-js](https://github.com/TechStark/opencv-js) | 4.12.0-release.1 | Apache-2.0 | All image processing (in the engine workers) | [licenses/opencv-js-Apache-2.0.txt](licenses/opencv-js-Apache-2.0.txt) |
| [UTIF.js](https://github.com/photopea/UTIF.js) | 3.1.0 | MIT | Unpacking TIFF pictures, in a worker of their own (`src/tiff.js` reads the files) | [licenses/utif-MIT.txt](licenses/utif-MIT.txt) |
| [pako](https://github.com/nodeca/pako) (inflate build) | 1.0.11 | MIT and Zlib | Decompressing TIFF data for UTIF.js (and, at build time, compressing the engine) | [licenses/pako-MIT.txt](licenses/pako-MIT.txt), [licenses/pako-Zlib.txt](licenses/pako-Zlib.txt) |
| [Hanken Grotesk](https://github.com/marcologous/hanken-grotesk), variable, Latin subset, via [@fontsource-variable/hanken-grotesk](https://fontsource.org/fonts/hanken-grotesk) | 5.3.0 | SIL Open Font License 1.1 | Interface text | [licenses/hanken-grotesk-OFL-1.1.txt](licenses/hanken-grotesk-OFL-1.1.txt) |
| [Caveat](https://github.com/googlefonts/caveat) 500, Latin subset, via [@fontsource/caveat](https://fontsource.org/fonts/caveat) | 5.3.0 | SIL Open Font License 1.1 | Handwritten captions | [licenses/caveat-OFL-1.1.txt](licenses/caveat-OFL-1.1.txt) |

OpenCV's source tree bundles further third-party libraries under their own licences; which of them end up in a given
OpenCV.js build depends on how it was compiled. See OpenCV's
[3rdparty directory](https://github.com/opencv/opencv/tree/4.x/3rdparty) for their notices.

## Images

The sample print (`assets/demo.jpg`, embedded in the app) was generated from the scikit-image "camera" test image,
which scikit-image lists as CC0 (photo by Lav Varshney). The icons and the link-preview image were drawn for Fixer.

## Development only (not part of the built app or this repository)

- [pngjs](https://github.com/lukeapage/pngjs) (MIT), used by the Node test tools; installed by `npm install`.
- The Python packages in `tests/requirements.txt` (NumPy, OpenCV for Python, scikit-image, Pillow, Playwright), and
  Matplotlib and SciPy (installed with scikit-image) for the README figures (`scripts/make-readme-images.py`).
- The test corpus is generated locally from the scikit-image sample images by `tests/make_corpus.py` and is not
  committed.
