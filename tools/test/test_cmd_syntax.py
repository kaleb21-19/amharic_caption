#!/usr/bin/env python3
"""
test_cmd_syntax.py — catch the cmd.exe parse error that broke Install.cmd in
1.8.9/1.8.10 (": was unexpected at this time.").

cmd.exe reads a whole `if ... ( ... )` / `for ... do ( ... )` block before
running any of it. An unescaped ")" inside that block — e.g.
`echo WARNING(9): ...` — ends the block early, so the rest of the line is
parsed as a new command and the WHOLE script stops, even when the branch
would never run. This walks every .cmd/.bat we ship, tracks block depth and
flags any ")" in echo/rem text inside a block that is not escaped as ^).

  python tools/test/test_cmd_syntax.py
"""
import glob
import os
import re
import sys

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
FILES = sorted(glob.glob(os.path.join(REPO, "tools", "installers", "*.cmd")) +
               glob.glob(os.path.join(REPO, "tools", "installers", "*.bat")))


def strip_quoted(s):
    return re.sub(r'"[^"]*"', '""', s)


def check(path):
    problems = []
    depth = 0
    for no, raw in enumerate(open(path, encoding="utf-8", errors="replace"), 1):
        line = raw.rstrip("\r\n")
        body = line.strip()
        low = body.lower()
        if not body or low.startswith("rem ") or low == "rem" or body.startswith("::"):
            if depth and body.startswith("::"):
                problems.append((no, "'::' comment inside a ( ) block breaks cmd parsing", line))
            continue
        # Text printed by echo: a bare ")" here closes the enclosing block.
        m = re.search(r'(?i)(?:^|[\s&>])echo[ .:](.*)$', body)
        if m and depth:
            text = m.group(1)
            if re.search(r'(?<!\^)\)', strip_quoted(text)):
                problems.append((no, "unescaped ')' in echo inside a ( ) block — write ^) or move it out", line))
        code = strip_quoted(body)
        if m:
            code = code[:code.lower().find("echo")]
        code = re.sub(r"\^.", "", code)
        depth += code.count("(") - code.count(")")
        if depth < 0:
            depth = 0
    return problems


bad = 0
for f in FILES:
    for no, why, line in check(f):
        bad += 1
        print("%s:%d: %s\n    %s" % (os.path.relpath(f, REPO), no, why, line.strip()))


# 1.94.79: the Studio shortcut name, the new desktop icon, the VC++ runtime files
def read(rel):
    return open(os.path.join(REPO, rel), encoding="utf-8", errors="replace").read()


def need(ok, why):
    global bad
    if not ok:
        bad += 1
        print("1.94.79: " + why)


inst = read("tools/installers/Install.cmd")
need("'Amharic Captions Studio.lnk'" in inst, "Install.cmd must create the 'Amharic Captions Studio' shortcut")
need("Remove-Item -Force $old" in inst and "'Make Amharic Captions.lnk'" in inst, "Install.cmd must remove the old 'Make Amharic Captions' shortcut")
mac = read("tools/installers/Install.command")
need('Desktop/Amharic Captions Studio.command' in mac, "Install.command must link 'Amharic Captions Studio' on the Desktop")
need('rm -f "$HOME/Desktop/Make Amharic Captions.command"' in mac, "Install.command must remove the old Desktop link")
bw = read("tools/build_win.ps1")
# 1.95.115: amh_ccopen.py was only in build.sh, so 1.95.114 for Windows came without it
bs = read("tools/build.sh")
for f in sorted(os.listdir(os.path.join(REPO, "app"))):
    if f.endswith((".py", ".js", ".css", ".lua", ".json")):
        for name, script in (("build.sh", bs), ("build_win.ps1", bw)):
            need(re.search(r"(?<![\w.])" + re.escape(f) + r"(?![\w.])", script), "%s must ship app/%s" % (name, f))
# 1.95.116: the letters' outlines and surfaces were only in build.sh: on Windows Pen, Carved and Glass came without them
for name, script, line in (("build.sh", bs, '"$ROOT"/tools/fonts/*.json'), ("build_win.ps1", bw, '"$ROOT\\tools\\fonts\\*.json"')):
    need(line in script, "%s must ship every tools/fonts/*.json (letter widths, outlines, surfaces, pieces)" % name)
need('runtime\\vcrt' in bw and '"msvcp140.dll", "msvcp140_1.dll"' in bw, "build_win.ps1 must ship msvcp140.dll + msvcp140_1.dll in runtime\\vcrt")
for rel in ("ethio_srt.py", "amh_vad.py", "app/amh_faces.py", "app/amh_sync.py", "app/amh_clean.py", "app/amh_ccopen.py", "app/amh_dvlink.py"):
    src = read(rel)
    need("add_dll_directory" in src and "vcrt" in src, rel + " must add runtime/vcrt to the DLL search before loading the engine")
need("os.add_dll_directory" in read("ethio_srt.py").split("import numpy")[0], "ethio_srt.py: the vcrt folder must be added before the engine imports")
need("'amh_ac.ico'" in inst and "ie4uinit.exe" in inst, "Install.cmd must use amh_ac.ico and refresh the icon cache (1.94.80)")
need('"amh_ac.ico"' in bw, "build_win.ps1 must ship app\\amh_ac.ico (1.94.80)")
app = read("app/amh_app.py")
need('"amh_ac.ico"' in app and "ie4uinit.exe" in app, "amh_app.py must move installed shortcuts to amh_ac.ico and refresh the icon cache (1.94.80)")
need(open(os.path.join(REPO, "app", "amh_ac.ico"), "rb").read() == open(os.path.join(REPO, "app", "amh.ico"), "rb").read(), "app/amh_ac.ico and app/amh.ico must be the same image")
ico = open(os.path.join(REPO, "app", "amh_ac.ico"), "rb").read()
n = int.from_bytes(ico[4:6], "little")
sizes = [ico[6 + 16 * i] or 256 for i in range(n)]
need(ico[2:4] == b"\x01\x00" and 16 in sizes and 256 in sizes and 32 in sizes, "app/amh.ico must hold 16, 32 and 256 px images (got %r)" % sizes)
need(read("tools/make_app_icon.js").count("tools', 'brand', 'icon'") == 1, "make_app_icon.js must build from the brand kit icons")
js = read("panel/js/main.js")
need("function pythonFailed(" in js and js.count("reject(pythonFailed(perr))") == 2, "main.js: both engine calls must use pythonFailed()")
need("vc_redist.x64.exe" in js, "main.js: the missing-component message must give Microsoft's link")

if bad:
    print("\nFAILED: %d problem(s) in installer scripts" % bad)
    sys.exit(1)
print("ALL PASS  (%d installer scripts checked)" % len(FILES))
