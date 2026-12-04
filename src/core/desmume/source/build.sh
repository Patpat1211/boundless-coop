#!/bin/sh
# Builds public/desmume/nds.{js,wasm}, the DS rooms' core, and nds-mt.{js,wasm}, the same drawing 3D on more threads: DeSmuME (GPL-2.0+) as 44670/desmume-wasm left it, plus
# desmume.patch (bugs that only show with save states and calls into the game, VRAM line flags indexed past their array (a capture or bitmap BG partway into a block: the core corrupted itself), the matrix stack's restore index taken whole (the hardware reads its low 5 bits), one-pixel cracks in the 3D, texels lost to float error, edge smoothing (the DS's and FXAA), a pitch scale for Music at 1x, the 3D's pixel loops keeping their buffers and texture in locals (same picture, ~10% faster drawing), and a JIT
# that compiles the game's ARM code to WebAssembly: src/arm_jit_wasm.cpp, in place of DeSmuME's x86 one) and
# stubs.cpp (what that fork leaves out, and our hooks: save states, calling game functions at the game's idle
# moments). Needs emsdk's emcc on PATH.
#   public/desmume/source/build.sh [work dir, default ../desmume-work, beside the repo]
# It lives in public/ so the site serves it beside the core it builds: the source DeSmuME's GPL asks us to offer.
set -e
HERE=$(cd "$(dirname "$0")" && pwd)
OUT="$HERE/.."
WORK=${1:-$HERE/../../../../desmume-work}
COMMIT=1015846aa90741d22bd0e93286a7921e607685c2
if [ ! -d "$WORK/desmume-wasm" ]; then
  mkdir -p "$WORK"
  git clone https://github.com/44670/desmume-wasm.git "$WORK/desmume-wasm"
  git -C "$WORK/desmume-wasm" checkout "$COMMIT"
  git -C "$WORK/desmume-wasm" apply --ignore-whitespace "$HERE/desmume.patch"
fi
SRC="$WORK/desmume-wasm/desmume"
OBJ="$WORK/obj"
mkdir -p "$OBJ"
FLAGS="-O3 -flto -DHAVE_JIT -I$SRC/src -I$SRC/src/libretro-common/include -I$SRC/src/frontend -sUSE_ZLIB=1 -DHAVE_LIBZ -w"
EXPORTS=_main,_malloc,_free,_prepareRomBuffer,_loadROM,_runFrame,_getSymbol,_savGetSize,_savGetPointer,_savUpdateChangeFlag,_fillAudioBuffer,_setSampleRate,_emuSetOpt,_stateSave,_stateLoad,_stateGetPointer,_callArgsPointer,_queueArm9Call,_arm9CallPending,_arm9CallResult,_setCallStack,_setCallGuard,_setCheats,_setEdgeSmoothing,_setSpuPitch,_setClockHours
# core <name> <obj dir> <extra flags> [extra sources]: builds $OUT/<name>.{js,wasm}, each with its own objects.
core() {
  NAME=$1 OBJ=$2 MORE=$3; shift 3
  mkdir -p "$OBJ"
  # The posix frontend's source list (meson.build) minus the x86 JIT, commandline.cpp (glib), features_cpu.c and
  # utils/task.cpp (the fork replaces both), plus the fork's wasm-port/main.cpp, our JIT and our stubs.
  for f in $(cat "$HERE/sources.txt") wasm-port/main.cpp src/arm_jit_wasm.cpp "$@"; do
    o="$OBJ/$(echo "$f" | tr '/.' '__').o"
    case "$f" in
      *.c) emcc -std=gnu11 -Wno-error=implicit-function-declaration $FLAGS $MORE -c "$SRC/$f" -o "$o" ;;
      *) em++ -std=gnu++14 $FLAGS $MORE -c "$SRC/$f" -o "$o" ;;
    esac
  done
  em++ -std=gnu++14 $FLAGS $MORE -c "$HERE/stubs.cpp" -o "$OBJ/stubs.o"
  # The JIT adds its compiled code to the function table (ALLOW_TABLE_GROWTH, wasmTable).
  em++ -O3 -flto $MORE "$OBJ"/*.o -o "$OUT/$NAME.js" -sUSE_ZLIB=1 -sALLOW_MEMORY_GROWTH=1 -sALLOW_TABLE_GROWTH=1 -sINITIAL_MEMORY=256MB -sMAXIMUM_MEMORY=1GB     -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createDesmume -sFORCE_FILESYSTEM=1 -lidbfs.js     -sEXPORTED_FUNCTIONS=$EXPORTS -sEXPORTED_RUNTIME_METHODS=HEAPU8,FS,IDBFS,wasmTable
  ls -la "$OUT/$NAME.js" "$OUT/$NAME.wasm"
}
core nds "$WORK/obj" ""
# nds-mt: the same with the 3D drawn on up to 4 more threads (DeSmuME's own SoftRasterizer threads, utils/task.cpp),
# for Faster CPU (src/ds/emulator.ts). Shared memory: the page must be cross-origin isolated.
core nds-mt "$WORK/obj-mt" "-pthread -sPTHREAD_POOL_SIZE=4" src/utils/task.cpp
