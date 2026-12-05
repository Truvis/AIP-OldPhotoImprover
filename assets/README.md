# Assets

| File | What it is | Made by |
| --- | --- | --- |
| `demo.jpg` | The sample print the app opens with: a synthetic phone photo of a yellowed black-and-white print on a dark album page. | Generated from the scikit-image "camera" test image, which scikit-image lists as CC0 (photo by Lav Varshney). No personal photos are used anywhere in this repository. |
| `icons/icon.svg` | The app icon: a print held by four photo corners on the black album page, its picture split by the compare divider into a faded half and a restored half. | Drawn for Fixer. The source for every icon below. |
| `icons/favicon.svg`, `icons/favicon-32.png` | Favicons, embedded in the page by the build. | `scripts/make-icons.py` |
| `icons/icon-192.png`, `icons/icon-512.png` | Manifest icons (purpose "any"). | `scripts/make-icons.py` |
| `icons/icon-maskable-512.png` | Manifest icon (purpose "maskable"), artwork inside the central safe circle. | `scripts/make-icons.py` |
| `icons/apple-touch-icon.png` | 180 px home-screen icon for iOS and iPadOS. | `scripts/make-icons.py` |
| `icons/social.jpg` | 1200x630 link-preview image (`og:image`). | `scripts/make-icons.py` |
| `screenshot.png` | The app cleaning its sample print, for the README and the install dialog. | `scripts/make-screenshot.py` |
| `readme/*.jpg`, `readme/scores-*.png` | The README's figures, before-and-after samples and score charts: the real pipeline's output on the synthetic test corpus, the film negatives, the sample print and a synthetic newspaper halftone. | `scripts/make-readme-images.py` (with `scripts/readme-renders.js`) |
| `readme/app-*.jpg` | Screenshots of the app at work, for the README. Only the sample print and synthetic corpus photos appear. | `scripts/make-readme-screens.py` |

To change the icon, edit `icons/icon.svg` (keep the artwork inside its `art` group), then run
`python3 scripts/make-icons.py` and `npm run build`.
