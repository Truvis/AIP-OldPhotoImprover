# Fixer

Fixer cleans up photos of old prints, in the browser. Give it a phone photo or a flatbed scan of a print: it finds the
print, squares it up, crops away the background and the paper border, removes dust, scratches and newspaper dots, and
brings back faded colour and tone. Everything runs on your own device; photos are never uploaded.

![Fixer cleaning a faded print](assets/screenshot.png)

## What it does

- **Finds the print** in a phone photo (perspective, busy tables, shadows, glare) or every print on a flatbed scan,
  and straightens it to its true shape.
- **Crops to the picture**, trimming white paper borders and album pages.
- **Cleans** dust, specks and bright scratches automatically; the Spots tool removes anything else with a tap.
- **Restores colour and tone**: undoes uneven dye fading in colour prints, removes stains and yellowing from
  black-and-white prints (and can put back the print's own warm tone), and restores the range from black to
  white.
- **Evens out lighting** in phone photos and removes **newspaper halftone dots**.
- **Combines shots** of a glossy print taken at slightly different angles to remove glare.
- **Turns film negatives**, colour and black-and-white, into positives.
- Opens JPEG, PNG, WebP, GIF, AVIF and TIFF (8 and 16 bit, all common compressions), and HEIC in Safari.
- Saves JPEG or PNG, one photo at a time or all of them as a zip.

## Privacy

Fixer is one HTML file with everything inside it: the image engine (OpenCV.js, with its WebAssembly binary embedded),
the pipeline, the TIFF decoders, the fonts, the icons and the sample print. There is no CDN, no analytics and no
upload; photos stay in the page's memory. Opened from disk, the page makes no requests at all. Hosted, it asks its own
server only for the app's own files (the service worker, which stores the page, manifest and icons for offline use),
and never contacts any other host. `tests/e2e/no_network.py` checks both, including requests from the engine workers.

## Use it

- **On the web**: open the GitHub Pages site (set up below). To keep it as an app that works offline, install it:
  in Chrome or Edge use the install button in the address bar; on iPhone or iPad use Share, then Add to Home Screen.
- **As a single file**: download `docs/index.html` and open it in a current Chrome, Edge, Firefox or Safari. It works
  fully offline; installing it as an app needs the hosted version. To host it, publish the whole `docs/` folder: on
  its own, `index.html` would still ask its server for `sw.js` (offline support) and find nothing there.

## Publish it on GitHub Pages

1. Create a repository on GitHub and add the contents of this folder, including `docs/`. GitHub's web upload takes
   up to 100 files at a time and files up to 25 MiB; this folder has well under 100 files, and the largest,
   `docs/index.html`, is about 11 MiB. If your file picker hides names that start with a dot (`.gitignore`,
   `.gitattributes`, `docs/.nojekyll`), the site works without them.
   Or push it with git (the same commands in bash, zsh, fish and PowerShell):

   ```
   git init
   git add .
   git commit -m "Fixer"
   git branch -M main
   git remote add origin https://github.com/YOUR-NAME/YOUR-REPO.git
   git push -u origin main
   ```

2. In the repository, open **Settings**, then **Pages**. Under **Build and deployment**, set **Source** to
   **Deploy from a branch**, pick the **main** branch and the **/docs** folder, and save.
3. A minute or two later the site is live at `https://YOUR-NAME.github.io/YOUR-REPO/`.

Optional: for link previews with a picture (in chat apps and social sites), set `"homepage"` in `package.json` to the
site's address, run `npm run build`, and commit the updated `docs/`.

## Build from source

Needs [Node.js](https://nodejs.org/) 18 or newer. These commands are the same in bash, zsh, fish and PowerShell:

```
npm install        # the pinned dependencies: OpenCV.js, UTIF.js, pako, the two fonts, and pngjs for the tests
npm run build      # writes docs/: index.html, manifest.webmanifest, sw.js, icons and the screenshot
npm run serve      # serves docs/ at http://localhost:8080/, with install and offline support
```

`docs/` is generated: change the files in `src/` and build again.

## How the code is organised

| Path | What it is |
| --- | --- |
| `src/app.html` | Page template: markup, styles, metadata, and the placeholders the build fills in |
| `src/app.js` | The interface: adding photos, the album strip, the views, the controls, saving, the engine pool |
| `src/worker.js` | The engine worker: receives photos and settings, runs the pipeline, sends results back |
| `src/pipeline.js` | The image pipeline; runs in the worker and, for the tests, in Node |
| `src/sw.js` | The service worker, for offline use |
| `scripts/build.mjs` | The build: inlines everything into one page and writes the web-app files |
| `scripts/serve.mjs` | A small local web server for trying the built site |
| `scripts/make-icons.py`, `scripts/make-screenshot.py` | Regenerate the icons and the screenshot |
| `assets/` | The sample print, the icon source and the rendered icons ([details](assets/README.md)) |
| `docs/` | The built site that GitHub Pages publishes |
| `tests/` | Test corpus generator, Node runner, scoring and browser tests |
| `licenses/`, `THIRD_PARTY_NOTICES.md` | Third-party licences |

Every source file opens with a comment that explains its part, and each function is described where it is defined:
what it takes, what it returns, and why it works the way it does.

Photos are processed in Web Workers ("engines"), each with its own OpenCV.js instance and memory. Computers with at
least 4 cores and 8 GB of memory start a second engine when photos are waiting; phones keep one. Photos are cleaned at
up to 4096 pixels on the long side, and tried again at 2600 if an engine runs out of memory.

## How it works

`src/pipeline.js` takes each print through these stages:

1. **Find the print.** Flatbed scans are separated from their even background. In phone photos, outlines from several
   detectors (edges, brightness, a colour model of the table, GrabCut) are scored on edge support, contrast and how
   table-like the outside is, then fitted to straight edges with sub-pixel accuracy at full resolution.
2. **Rectify.** The true shape of a print seen at an angle is recovered with Zhang and He's method [1] and snapped to
   common print sizes.
3. **Crop to the picture.** White paper borders and dark album bands show up as long, straight steps in brightness and
   are cut off.
4. **Even the lighting** of phone photos with a smooth light field measured on the print's white border or on the
   table round it, filled in between the four edges with a Coons patch.
5. **Remove halftone dots.** Tiles across the picture vote on peaks in their spectra; when they agree on a screen, a
   low-pass filter just below the screen frequency removes it.
6. **Remove dust and scratches.** Differences from a small and a large median pick out specks and thin bright lines on
   smooth surroundings, which are filled by Telea inpainting [2].
7. **Restore colour and tone.** Black-and-white prints are recognised by a tint that follows the tone. Faded colour is
   corrected dye by dye in density space, as far as the shadows show uneven fading (after Gschwind and Frey [3]), with
   end points taken from percentiles in the manner of Simplest Color Balance [4].
8. **Finish** in Lab colour: noise reduction, local contrast (CLAHE), vibrance for washed-out colour, sharpening and
   toning.

Combining shots aligns them with ORB features and RANSAC homographies and, at every pixel, keeps mostly the darkest of
the aligned shots, because glare only adds light; Google's PhotoScan works on the same idea [5].

1. Z. Zhang and L.-W. He, "Whiteboard scanning and image enhancement", *Digital Signal Processing* 17(2), 414–432,
   2007. https://doi.org/10.1016/j.dsp.2006.05.006
2. A. Telea, "An image inpainting technique based on the fast marching method", *Journal of Graphics Tools* 9(1),
   23–34, 2004. https://doi.org/10.1080/10867651.2004.10487596
3. R. Gschwind and F. Frey, "Electronic imaging, a tool for the reconstruction of faded color photographs",
   *Journal of Imaging Science and Technology* 38(6), 520–525, 1994.
4. N. Limare, J.-L. Lisani, J.-M. Morel, A. B. Petro and C. Sbert, "Simplest Color Balance", *Image Processing On
   Line* 1, 297–315, 2011. https://doi.org/10.5201/ipol.2011.llmps-scb
5. C. Liu, M. Rubinstein, M. Krainin and B. Freeman, "PhotoScan: Taking glare-free pictures of pictures", Google
   Research blog, 2017. https://research.google/blog/photoscan-taking-glare-free-pictures-of-pictures/

## Tests

The tests use synthetic photos with known right answers, made from public-domain sample images, so no personal photos
are needed. They need Python 3.10 or newer as well as Node.

Set up a Python environment once:

macOS (zsh or bash):

```
python3 -m venv .venv
source .venv/bin/activate
pip install -r tests/requirements.txt
python -m playwright install chromium
```

Linux (bash): the same as macOS.

Linux (fish):

```
python3 -m venv .venv
source .venv/bin/activate.fish
pip install -r tests/requirements.txt
python -m playwright install chromium
```

Windows (PowerShell 7):

```
py -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r tests/requirements.txt
python -m playwright install chromium
```

Then, with the environment active (these commands are the same in every shell):

```
python tests/make_corpus.py        # the synthetic photos and their ground truth, in tests/corpus/
npm test                           # runs the pipeline over them in Node; results in tests/out/
python tests/score.py              # compares the results with the ground truth
```

`npm test` uses neutral settings (no toning, no border crop) because the ground truth is neutral and keeps each
print's border. For this version the score is: mean colour difference (CIEDE2000) of the faded and damaged cases
10.32 before and 5.15 after; 4.84 on the cases that must stay as they are; 2 of 31 checks fail: two clean prints,
PH09 and FB02 #2, end slightly further from the truth than they started (1.3 to 2.0, and 0.6 to 1.3).

Browser tests drive the app in Chromium (set `CHROME` to use an installed Chrome instead):

```
npm run build:debug                # the app with test hooks, in build/
python tests/make_negatives.py     # film negatives, in tests/corpus/negatives/
python tests/make_edge_files.py    # TIFF variants and broken files, in tests/corpus/edge/
python tests/e2e/batch.py          # a mixed batch, odd files and Download all
python tests/e2e/controls.py       # crop, tone, brightness, a hand-set crop and Download
python tests/e2e/spots.py          # the Spots tool and Undo
python tests/e2e/negative.py       # film negatives
python tests/e2e/engines.py        # one engine against two: identical results
npm run build
python tests/e2e/webapp.py         # the built site: installable, works offline, clean from disk
python tests/e2e/no_network.py     # the page never contacts another server, from disk or hosted
```

More tools: `tests/profile.js` (time per stage), `tests/mem_probe.js` (memory per photo size),
`npm run check:opencv` (checks OpenCV.js has everything the pipeline uses), `tests/contact.py` and `tests/pairs.py`
(contact sheets).

To move to another OpenCV.js version, change it in `package.json`, run `npm install` and `npm run check:opencv`, then
the tests.

## Licence

This repository has no licence file yet. Without one, default copyright applies and nobody else has permission to
reuse the code; add a `LICENSE` (MIT and Apache-2.0 are common choices) if you want to allow that. The third-party
software and fonts inside the app keep their own licences; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
