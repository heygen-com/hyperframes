#!/usr/bin/env bash
# two-pass build: layout depends on glyph widths measured in a real browser
set -euo pipefail
cd "$(dirname "$0")"
# the 3D engine: bundled once from the registry copy (generated, not committed: it is over the 500 KB limit)
if [ ! -f vendor/three/three.iife.js ]; then
  (cd vendor/three && bun build entry.js --format=iife --minify --outfile=three.iife.js >/dev/null)
  # the film is a pure function of time: three's random ids and its own animation loop are never used for a frame,
  # so replace them with a seeded generator and a no-op (also keeps the render gates quiet)
  python3 - <<'PY'
p = "vendor/three/three.iife.js"
s = open(p).read()
s = "var __seed=12345;function __rnd(){__seed=(__seed*1664525+1013904223)>>>0;return __seed/4294967296}" + s
s = s.replace("Math.random()", "__rnd()").replace("requestAnimationFrame", "__noRaf")
open(p, "w").write(s)
PY
fi
node build.mjs && node measure.mjs && node build.mjs && node measure.mjs --check
