@echo off
setlocal EnableExtensions EnableDelayedExpansion

rem ============================================================
rem  Window-keeping bootstrap:
rem  If run interactively (double-click), relaunch under
rem  "cmd /k" so the window stays open at the end instead of
rem  flashing and vanishing. Silent mode still runs and exits
rem  and passes the real exit code back to the caller.
rem ============================================================

if /I "%~1"=="/keepopen" goto :main
if /I "%~1"=="/silent" (
    cmd /c call "%~f0" /keepopen /silent
    exit /b !errorlevel!
)
cmd /k call "%~f0" /keepopen
exit /b 0

rem The "cmd /k" or "cmd /c" instance lands here with the original
rem user argument (for example /silent) passed along as argument 2.

:main

title Amharic Captions Pro - Installer
color 07

rem ============================================================
rem  Amharic Captions - Premiere Pro CEP Installer (Windows)
rem ============================================================
rem
rem  Usage:
rem    Install.cmd            interactive (default)
rem    Install.cmd /silent    no pauses, no popups (IT provisioning)
rem
rem  This installer:
rem    - copies com.amharic.captions into your Adobe CEP folder
rem        %APPDATA%\Adobe\CEP\extensions
rem    - enables the CSXS PlayerDebugMode registry keys
rem    - installs atomically: a fresh copy is built in a staging
rem      folder and verified first, then swapped into place. A
rem      failed run can never leave a broken half-install.
rem    - keeps the previous version as a one-step rollback copy in
rem      %APPDATA%\Adobe\CEP (next to the extensions folder, not
rem      inside it, so Premiere never scans the backup as a second
rem      copy of the panel). Staging and rollback names are unique
rem      per run, so a locked leftover folder never causes a failure.
rem    - verifies key files and the file count, and always writes
rem      a log to  %TEMP%\amharic-captions-install.log
rem
rem  No administrator rights are needed. Double-click and follow the
rem  friendly prompts. On any problem you get a loud red screen, a
rem  popup dialog and the log path, so a failure is never silent.
rem
rem  Exit codes (also recorded in the log):
rem   0 success
rem   1 extension folder missing next to this file
rem   2 manifest.xml missing in the source
rem   3 index.html missing in the source
rem   4 could not create the Adobe CEP folder
rem   5 copy to the staging folder failed
rem   6 staged copy failed verification
rem   7 could not swap versions (previous version preserved)
rem   8 final verification failed after the swap (rare)
rem
rem  IMPORTANT: keep this file ASCII-only with no exclamation marks
rem  in any echoed text (delayed expansion is on). Non-ASCII bytes
rem  can be misread on some code pages, which makes the installer
rem  silently do nothing. Save it with Windows (CRLF) line endings.
rem
rem  IMPORTANT: inside any parenthesized block, never echo an
rem  unquoted percent variable that holds a path. Use the delayed
rem  form or quote it, because a path can contain a closing
rem  parenthesis and that ends the block early.
rem ============================================================

echo Starting Amharic Captions Pro installer...

set "NAME=com.amharic.captions"
set "LOG=%TEMP%\amharic-captions-install.log"

> "%LOG%" echo ================================================
>> "%LOG%" echo Amharic Captions Installer
>> "%LOG%" echo ================================================
>> "%LOG%" echo Start: %date% %time%
>> "%LOG%" echo User:  %USERNAME%
>> "%LOG%" echo CMD:   "%~f0"

rem If the window flashed closed and no log file exists, Windows or
rem an antivirus blocked this script before it could run. Fix that
rem by right-clicking the downloaded zip, Properties, Unblock, then
rem Extract All, and running Install.cmd from the extracted folder.

rem ------------------------------------------------------------
rem Options
rem ------------------------------------------------------------

set "SILENT=0"
if /I "%~1"=="/silent" set "SILENT=1"
if /I "%~2"=="/silent" set "SILENT=1"

set "PAUSE=pause"
if "!SILENT!"=="1" set "PAUSE=rem"

rem ------------------------------------------------------------
rem Paths (a unique run id means locked leftovers never block us)
rem ------------------------------------------------------------

set "RUN=%RANDOM%"
set "SRC=%~dp0%NAME%"
set "ROOT=%APPDATA%\Adobe\CEP"
set "BASE=%ROOT%\extensions"
set "DEST=%BASE%\%NAME%"
set "STAGE=%ROOT%\%NAME%.staging%RUN%"
set "BACKUP=%ROOT%\%NAME%.old%RUN%"
set "PF86=%ProgramFiles(x86)%"
set "SYS_DEST=%PF86%\Common Files\Adobe\CEP\extensions\%NAME%"

>> "%LOG%" echo Silent: !SILENT!
>> "%LOG%" echo Source: "%SRC%"
>> "%LOG%" echo Destination: "%DEST%"

rem ------------------------------------------------------------
rem Check the source folder (the extension next to this file)
rem ------------------------------------------------------------


if not exist "%SRC%" (
    >> "%LOG%" echo ERROR 1: extension folder missing at "%SRC%"
    call :FAIL 1 "The extension folder was not found next to the installer. Extract the zip you downloaded, then run Install.cmd from the extracted folder."
    exit /b 1
)

if not exist "%SRC%\CSXS\manifest.xml" (
    >> "%LOG%" echo ERROR 2: manifest.xml missing at "%SRC%\CSXS\manifest.xml"
    call :FAIL 2 "The download looks damaged, manifest.xml is missing. Re-download the zip and extract it again before running Install.cmd."
    exit /b 2
)

if not exist "%SRC%\index.html" (
    >> "%LOG%" echo ERROR 3: index.html missing at "%SRC%\index.html"
    call :FAIL 3 "The download looks damaged, index.html is missing. Re-download the zip and extract it again before running Install.cmd."
    exit /b 3
)

>> "%LOG%" echo [OK] Extension files found.
>> "%LOG%" echo Source files verified

set "DEGRADED=0"
rem A lite package ships runtime\model_manifest.json instead of the model;
rem the panel downloads the model once into a per-user folder.
set "LITE=0"
if not exist "%SRC%\runtime\model\model.bin" if exist "%SRC%\runtime\model_manifest.json" set "LITE=1"
if exist "%~dp0DEGRADED_BUILD.txt" (
    set "DEGRADED=1"
    echo [WARNING] Explicit local/test degraded build - optional ML assets may be absent.
    >> "%LOG%" echo WARNING: DEGRADED_BUILD.txt present; not for release
)

if "!DEGRADED!"=="0" (
    if not exist "%SRC%\runtime\model\model.bin" if "!LITE!"=="0" (
        >> "%LOG%" echo ERROR 6: source package missing AI model
        call :FAIL 6 "This archive is incomplete because its AI model is missing. Do not install it; download the archive again."
        exit /b 6
    )
    if not exist "%SRC%\runtime\python\python.exe" (
        >> "%LOG%" echo ERROR 6: source package missing Python runtime
        call :FAIL 6 "This archive is incomplete because its Python runtime is missing. Do not install it; download the archive again."
        exit /b 6
    )
    for %%F in (amh_lm.py amh_lm.json.gz amh_vad.py silero_vad.onnx) do (
        if not exist "%SRC%\runtime\%%F" (
            >> "%LOG%" echo ERROR 6: source package missing %%F
            call :FAIL 6 "This archive is incomplete because a required caption feature is missing. Do not install it; download the archive again."
            exit /b 6
        )
    )
) else (
    if not exist "%SRC%\runtime\model\model.bin" if not exist "%SRC%\runtime\model\model_meta.json" if not exist "%SRC%\runtime\model\config.json" (
        >> "%LOG%" echo ERROR 6: degraded source package missing model
        call :FAIL 6 "This degraded archive is missing its model. Do not install it; rebuild the archive."
        exit /b 6
    )
    if not exist "%SRC%\runtime\python\python.exe" (
        >> "%LOG%" echo ERROR 6: degraded source package missing Python runtime
        call :FAIL 6 "This degraded archive is missing its Python runtime. Do not install it; rebuild the archive."
        exit /b 6
    )
)

rem ------------------------------------------------------------
rem Read the version from the manifest for display. The attribute
rem can sit anywhere on a line with other attributes, so drop the
rem quotes, cut everything up to the attribute name, then take the
rem first token after it.
rem ------------------------------------------------------------

rem (The previous quote-stripping parser had an odd number of quotes, so cmd
rem read the later > as a redirect, skipped the block and always showed
rem "vunknown". An XML read is exact; the path travels in an env var.)
set "VER=unknown"
set "AMH_MANIFEST=%SRC%\CSXS\manifest.xml"
for /f "delims=" %%V in ('powershell -NoProfile -ExecutionPolicy Bypass -Command "([xml](Get-Content -LiteralPath $env:AMH_MANIFEST -Raw)).ExtensionManifest.ExtensionBundleVersion" 2^>nul') do set "VER=%%V"
if "!VER!"=="" set "VER=unknown"
>> "%LOG%" echo Version: !VER!

rem ------------------------------------------------------------
rem Welcome (after the package checks, so a not-extracted zip fails
rem straight away instead of after the welcome screen)
rem ------------------------------------------------------------

if "!SILENT!"=="0" (
    echo.
    echo ================================================
    echo     AMHARIC CAPTIONS PRO  -  INSTALLER   v!VER!
    echo ================================================
    echo.
    echo This installs Amharic Captions Pro for Premiere Pro and
    echo After Effects 2022 or newer, plus the Make Amharic
    echo Captions tool for other editors. It takes about a
    echo minute and needs no administrator rights.
    echo.
    echo Press any key to start.
    echo.
    %PAUSE%
)

rem ------------------------------------------------------------
rem Warn if an old system-wide copy would override this one
rem ------------------------------------------------------------

if exist "%SYS_DEST%\CSXS\manifest.xml" (
    color 0E
    echo [NOTE] An older copy is installed in Program Files:
    echo    "%SYS_DEST%"
    echo.
    echo Premiere loads that one before your copy, so it could hide
    echo the new version. If you see an old version after opening
    echo Premiere, delete that folder and reopen Premiere.
    echo.
    >> "%LOG%" echo WARNING: old Program Files copy at "%SYS_DEST%"
)

rem ------------------------------------------------------------
rem Check whether Premiere is running (explains file locks).
rem Filter on the exact process name, and match the whole name
rem with /c so a space does not turn into an OR search.
rem ------------------------------------------------------------

set "WAIT_TRIES=0"
:APPCHECK
set "PP_RUNNING=0"
tasklist /FI "IMAGENAME eq Adobe Premiere Pro.exe" /FO CSV /NH 2>nul | findstr /i /c:"Adobe Premiere Pro.exe" >nul && set "PP_RUNNING=1"
rem After Effects loads the same panel and locks its files the same way.
set "AE_RUNNING=0"
tasklist /FI "IMAGENAME eq AfterFX.exe" /FO CSV /NH 2>nul | findstr /i /c:"AfterFX.exe" >nul && set "AE_RUNNING=1"
set "APP_OPEN=0"
if "!PP_RUNNING!"=="1" set "APP_OPEN=1"
if "!AE_RUNNING!"=="1" set "APP_OPEN=1"
if "!APP_OPEN!"=="1" if "!SILENT!"=="0" if !WAIT_TRIES! LSS 3 (
    set /A WAIT_TRIES+=1
    color 0E
    echo.
    echo [PLEASE CLOSE] Premiere Pro or After Effects is still open.
    echo Close it completely with File, Exit - then press any key here.
    echo.
    pause
    color 07
    goto APPCHECK
)

>> "%LOG%" echo Premiere Pro running: !PP_RUNNING!
>> "%LOG%" echo After Effects running: !AE_RUNNING!

rem ------------------------------------------------------------
rem Create the Adobe CEP folder
rem ------------------------------------------------------------

echo.
echo [1/3] Copying files - this takes about a minute...

if not exist "%BASE%" (
    >> "%LOG%" echo Creating:
    >> "%LOG%" echo    "%BASE%"
    echo.
    mkdir "%BASE%" 2>> "%LOG%"
    if errorlevel 1 (
        >> "%LOG%" echo ERROR 4: could not create "%BASE%"
        call :FAIL 4 "Windows could not create the Adobe CEP folder. Sign in to Windows normally and run the installer again."
        exit /b 4
    )
)

>> "%LOG%" echo [OK] Adobe CEP folder ready.
>> "%LOG%" echo CEP folder ready

rem ------------------------------------------------------------
rem Build the new version in staging first. Nothing is touched in
rem the live folder until this copy is complete and verified.
rem ------------------------------------------------------------

echo.
>> "%LOG%" echo Copying the extension to a staging folder...
>> "%LOG%" echo This may take a moment.
echo.

rem File-by-file output goes to the log; the window stays readable.
robocopy "%SRC%" "%STAGE%" /E /COPY:DAT /R:2 /W:2 /XJ /NFL /NDL /NP >> "%LOG%" 2>&1

set "RC=!errorlevel!"

>> "%LOG%" echo Stage robocopy exit code: !RC!   (0-7 = ok)

if !RC! GTR 7 (
    rmdir /s /q "%STAGE%" 2>nul
    >> "%LOG%" echo ERROR 5: robocopy failed with code !RC!
    call :FAIL 5 "The extension could not be copied to its staging folder, robocopy code !RC!. Close Premiere Pro, make sure disk space is free, then run the installer again."
    exit /b 5
)

>> "%LOG%" echo [OK] Extension copied to staging.

rem A zip unpacked with Windows "Extract All" marks every file as
rem downloaded from the internet, and robocopy keeps that mark. .NET then
rem refuses to load the app window's Python.Runtime.dll, so the CapCut and
rem DaVinci app fell back to the console. Remove the mark from our own
rem copied files only.
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-ChildItem -LiteralPath $env:STAGE -Recurse -File | Unblock-File" >> "%LOG%" 2>&1
>> "%LOG%" echo [OK] Download marks removed from the copied files.

rem ------------------------------------------------------------
rem Verify the staged copy before touching the live folder
rem ------------------------------------------------------------

echo [2/3] Checking the files...

if not exist "%STAGE%\CSXS\manifest.xml" (
    rmdir /s /q "%STAGE%" 2>nul
    >> "%LOG%" echo ERROR 6: staged manifest missing
    call :FAIL 6 "The staged copy is missing manifest.xml. The download is probably incomplete. Re-download and extract the zip again."
    exit /b 6
)

if not exist "%STAGE%\index.html" (
    rmdir /s /q "%STAGE%" 2>nul
    >> "%LOG%" echo ERROR 6: staged index missing
    call :FAIL 6 "The staged copy is missing index.html. The download is probably incomplete. Re-download and extract the zip again."
    exit /b 6
)

set "SRC_N=0"
set "STAGE_N=0"

for /f %%N in ('dir /s /b /a-d "%SRC%" 2^>nul ^| find /c /v ""') do set "SRC_N=%%N"
for /f %%N in ('dir /s /b /a-d "%STAGE%" 2^>nul ^| find /c /v ""') do set "STAGE_N=%%N"

echo.
echo.

>> "%LOG%" echo Source files: !SRC_N!
>> "%LOG%" echo Staged files: !STAGE_N!

if not "!SRC_N!"=="!STAGE_N!" (
    color 0E
    echo [FAIL] Some files were not copied.
    echo The extension is incomplete. Re-unzip the download and try again.
    >> "%LOG%" echo ERROR 6: file count mismatch !SRC_N! vs !STAGE_N!
    rmdir /s /q "%STAGE%" 2>nul
    call :FAIL 6 "The staged copy is incomplete (file count mismatch). Re-download and extract the zip again."
    exit /b 6
)

>> "%LOG%" echo [OK] Staged copy verified.
echo.

rem Lite update over an install that already has the model: keep it, so the
rem customer does not download it again. The panel checks its size against
rem the new manifest and asks for a download only if the model changed.
set "KEPT_MODEL=0"
if "!LITE!"=="1" if exist "%DEST%\runtime\model\model.bin" (
    echo       Keeping your Amharic model - no new download needed.
    robocopy "%DEST%\runtime\model" "%STAGE%\runtime\model" /E /COPY:DAT /R:2 /W:2 /XJ >> "%LOG%" 2>&1
    if exist "%STAGE%\runtime\model\model.bin" set "KEPT_MODEL=1"
)
>> "%LOG%" echo Lite package: !LITE!  kept existing model: !KEPT_MODEL!

rem ------------------------------------------------------------
rem Swap: move the old version aside, move the new one in, verify
rem each step, and restore the previous version if anything fails.
rem ------------------------------------------------------------

>> "%LOG%" echo Installing...
set "HAD_OLD=0"
set "RESTORED=0"

if exist "%DEST%" (
    set "HAD_OLD=1"
    move /Y "%DEST%" "%BACKUP%" >nul 2>&1

    if errorlevel 1 (
        rmdir /s /q "%STAGE%" 2>nul
        >> "%LOG%" echo ERROR 7: could not move old version aside
        if "!PP_RUNNING!"=="1" call :FAIL 7 "Premiere Pro still has the extension open, so the old copy could not be moved aside. Fully quit Premiere using File Exit, then run the installer again."
        if not "!PP_RUNNING!"=="1" call :FAIL 7 "The previous copy could not be moved aside because a file is in use. Close Premiere Pro, After Effects and any folder windows, then run the installer again."
        exit /b 7
    )

    >> "%LOG%" echo [OK] Previous version moved safely to the backup folder.
    >> "%LOG%" echo Backup created: "!BACKUP!"
)

move /Y "%STAGE%" "%DEST%" >nul 2>&1

if errorlevel 1 (
    >> "%LOG%" echo ERROR 7: could not move the new version into place
    set "RESTORED=0"
    if exist "%BACKUP%" (
        move /Y "%BACKUP%" "%DEST%" >nul 2>&1
        if not errorlevel 1 set "RESTORED=1"
    )
    rmdir /s /q "%STAGE%" 2>nul
    if "!RESTORED!"=="1" call :FAIL 7 "The new copy could not be moved into place, so the previous version was restored. Close Premiere Pro and any folder windows, then run the installer again."
    if not "!RESTORED!"=="1" call :FAIL 7 "The new copy could not be moved into place and the automatic restore did not finish. Your previous version is kept safely, the log file shows its path. Send that log to @AmharicCaptionsBot and we will sort it out."
    exit /b 7
)

if not exist "%DEST%\CSXS\manifest.xml" (
    >> "%LOG%" echo ERROR 8: new version missing at the destination
    set "RESTORED=0"
    rmdir /s /q "%DEST%" 2>nul
    if exist "%BACKUP%" (
        move /Y "%BACKUP%" "%DEST%" >nul 2>&1
        if not errorlevel 1 set "RESTORED=1"
    )
    rmdir /s /q "%STAGE%" 2>nul
    if "!RESTORED!"=="1" call :FAIL 8 "The new copy did not appear correctly at the destination, so the previous version was restored. Run the installer once more, it repairs itself cleanly."
    if not "!RESTORED!"=="1" call :FAIL 8 "The new copy did not appear correctly at the destination. The previous version is kept safely, the log file shows its path. Send that log to @AmharicCaptionsBot and we will put it right."
    exit /b 8
)

>> "%LOG%" echo [OK] New version installed.
echo.

rem ------------------------------------------------------------
rem Final verification (the new copy is live now)
rem ------------------------------------------------------------

if not exist "%DEST%\index.html" (
    >> "%LOG%" echo ERROR 8: index.html missing after install
    call :RESTORE
    call :FAIL 8 "The installed copy is incomplete, index.html is missing. Run the installer once more, it repairs itself. If it repeats, send the log to @AmharicCaptionsBot."
    exit /b 8
)

if "!DEGRADED!"=="0" (
    if not exist "%DEST%\runtime\model\model.bin" if "!LITE!"=="0" (
        color 0E
        echo [FAIL] AI model was not copied.
        >> "%LOG%" echo ERROR 8: AI model missing after install
        call :RESTORE
        call :FAIL 8 "The installed copy is missing the AI model. Re-download the archive and contact support if it repeats."
        exit /b 8
    )
) else (
    if not exist "%DEST%\runtime\model\model.bin" if not exist "%DEST%\runtime\model\model_meta.json" if not exist "%DEST%\runtime\model\config.json" (
        color 0E
        echo [FAIL] AI model was not copied.
        >> "%LOG%" echo ERROR 8: degraded AI model missing after install
        call :RESTORE
        call :FAIL 8 "The installed degraded copy is missing its model. Re-download the archive and contact support if it repeats."
        exit /b 8
    )
)

if "!LITE!"=="1" (
    if "!KEPT_MODEL!"=="1" (
        >> "%LOG%" echo [OK] Amharic model kept from your previous install
    ) else (
        >> "%LOG%" echo [INFO] Amharic model: a one-time download the first time you
        >> "%LOG%" echo        open the panel or Amharic Captions Studio.
    )
)

if exist "%SRC%\runtime\python\python.exe" (
    if exist "%DEST%\runtime\python\python.exe" (
        >> "%LOG%" echo [OK] Python engine
    ) else (
        color 0E
        echo [FAIL] Python engine was not copied.
        >> "%LOG%" echo ERROR 8: Python engine missing after install
        call :RESTORE
        call :FAIL 8 "The installed copy is missing the Python engine. Re-download the archive and contact support if it repeats."
        exit /b 8
    )
)

rem The packaged runtime stores ffmpeg under runtime\bin, not runtime\ffmpeg.
if exist "%SRC%\runtime\bin\ffmpeg.exe" (
    if exist "%DEST%\runtime\bin\ffmpeg.exe" (
        >> "%LOG%" echo [OK] FFmpeg engine
    ) else (
        color 0E
        echo [FAIL] FFmpeg engine was not copied.
        >> "%LOG%" echo ERROR 8: FFmpeg engine missing after install
        call :RESTORE
        call :FAIL 8 "The installed copy is missing FFmpeg. Re-download the archive and contact support if it repeats."
        exit /b 8
    )
) else (
    color 0E
    echo [FAIL] Package is missing runtime\bin\ffmpeg.exe.
    >> "%LOG%" echo ERROR 8: source package missing FFmpeg
    call :FAIL 8 "This archive is incomplete because its FFmpeg runtime is missing. Do not install it; download the archive again."
    exit /b 8
)

if "!DEGRADED!"=="0" (
    for %%F in (amh_lm.py amh_lm.json.gz amh_vad.py silero_vad.onnx) do (
        if not exist "%SRC%\runtime\%%F" (
            color 0E
            echo [FAIL] Package is missing runtime\%%F.
            >> "%LOG%" echo ERROR 8: source package missing %%F
            call :RESTORE
            call :FAIL 8 "This archive is incomplete because a required caption feature is missing. Do not install it; download the archive again."
            exit /b 8
        )
        if not exist "%DEST%\runtime\%%F" (
            color 0E
            echo [FAIL] Required feature was not copied: runtime\%%F.
            >> "%LOG%" echo ERROR 8: installed copy missing %%F
            call :RESTORE
            call :FAIL 8 "The installed copy is missing a required caption feature. Re-download the archive and contact support if it repeats."
            exit /b 8
        )
    )
) else (
    echo [WARNING] Optional caption features may be absent in this explicit degraded test build.
)

set "DST_N=0"

for /f %%N in ('dir /s /b /a-d "%DEST%" 2^>nul ^| find /c /v ""') do set "DST_N=%%N"

echo.
echo.

>> "%LOG%" echo Installed files: !DST_N!

rem ------------------------------------------------------------
rem Enable CEP PlayerDebugMode (REG_SZ is Adobe's documented type
rem for debugging unsigned extensions)
rem ------------------------------------------------------------

echo [3/3] Setting up Premiere Pro and After Effects...

for %%K in (7 8 9 10 11 12 13 14 15) do (
    reg add "HKCU\Software\Adobe\CSXS.%%K" /v PlayerDebugMode /t REG_SZ /d 1 /f >> "%LOG%" 2>&1
)

set "REG_OK=0"

for %%K in (11 12 13 14 15) do (
    for /f "tokens=1,2,3" %%A in ('reg query "HKCU\Software\Adobe\CSXS.%%K" /v PlayerDebugMode 2^>nul ^| find /i "PlayerDebugMode"') do (
        if /I "%%B"=="REG_SZ" if "%%C"=="1" set /A REG_OK+=1
    )
)

if "!REG_OK!"=="0" (
    color 0E
    echo [WARNING] Could not verify the registry setting, so the panel
    echo may not appear in Premiere. See the log for details.
    >> "%LOG%" echo WARNING: PlayerDebugMode not confirmed
) else (
    >> "%LOG%" echo [OK] CEP Developer Mode enabled.
)

echo.

rem ------------------------------------------------------------
rem Standalone SRT maker shortcuts (Desktop + Start menu). Files
rem dragged onto the shortcut get an .srt beside them, for editors
rem without the panel (CapCut, DaVinci Resolve, older Premiere).
rem Paths reach PowerShell through environment variables so quotes
rem or brackets in a user folder name cannot break the command.
rem A failure here is only a warning, the panel is already installed.
rem ------------------------------------------------------------

>> "%LOG%" echo Creating the Amharic Captions Studio shortcut...
set "AMH_SRT_TARGET=%DEST%\Make Amharic Captions.cmd"
set "AMH_SRT_DIR=%DEST%"
rem The app is started straight with pythonw.exe: no console window flashes
rem up first. Without the app, the shortcut runs the .cmd as before.
set "AMH_APP_PYW=%DEST%\runtime\python\pythonw.exe"
set "AMH_APP_PY=%DEST%\app\amh_app.py"
set "SC_OK=0"
rem AMH_NO_SHORTCUT=1 skips this step (sandboxed installer tests only).
if not defined AMH_NO_SHORTCUT if exist "%AMH_SRT_TARGET%" (
    powershell -NoProfile -ExecutionPolicy Bypass -Command "$w = New-Object -ComObject WScript.Shell; $q = [char]34; foreach ($f in @('Desktop','Programs')) { $d = [Environment]::GetFolderPath($f); if ($d) { $old = Join-Path $d 'Make Amharic Captions.lnk'; if (Test-Path $old) { Remove-Item -Force $old }; $s = $w.CreateShortcut((Join-Path $d 'Amharic Captions Studio.lnk')); if ((Test-Path $env:AMH_APP_PYW) -and (Test-Path $env:AMH_APP_PY)) { $s.TargetPath = $env:AMH_APP_PYW; $s.Arguments = '-E -s -X utf8 ' + $q + $env:AMH_APP_PY + $q } else { $s.TargetPath = $env:AMH_SRT_TARGET; $s.Arguments = '' }; $ico = Join-Path (Split-Path $env:AMH_APP_PY) 'amh_ac.ico'; if (-not (Test-Path $ico)) { $ico = Join-Path (Split-Path $env:AMH_APP_PY) 'amh.ico' }; if (Test-Path $ico) { $s.IconLocation = $ico + ',0' }; $s.WorkingDirectory = $env:AMH_SRT_DIR; $s.Description = 'Amharic Captions Studio - Amharic captions and editing, no Premiere needed'; $s.Save() } }; $ie = Join-Path $env:SystemRoot 'System32\ie4uinit.exe'; if (Test-Path $ie) { & $ie -show }" >> "%LOG%" 2>&1
    if not errorlevel 1 set "SC_OK=1"
)
if "!SC_OK!"=="1" (
    >> "%LOG%" echo [OK] Desktop shortcut: Amharic Captions Studio
    >> "%LOG%" echo SRT shortcut created
) else (
    echo [WARNING] Could not create the desktop shortcut. You can still
    echo drag videos onto Make Amharic Captions.cmd in the install folder.
    >> "%LOG%" echo WARNING: SRT shortcut not created
)

echo.

rem ------------------------------------------------------------
rem Finish: keep only the newest rollback copy (when this run made
rem one) and clear stale staging folders. The last two lines also
rem remove leftovers that older installer versions put inside the
rem extensions folder, where Premiere would scan them.
rem ------------------------------------------------------------

if "!HAD_OLD!"=="1" (
    for /d %%D in ("%ROOT%\%NAME%.old*") do (
        if /I not "%%D"=="%BACKUP%" rmdir /s /q "%%D" 2>nul
    )
)

for /d %%D in ("%ROOT%\%NAME%.staging*") do rmdir /s /q "%%D" 2>nul
for /d %%D in ("%BASE%\%NAME%.old*") do rmdir /s /q "%%D" 2>nul
for /d %%D in ("%BASE%\.%NAME%.staging*") do rmdir /s /q "%%D" 2>nul

rem ------------------------------------------------------------
rem Engine smoke test. Every file is present and copied, but a
rem security app (antivirus) can still quarantine a compiled DLL
rem during or right after the copy, and Windows' own unzip can
rem silently drop deeply-nested files. Either leaves numpy unable
rem to load ("DLL load failed"), which otherwise only surfaces as
rem a crash the first time the customer makes captions. Catch it
rem here and name the real fix instead of reporting a clean win.
rem -E ignores PYTHON* env vars so the test reflects the bundle.
rem ------------------------------------------------------------
echo       Checking the transcription engine...
set "PYEXE=%DEST%\runtime\python\python.exe"
if not exist "%PYEXE%" goto :smoke_done
"%PYEXE%" -E -c "import numpy, ctranslate2, soundfile" >> "%LOG%" 2>&1
if errorlevel 1 (
    >> "%LOG%" echo WARNING 9: engine import failed - antivirus block or incomplete unzip
    call :ENGINEFAIL
    exit /b 9
)
>> "%LOG%" echo [OK] Engine import smoke test passed.
:smoke_done

>> "%LOG%" echo INSTALLATION SUCCESSFUL
>> "%LOG%" echo Version: !VER!
>> "%LOG%" echo Destination: "%DEST%"
if "!HAD_OLD!"=="1" >> "%LOG%" echo Backup kept: "%BACKUP%"
if "!HAD_OLD!"=="0" >> "%LOG%" echo Prepared as a fresh install

call :OK
%PAUSE%
exit /b 0

rem ============================================================
rem Success screen
rem ============================================================

:OK
color 0A
title Amharic Captions Pro - Installed OK
echo.
echo ================================================================
echo     INSTALLATION SUCCESSFUL  v!VER!
echo ================================================================
echo.
echo   What to do now:
echo.
echo     1. Fully quit Premiere Pro with  File, Exit.
echo        Closing the window is not enough.
echo     2. Reopen Premiere Pro and open a project.
echo     3. Choose  Window, Extensions, Amharic Captions Pro.
echo        After Effects 2022 or newer: the same menu.
echo.
if "!LITE!"=="1" if "!KEPT_MODEL!"=="0" (
    echo   First time only: press  Download the Amharic model  in the
    echo   panel. About 610 MB, once. If the internet drops, it continues.
    echo.
)
echo   CapCut or DaVinci?  Open  Amharic Captions Studio  on your desktop,
echo   drag your video in, review, then Save SRT.
echo.
echo   Help on Telegram: t.me/AmharicCaptionPro
echo   Guide: START HERE.html in the folder you unzipped.
echo.
echo   Press any key to close this window.
echo.
exit /b 0

rem ============================================================
rem Failure screen: red full-screen, popup dialog, log path,
rem plain next steps and a path to human support.
rem ============================================================

:RESTORE
if exist "%BACKUP%" (
    rmdir /s /q "%DEST%" 2>nul
    move /Y "%BACKUP%" "%DEST%" >nul 2>&1
) else (
    rmdir /s /q "%DEST%" 2>nul
)
exit /b 0

rem ============================================================
rem Engine blocked after a clean copy: almost always antivirus or
rem an incomplete unzip. The files are installed, so we do NOT roll
rem back (a restored older copy is just as blocked); instead we name
rem the one-minute fix. Yellow, not red: nothing is broken on disk.
rem ============================================================

:ENGINEFAIL
color 0E
title Amharic Captions Pro - one more step
echo.
echo ================================================================
echo     ALMOST THERE  -  one quick fix needed
echo ================================================================
echo.
echo   Everything was copied, but a part of the transcription engine
echo   could not start. This is almost always one of two things:
echo     - your antivirus blocked or removed a file, or
echo     - the downloaded zip was not fully extracted.
echo.
echo   Please do this - it takes about a minute:
echo.
echo     1. Open Windows Security, go to Virus and threat protection,
echo        Manage settings, Exclusions, Add an exclusion, Folder.
echo     2. Choose this folder:
echo          "%APPDATA%\Adobe\CEP\extensions"
echo     3. Right-click the zip you downloaded, Properties, Unblock, OK.
echo     4. Delete the extension folder, Extract the zip again, and run
echo        Install.cmd one more time.
echo.
echo   Tip: Repair.cmd in the Troubleshooting folder next to this
echo   installer can do steps 1-3 for you - right-click it and
echo   choose Run as administrator.
echo.
echo   Need help? Send this log to @AmharicCaptionsBot on Telegram:
echo     %LOG%
echo.
if "!SILENT!"=="0" (
    msg * /TIME:0 "Amharic Captions Pro is installed, but a security app likely blocked an engine file. Add %APPDATA%\Adobe\CEP\extensions to your antivirus exclusions, then re-extract the zip and run Install.cmd again. Log: %LOG%" 2>nul
)
echo   This window stays open - press any key when you are ready.
echo.
%PAUSE%
exit /b 0

:FAIL
set "EC=%~1"
set "EMSG=%~2"
>> "%LOG%" echo FAILED(%EC%): %EMSG%
title ERROR %EC% - Amharic Captions Pro Installer
color 4F

if "!SILENT!"=="0" (
    msg * /TIME:0 "Amharic Captions Pro: the install did not finish. %EMSG% The log is at %LOG%." 2>nul
)

echo.
echo ================================================================
echo     INSTALLATION DID NOT FINISH   (code %EC%)
echo ================================================================
echo.
echo   %EMSG%
echo.
echo   Details are in the log file:
echo     %LOG%
echo.
echo   If you need help, send that log to @AmharicCaptionsBot.
echo   Your previous version is never touched until the new copy is
echo   verified, so nothing is broken. Just follow the step above.
echo.
echo   This window stays open - press any key when you are ready.
echo.
%PAUSE%
exit /b 0
