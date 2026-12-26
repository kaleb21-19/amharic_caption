#!/usr/bin/env bash
#
# build.sh <target>
#
# Assembles the self-contained runtime for ONE target and zips the whole
# extension into dist/.   This step is PLATFORM-INDEPENDENT: it only copies
# pre-staged per-target artifacts, so it can run on any machine.
#
#   Targets:  mac-arm64 | mac-x64 | win-x64
#
# Staged inputs (must already exist — see tools/prepare_python.sh):
#   tools/stage/<target>/ffmpeg[.exe]     static ffmpeg for the target
#   tools/stage/<target>/python/          self-contained Python + ML deps
#
# The model (~/Documents/amharic-captions/ethio-asr) is bundled in automatically.
#
# Output:
#   dist/amharic-captions-<target>.zip
#
set -euo pipefail
# Release builds are strict by default. Set ALLOW_DEGRADED=1 only for a local
# diagnostic archive; a customer build must not silently lose the LM,
# VAD, or the production model.
ALLOW_DEGRADED="${ALLOW_DEGRADED:-0}"
# LITE=1 leaves the model out of the zip; it is downloaded once on first use
# from MODEL_SOURCES (space-separated base URLs, see tools/MODEL_HOSTING.md).
LITE="${LITE:-0}"
MODEL_SOURCES="${MODEL_SOURCES:-}"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STAGE="${ROOT}/tools/stage"
DIST="${ROOT}/dist"
NAME="com.amharic.captions"

TARGET="${1:-}"
case "$TARGET" in
  mac-arm64) FFSUFFIX="ffmpeg";;
  mac-x64)   FFSUFFIX="ffmpeg";;
  win-x64)   FFSUFFIX="ffmpeg.exe";;
  *) echo "usage: $0 <mac-arm64|mac-x64|win-x64>"; exit 1;;
esac

mkdir -p "$DIST"

# ---- 1. build the runtime into a staging copy of the extension -------------
BUILD_DIR="$(mktemp -d)"
RT="${BUILD_DIR}/${NAME}/runtime"
mkdir -p "${BUILD_DIR}/${NAME}" "$RT/bin" "$RT/python"
if [[ "$ALLOW_DEGRADED" == "1" ]]; then
  printf '%s\n' 'LOCAL/TEST DEGRADED BUILD — optional ML assets may be absent; NOT FOR RELEASE.' > "$BUILD_DIR/DEGRADED_BUILD.txt"
fi
trap 'rm -rf "$BUILD_DIR"' EXIT

echo "== building runtime for: $TARGET =="

# ethio_srt.py + standalone numpy mel extractor + beam-search decoder + post-correction
cp "$ROOT/ethio_srt.py" "$RT/ethio_srt.py"
cp "$ROOT/amh_mel.py" "$RT/amh_mel.py"
cp "$ROOT/ctc_beam.py" "$RT/ctc_beam.py"
cp "$ROOT/amh_correct.py" "$RT/amh_correct.py"
cp "$ROOT/amh_decode.py" "$RT/amh_decode.py"
echo "  [ok] ethio_srt.py + amh_mel.py + ctc_beam.py + amh_correct.py + amh_decode.py"
# Standalone SRT maker (no Premiere/After Effects needed) + shared licensing.
cp "$ROOT/amh_license.py" "$RT/amh_license.py"
cp "$ROOT/amh_standalone.py" "$RT/amh_standalone.py"
echo "  [ok] amh_standalone.py + amh_license.py (standalone SRT maker)"


# Amharic word-LM (glue-word resegmentation after decoding). The model file is
# built offline by tools/build_lm.py. Optional: if missing, word-LM is skipped.
if [[ -f "$ROOT/tools/lm/amh_lm.json.gz" ]]; then
  cp "$ROOT/amh_lm.py" "$RT/amh_lm.py"
  cp "$ROOT/tools/lm/amh_lm.json.gz" "$RT/amh_lm.json.gz"
  # The word-aware decoder's language model (tools/build_word_lm.py).
  cp "$ROOT/amh_wordlm.py" "$RT/amh_wordlm.py"
  cp "$ROOT/tools/lm/amh_words.lm" "$RT/amh_words.lm"
  echo "  [ok] amh_lm.py + amh_lm.json.gz + amh_wordlm.py + amh_words.lm"
else
  if [[ "$ALLOW_DEGRADED" != "1" ]]; then echo "  [FAIL] Amharic word-LM missing"; exit 1; fi
  echo "  [warn] tools/lm/amh_lm.json.gz missing — word-LM disabled"
fi

# Silero VAD (onnx) — speech-gap detector that skips music-only regions before
# the CT2 encode. Optional: if missing, ethio_srt.py degrades to whole-clip.
if [[ -f "$ROOT/tools/vad/silero_vad.onnx" ]]; then
  cp "$ROOT/tools/vad/silero_vad.onnx" "$RT/silero_vad.onnx"
  cp "$ROOT/amh_vad.py" "$RT/amh_vad.py"
  echo "  [ok] silero_vad.onnx + amh_vad.py"
  # Clean silence: where a pause really is (its own, newer Silero - MIT)
  cp "$ROOT/tools/vad/silero_vad6.onnx" "$ROOT/tools/vad/silero_vad6.LICENSE.txt" "$ROOT/amh_pauses.py" "$RT/"
  echo "  [ok] silero_vad6.onnx + amh_pauses.py"
else
  if [[ "$ALLOW_DEGRADED" != "1" ]]; then echo "  [FAIL] Silero VAD model missing"; exit 1; fi
  echo "  [warn] tools/vad/silero_vad.onnx missing — VAD disabled (whole-clip transcribe)"
fi

# model — prefer the CTranslate2 INT8 model (tools/make_model_ct2_int8.sh):
# ~600MB, no torch/transformers at runtime. Dev fallback: fp16/fp32.
if [[ -d "$ROOT/tools/stage/model-ct2-int8" && -f "$ROOT/tools/stage/model-ct2-int8/model_meta.json" ]]; then
  MODEL_SRC="$ROOT/tools/stage/model-ct2-int8"
  echo "  [model] CTranslate2 int8"
elif [[ "$ALLOW_DEGRADED" == "1" && -d "$ROOT/tools/stage/model-fp16" && -f "$ROOT/tools/stage/model-fp16/config.json" ]]; then
  MODEL_SRC="$ROOT/tools/stage/model-fp16"
  echo "  [model] fp16 source (degraded build)"
elif [[ "$ALLOW_DEGRADED" == "1" && -d "$ROOT/ethio-asr" && -f "$ROOT/ethio-asr/config.json" ]]; then
  MODEL_SRC="$ROOT/ethio-asr"
  echo "  [model] fp32 source (degraded build)"
else
  echo "  [FAIL] production CTranslate2 int8 model is missing"; exit 1
fi
# Model lock: never package an unapproved model by accident.
LOCK="$ROOT/tools/model.lock"
if [[ -f "$LOCK" && -f "$MODEL_SRC/model.bin" ]]; then
  want="$(grep -E '^[0-9a-f]{64}$' "$LOCK" | head -1)"
  have="$( (sha256sum "$MODEL_SRC/model.bin" 2>/dev/null || shasum -a 256 "$MODEL_SRC/model.bin") | cut -d' ' -f1)"
  if [[ -n "$want" && "$have" != "$want" ]]; then
    if [[ "$ALLOW_DEGRADED" != "1" ]]; then
      echo "  [FAIL] staged model.bin is not the approved model in tools/model.lock"
      echo "         have $have"; echo "         want $want"; exit 1
    fi
    echo "  [warn] unapproved model.bin (degraded build only)"
  else
    echo "  [ok] model.bin matches tools/model.lock"
  fi
fi
if [[ "$LITE" == "1" ]]; then
  if [[ -z "$MODEL_SOURCES" ]]; then echo "  [FAIL] LITE=1 needs MODEL_SOURCES"; exit 1; fi
  echo "  [lite] model NOT bundled; downloaded on first use from: $MODEL_SOURCES"
else
  mkdir -p "$RT/model"
  cp -R "$MODEL_SRC/." "$RT/model/"
  echo "  [ok] model ($(du -sh "$RT/model" | cut -f1))"
fi
# Model manifest (sizes + SHA-256 + sources) in every build.
MANIFEST_ARGS=()
for s in $MODEL_SOURCES; do MANIFEST_ARGS+=(--source "$s"); done
if [[ -f "$MODEL_SRC/model.bin" ]]; then   # degraded fp16/fp32 builds have none
  python3 "$ROOT/tools/make_model_manifest.py" "$MODEL_SRC" "${MANIFEST_ARGS[@]+"${MANIFEST_ARGS[@]}"}" \
    --out "$RT/model_manifest.json"
fi
cp "$ROOT/amh_model.py" "$RT/amh_model.py"
cp "$ROOT/amh_update.py" "$RT/amh_update.py"
# Caption styles (1.11): the style drawer + the Amharic fonts it uses (OFL).
cp "$ROOT/amh_styles.py" "$RT/amh_styles.py"
mkdir -p "$RT/fonts"
cp "$ROOT"/tools/fonts/*.ttf "$ROOT"/tools/fonts/OFL*.txt "$ROOT"/tools/fonts/FONTLOG*.txt "$ROOT"/tools/fonts/TRADEMARKS*.md "$ROOT/tools/fonts/metrics.json" "$ROOT/tools/fonts/outlines.json" "$ROOT/tools/fonts/facets.json" "$ROOT/tools/fonts/gems.json" "$RT/fonts/"
echo "  [ok] amh_styles.py + 31 Amharic fonts (Noto, Menbere, Abyssinica, Agbalumo, Hibur Mono, Senamirmir, Google Sans; all OFL)"

# ffmpeg
FF="${STAGE}/${TARGET}/${FFSUFFIX}"
if [[ -f "$FF" ]]; then
  cp "$FF" "$RT/bin/"
  echo "  [ok] ffmpeg ($(du -sh "$RT/bin" | cut -f1))"
else
  echo "  [FAIL] no static ffmpeg at $FF (run tools/prepare_python.sh or place it)"; exit 1
fi

# python
PY="${STAGE}/${TARGET}/python"
if [[ -d "$PY" ]]; then
  cp -R "$PY/." "$RT/python/"
  echo "  [ok] python ($(du -sh "$RT/python" | cut -f1))"
else
  echo "  [FAIL] no staged python at $PY (run tools/prepare_python.sh)"; exit 1
fi

# ---- 1b. trim the bundled Python to runtime-only files ---------------------
# The staged interpreter ships build-time extras that are never importable at
# runtime and only bloat the zip (~15MB). Drop them from the bundle:
#   include/   C headers for building extensions
#   libs/      import libraries for embedding (Windows)
#   Scripts/   pip/console shims
#   ensurepip, venv, idlelib, lib2to3, pydoc_data, tkinter + tcl/tk, turtle*
# (tkinter is unused: the panel UI is HTML/JS. __pycache__ is left in place so
# first import stays fast.)
PYP="$RT/python"
LIBROOT="$PYP/Lib"
[[ -d "$LIBROOT" ]] || LIBROOT="$PYP/lib/python3.11"   # macOS layout
rm -rf "$PYP/include" "$PYP/libs" "$PYP/Scripts"
rm -rf "$LIBROOT/ensurepip" "$LIBROOT/idlelib" "$LIBROOT/lib2to3" \
       "$LIBROOT/pydoc_data" "$LIBROOT/tkinter" "$LIBROOT/turtledemo" \
       "$LIBROOT/venv"
rm -f  "$LIBROOT/turtle.py"
rm -rf "$PYP/tcl"
rm -rf "$PYP"/lib/libtcl* "$PYP"/lib/libtk* "$PYP"/lib/tcl* "$PYP"/lib/tk* 2>/dev/null || true
rm -f  "$PYP"/DLLs/_tkinter.pyd "$PYP"/DLLs/tcl*.dll "$PYP"/DLLs/tk*.dll 2>/dev/null || true
rm -f  "$LIBROOT"/lib-dynload/_tkinter* 2>/dev/null || true
# CPython's own test suite/C test modules, onnxruntime's unused sympy/mpmath
# install deps, and package self-tests (numpy.testing is kept).
rm -rf "$LIBROOT/test"
rm -f  "$LIBROOT"/lib-dynload/_test* "$LIBROOT"/lib-dynload/_ctypes_test* 2>/dev/null || true
rm -f  "$PYP"/DLLs/_test*.pyd "$PYP"/DLLs/_ctypes_test.pyd 2>/dev/null || true
SITE="$LIBROOT/site-packages"
rm -rf "$SITE"/sympy "$SITE"/sympy-*.dist-info "$SITE"/mpmath "$SITE"/mpmath-*.dist-info "$SITE"/isympy.py "$SITE"/__pycache__/isympy.* "$PYP/share/man"
find "$SITE" -depth -type d \( -name tests -o -name testdata \) -exec rm -rf {} + 2>/dev/null || true
echo "  [ok] python trimmed ($(du -sh "$RT/python" | cut -f1))"

# ---- 1c. ship the license-relevant modules compiled, not readable ---------
# With the BUNDLED interpreter: a .pyc only loads in the same Python version.
RTPY=""
for cand in "$RT/python/bin/python3" "$RT/python/python.exe"; do
  if [[ -x "$cand" ]] && "$cand" -E -s -c "import sys" >/dev/null 2>&1; then RTPY="$cand"; break; fi
done
if [[ -n "$RTPY" ]]; then
  "$RTPY" -E -s "$ROOT/tools/compile_runtime.py" "$RT" || { echo "  [FAIL] compiling the engine"; exit 1; }
elif [[ "$ALLOW_DEGRADED" == "1" ]]; then
  echo "  [warn] bundled python cannot run on this machine — engine left as source (degraded build)"
else
  echo "  [FAIL] the bundled python cannot run here, so the engine cannot be compiled — build $TARGET on its own OS"; exit 1
fi

# ---- 2. include the shared panel files ------------------------------------
# The small, cross-platform panel (same files for every target) lives in the
# project's panel/ folder. It is generated from the live CEP extension by
# tools/sync_panel.sh and committed/built from here so the build works the
# same on any OS (no machine-specific CEP path required).
PANEL_SRC="${ROOT}/panel"
if [[ ! -d "$PANEL_SRC" ]]; then
  echo "  [FAIL] shared panel not found at $PANEL_SRC (run tools/sync_panel.sh)"; exit 1
fi
cp -R "$PANEL_SRC/." "${BUILD_DIR}/${NAME}/"
rm -rf "${BUILD_DIR}/${NAME}/test"   # developer tests are not shipped
find "${BUILD_DIR}/${NAME}" -name '_preview*' -exec rm -rf {} + 2>/dev/null || true   # local review scratch
echo "  [ok] panel files"
# desktop app for CapCut / DaVinci users (the panel in its own window, app/)
mkdir -p "${BUILD_DIR}/${NAME}/app"
for f in amh_app.py node_shim.js app_mode.js app.css studio_core.js studio.js studio_script.js studio_cuts.js studio_edit_core.js studio_edit.js studio_subs.js capcut_core.js studio_capcut.js davinci_core.js davinci_drt.js studio_davinci.js amh_davinci.lua capcut_new.json; do
  cp "$ROOT/app/$f" "${BUILD_DIR}/${NAME}/app/$f"
done
# the live caption-style preview (JASSUB = libass in WebAssembly; licenses in app/vendor/NOTICE.txt)
cp -R "$ROOT/app/vendor" "${BUILD_DIR}/${NAME}/app/vendor"
# the face finder (1.63): its script and the MIT face model (app/faces/LICENSE)
cp "$ROOT/app/amh_faces.py" "${BUILD_DIR}/${NAME}/app/amh_faces.py"
# CapCut opens the project we made by itself (Windows)
cp "$ROOT/app/amh_ccopen.py" "${BUILD_DIR}/${NAME}/app/amh_ccopen.py"
# two cameras, one talk (1.95.24): which files match and by how much
cp "$ROOT/app/amh_sync.py" "${BUILD_DIR}/${NAME}/app/amh_sync.py"
cp -R "$ROOT/app/faces" "${BUILD_DIR}/${NAME}/app/faces"
# the voice cleaner (1.95.30): its script and the MIT DeepFilterNet3 model (app/voice/LICENSE)
cp "$ROOT/app/amh_clean.py" "${BUILD_DIR}/${NAME}/app/amh_clean.py"
cp -R "$ROOT/app/voice" "${BUILD_DIR}/${NAME}/app/voice"
# the sound effects (1.65): our own, made by tools/make_sfx.py
cp -R "$ROOT/app/sfx" "${BUILD_DIR}/${NAME}/app/sfx"
# the sample project (1.94.58): Common Voice Amharic (CC0), made by tools/make_sample.py
cp -R "$ROOT/app/sample" "${BUILD_DIR}/${NAME}/app/sample"
if ! ls -d "$RT"/python/lib/python3.11/site-packages/webview >/dev/null 2>&1; then
  echo "  [FAIL] pywebview missing from the bundled python (tools/prepare_python.sh)"; exit 1
fi
echo "  [ok] desktop app"
# The released JavaScript without comments/whitespace (names unchanged).
node "$ROOT/tools/minify_panel.mjs" "${BUILD_DIR}/${NAME}" || { echo "  [FAIL] minifying the panel"; exit 1; }

echo "== runtime + panel staged (total $(du -sh "${BUILD_DIR}/${NAME}" | cut -f1)) =="

# ---- 2b. one-click installer for this target -------------------------------
# Shipped at the zip ROOT (sibling of the extension folder) so "unzip, then
# double-click Install" is all the customer does. Each target gets the right
# one; both handle copy + debug-keys + (mac) quarantine automatically.
INSTALLERS="${ROOT}/tools/installers"
case "$TARGET" in
  win-*)
    # Guard: cmd.exe mis-parses non-CRLF batch files (a bare \r at EOF or LF
    # endings produce "': was unexpected at this time'" on the customer's
    # machine). refactor-proof the endings before it can ship again.
    python3 - "$INSTALLERS/Install.cmd" <<'PYEOF' || exit 1
import re, sys
b = open(sys.argv[1], "rb").read()
stray = len(re.findall(rb"\r(?!\n)", b)) + len(re.findall(rb"(?<!\r)\n", b))
if stray:
    print(f"[fail] Install.cmd has {stray} non-CRLF line ending(s); cmd.exe "
          f"will error with ': was unexpected at this time.' Fix the endings "
          f"(git attr: tools/installers/Install.cmd text eol=crlf).")
    sys.exit(1)
PYEOF
    cp "$INSTALLERS/Install.cmd" "${BUILD_DIR}/Install.cmd"
    cp "$INSTALLERS/Make Amharic Captions.cmd" "${BUILD_DIR}/${NAME}/Make Amharic Captions.cmd"
    echo "  [ok] Install.cmd (windows one-click installer)"
    # verify_win.cmd / VERIFY.md stay in tools/installers for support use only.
    ;;
  mac-*)
    cp "$INSTALLERS/Install.command" "${BUILD_DIR}/Install.command"
    cp "$INSTALLERS/Make Amharic Captions.command" "${BUILD_DIR}/${NAME}/Make Amharic Captions.command"
    chmod +x "${BUILD_DIR}/${NAME}/Make Amharic Captions.command"
    chmod +x "${BUILD_DIR}/Install.command"
    echo "  [ok] Install.command (macOS one-click installer)"
    ;;
esac

# One friendly page at the zip root: what to do, in Amharic and English.
cp "$INSTALLERS/START HERE.html" "${BUILD_DIR}/START HERE.html"
echo "  [ok] START HERE.html"

# ---- 2c. licences + third-party notices ------------------------------------
# Mandatory, not cosmetic: the bundled ffmpeg is a GPL build, and the GPL
# requires the licence text and a written offer for corresponding source to
# accompany the binary. Shipped inside the extension folder
# (com.amharic.captions/legal) so it travels with the installed ffmpeg without
# cluttering the zip root.
LICSRC="${ROOT}/tools/licenses"
LICDST="${BUILD_DIR}/${NAME}/legal"
mkdir -p "$LICDST"
cp "$LICSRC/COPYING.GPLv2.txt" "$LICSRC/COPYING.GPLv3.txt" \
   "$LICSRC/COPYING.LGPLv2.1.txt" "$LICSRC/WRITTEN-OFFER.txt" "$LICDST/"
# Generated from the artefacts actually staged above, so the notice can never
# describe a different ffmpeg than the one in the zip. Hard-fails on a nonfree
# binary even if prepare_python.sh was skipped.
python3 "$LICSRC/gen_notices.py" \
  --ffmpeg "$RT/bin/$FFSUFFIX" \
  --runtime "$RT" \
  --target "$TARGET" \
  --out "$LICDST/THIRD-PARTY-NOTICES.md" || exit 1
echo "  [ok] legal/ (GPL text + written offer + third-party notices)"

# ---- 2d. EULA + privacy + refund (consumer-facing) -----------------------
# Plain-text version of the legal page (website/app/legal), in the same legal
# folder (also on the website and behind the panel's Terms link).
LEGALSRC="${ROOT}/tools/legal"
for f in EULA.txt PRIVACY.txt REFUND.txt; do
  if [[ ! -f "$LEGALSRC/$f" ]]; then
    echo "  [FAIL] missing legal document: $LEGALSRC/$f"; exit 1
  fi
  cp "$LEGALSRC/$f" "$LICDST/$f"
done
echo "  [ok] legal/ (EULA + privacy + refund)"

# ---- 3. zip it ------------------------------------------------------------
SUFFIX=""; [[ "$LITE" == "1" ]] && SUFFIX="-lite"
ZIP="${DIST}/amharic-captions-${TARGET}${SUFFIX}.zip"
rm -f "$ZIP"
# The customer sees three things: the guide, the installer, the extension.
# The installer is named explicitly: the old quoted pattern 'Install.*' was
# never expanded, so every Mac zip up to 1.7.5 shipped WITHOUT Install.command
# and zip only printed a "name not matched" warning.
case "$TARGET" in
  win-*) INSTALLER="Install.cmd" ;;
  *)     INSTALLER="Install.command" ;;
esac
ZIP_ENTRIES=("START HERE.html" "$INSTALLER" "$NAME")
[[ -f "$BUILD_DIR/DEGRADED_BUILD.txt" ]] && ZIP_ENTRIES+=(DEGRADED_BUILD.txt)
(
  cd "$BUILD_DIR"
  for entry in "${ZIP_ENTRIES[@]}"; do
    [[ -e "$entry" ]] || { echo "[FAIL] $entry is missing from the build folder"; exit 1; }
  done
  zip -r -q "$ZIP" "${ZIP_ENTRIES[@]}" -x "*.DS_Store"
) || exit 1
# Never publish a package without its installer again: check the zip itself.
ZIP_LIST="$(unzip -l "$ZIP")"
for want in "START HERE.html" "$INSTALLER" "$NAME/CSXS/manifest.xml"; do
  grep -qF "$want" <<<"$ZIP_LIST" || { echo "[FAIL] $want is not inside $ZIP"; exit 1; }
done
if [[ "$INSTALLER" == "Install.command" ]]; then
  # Finder can only double-click it if the zip keeps the executable bit.
  zipinfo "$ZIP" "Install.command" | grep -q '^-rwx'     || { echo "[FAIL] Install.command lost its executable permission in $ZIP"; exit 1; }
fi
echo "  [ok] zip contains START HERE.html, $INSTALLER and $NAME"

# 1.80 one-tap update: the program's own files without Python, ffmpeg and the
# model, plus update.json (version + runtime id) — see amh_update.py.
if [[ "$LITE" == "1" ]]; then
  UPD="${DIST}/amharic-captions-update-${TARGET}.zip"
  rm -f "$UPD"
  RID="$(python3 "$ROOT/amh_update.py" runtime-id "$RT")"
  [[ "$RID" =~ ^[0-9a-f]{16}$ ]] || { echo "[FAIL] runtime id: $RID"; exit 1; }
  # 1.94.69: the installed programs only take an update built on their runtime
  WANT_RID="$(awk -v t="$TARGET" '$1 == t { print $2 }' "$ROOT/tools/runtime-ids.txt")"
  if [[ "$RID" != "$WANT_RID" && "${AMH_RUNTIME_CHANGE:-0}" != "1" ]]; then
    echo "[FAIL] runtime id $RID, expected $WANT_RID (tools/runtime-ids.txt): a Python package changed" >&2
    echo "       and one-tap updates would fail for every user. Check tools/runtime-pins/$TARGET.txt." >&2
    exit 1
  fi
  UVER="$(grep -o 'ExtensionBundleVersion="[^"]*"' "${BUILD_DIR}/${NAME}/CSXS/manifest.xml" | head -1 | sed 's/[^"]*"//;s/"//')"
  printf '{"version": "%s", "target": "%s", "runtime_id": "%s"}\n' "$UVER" "$TARGET" "$RID" > "${BUILD_DIR}/update.json"
  (
    cd "${BUILD_DIR}/${NAME}"
    zip -r -q "$UPD" . -x "runtime/python/*" "runtime/bin/*" "runtime/model/*" "*.DS_Store"
    cd "${BUILD_DIR}" && zip -q "$UPD" update.json
  ) || { echo "[FAIL] update package"; exit 1; }
  unzip -l "$UPD" | grep -q " update.json$" || { echo "[FAIL] update.json missing from $UPD"; exit 1; }
  if unzip -l "$UPD" | grep -qE " runtime/(python|bin|model)/"; then echo "[FAIL] $UPD contains Python/ffmpeg/model"; exit 1; fi
  echo "  [ok] update package $(du -sh "$UPD" | cut -f1) (runtime $RID)"
fi
echo "== wrote $ZIP ($(du -sh "$ZIP" | cut -f1)) =="
