# build_win.ps1
param(
    [switch]$AllowDegraded,
    # -Lite: leave the model out of the zip (~540 MB smaller). The panel and the
    # SRT maker download it once, resumably, from -ModelSource (see
    # tools/MODEL_HOSTING.md). Without -Lite the model is bundled as before.
    [switch]$Lite,
    [string[]]$ModelSource = @()
)
#
# Windows assemble + zip step (equivalent of tools/build.sh for win-x64).
#
# First prepare the relocatable runtime ON Windows under Git-Bash / WSL:
#   bash tools/prepare_python.sh
# (this fetches a relocatable CPython + ctranslate2/numpy/soundfile + ffmpeg.exe
# into tools/stage/win-x64)
#
# Then assemble + zip here:
#   powershell -ExecutionPolicy Bypass -File tools\build_win.ps1
#
# Steps:
#   1. verify Windows x64
#   2. copy the staged relocatable python/ + ffmpeg.exe
#   3. copy the CT2 int8 model + ethio_srt.py + amh_mel.py into runtime/
#   4. copy the shared panel/ + zip into dist/
#
# Requires: 7-Zip or tar for zipping (built-in tar works on Win10+).

$ErrorActionPreference = "Stop"
$ROOT   = $PSScriptRoot | Split-Path -Parent   # project root (parent of tools)
$STAGE  = Join-Path $ROOT "tools\stage"
$TARGET = "win-x64"
$TGT    = Join-Path $STAGE $TARGET

# ---- 1. verify windows x64 ------------------------------------------------
Write-Host "== assembling zip for target: $TARGET =="
if ($env:PROCESSOR_ARCHITECTURE -in @("AMD64","x86_64")) {
    Write-Host "  [ok] Windows x64 detected"
} else {
    Write-Host "  [FAIL] unsupported arch: $env:PROCESSOR_ARCHITECTURE (need x64)"; exit 1
}

# ---- 2. staged python + ffmpeg --------------------------------------------
$PYDIR = Join-Path $TGT "python"
if (-not (Test-Path (Join-Path $PYDIR "python.exe"))) {
    Write-Host "  [FAIL] staged relocatable python not found. Run: bash tools/prepare_python.sh"; exit 1
}
$FF = Join-Path $TGT "ffmpeg.exe"
if (-not (Test-Path $FF)) {
    Write-Host "  [FAIL] staged ffmpeg.exe not found. Run: bash tools/prepare_python.sh"; exit 1
}

# ---- 3. assemble -----------------------------------------------------------
$BUILD  = Join-Path $env:TEMP "amh_build_$([guid]::NewGuid().ToString('N'))"
$BNAME  = Join-Path $BUILD "com.amharic.captions"
New-Item -ItemType Directory -Force -Path (Join-Path $BNAME "runtime\bin") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $BNAME "runtime\python") | Out-Null
if ($AllowDegraded) {
    Set-Content -Path (Join-Path $BUILD "DEGRADED_BUILD.txt") -Value "LOCAL/TEST DEGRADED BUILD - optional ML assets may be absent; NOT FOR RELEASE."
}

# model - prefer the CTranslate2 INT8 model (tools/stage/model-ct2-int8),
# fall back to fp16/fp32. Never ships torch at runtime.
$ModelSrc = Join-Path $STAGE "model-ct2-int8"
if (Test-Path (Join-Path $ModelSrc "model_meta.json")) {
    Write-Host "  [model] CTranslate2 int8"
} elseif ($AllowDegraded -and (Test-Path (Join-Path $STAGE "model-fp16\config.json"))) {
    $ModelSrc = Join-Path $STAGE "model-fp16"
    Write-Host "  [model] fp16 source (degraded build)"
} elseif ($AllowDegraded -and (Test-Path (Join-Path $ROOT "ethio-asr\config.json"))) {
    $ModelSrc = Join-Path $ROOT "ethio-asr"
    Write-Host "  [model] fp32 source (degraded build)"
} else {
    Write-Host "  [FAIL] production CTranslate2 int8 model is missing"; exit 1
}
# Model lock: never package an unapproved model by accident (a stale local
# conversion once replaced the approved Hohe model: 47% vs 34% WER).
$LockFile = Join-Path $ROOT "tools\model.lock"
$ModelBin = Join-Path $ModelSrc "model.bin"
if ((Test-Path $LockFile) -and (Test-Path $ModelBin)) {
    $want = (Get-Content $LockFile | Where-Object { $_ -match '^[0-9a-f]{64}$' } | Select-Object -First 1)
    $have = (Get-FileHash -Algorithm SHA256 $ModelBin).Hash.ToLower()
    if ($want -and $have -ne $want) {
        if (-not $AllowDegraded) {
            Write-Host "  [FAIL] staged model.bin is not the approved model in tools\model.lock"
            Write-Host "         have $have"
            Write-Host "         want $want"
            exit 1
        }
        Write-Host "  [warn] unapproved model.bin (degraded build only)"
    } else {
        Write-Host "  [ok] model.bin matches tools\model.lock"
    }
}
# "a,b" from a workflow (powershell -File passes one string): several sources
$ModelSource = @($ModelSource | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
if ($Lite -and $ModelSource.Count -eq 0) {
    Write-Host "  [FAIL] -Lite needs at least one -ModelSource URL (where customers download the model)"; exit 1
}
if (-not $Lite) {
    Copy-Item $ModelSrc (Join-Path $BNAME "runtime\model") -Recurse
} else {
    Write-Host "  [lite] model NOT bundled; downloaded on first use from: $($ModelSource -join ', ')"
}
# Model manifest (sizes + SHA-256 + download sources) in every build: lite
# downloads from it, full uses it to spot a stale carried-forward model.
if (Test-Path (Join-Path $ModelSrc "model.bin")) {   # degraded fp16/fp32 builds have none
    $ManifestArgs = @("$ROOT\tools\make_model_manifest.py", $ModelSrc, "--out", (Join-Path $BNAME "runtime\model_manifest.json"))
    foreach ($s in $ModelSource) { $ManifestArgs += @("--source", $s) }
    & (Join-Path $PYDIR "python.exe") @ManifestArgs
    if ($LASTEXITCODE -ne 0) { Write-Host "  [FAIL] could not write model_manifest.json"; exit 1 }
}

# scripts
Copy-Item "$ROOT\ethio_srt.py" (Join-Path $BNAME "runtime\ethio_srt.py")
Copy-Item "$ROOT\amh_mel.py" (Join-Path $BNAME "runtime\amh_mel.py")
Copy-Item "$ROOT\ctc_beam.py" (Join-Path $BNAME "runtime\ctc_beam.py")
Copy-Item "$ROOT\amh_correct.py" (Join-Path $BNAME "runtime\amh_correct.py")
Copy-Item "$ROOT\amh_decode.py" (Join-Path $BNAME "runtime\amh_decode.py")
# Standalone SRT maker (no Premiere/After Effects needed) + shared licensing.
Copy-Item "$ROOT\amh_license.py" (Join-Path $BNAME "runtime\amh_license.py")
Copy-Item "$ROOT\amh_standalone.py" (Join-Path $BNAME "runtime\amh_standalone.py")
Copy-Item "$ROOT\amh_model.py" (Join-Path $BNAME "runtime\amh_model.py")
Copy-Item "$ROOT\amh_update.py" (Join-Path $BNAME "runtime\amh_update.py")
# Caption styles (1.11): the style drawer + the Amharic fonts it uses (OFL).
Copy-Item "$ROOT\amh_styles.py" (Join-Path $BNAME "runtime\amh_styles.py")
New-Item -ItemType Directory -Force (Join-Path $BNAME "runtime\fonts") | Out-Null
Copy-Item "$ROOT\tools\fonts\*.ttf", "$ROOT\tools\fonts\OFL*.txt", "$ROOT\tools\fonts\FONTLOG*.txt", "$ROOT\tools\fonts\TRADEMARKS*.md", "$ROOT\tools\fonts\*.json" (Join-Path $BNAME "runtime\fonts")


# Amharic word-LM (glue-word resegmentation). Built offline by tools/build_lm.py.
if (Test-Path "$ROOT\tools\lm\amh_lm.json.gz") {
    Copy-Item "$ROOT\amh_lm.py" (Join-Path $BNAME "runtime\amh_lm.py")
    Copy-Item "$ROOT\tools\lm\amh_lm.json.gz" (Join-Path $BNAME "runtime\amh_lm.json.gz")
    # The word-aware decoder's language model (tools/build_word_lm.py).
    Copy-Item "$ROOT\amh_wordlm.py" (Join-Path $BNAME "runtime\amh_wordlm.py") -ErrorAction Stop
    Copy-Item "$ROOT\tools\lm\amh_words.lm" (Join-Path $BNAME "runtime\amh_words.lm") -ErrorAction Stop
    Write-Host "  [ok] amh_lm.py + amh_lm.json.gz + amh_wordlm.py + amh_words.lm"
} else {
    if (-not $AllowDegraded) { Write-Host "  [FAIL] Amharic word-LM missing (use -AllowDegraded only for a non-release build)"; exit 1 }
    Write-Host "  [warn] tools\lm\amh_lm.json.gz missing - word-LM disabled"
}

# Silero VAD (onnx) - speech-gap detector. Omitted if tools/vad/silero_vad.onnx
# hasn't been staged; ethio_srt.py then degrades to whole-clip transcribing.
if (Test-Path "$ROOT\tools\vad\silero_vad.onnx") {
    Copy-Item "$ROOT\tools\vad\silero_vad.onnx" (Join-Path $BNAME "runtime\silero_vad.onnx")
    Copy-Item "$ROOT\amh_vad.py" (Join-Path $BNAME "runtime\amh_vad.py")
    Write-Host "  [ok] silero_vad.onnx + amh_vad.py"
    # Clean silence: where a pause really is (its own, newer Silero - MIT)
    foreach ($f in @("tools\vad\silero_vad6.onnx", "tools\vad\silero_vad6.LICENSE.txt", "amh_pauses.py")) {
        Copy-Item "$ROOT\$f" (Join-Path $BNAME "runtime")
    }
    Write-Host "  [ok] silero_vad6.onnx + amh_pauses.py"
} else {
    if (-not $AllowDegraded) { Write-Host "  [FAIL] Silero VAD model missing (use -AllowDegraded only for a non-release build)"; exit 1 }
    Write-Host "  [warn] tools\vad\silero_vad.onnx missing - VAD disabled (whole-clip transcribe)"
}

# ffmpeg + python
Copy-Item $FF (Join-Path $BNAME "runtime\bin\ffmpeg.exe")
# NOTE: must copy the CONTENTS of $PYDIR (trailing `\*`), NOT the dir itself.
# Copy-Item -Recurse of a dir into a pre-created target dir nests it as
# runtime\python\python\... so the panel's runtime check fails on Windows.
Copy-Item (Join-Path $PYDIR "*") (Join-Path $BNAME "runtime\python") -Recurse
# 1.94.79: the Visual C++ runtime files ctranslate2 / onnxruntime need
# (Python ships only vcruntime140*.dll). In runtime\vcrt, not runtime\python:
# a one-tap update brings everything in runtime\ except python, bin and model,
# so installed programs get them too. The engine adds the folder to the DLL
# search (ethio_srt.py, amh_vad.py, app\amh_faces.py).
$VCRT = Join-Path $BNAME "runtime\vcrt"
New-Item -ItemType Directory -Force $VCRT | Out-Null
foreach ($dll in @("msvcp140.dll", "msvcp140_1.dll")) {
    $src = Join-Path $env:SystemRoot ("System32\" + $dll)
    if (-not (Test-Path $src)) { throw "$dll not found on the build machine (Visual C++ Redistributable x64)" }
    Copy-Item $src (Join-Path $VCRT $dll)
}
Write-Host "  [ok] runtime\vcrt: msvcp140.dll, msvcp140_1.dll"

# ---- 3a. trim the bundled Python to runtime-only files ---------------------
# Mirrors tools/build.sh step 1b, plus Windows/pip extras that are never
# imported at runtime:
#   include/ libs/ Scripts/   headers, import libs, console shims (Scripts\
#                             also held duplicate onnxruntime DLLs)
#   tcl/, tkinter, idlelib, turtle*, ensurepip, venv, lib2to3, pydoc_data, test
#   _test*.pyd                CPython's own C test modules
#   sympy, mpmath             onnxruntime install deps, unused for inference
#   site-packages tests dirs  package self-tests (numpy.testing is kept)
$PYOUT = Join-Path $BNAME "runtime\python"
$LIBR  = Join-Path $PYOUT "Lib"
$SITE  = Join-Path $LIBR "site-packages"
$Trim = @(
    (Join-Path $PYOUT "include"), (Join-Path $PYOUT "libs"), (Join-Path $PYOUT "Scripts"),
    (Join-Path $PYOUT "tcl"),
    (Join-Path $LIBR "ensurepip"), (Join-Path $LIBR "idlelib"), (Join-Path $LIBR "lib2to3"),
    (Join-Path $LIBR "pydoc_data"), (Join-Path $LIBR "tkinter"), (Join-Path $LIBR "turtledemo"),
    (Join-Path $LIBR "venv"), (Join-Path $LIBR "test"), (Join-Path $LIBR "turtle.py"),
    (Join-Path $SITE "sympy"), (Join-Path $SITE "mpmath"), (Join-Path $SITE "isympy.py"),
    (Join-Path $SITE "__pycache__\isympy.cpython-311.pyc"), (Join-Path $PYOUT "share")
)
foreach ($p in $Trim) { if (Test-Path $p) { Remove-Item -Recurse -Force $p } }
Get-ChildItem (Join-Path $PYOUT "DLLs") -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^(_tkinter\.pyd|tcl.*\.dll|tk.*\.dll|_test.*\.pyd|_ctypes_test\.pyd)$' } |
    Remove-Item -Force
Get-ChildItem $SITE -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^(sympy|mpmath)-.*\.dist-info$' } |
    Remove-Item -Recurse -Force
Get-ChildItem $SITE -Directory -Recurse -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -in @('tests', 'testdata') } |
    Sort-Object { $_.FullName.Length } -Descending |
    ForEach-Object { if (Test-Path $_.FullName) { Remove-Item -Recurse -Force $_.FullName } }
Write-Host "  [ok] python trimmed"

# ship the license-relevant modules compiled, not readable (with the BUNDLED
# python: a .pyc only loads in the same Python version) — tools/compile_runtime.py
& (Join-Path $PYOUT "python.exe") -E -s (Join-Path $ROOT "tools\compile_runtime.py") (Join-Path $BNAME "runtime")
if ($LASTEXITCODE -ne 0) { throw "compiling the engine failed" }

# shared panel (developer tests are not shipped to customers)
Copy-Item "$ROOT\panel\*" $BNAME -Recurse
$PanelTests = Join-Path $BNAME "test"
if (Test-Path $PanelTests) { Remove-Item -Recurse -Force $PanelTests }
# Local design-review scratch (_preview*) must never ship.
Get-ChildItem $BNAME -Filter "_preview*" -Recurse -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force

# desktop app for CapCut / DaVinci users (the panel in its own window, app\)
$APPDST = Join-Path $BNAME "app"
New-Item -ItemType Directory -Force $APPDST | Out-Null
foreach ($f in @("amh_app.py", "node_shim.js", "app_mode.js", "app.css", "studio_core.js", "studio.js", "studio_script.js", "studio_cuts.js", "studio_edit_core.js", "studio_edit.js", "studio_subs.js", "capcut_core.js", "studio_capcut.js", "davinci_core.js", "davinci_drt.js", "studio_davinci.js", "amh_davinci.lua", "studio_dvlink.js", "amh_dvlink.lua", "amh_dvlink.py", "capcut_new.json", "amh.ico", "amh_ac.ico")) {
    Copy-Item (Join-Path $ROOT "app\$f") (Join-Path $APPDST $f)
}
# the live caption-style preview (JASSUB = libass in WebAssembly; licenses in app\vendor\NOTICE.txt)
Copy-Item -Recurse (Join-Path $ROOT "app\vendor") (Join-Path $APPDST "vendor")
# the face finder (1.63): its script and the MIT face model (app\faces\LICENSE)
Copy-Item (Join-Path $ROOT "app\amh_faces.py") (Join-Path $APPDST "amh_faces.py")
# two cameras, one talk (1.95.24)
Copy-Item (Join-Path $ROOT "app\amh_sync.py") (Join-Path $APPDST "amh_sync.py")
# CapCut opens the project we made by itself (Windows)
Copy-Item (Join-Path $ROOT "app\amh_ccopen.py") (Join-Path $APPDST "amh_ccopen.py")
Copy-Item -Recurse (Join-Path $ROOT "app\faces") (Join-Path $APPDST "faces")
# the voice cleaner (1.95.30): its script and the MIT DeepFilterNet3 model (app\voice\LICENSE)
Copy-Item (Join-Path $ROOT "app\amh_clean.py") (Join-Path $APPDST "amh_clean.py")
Copy-Item -Recurse (Join-Path $ROOT "app\voice") (Join-Path $APPDST "voice")
# the sound effects (1.65): our own, made by tools/make_sfx.py
Copy-Item -Recurse (Join-Path $ROOT "app\sfx") (Join-Path $APPDST "sfx")
# the sample project (1.94.58): Common Voice Amharic (CC0), made by tools/make_sample.py
Copy-Item -Recurse (Join-Path $ROOT "app\sample") (Join-Path $APPDST "sample")
if (-not (Test-Path (Join-Path $SITE "webview"))) { throw "pywebview missing from the bundled python (tools/prepare_python.sh)" }
Write-Host "  [ok] desktop app"
# The released JavaScript without comments/whitespace (names unchanged).
& node (Join-Path $ROOT "tools\minify_panel.mjs") $BNAME
if ($LASTEXITCODE -ne 0) { throw "minifying the panel failed" }

# 1.95.128 "Fix it for me": every engine file with its SHA-256, so a file an
# antivirus removed can be fetched again on its own (amh_update.py repair).
# Before the update package: older installs get the list with an update.
$EVER = ([regex]::Match((Get-Content (Join-Path $BNAME "CSXS\manifest.xml") -Raw), 'ExtensionBundleVersion="([^"]+)"')).Groups[1].Value
& (Join-Path $PYOUT "python.exe") -E -s "$ROOT\tools\make_engine_manifest.py" (Join-Path $BNAME "runtime") $EVER $TARGET
if ($LASTEXITCODE -ne 0) { throw "the engine list failed" }

# 1.80 one-tap update: the program's own files without Python, ffmpeg and the
# model (~15 MB instead of 110), plus update.json (version + runtime id: a
# package built on another Python / packages / ffmpeg is refused by
# amh_update.py and the customer gets the full installer instead).
if ($Lite) {
    $UPDDIR = Join-Path $BUILD "update-pkg"
    New-Item -ItemType Directory -Force $UPDDIR | Out-Null
    Get-ChildItem $BNAME -Force | ForEach-Object {
        if ($_.Name -ne "runtime") { Copy-Item $_.FullName (Join-Path $UPDDIR $_.Name) -Recurse -Force }
    }
    New-Item -ItemType Directory -Force (Join-Path $UPDDIR "runtime") | Out-Null
    Get-ChildItem (Join-Path $BNAME "runtime") -Force | Where-Object { $_.Name -notin @("python", "bin", "model") } |
        ForEach-Object { Copy-Item $_.FullName (Join-Path $UPDDIR ("runtime\" + $_.Name)) -Recurse -Force }
    $RID = (& (Join-Path $PYOUT "python.exe") -E -s "$ROOT\amh_update.py" runtime-id (Join-Path $BNAME "runtime")).Trim()
    if ($LASTEXITCODE -ne 0 -or $RID -notmatch '^[0-9a-f]{16}$') { throw "runtime id failed: $RID" }
    # 1.94.69: the installed programs only take an update built on their runtime
    $WANT = ((Get-Content (Join-Path $ROOT "tools\runtime-ids.txt")) | Where-Object { $_ -match ("^" + $TARGET + " ") } | ForEach-Object { ($_ -split " ")[1] }) | Select-Object -First 1
    if ($RID -ne $WANT -and $env:AMH_RUNTIME_CHANGE -ne "1") {
        throw "runtime id $RID, expected $WANT (tools\runtime-ids.txt): a Python package changed and one-tap updates would fail for every user. Check tools\runtime-pins\$TARGET.txt."
    }
    $UVER = ([regex]::Match((Get-Content (Join-Path $BNAME "CSXS\manifest.xml") -Raw), 'ExtensionBundleVersion="([^"]+)"')).Groups[1].Value
    Set-Content -Path (Join-Path $UPDDIR "update.json") -Value ('{"version": "' + $UVER + '", "target": "' + $TARGET + '", "runtime_id": "' + $RID + '"}') -Encoding ascii
    $UPD = Join-Path $ROOT "dist\amharic-captions-update-$TARGET.zip"
    New-Item -ItemType Directory -Force -Path (Join-Path $ROOT "dist") | Out-Null
    if (Test-Path $UPD) { Remove-Item -Force $UPD }
    $names = @(Get-ChildItem $UPDDIR -Force | ForEach-Object { $_.Name })
    Push-Location $UPDDIR
    & "$env:SystemRoot\System32\tar.exe" -a -c -f $UPD @names
    $tarExit = $LASTEXITCODE
    Pop-Location
    if ($tarExit -ne 0 -or -not (Test-Path $UPD)) { throw "update package zip failed" }
    Write-Host ("  [ok] update package " + [math]::Round((Get-Item $UPD).Length / 1MB, 1) + " MB (runtime $RID)")
}

# one-click installer (shipped at zip root, next to the extension folder)
$INST = Join-Path $ROOT "tools\installers"

function Assert-CrlOnly([string]$Path, [string]$What) {
    $raw = [System.IO.File]::ReadAllBytes($Path)
    $bareLf = 0; $bareCr = 0; $i = 0
    while ($i -lt $raw.Length) {
        if ($raw[$i] -eq 13 -and $i + 1 -lt $raw.Length -and $raw[$i+1] -eq 10) {
            $i += 2; continue                                      # valid CRLF pair
        }
        if ($raw[$i] -eq 13) { $bareCr++ } elseif ($raw[$i] -eq 10) { $bareLf++ }
        elseif ($raw[$i] -lt 32 -and $raw[$i] -ne 9) {
            # A stray control byte (e.g. an escaped "\a" that became BEL) turns a
            # path like runtime\amh_... into garbage that cmd passes on silently.
            Write-Host "  [FAIL] $What contains control byte 0x$('{0:X2}' -f $raw[$i]) at offset $i."
            exit 1
        }
        $i++
    }
    if ($bareLf -gt 0 -or $bareCr -gt 0) {
        Write-Host "  [FAIL] $What has $bareLf LF and $bareCr bare-CR ending(s); cmd.exe will mis-parse it ('.. was unexpected at this time'). Fix the endings (git attr: *.cmd text eol=crlf)."
        exit 1
    }
    Write-Host "  [ok] $What (CRLF validated)"
}

Assert-CrlOnly (Join-Path $INST "Install.cmd")    "Install.cmd"
Copy-Item (Join-Path $INST "Install.cmd") (Join-Path $BUILD "Install.cmd")
# Repair.cmd: a one-click fix for the antivirus/incomplete-unzip "DLL load
# failed" crash (Install.cmd's smoke test points customers at it). It lives in
# a Troubleshooting folder, not beside Install.cmd: two .cmd files at the top
# left new customers unsure which one to run.
Assert-CrlOnly (Join-Path $INST "Repair.cmd")     "Repair.cmd"
New-Item -ItemType Directory -Force -Path (Join-Path $BUILD "Troubleshooting") | Out-Null
Copy-Item (Join-Path $INST "Repair.cmd") (Join-Path $BUILD "Troubleshooting\Repair.cmd")
Assert-CrlOnly (Join-Path $INST "Make Amharic Captions.cmd") "Make Amharic Captions.cmd"
# Inside the extension folder, so Install.cmd's copy carries it and the
# desktop shortcut can point at the installed runtime.
Copy-Item -LiteralPath (Join-Path $INST "Make Amharic Captions.cmd") (Join-Path $BNAME "Make Amharic Captions.cmd")
# One friendly page at the zip root: what to do, in Amharic and English.
# (verify_win.cmd / VERIFY.md stay in tools/installers for support use only;
# they are not shipped to customers.)
Copy-Item -LiteralPath (Join-Path $INST "START HERE.html") (Join-Path $BUILD "START HERE.html")
Write-Host "  [ok] START HERE.html"

# ---- 3b. licences + third-party notices ------------------------------------
# Mirrors tools/build.sh step 2c. The bundled ffmpeg.exe is a GPL build, so the
# licence text and the written offer for corresponding source MUST accompany
# it. Shipped inside the extension folder (com.amharic.captions\legal), so it
# travels with the installed ffmpeg without cluttering the zip root.
$LICSRC = Join-Path $ROOT "tools\licenses"
$LICDST = Join-Path $BNAME "legal"
New-Item -ItemType Directory -Force -Path $LICDST | Out-Null
foreach ($f in @("COPYING.GPLv2.txt", "COPYING.GPLv3.txt", "COPYING.LGPLv2.1.txt", "WRITTEN-OFFER.txt")) {
    Copy-Item (Join-Path $LICSRC $f) (Join-Path $LICDST $f)
}
# Generated from the staged artefacts, so the notice always describes the
# ffmpeg actually in this zip. Hard-fails on a nonfree binary.
# Use the staged, relocatable interpreter rather than PATH. On Windows,
# `Get-Command python` can resolve the Microsoft Store shim, which exits
# without running Python and used to make notice generation fail after the
# runtime had already been assembled.
$pyPath = Join-Path $PYDIR "python.exe"
if (-not (Test-Path $pyPath)) {
    $py = Get-Command py.exe -ErrorAction SilentlyContinue
    if (-not $py) { $py = Get-Command python.exe -ErrorAction SilentlyContinue }
    if (-not $py) { Write-Host "  [FAIL] no usable Python interpreter; cannot generate THIRD-PARTY-NOTICES.md"; exit 1 }
    $pyPath = $py.Source
}
& $pyPath (Join-Path $LICSRC "gen_notices.py") `
    --ffmpeg  (Join-Path $BNAME "runtime\bin\ffmpeg.exe") `
    --runtime (Join-Path $BNAME "runtime") `
    --target  $TARGET `
    --out     (Join-Path $LICDST "THIRD-PARTY-NOTICES.md")
if ($LASTEXITCODE -ne 0) { Write-Host "  [FAIL] gen_notices.py failed"; exit 1 }
Write-Host "  [ok] legal\ (GPL text + written offer + third-party notices)"

# EULA / privacy / refund travel in the same legal folder (also on the website
# and behind the panel's Terms link).
$LEGAL = Join-Path $ROOT "tools\legal"
foreach ($f in @("EULA.txt", "PRIVACY.txt", "REFUND.txt")) {
    $src = Join-Path $LEGAL $f
    if (-not (Test-Path $src)) { Write-Host "  [FAIL] missing legal document: $src"; exit 1 }
    Copy-Item $src (Join-Path $LICDST $f)
}
Write-Host "  [ok] EULA.txt + PRIVACY.txt + REFUND.txt in legal\"

# ---- 4. zip ----------------------------------------------------------------
$ZIP = Join-Path $ROOT ("dist\amharic-captions-$TARGET" + $(if ($Lite) { "-lite" } else { "" }) + ".zip")
New-Item -ItemType Directory -Force -Path (Join-Path $ROOT "dist") | Out-Null
if (Test-Path $ZIP) { Remove-Item -Force $ZIP }

# The customer sees three things: the guide, the installer, the extension.
$ZipEntries = @("START HERE.html", "Install.cmd", "com.amharic.captions", "Troubleshooting")
if (Test-Path (Join-Path $BUILD "DEGRADED_BUILD.txt")) { $ZipEntries += "DEGRADED_BUILD.txt" }
# Never 7z: GitHub's hosted runner may expose a 7z command that exits without
# producing the requested archive (the job then reported a ZIP that was not on
# disk). Prefer Windows' built-in bsdtar (Win10 1803+): unlike Windows
# PowerShell 5.1's Compress-Archive it writes spec-compliant forward-slash entry
# names. Compress-Archive with retries remains the fallback; the size check
# below catches a missing archive either way.
$zipped = $false
if (Test-Path "$env:SystemRoot\System32\tar.exe") {
    Push-Location $BUILD
    & "$env:SystemRoot\System32\tar.exe" -a -c -f $ZIP @ZipEntries
    $tarExit = $LASTEXITCODE
    Pop-Location
    if ($tarExit -eq 0) { $zipped = $true } else { Write-Host "  [warn] tar.exe zip failed ($tarExit); falling back to Compress-Archive" }
}
if (-not $zipped) {
    for ($attempt = 1; $attempt -le 5; $attempt++) {
        try {
            if (Test-Path $ZIP) { Remove-Item -Force $ZIP -ErrorAction SilentlyContinue }
            Compress-Archive -Path ($ZipEntries | ForEach-Object { Join-Path $BUILD $_ }) -DestinationPath $ZIP -CompressionLevel Optimal
            break
        } catch {
            if ($attempt -eq 5) { throw }
            Start-Sleep -Seconds (2 * $attempt)
        }
    }
}
if (-not (Test-Path -LiteralPath $ZIP) -or (Get-Item -LiteralPath $ZIP).Length -le 0) {
    throw "compression produced no usable archive: $ZIP"
}
Remove-Item -Recurse -Force $BUILD
Write-Host "== wrote $ZIP =="
