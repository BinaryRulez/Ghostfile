#!/usr/bin/env bash
# Builds the folder to upload on PHP shared hosting, and its zip.
#   scripts/build-php.sh            -> dist/Ghostfile/ and dist/Ghostfile-php.zip
set -euo pipefail
cd "$(dirname "$0")/.."

OUT=dist/Ghostfile
rm -rf dist
mkdir -p "$OUT/data"

cp public/index.html public/style.css public/favicon.svg \
   public/i18n.js public/transfer.js public/app.js public/poll-worker.js public/sw.js \
   public/mkv.js public/media.js public/audio-worker.js "$OUT/"
if [ -d public/vendor ]; then cp -r public/vendor "$OUT/vendor"; fi
cp php/api.php php/config.example.php "$OUT/"
cp shared/words.json "$OUT/words.json"
cp php/htaccess "$OUT/.htaccess"
cp php/data/htaccess "$OUT/data/.htaccess"
printf '' > "$OUT/data/index.html"
cp LICENSE "$OUT/LICENSE.txt"

(cd dist && zip -qr Ghostfile-php.zip Ghostfile)
echo "Built $OUT and dist/Ghostfile-php.zip ($(du -h dist/Ghostfile-php.zip | cut -f1))"
