#!/usr/bin/env bash
# Builds public/vendor/ghost-audio.js and ghost-audio.wasm: FFmpeg's audio
# decoders (AC-3, E-AC-3, DTS, TrueHD, AAC, MP3, Opus, Vorbis, FLAC) for the
# browser. Needs Emscripten (emcc) on the PATH. CI runs this; the result is
# committed so the site works from a plain checkout.
#
# FFmpeg is licensed under the LGPL 2.1 or later. This build uses only LGPL
# parts (no --enable-gpl). Its source is FFmpeg $FFMPEG_TAG from
# https://github.com/FFmpeg/FFmpeg, configured as below.
set -euo pipefail

FFMPEG_TAG=n7.1.1
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
WORK="${WORK:-$HERE/.build}"
OUT="$ROOT/public/vendor"

mkdir -p "$WORK" "$OUT"
if [ ! -d "$WORK/ffmpeg" ]; then
  git clone --quiet --depth 1 --branch "$FFMPEG_TAG" https://github.com/FFmpeg/FFmpeg.git "$WORK/ffmpeg"
fi
cd "$WORK/ffmpeg"

if [ ! -f libavcodec/libavcodec.a ]; then
  emconfigure ./configure \
    --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib --nm=emnm \
    --target-os=none --arch=x86_32 --enable-cross-compile \
    --disable-asm --disable-inline-asm --disable-x86asm \
    --disable-autodetect --disable-pthreads --disable-w32threads --disable-os2threads \
    --disable-programs --disable-doc --disable-debug --disable-network \
    --disable-avdevice --disable-avformat --disable-avfilter --disable-swscale --disable-swresample \
    --disable-everything \
    --enable-decoder=ac3,eac3,dca,truehd,mlp,aac,aac_latm,mp3,mp2,opus,vorbis,flac \
    --extra-cflags="-O3" --extra-ldflags="-O3"
  emmake make -j"$(nproc)" libavutil/libavutil.a libavcodec/libavcodec.a
fi

emcc "$HERE/decoder.c" -I. libavcodec/libavcodec.a libavutil/libavutil.a \
  -O3 \
  -s MODULARIZE=1 -s EXPORT_NAME=GhostAudio \
  -s ALLOW_MEMORY_GROWTH=1 -s INITIAL_MEMORY=33554432 \
  -s ENVIRONMENT=web,worker,node \
  -s EXPORTED_FUNCTIONS='["_dec_open","_dec_decode","_dec_output","_dec_output_samples","_dec_channels","_dec_rate","_dec_clear_output","_dec_flush","_dec_close","_malloc","_free"]' \
  -s EXPORTED_RUNTIME_METHODS='["HEAPU8","HEAPF32","stringToUTF8","lengthBytesUTF8"]' \
  -o "$OUT/ghost-audio.js"

cat > "$OUT/ghost-audio.LICENSE.txt" <<LICENSE
ghost-audio.js and ghost-audio.wasm contain FFmpeg's audio decoders
(https://ffmpeg.org), licensed under the GNU Lesser General Public License
version 2.1 or later: https://www.gnu.org/licenses/old-licenses/lgpl-2.1.html

Source: FFmpeg $FFMPEG_TAG, https://github.com/FFmpeg/FFmpeg/tree/$FFMPEG_TAG
Build script and wrapper: tools/decoder/ in https://github.com/BinaryRulez/Ghostfile
LICENSE
ls -la "$OUT"
