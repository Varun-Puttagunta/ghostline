#!/bin/sh
# Builds dist/ghostline.html: the whole game in one self-contained file (open it directly in a browser).
# Usage: sh tools/bundle.sh   (needs npx; downloads esbuild on first run)
set -e
cd "$(dirname "$0")/.."
mkdir -p dist
npx --yes esbuild public/js/main.js --bundle --format=esm --minify-whitespace --outfile=dist/app.tmp.js
python3 - <<'PY'
import re, os
h = open('public/index.html').read()
css = open('public/css/style.css').read()
js = open('dist/app.tmp.js').read().replace('</script', '<\\/script')
h = re.sub(r'<link rel="modulepreload"[^>]*>\n?', '', h)
h = h.replace('<link rel="stylesheet" href="./css/style.css">', '<style>' + css + '</style>')
h = h.replace('<script type="module" src="./js/main.js"></script>', '<script type="module">' + js + '</script>')
open('dist/ghostline.html', 'w').write(h)
os.remove('dist/app.tmp.js')
PY
echo "dist/ghostline.html written"
