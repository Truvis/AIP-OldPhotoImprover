#!/usr/bin/env bash
# Runs smoke.js, the checks every browser must pass, in real browsers from 2019 to today, each in a container without
# network. This is where the minimum versions in the README come from: the oldest that passes, and one below it.
#
#   tests/browsers/run.sh            all of them, a few at a time
#   tests/browsers/run.sh webkit     only the lines below that contain the word
#
# Needs: npm run build; python tests/make_corpus.py and make_edge_files.py; Docker; Node 18+. The first run downloads
# about 20 GB: Playwright's container images (each holds the browsers of its day), Firefox from Mozilla's archive and
# Chromium from Google's build archive. The last two are kept in tests/browsers/cache.
set -euo pipefail
cd "$(dirname "$0")"; HERE=$PWD ROOT=$(cd ../.. && pwd) CACHE=$PWD/cache; mkdir -p "$CACHE/app"

# where from, version there, engine, what it is
LIST='
chromium 706915 chromium 79, one below the minimum: must say why it cannot run
chromium 737198 chromium 81, the minimum
chromium 756200 chromium 84
chromium 812859 chromium 87
playwright 1.14.0 chromium 94
playwright 1.33.0 chromium 113
playwright 1.49.0 chromium 131
firefox 72.0 firefox 72, below the minimum: must say why it cannot run
firefox 77.0 firefox 77, the minimum
firefox 78.0 firefox 78
playwright 1.14.0 firefox 91
playwright 1.33.0 firefox 112
playwright 1.49.0 firefox 132
playwright 1.7.0 webkit 14.1, the minimum
playwright 1.14.0 webkit 15.0
playwright 1.20.0 webkit 15.4
playwright 1.28.0 webkit 16.4
playwright 1.40.0 webkit 17.4
playwright 1.49.0 webkit 18.2
'
cp "$ROOT/dist/fixer.html" "$CACHE/app/"; cp "$ROOT/tests/corpus/FF01_cat_70s_fade.png" "$CACHE/app/photo.png"
cp "$ROOT/tests/corpus/edge/tiff/scan_lzw.tif" "$CACHE/app/scan.tif"; cp "$ROOT/tests/corpus/edge/turned.jpg" "$CACHE/app/"

image() { case $1 in 1.33.*|1.4*) echo "mcr.microsoft.com/playwright:v$1-jammy";; *) echo "mcr.microsoft.com/playwright:v$1-focal";; esac; }
unpack() { python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$1" "$2"; }

one() {
  local from=$1 version=$2 engine=$3 run img extra=() dir=$CACHE/$1-$2 out; shift 3
  case $from in
    playwright)
      [ -d "$dir/node_modules" ] || { mkdir -p "$dir"; PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm i --silent --no-audit --no-fund --prefix "$dir" "playwright@$version" >/dev/null; }
      img=$(image "$version"); run="node /smoke.js playwright $engine";;
    firefox)
      [ -d "$dir/firefox" ] || { mkdir -p "$dir"; curl -sf "https://archive.mozilla.org/pub/firefox/releases/$version/linux-x86_64/en-US/firefox-$version.tar.bz2" | tar xj -C "$dir"; }
      # its sandbox of 2020 does not know today's system calls; the container is the sandbox here
      img=$(image 1.7.0); extra=(-e HOME=/tmp -e MOZ_DISABLE_CONTENT_SANDBOX=1)
      run='/browser/firefox/firefox -headless -marionette -no-remote -profile $(mktemp -d) >/dev/null 2>&1 & node /smoke.js marionette 2828';;
    chromium)
      [ -d "$dir/chrome-linux" ] || { mkdir -p "$dir"; curl -sf -o "$dir.zip" "https://commondatastorage.googleapis.com/chromium-browser-snapshots/Linux_x64/$version/chrome-linux.zip"; unpack "$dir.zip" "$dir"; rm "$dir.zip"; chmod +x "$dir"/chrome-linux/chrome*; }
      img=$(image 1.49.0)
      run='/browser/chrome-linux/chrome --headless --no-sandbox --disable-gpu --remote-debugging-port=9222 --user-data-dir=/tmp/p about:blank >/dev/null 2>&1 & node /smoke.js cdp 9222';;
  esac
  out=$(docker run --rm --init --ipc=host --network none "${extra[@]}" -v "$CACHE/app:/app:ro" -v "$dir:/browser:ro" -v "$HERE/smoke.js:/smoke.js:ro" -w /browser "$img" timeout 150 bash -c "$run" 2>&1 | tail -1) || true
  # below the minimum, the right answer is a clear message
  case "$*" in *'must say why'*) case $out in *'cannot run Fixer'*) out="PASS  ${out#FAIL  }";; *) out="FAIL  no clear message: $out";; esac;; esac
  printf '%-34s %s\n' "$engine $(echo "$*" | cut -d, -f1)" "$out"
}
export -f one image unpack; export HERE CACHE
echo "$LIST" | grep -v '^$' | grep -- "${1:-.}" | xargs -P 3 -I{} bash -c 'one {}' | tee "$CACHE/last.txt"
! grep -vq 'PASS' "$CACHE/last.txt"
