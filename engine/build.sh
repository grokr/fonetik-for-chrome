#!/bin/bash
# Builds the Fonetik engine as WebAssembly (for the offscreen document and the tuner worker) into this folder (spellr.js, spellr.wasm, spellr.data).
# Needs Emscripten:  source ~/emsdk/emsdk_env.sh   (emsdk needs Python 3.10+)
# usage: [PARAMS=parameters.ini] engine/build.sh [FONETIK_DIR]      default: the folder Fonetik next to this repository
set -euo pipefail
ENGINE="${1:-$(dirname "$0")/../../Fonetik}"
ENGINE="$(cd "$ENGINE" && pwd)"
OUT="$(cd "$(dirname "$0")" && pwd)"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

# engine data, without old reports. Of tests/ only what the engine opens: its benchmark harness on start, and dev_pairs.txt for
# the fix analyzer. Nothing else in that folder may be published: some lists have no license.
mkdir -p "$STAGE/spellr/output" "$STAGE/spellr/tests" && echo "benchmark reports (in memory only)" > "$STAGE/spellr/output/README.txt"   # empty folders are not packaged
cp -R "$ENGINE/data/ini" "$ENGINE/data/config" "$STAGE/spellr/"
mkdir -p "$STAGE/spellr/users"; cp "$ENGINE/data/users/default.ini" "$STAGE/spellr/users/"   # not the per-user folders
for f in dev_pairs misspelled expected; do cp "$ENGINE/data/tests/$f.txt" "$STAGE/spellr/tests/"; done
# PARAMS=file overrides data/ini/parameters.ini (e.g. while a tuning search is rewriting it)
if [ -n "${PARAMS:-}" ]; then cp "$PARAMS" "$STAGE/spellr/ini/parameters.ini"; fi

EXCLUDE="dllmain.cpp MetaphoneIndex.cpp MetaphoneBuilder.cpp spellr_main.cpp"
SOURCES=()
for f in "$ENGINE"/*.cpp; do
  case " $EXCLUDE " in *" $(basename "$f") "*) ;; *) SOURCES+=("$f") ;; esac
done

cd "$OUT"   # relative output name: the generated spellr.js then has no folder paths of this computer in it
em++ -std=c++17 -O2 -D_DOUBLE -DBENCHMARK_TESTING_MODE -fexceptions -I"$ENGINE" \
  "${SOURCES[@]}" -o spellr.js \
  -sMODULARIZE -sEXPORT_ES6 -sEXPORT_NAME=createSpellr -sENVIRONMENT=web,worker \
  -sALLOW_MEMORY_GROWTH -sSTACK_SIZE=1048576 \
  -sEXPORTED_FUNCTIONS=_spellr_init,_spellr_check,_spellr_check_context,_spellr_context_doubts,_spellr_learn,_spellr_analyze_fix,_spellr_reload_settings,_spellr_shutdown \
  -sEXPORTED_RUNTIME_METHODS=cwrap,FS \
  --preload-file "$STAGE/spellr@/spellr"
ls -lh "$OUT"/spellr.*
