# Fixer: old photo improver

*This project is dedicated to Grandpa Raymond Valentine.*

Fixer cleans up photos of old prints, in the browser. Give it a phone photo or a flatbed scan of a print: it finds the
print, squares it up, crops away the background and the paper border, removes dust, scratches and newspaper dots, and
brings back faded colour and tone. Everything runs on your own device; photos are never uploaded. It comes as a
[web page](https://tools.truv.is/fixer/), a [single HTML file](#as-a-single-html-file) and a
[Docker container](#with-docker) that can work from a folder of scans.

**Try it: [tools.truv.is/fixer](https://tools.truv.is/fixer/)**

![A phone photo of a yellowed, dusty print on a dark album page, and the same print after Fixer](assets/readme/hero-before-after.jpg)

**Contents:** [What it does](#what-it-does) · [Use it](#use-it) · [The app](#the-app) · [How it works](#how-it-works) ·
[Why each step works](#why-each-step-works) · [Samples](#samples) · [How well it works](#how-well-it-works) ·
[Limits](#limits) · [Browsers](#browsers) · [Speed and memory](#speed-and-memory) · [Privacy](#privacy) ·
[Security](#security) · [Build from source](#build-from-source) · [Tests](#tests) ·
[Where the pictures come from](#where-the-pictures-come-from) · [Licence](#licence)

Every picture in this README was made by running the app's own pipeline on synthetic test photos built from
public-domain images. Nothing is retouched; the figures only crop, scale, label and draw the outlines the pipeline
found. [Where the pictures come from](#where-the-pictures-come-from) explains how to make them again.

## What it does

- **Finds the print** in a phone photo (perspective, busy tables, shadows, glare) or every print on a flatbed scan,
  and straightens it to its true shape.
- **Crops to the picture**, trimming white paper borders and album pages.
- **Cleans** dust, specks and bright scratches automatically; the Spots tool removes anything else with a tap.
- **Restores colour and tone**: undoes uneven dye fading in colour prints, removes stains and yellowing from
  black-and-white prints (and can put back the print's own warm tone), and restores the range from black to white.
- **Evens out lighting** in phone photos and removes **newspaper halftone dots**.
- **Combines shots** of a glossy print taken at slightly different angles to remove glare.
- **Turns film negatives**, colour and black-and-white, into positives.
- Opens JPEG, PNG, WebP, GIF, AVIF and TIFF (8 and 16 bit, all common compressions), and HEIC in Safari 17 or newer.
- **Turns** sideways pictures upright with the Rotate button.
- Takes single photos, whole folders dropped on the page, or a folder on your server; saves JPEG or PNG, one at a time,
  all as a zip, or back into that folder.

## Use it

- **On the web**: open the demo at [https://tools.truv.is/fixer/](https://tools.truv.is/fixer/). To keep it as an
  app that works offline, install it: in Chrome or Edge use the install button in the address bar; on iPhone or iPad
  use Share, then Add to Home Screen.
- **On your own computer or network**: as [one HTML file](#as-a-single-html-file), [with Docker](#with-docker), or on
  [any web host](#on-a-web-host).

### As a single HTML file

`npm install` and `npm run build` write `dist/fixer.html`: the whole app in one 5 MB file. Open it in a current Chrome,
Edge, Firefox or Safari; it needs no server and no internet. To change its [options](#options), edit the
`<script type="application/json" id="config">` line near its end, or `fixer.config.json` before building.
([`docs/index.html`](docs/index.html) is the same app for a web host. It also opens from disk, so without Node you can
simply download that.)

### With Docker

```
docker compose up -d
```

Then open http://localhost:8080/. [`compose.yaml`](compose.yaml) turns on **local storage**: put scans in `./photos`,
choose **Add from folder**, and **Save all to folder** writes the results to `./photos/fixed`. Originals are never
changed, an existing result is never replaced (the new one gets a number), and photos that already have a result are not
added again.

Without storage, the container only serves the page:

```
docker build -t fixer . && docker run --rm -p 127.0.0.1:8080:8080 fixer
```

| Setting | Default | What it does |
| --- | --- | --- |
| `FIXER_STORAGE` | off | Photo folder inside the container, such as `/photos` (mount one there) |
| `FIXER_HOST` | none | Host names that may use the photo folder, separated by commas; localhost and IP addresses always may |
| `FIXER_MAX_MB` | 200 | Largest file that can be saved |
| `PORT` | 8080 | Port the server listens on |
| `PUID`, `PGID` | 1000 | For `compose.yaml`: the user who owns `./photos` (see `id -u` and `id -g`) |

**Who can see the folder.** Photos are still cleaned in the browser, but with storage on the server hands out the photos
in the folder and takes in results, and Fixer has no accounts: anyone who can reach the port can see those photos. So
storage is off unless asked for, and `compose.yaml` publishes the port to your own computer only. To share it, put a
proxy that handles HTTPS and signing in (Caddy, Traefik, nginx, Authelia and the like) in front, and set `FIXER_HOST` to
the name people use. Browsers offer installing and offline use only over HTTPS or on localhost.

The container follows the [OWASP](https://cheatsheetseries.owasp.org/cheatsheets/Docker_Security_Cheat_Sheet.html) and
[Node.js](https://github.com/nodejs/docker-node/blob/main/docs/BestPractices.md) advice: an ordinary user, a read-only
file system, no capabilities, no new privileges, and no npm packages at all. The same server runs without Docker:
`npm run serve`, or `FIXER_STORAGE=~/scans npm run serve`.

### Options

[`fixer.config.json`](fixer.config.json) sets the page's options, for every way of running it. The build puts them into
the page; the container reads the file when it starts. What someone chooses in the app is remembered in their browser and
wins over these.

| Option | Default | What it does |
| --- | --- | --- |
| `format` | `"jpeg"` | File type to save: `"jpeg"` or `"png"` |
| `quality` | `0.92` | JPEG quality, 0.5 to 1 |
| `maxSide` | `4096` | Photos are cleaned at up to this many pixels on the long side, 1000 to 6000. More needs more memory: about 0.5 GB per engine at 4096, 1 GB at 6000 |
| `engines` | `0` | Photos cleaned at the same time, 1 to 8; 0 chooses by the computer's cores and memory |
| `sample` | `true` | Whether to open with the sample print |
| `defaults` | `{}` | Starting settings, such as `{"dust": 0.8, "tone": 0, "trimBorder": false}`: any of `color`, `fade`, `contrast`, `vibrance`, `dust`, `scratches`, `descreen`, `flatten`, `glare`, `denoise`, `sharpen`, `tone` (0 to 1), `brightness` (-0.5 to 0.5), `trimBorder` (true or false), `mono` (`"auto"`, `"mono"`, `"color"`) |

### On a web host

`npm run package` makes `dist/fixer-site.zip`. It holds one folder, `fixer/`, with the whole site (everything in
`docs/`), the licence files and `HOSTING.txt`. Upload the folder's contents to any static web host, at the site's root or
in a sub-folder: every path is relative. Serve it over HTTPS so the app can be installed and used offline, and keep the
files together.

#### GitHub Pages

1. In the repository, open **Settings**, then **Pages**. Under **Build and deployment**, set **Source** to
   **Deploy from a branch**, pick the **main** branch and the **/docs** folder, and save.
2. A minute or two later the site is live at `https://<user>.github.io/<repo>/`.

Link previews (in chat apps and social sites) use the address in `"homepage"` in `package.json`, which is set to the
demo, `https://tools.truv.is/fixer/`. For a copy at another address, set it to that address, run `npm run build`,
and commit the updated `docs/`.

## The app

Add photos with **Add photos**, by dropping them (or a folder of them) anywhere on the page, or by pasting. Each one is cleaned up
automatically as soon as it arrives, and gets a tile in the album; a flatbed scan with three prints on it becomes three
photos. The four views show the same print in different ways, and **Rotate** turns it a quarter turn:

![The Result view: the cleaned sample print, with the controls for this photo on the right](assets/screenshot.png)

| **Before and after**: drag the divider to compare. | **Crop**: the corners Fixer found, on the original photo. Drag any corner to change them. |
| --- | --- |
| ![The Before and after view with its divider in the middle of the print](assets/readme/app-compare.jpg) | ![The Crop view with four corner handles on the print](assets/readme/app-crop.jpg) |

**Spots** removes anything the automatic clean-up left. Tap on a mark and it is healed from its surroundings; Undo and
Clear all are under the picture. Here a wide scratch on a test print, which automatic mode leaves (see
[Limits](#limits)), is removed with twelve taps along it:

| Spots view, after tapping along the scratch | Before and after, close up |
| --- | --- |
| ![The Spots view with a row of small circles along a scratch](assets/readme/app-spots.jpg) | ![The scratch before marking, and the same place healed](assets/readme/app-spots-detail.jpg) |

**The album and what was done.** Below the picture is the album of every print added, ready for **Download all**.
**What was done to this photo** lists each fix in plain words (here: found and squared up the print, evened the
lighting, removed 192 dust specks and 6 scratches, rebalanced the faded colours, restored the range from black to
white, trimmed the white border). **Fine-tune this photo** has a slider for the strength of every stage, plus the
photo type, colour and film-negative settings. If you close the page with results you have not saved, the browser asks
first.

<p align="center"><img src="assets/readme/app-album.jpg" alt="A batch of test photos in the album, with the list of fixes for the selected one" width="820"></p>

On a phone the same page stacks into one column:

<p align="center"><img src="assets/readme/app-phone.jpg" alt="Fixer on a phone-sized screen" width="300"></p>

## How it works

Fixer is one web page. Photos are processed in Web Workers ("engines"), each with its own copy of OpenCV.js compiled
to WebAssembly; the image pipeline is [`src/pipeline.js`](src/pipeline.js). Every print goes through the same stages,
and a stage that finds nothing to do (no border, no halftone screen, no dust) changes nothing. This is one test photo
taken through every stage in turn:

![The pipeline stage by stage on a faded, dusty print photographed on a wooden table](assets/readme/how-it-works.jpg)

The strip is exact, not a mock-up: [`scripts/readme-renders.js`](scripts/readme-renders.js) renders the photo with the
stages switched on one at a time through the pipeline's own settings, and checks that the last picture is pixel for
pixel what the app produces with its default settings.

1. **Find the print.** Flatbed scans are separated from their even background. In phone photos, outlines from several
   detectors are scored, and the best is fitted to straight edges with sub-pixel accuracy at full resolution.
2. **Square it up.** The true shape of a print seen at an angle is recovered with Zhang and He's method [1] and
   snapped to common print sizes.
3. **Even the lighting** of phone photos with a smooth light field measured on the print's white border or on the
   table round it, filled in between the four edges with a Coons patch.
4. **Crop to the picture.** White paper borders and dark album bands show up as long, straight steps in brightness and
   are cut off, and a last look at full size shaves off any thin line of paper left at the edges.
5. **Remove halftone dots** (newspaper and magazine prints) when tiles across the picture agree on a printing screen;
   **remove dust and scratches** found as outliers from a small and a large median, filled by Telea inpainting [2].
6. **Restore colour and tone.** Black-and-white prints are recognised by a tint that follows the tone. Faded colour is
   corrected dye by dye in density space, as far as the shadows show uneven fading (after Gschwind and Frey [3]), with
   end points taken from percentiles in the manner of Simplest Color Balance [4].
7. **Finish** in Lab colour: noise reduction, local contrast (CLAHE), vibrance for washed-out colour, sharpening and
   toning.

Combining shots of a glossy print, and turning film negatives into positives, are covered
[below](#combining-shots-to-remove-glare).

## Why each step works

Each stage relies on one property of photographed prints that holds almost always. This is what each one looks for,
shown on the real pipeline's output.

### Finding the print

A print on a table is a four-sided shape whose sides are long, straight edges, and whatever is outside it looks like
the table. Fixer works on a 1000 px copy and collects candidate outlines from several detectors that fail in different
ways: Canny edges at four threshold pairs, brightness thresholds (Otsu, both ways round), a colour model of the table
learned from the photo's margins, and, only when nothing else is convincing, GrabCut. Each candidate is scored on how
much of every side lies on a strong edge, the contrast across the sides, and how much more table-like the outside is
than the inside. The winner is refined on the full-resolution photo: along each side the brightness profile is read
every 5 px, the strongest step is located to a fraction of a pixel, a robust line is fitted through those points, and
the corners are where the lines meet. An outline is used only when its sides are confirmed as straight edges;
otherwise Fixer keeps the whole photo and says so, rather than cutting into the picture.

![Detected outlines (green) on six test photos: a dark table, a checked cloth, a light table, a steep angle, a shadow and a flatbed scan with three prints](assets/readme/find-the-print.jpg)

On the 20 photographed and scanned prints in the test corpus, the outline Fixer finds overlaps the true one by at
least 0.98 (intersection over union), and the worst corner is a median of 1.0 px from where it should be. 18 of the 20
are within 2.4 px; the two others are the print on the checked cloth (5.9 px) and a curled print (17.6 px), which has
no straight edges to fit.

### Squaring it up

A rectangle photographed at an angle becomes a general four-sided shape, and its sides' lengths no longer give its
true proportions. Zhang and He [1] showed that the four corners alone are enough to solve for the camera's focal length
and so for the rectangle's real width-to-height ratio. Fixer then snaps a ratio within 2% of a common print size
(square, 5x4, 4x3, 7x5, 10x7, 3x2, 5x3, 16x9) to that size. On the test corpus the recovered shape is within 0.26% of
the truth on every photographed or scanned print.

### Evening the lighting

Phone photos of prints are rarely evenly lit: a hand, a phone or a window throws light off one side. The print's white
border, when it has one, is the same paper all the way round, so any change in its brightness is lighting, not
picture. Without a border, the table just outside the print plays the same part. Fixer reads the brightness along all
four sides, spreads it over the print with a Coons patch (a smooth surface that matches all four edges), and divides
it out in linear light.

![A print with a shadow across it: the photo, the squared-up print as lit, the correction as a map, and the evened result](assets/readme/lighting.jpg)

The map is the correction the pipeline applied, recovered from two renders of the same print with and without it.

### Dust and scratches

Dust and specks are small, and scratches are thin, so both disappear under a median filter while real edges and
textures mostly survive it. Fixer compares the picture with a small and a large median of itself. Pixels that stand
out from the small median and form compact, isolated blobs are dust; pixels that stand out from the large median along
long, thin, high-contrast lines on smooth surroundings are scratches. Only those pixels are replaced, by Telea
inpainting [2], which fills each hole from its edges inwards.

![A close-up of a dusty scan, the pixels detected as dust and scratches (red), and the finished picture](assets/readme/dust.jpg)

This is tuned to be conservative: the corpus has a clean print whose fine whiskers must survive, and the app warns
that high **Scratches and cracks** settings can also remove real thin details such as poles, wires or tripod legs. The
price is that some defects are left; see [Limits](#limits).

### Newspaper and magazine dots

A printed halftone is a regular grid of dots, and in the frequency domain a regular grid is a set of sharp peaks at the
screen frequency, at the screen's angle. Fixer looks at nine tiles across the picture and lets each vote for the
strongest off-axis peak; when enough tiles agree on the same period and angle, it is a screen (axis-aligned peaks are
ignored, which rules out brick, fabric weaves and JPEG blocks). No real detail in a halftone print is finer than its
screen, so a low-pass filter just below the screen frequency removes the dots and keeps the picture.

![A synthetic newspaper halftone, its spectrum with the screen's four peaks circled, the spectrum after filtering, and the result](assets/readme/halftone.jpg)

On this synthetic newspaper print the pipeline finds the screen at a period of 6.0 px and 45 degrees (it was made at
exactly 6 px and 45 degrees), in all nine tiles, and the filter makes the screen's peaks 33 times weaker. At 200% a
faint trace of the grid is still visible in flat, light areas.

### Colour and tone

Colour prints are three layers of dye: cyan, magenta and yellow. They fade at different rates, so an old print does
not just lose contrast, it drifts in colour. Measured as optical density (how much light each dye layer absorbs), a
faded layer has a shorter range than the others. Following Gschwind and Frey [3], Fixer measures the range of each
dye in density space, takes the uneven shadows as the evidence of fading, and stretches each layer back to a common
range, with end points read from percentiles as in Simplest Color Balance [4]. Because the correction is driven by
that evidence, a print with an intentional colour, such as a warm sunset, is left alone.

![A print whose magenta dye faded, Fixer's result and the clean original, with the density range of each dye layer](assets/readme/colour.jpg)

In this test print the magenta dye faded: the green channel's density range is about half that of the other two,
which is the green cast. After Fixer the three ranges are about the same again. Black-and-white prints are recognised
because their tint follows their tone (sepia, yellowing and selenium toning all do), which colour photographs do not;
their stain is removed with one tone curve, and the print's own warm tone can be put back afterwards.

### Combining shots to remove glare

Glare on a glossy print hides the picture underneath, so no amount of processing of that one photo can bring it back.
But glare moves when the phone moves, and it only ever adds light. Fixer aligns two to five shots of the same print
(ORB features, a ratio test and a RANSAC homography, with glare masked out), matches their exposure, and at every pixel
keeps mostly the darkest of the aligned shots. Google's PhotoScan works on the same idea [5].

![Four shots of a glossy print with glare in different places, one shot cleaned alone, and the four combined](assets/readme/glare.jpg)

On these four test shots, each one cleaned alone stays as far from the clean original as it started (colour difference
7.6 before, 7.7 after), while the combined picture comes out at 4.1.

### Film negatives

A negative is the inverse of the picture in density, with an orange mask on colour film. When you choose **Film
negative** in Fine-tune, Fixer does what an enlarger does: it divides each channel by the clearest film (which carries
the mask), turns the result into density, stretches each channel between the film base and the densest 0.5%, and
prints it through a fixed exposure range. The film base is read from the unexposed rebate round the frame when there is
one, and the rebate is cropped off.

![A synthetic colour negative and its positive; a black-and-white negative and its positive](assets/readme/negatives.jpg)

## Samples

All with the app's default settings and no manual steps. The green outline on each input is the print Fixer found.

| **Faded colour scan.** 1970s-style fading: the cyan and yellow dyes lost. | **Yellowed black-and-white.** Stain, dust and a scratch; the print's warm tone put back. |
| --- | --- |
| ![Faded colour scan of a cat, before and after](assets/readme/sample-faded-colour.jpg) | ![Yellowed black-and-white scan, before and after](assets/readme/sample-yellowed-bw.jpg) |
| **Phone photo at a steep angle** of a faded print on a dark table, with a small glare spot. | **12 MP phone photo** of a print on a table. |
| ![Phone photo of a print at a steep angle, before and after](assets/readme/sample-phone-steep.jpg) | ![12 MP phone photo of a faded print, before and after](assets/readme/sample-phone-12mp.jpg) |
| **Black-and-white print with a white border** on a light table. | **Newspaper halftone**, dots removed. |
| ![Black-and-white bordered print, before and after](assets/readme/sample-bw-border.jpg) | ![Newspaper halftone, before and after](assets/readme/sample-halftone.jpg) |
| **Flatbed scan with three prints**, each saved as its own photo. | |
| ![A flatbed scan with three prints, and the three photos made from it](assets/readme/sample-flatbed.jpg) | |

## How well it works

The test corpus ([`tests/make_corpus.py`](tests/make_corpus.py)) has 26 synthetic photos with known right answers:
faded and damaged scans, phone photos of prints on all kinds of tables, glossy prints with glare, and flatbed scans
with several prints. The faded and damaged prints were faded with two deliberately different models, so the colour
stage cannot simply undo the simulator. For each print, [`tests/score.py`](tests/score.py) measures the colour
difference (CIEDE2000) between the clean original and the input cropped to the true corners ("Input"), and between the
clean original and Fixer's result.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/scores-dark.png">
  <img src="assets/readme/scores-light.png" alt="Colour difference from the clean original for 25 faded or damaged test prints, before and after Fixer. Mean 10.32 before, 5.18 after.">
</picture>

Over the 25 faded or damaged prints the mean colour difference falls from 10.32 to 5.18. 15 of them improve clearly
and 2 a little (a shadowed print and a curled one). The four single glossy shots stay as they were: glare needs
[several shots](#combining-shots-to-remove-glare). Four prints that started close to the truth end slightly further
from it: three fail the tests (1.3 to 2.0, 1.3 to 2.2 and 0.6 to 1.3) and one stays inside the tests' 0.5 tolerance
(0.2 to 0.6).

Four clean prints that should come out unchanged move by 0.3 to 2.8. A fifth, a print that overfills the frame, is
correctly left uncropped as its test requires, so its result is not aligned with the squared-up ground truth and its
colour difference (18.0) mostly measures that. All of these are the neutral-settings numbers `npm test` uses (no
toning, no border crop), because the ground truth is neutral and keeps each print's border.

## Limits

- **Wide scratches and large stains** are left for the Spots tool. The scratch filter catches lines up to about half
  the width of its large median window (13 px on the cat print above); the bright scratch on that print is 6 to 7 px
  wide, at that limit, and survives automatic mode, as the [stage strip](#how-it-works) shows. Faint hairline
  scratches are often missed too, and so is a scratch with a speck touching it, which makes it look too wide. Turning
  **Scratches and cracks** up catches more, but can also remove real thin details such as poles, wires or tripod legs.
- **Glare in a single photo** is only repaired when it is small (the **Glare spots** slider, off by default). Large
  glare needs two to five shots and **Combine shots**.
- **Curled prints** have no straight edges, so their outline is less exact (17.6 px at the worst corner in the corpus).
- **Halftone removal** leaves a faint trace of the screen in flat, light areas, visible when zoomed in.
- **Clean colour prints** are not always left exactly as they were: in the corpus two of them move by 2.5 and 2.8 in
  colour difference. Most of that is the **Local contrast** slider's work: at 0 they move by 1.1 and 1.0.
- **HEIC** photos open only where the browser can decode them, which today is [Safari](#browsers).
- The test corpus is synthetic. It is built to be hard (two fading models, many backgrounds, real public-domain
  pictures), but real damage varies more than any simulator.

## Browsers

| Browser | Oldest that works | Tested |
| --- | --- | --- |
| Chrome, Edge and others built on Chromium | 81 (April 2020) | Chromium 81, 84, 87, 94, 113, 131 and current |
| Firefox | 77 (June 2020) | 77, 78, 91, 112, 132 and current |
| Safari, and every browser on iPhone and iPad | 14.1 (iOS 14.5, April 2021) | WebKit 14.1, 15.0, 15.4, 16.4, 17.4, 18.2 and current |

These are measured, not looked up: [`tests/browsers/run.sh`](tests/browsers/run.sh) runs each of those versions in a
container and has it clean the sample, a phone photo, a PNG and a TIFF, turn a picture, compare and save. Chromium 79 and
Firefox 72, tested as well, are told what they lack. Chrome 80 and Firefox 74 to 76 run the app but show phone photos
lying on their side; Rotate puts that right. WebKit is Safari's engine, run on Linux: it is close to Safari, but not
Safari itself.

Needed everywhere: JavaScript and WebAssembly (on an iPhone or iPad, Lockdown Mode turns it off), and about 1 GB of free
memory for 12 megapixel photos. Two picture formats need more; these are from
[MDN's compatibility data](https://github.com/mdn/browser-compat-data) and [WebKit](https://webkit.org/blog/14445/), not
measured here:

| | Chrome, Edge | Firefox | Safari |
| --- | --- | --- | --- |
| HEIC photos | no | no | 17 |
| AVIF pictures | 85 | 93 | 16.4 (16.1 on iPhone and iPad) |

## Speed and memory

A 12 MP photo takes about 4 seconds from adding it to the finished result on a 4-core machine, and a slider change about
one: the engine keeps the picture as it was before the colour stages, so only a change to the crop, dust, scratches,
lighting, dots or glare starts from the beginning. Computers with at least 4 cores and 8 GB of memory start a second
engine when photos are waiting, and those with 8 cores a third; phones keep one. Photos are cleaned at up to 4096 pixels
on the long side, and tried again at 2600 if an engine runs out of memory.

The album keeps finished pictures as compressed files and decodes only those on screen, so each further photo costs a few
megabytes: about 6 MB for a 2 MP photo in the test that measured it.

## Privacy

Fixer is one HTML file with everything inside it: the image engine (OpenCV.js, with its WebAssembly binary embedded),
the pipeline, the TIFF decoders, the fonts, the icons and the sample print. There is no CDN, no analytics and no
upload; photos stay in the page's memory. Opened from disk, the page makes no requests at all. Hosted, it asks its own
server only for the app's own files (the service worker, which stores the page, manifest and icons for offline use),
and never contacts any other host.

You need not take that on trust: the page carries a
[content security policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CSP) that makes the browser refuse any
connection, and any script that was not part of the build. [`tests/e2e/no_network.py`](tests/e2e/no_network.py) checks
both halves: that the page and its engines ask for nothing, and that the browser stops every usual way of sending data
out. The one exception is the container's [photo folder](#with-docker): when it is on, the page may talk to its own
server, and says so at the top.

## Security

What could go wrong, and what stops it. The tests attack all of it except the 1 GB disk reserve, the 300 megapixel limit
for formats the browser unpacks itself, and the build.

| Where from | Threat | What stops it |
| --- | --- | --- |
| A picture from a stranger | A TIFF made to hang the page or fill its memory | [`src/tiff.js`](src/tiff.js) reads the file's structure itself, checks every offset and size against the file, and runs in a worker that is stopped after a time limit. 2,000 randomly damaged files are tried on every test run, and more with `FUZZ=20000` |
| | A small file that unpacks to an enormous picture | Refused above 300 megapixels, before the pixels are unpacked |
| | Markup in a file name | Names are only ever shown as text |
| The page itself | Code or a dependency that sends photos away | The [content security policy](#privacy): no connections, no foreign scripts |
| | The finished file tells where the original was taken | It is a new file without the original's metadata: no place, camera or date |
| Another web site | Reading the photo folder, saving into it, framing the page | No CORS headers, a same-origin resource policy, `frame-ancestors 'none'`, and a check of the host name against DNS rebinding |
| The network, with the [photo folder](#with-docker) on | Leaving the folder, replacing or deleting files | File names only, never paths; no links followed; the server cannot overwrite or delete |
| | Filling the disk, half files that look finished | At most 8 uploads at once, each limited in size and dropped after 20 silent seconds; none below 1 GB of free space; an upload appears only when it is whole |
| | **Anyone who can reach the port sees the photos** | Nothing in Fixer: it has no accounts. It listens on localhost unless you change that; put a signing-in proxy in front |
| The build | A changed dependency | Versions and checksums pinned in `package-lock.json`. The bundled OpenCV.js is the [official 4.12.0 file](https://docs.opencv.org/4.12.0/opencv.js) plus the packager's published one-word patch, compared byte for byte |

OpenCV.js needs `unsafe-eval` in the page's policy. That allows code the page already runs to make more code; it does not
let in scripts from elsewhere.

## Build from source

Needs [Node.js](https://nodejs.org/) 18.17 or newer. These commands are the same in bash, zsh, fish and PowerShell:

```
npm install        # the pinned dependencies: OpenCV.js, UTIF.js, pako, the two fonts, and pngjs for the tests
npm run build      # writes dist/fixer.html, the standalone app, and docs/, the site for web hosts and Docker
npm run serve      # serves docs/ at http://localhost:8080/, with install and offline support
npm run package    # builds, then writes dist/fixer-site.zip: the site and its licences, ready to upload to a host
```

`docs/` is generated: change the files in `src/` and build again. The committed `docs/` is exactly what `npm run
build` makes from `src/` and the pinned packages; rebuilding gives the same files byte for byte.

### How the code is organised

| Path | What it is |
| --- | --- |
| `src/app.html` | Page template: markup, styles, metadata, and the placeholders the build fills in |
| `src/app.js` | The interface: adding photos, the album strip, the views, the controls, saving, the engine pool |
| `src/worker.js` | The engine worker: receives photos and settings, runs the pipeline, sends results back |
| `src/pipeline.js` | The image pipeline; runs in the worker and, for the tests, in Node |
| `src/tiff.js` | The TIFF decoder; runs in a worker of its own |
| `src/sw.js` | The service worker, for offline use |
| `fixer.config.json` | [Options](#options) for the page |
| `server.mjs`, `Dockerfile`, `compose.yaml` | The server, with its optional photo folder, and the container |
| `scripts/build.mjs` | The build: inlines everything into one page and writes the web-app files |
| `scripts/package.mjs` | Zips the built site with its licence files and hosting notes, for any web host |
| `scripts/make-icons.py`, `scripts/make-screenshot.py` | Regenerate the icons and the install-dialog screenshot |
| `scripts/make-readme-images.py`, `scripts/readme-renders.js`, `scripts/make-readme-screens.py` | Regenerate the README's figures and app screenshots |
| `assets/` | The sample print, the icon source, the rendered icons and the README images ([details](assets/README.md)) |
| `docs/` | The built site, for GitHub Pages, web hosts and the container |
| `tests/` | Test corpus generator, Node runner, scoring and browser tests |
| `licenses/`, `THIRD_PARTY_NOTICES.md` | Third-party licences |

Every source file opens with a comment that explains its part, and each function is described where it is defined:
what it takes, what it returns, and why it works the way it does.

## Tests

[![Tests](https://github.com/Truvis/AIP-OldPhotoImprover/actions/workflows/tests.yml/badge.svg)](https://github.com/Truvis/AIP-OldPhotoImprover/actions/workflows/tests.yml)

[`.github/workflows/tests.yml`](.github/workflows/tests.yml) runs everything below on every pull request and on `main`:
the units on the oldest and newest Node, the photo quality scores, the app in Chromium, Firefox and WebKit, and the Docker
container. It also fails when `docs/` is not what `src/` builds. **Run workflow** on the Actions page tries the
[old browser versions](#browsers) as well.

The tests use synthetic photos with known right answers, made from public-domain sample images, so no personal photos
are needed. They need Python 3.10 or newer as well as Node.

Set up a Python environment once (macOS or Linux, bash or zsh; in fish use `activate.fish`; on Windows PowerShell 7
use `py -m venv .venv` and `.venv\Scripts\Activate.ps1`):

```
python3 -m venv .venv
source .venv/bin/activate
pip install -r tests/requirements.txt
python -m playwright install chromium
```

Then, with the environment active (these commands are the same in every shell):

```
python tests/make_corpus.py        # the synthetic photos and their ground truth, in tests/corpus/
npm test                           # edge cases, damaged TIFFs, the server, then every photo; results in tests/out/
python tests/score.py              # compares the results with the ground truth; --check fails on a new problem
```

The scores in [How well it works](#how-well-it-works) come from this run with Python 3.13, NumPy 2.5, OpenCV-Python
4.14 and scikit-image 0.26: 10.32 before and 5.18 after, with 3 of 31 checks failing (PH03, PH09 and FB02 #2 end
slightly further from the truth than they started). The corpus is generated with a fixed seed, but other library
versions encode it slightly differently; the author's reference run gave 5.15 after, with PH09 and FB02 #2 failing.

Browser tests drive the app in Chromium (set `CHROME` to use an installed Chrome instead). With `BROWSER=firefox` or
`BROWSER=webkit` they use Firefox or WebKit, Safari's engine, after `python -m playwright install firefox webkit`; the
suites pass in all three. Two checks need Chromium: finger swipes, and installing the app. `tests/browsers/run.sh` tries
[old versions](#browsers) of all three.

```
npm run build:debug                # the app with test hooks, in build/
python tests/make_negatives.py     # film negatives, in tests/corpus/negatives/
python tests/make_edge_files.py    # TIFF variants and broken files, in tests/corpus/edge/
python tests/e2e/batch.py          # a mixed batch, odd files and Download all
python tests/e2e/controls.py       # crop, tone, brightness, a hand-set crop and Download
python tests/e2e/spots.py          # the Spots tool and Undo
python tests/e2e/negative.py       # film negatives
python tests/e2e/engines.py        # one engine against two: identical results
python tests/e2e/edge.py           # wrong moments, odd and hostile files, Rotate, touch, keyboard
python tests/e2e/monkey.py         # hundreds of random actions, then a check that all is in order
npm run build
python tests/e2e/webapp.py         # the built site: installable, works offline, clean from disk
python tests/e2e/no_network.py     # the page never contacts another server, and the browser would not let it
python tests/e2e/storage.py        # the photo folder; add an address and a folder to test a running container
```

More tools: `tests/profile.js` (time per stage), `tests/mem_probe.js` (memory per photo size),
`npm run check:opencv` (checks OpenCV.js has everything the pipeline uses), `tests/contact.py` and `tests/pairs.py`
(contact sheets).

To move to another OpenCV.js version, change it in `package.json`, run `npm install` and `npm run check:opencv`, then
the tests.

## Where the pictures come from

No personal photos are used anywhere in this repository. The inputs are the scikit-image sample images (the
"camera" picture is CC0; see the scikit-image data documentation for the others), turned into faded, dusty,
photographed and scanned prints by [`tests/make_corpus.py`](tests/make_corpus.py) and into film negatives by
[`tests/make_negatives.py`](tests/make_negatives.py). The newspaper halftone is made from the "camera" picture by
[`scripts/make-readme-images.py`](scripts/make-readme-images.py), and the app's sample print
([`assets/demo.jpg`](assets/demo.jpg)) from the same picture.

To make every README image again (after `npm install`, with the Python environment above plus `matplotlib`):

```
python tests/make_corpus.py
python tests/make_negatives.py
npm test
python scripts/make-readme-images.py      # the figures, samples and charts, in assets/readme/
npm run build:debug
python scripts/make-readme-screens.py     # the app screenshots, in assets/readme/
```

## References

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

## Licence

Fixer is released under the [MIT License](LICENSE). The third-party software and fonts inside the app keep their own
licences; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
