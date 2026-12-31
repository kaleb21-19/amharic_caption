"""
amh_app.py — Amharic Captions Pro as a desktop app, for editors who do not use
Premiere / After Effects (CapCut, DaVinci Resolve, …).

The app IS the Premiere panel: the same index.html / main.js / review screen,
shown in a native window (pywebview — Edge WebView2 on Windows, WebKit on
macOS). Inside Premiere the panel gets Node.js from CEP; here a tiny local
server stands in for the few Node calls the panel makes (files, temp folder,
running ffmpeg / the engine — see node_shim.js), so every improvement to the
panel reaches these users too. Only the Premiere-only parts differ
(app_mode.js): instead of "Place on timeline" the result is saved as an .srt
next to the video, with import steps for CapCut and DaVinci.

  python app/amh_app.py [VIDEO] [--ui DIR] [--ext DIR] [--debug]

VIDEO  a file dropped on the desktop shortcut: opened ready to caption

--ui   folder with index.html + js/ (default: the extension root, ../)
--ext  extension root that holds runtime/ (default: the same)

Security: the server listens on 127.0.0.1 only, on a random port, and every
API call must carry the per-launch token in a custom header — a web page in
the customer's browser cannot call it (the header forces a CORS preflight,
which this server never approves) and DNS-rebinding is refused by the Host
check.
"""

import argparse
import hashlib
import json
import mimetypes
import os
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
for d in (os.path.join(HERE, "deps"), os.path.join(HERE, "..", "runtime", "app_deps")):
    if os.path.isdir(d):
        sys.path.insert(0, d)

IS_WIN = sys.platform == "win32"
API_URL = os.environ.get("AMH_API_URL", "https://amharic-captions-bot.amhcaps.workers.dev")
TOKEN = secrets.token_hex(16)
APP_FILES = {"node_shim.js", "app_mode.js", "app.css", "studio_core.js", "studio.js", "studio_script.js", "studio_cuts.js", "studio_edit_core.js", "studio_edit.js", "studio_subs.js", "capcut_core.js", "studio_capcut.js", "davinci_core.js", "davinci_drt.js", "studio_davinci.js", "amh_davinci.lua", "studio_dvlink.js", "amh_dvlink.lua", "capcut_new.json"}   # + boot.js (generated)
# app/vendor: third-party files the Studio loads as modules (JASSUB, 1.29.0)
VENDOR_TYPES = {".js": "text/javascript; charset=utf-8", ".wasm": "application/wasm"}
WINDOW = None          # the pywebview window, set once created
PORT = 0


# ── child processes (ffmpeg, the engine) ─────────────────────────────────────
def child_env(env):
    """Page-spawned children inherit the real server environment: boot.js only
    exposes the whitelisted keys to page scripts, but Python/ffmpeg still need
    PATH, TEMP, SYSTEMROOT, ... (1.94.13)."""
    out = dict(os.environ)
    if env:
        out.update({str(k): str(v) for k, v in env.items()})
    return out


class Child:
    """One spawned process. Its output is turned into an ordered list of events
    the page collects with /__api/poll (long-poll)."""

    def __init__(self, cmd, args, env, cwd, timeout_ms):
        self.events = []          # [{"t": "stdout"|"stderr"|"exit", ...}]
        self.cond = threading.Condition()
        self.done = False
        flags = 0x08000000 if IS_WIN else 0   # CREATE_NO_WINDOW: no console flashes
        self.p = subprocess.Popen(
            [cmd] + list(args), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, env=child_env(env), cwd=cwd or None, creationflags=flags)
        self._open = 2
        for name, stream in (("stdout", self.p.stdout), ("stderr", self.p.stderr)):
            threading.Thread(target=self._pump, args=(name, stream), daemon=True).start()
        if timeout_ms:
            t = threading.Timer(timeout_ms / 1000.0, self.kill)
            t.daemon = True
            t.start()

    def _push(self, ev):
        with self.cond:
            self.events.append(ev)
            self.cond.notify_all()

    def _pump(self, name, stream):
        # read1 hands over whatever arrived (a progress line, a JSON reply)
        # without waiting for a full buffer.
        while True:
            chunk = stream.read1(65536) if hasattr(stream, "read1") else stream.read(4096)
            if not chunk:
                break
            self._push({"t": name, "d": chunk.decode("utf-8", "replace")})
        with self.cond:
            self._open -= 1
            last = self._open == 0
        if last:
            code = self.p.wait()
            self._push({"t": "exit", "code": code})
            with self.cond:
                self.done = True
                self.cond.notify_all()

    def write(self, data):
        try:
            self.p.stdin.write(data.encode("utf-8"))
            self.p.stdin.flush()
            return True
        except Exception:
            return False

    def kill(self):
        try:
            self.p.kill()
        except Exception:
            pass

    def poll(self, since, wait_s):
        with self.cond:
            if len(self.events) <= since and not self.done:
                self.cond.wait(wait_s)
            return self.events[since:], self.done and len(self.events) >= since


CHILDREN = {}


# ── synchronous operations (fs / os / crypto / dialogs) ──────────────────────
def _stat(p):
    st = os.stat(p)
    return {"size": st.st_size, "mtimeMs": st.st_mtime * 1000.0,
            "isFile": os.path.isfile(p), "isDirectory": os.path.isdir(p)}


def _write(p, data, opts):
    enc = (opts or {}).get("encoding") or "utf-8"
    with open(p, "w", encoding="utf-8" if enc in ("utf8", "utf-8") else enc, newline="") as f:
        f.write(data if isinstance(data, str) else str(data))
    mode = (opts or {}).get("mode")
    if mode is not None and not IS_WIN:
        os.chmod(p, mode)


def _dialog(kind, title, types):
    import webview
    kinds = {"open": webview.FileDialog.OPEN, "folder": webview.FileDialog.FOLDER}
    r = WINDOW.create_file_dialog(kinds[kind], allow_multiple=False,
                                  file_types=tuple(types or ()))
    if not r:
        return None
    return r[0] if isinstance(r, (list, tuple)) else r


def _reveal(p):
    if IS_WIN:
        subprocess.Popen(["explorer", "/select,", os.path.normpath(p)])
    elif sys.platform == "darwin":
        subprocess.Popen(["open", "-R", p])
    else:
        subprocess.Popen(["xdg-open", os.path.dirname(p)])


# 1.95.98: "Play" on a finished export - only a media file that exists (the
# page never passes a program), opened by the computer's own player
_PLAY_EXT = (".mp4", ".mov", ".mkv", ".webm", ".m4v", ".gif", ".mp3", ".wav", ".m4a", ".aac")


def _play(p):
    p = os.path.normpath(str(p or ""))
    if not p.lower().endswith(_PLAY_EXT) or not os.path.isfile(p):
        return False
    if IS_WIN:
        os.startfile(p)
    elif sys.platform == "darwin":
        subprocess.Popen(["open", p])
    else:
        subprocess.Popen(["xdg-open", p])
    return True


# ── "Open in CapCut / DaVinci Resolve" on the done card ──────────────────────
# Only these two names can be opened (the page never passes a program path).
# Neither editor can be told to import a file from outside, so the app opens
# the editor, copies the .srt location and shows the folder; the import itself
# is one menu click the done card shows step by step.
def _env_path(var, *parts):
    base = os.environ.get(var)
    return os.path.join(base, *parts) if base else None


EDITORS = {
    "capcut": {
        "win": [("LOCALAPPDATA", "CapCut", "Apps", "CapCut.exe"),
                ("PROGRAMFILES", "CapCut", "Apps", "CapCut.exe"),
                ("PROGRAMFILES(X86)", "CapCut", "Apps", "CapCut.exe")],
        "win_lnk": "CapCut",
        "mac": ["CapCut.app"],
        "mac_id": "com.lemon.lvoverseas",
    },
    "davinci": {
        "win": [("PROGRAMFILES", "Blackmagic Design", "DaVinci Resolve", "Resolve.exe"),
                ("PROGRAMW6432", "Blackmagic Design", "DaVinci Resolve", "Resolve.exe")],
        "win_lnk": "DaVinci Resolve",
        "mac": ["DaVinci Resolve/DaVinci Resolve.app", "DaVinci Resolve.app"],
        "mac_id": "com.blackmagic-design.DaVinciResolve",
    },
}


def _start_menu_lnk(name):
    """A Start-menu shortcut — covers installs in unusual folders."""
    for var in ("APPDATA", "PROGRAMDATA"):
        root = _env_path(var, "Microsoft", "Windows", "Start Menu", "Programs")
        if not root or not os.path.isdir(root):
            continue
        for d, _, files in os.walk(root):
            for f in files:
                if f.lower() == name.lower() + ".lnk":
                    return os.path.join(d, f)
    return None


def find_editor(name):
    e = EDITORS[name]
    if IS_WIN:
        for parts in e["win"]:
            p = _env_path(*parts)
            if p and os.path.isfile(p):
                return p
        return _start_menu_lnk(e["win_lnk"])
    if sys.platform == "darwin":
        for root in ("/Applications", os.path.expanduser("~/Applications")):
            for rel in e["mac"]:
                p = os.path.join(root, rel)
                if os.path.isdir(p):
                    return p
        try:   # installed somewhere else: ask Spotlight by bundle id
            r = subprocess.run(["mdfind", "kMDItemCFBundleIdentifier == '%s'" % e["mac_id"]],
                               capture_output=True, text=True, timeout=5)
            for p in r.stdout.splitlines():
                if p.endswith(".app") and os.path.isdir(p):
                    return p
        except Exception:
            pass
    return None


def editors():
    return {n: bool(find_editor(n)) for n in EDITORS}


EDITOR_EXE = {"capcut": "capcut.exe", "davinci": "resolve.exe"}


def _front_window(exe):
    """Windows: the editor is already open -> its main window to the front
    (restored when minimized). True when a window was found. 1.53: owner,
    'Open CapCut' seemed to do nothing while CapCut was open behind."""
    import ctypes
    from ctypes import wintypes
    u32, k32 = ctypes.windll.user32, ctypes.windll.kernel32
    k32.OpenProcess.restype = wintypes.HANDLE
    found = []

    def image_of(pid):
        h = k32.OpenProcess(0x1000, False, pid)          # PROCESS_QUERY_LIMITED_INFORMATION
        if not h:
            return ""
        try:
            buf = ctypes.create_unicode_buffer(1024)
            size = wintypes.DWORD(1024)
            ok = k32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size))
            return os.path.basename(buf.value).lower() if ok else ""
        finally:
            k32.CloseHandle(h)

    def each(hwnd, _):
        if not u32.IsWindowVisible(hwnd) or u32.GetWindowTextLengthW(hwnd) == 0 or u32.GetWindow(hwnd, 4):   # GW_OWNER
            return True
        pid = wintypes.DWORD()
        u32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if image_of(pid.value) == exe:
            found.append(hwnd)
            return False
        return True
    proc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)(each)
    u32.EnumWindows(proc, 0)
    if not found:
        return False
    hwnd = found[0]
    if u32.IsIconic(hwnd):
        u32.ShowWindow(hwnd, 9)                           # SW_RESTORE
    u32.SetForegroundWindow(hwnd)
    return True


def open_editor(name):
    if name not in EDITORS:
        raise ValueError("unknown editor")
    p = find_editor(name)
    if not p:
        return False
    if IS_WIN:
        try:
            if _front_window(EDITOR_EXE[name]):          # already open: show it
                return True
        except Exception:
            pass
        # 1.50: DaVinci did not start from the Studio (owner, 1.47). Start it
        # the way the person does: its Start-menu shortcut (that sets the
        # editor's own "Start in" folder); else the .exe FROM its own folder,
        # detached, without this app's environment quirks
        lnk = _start_menu_lnk(EDITORS[name]["win_lnk"])
        if lnk:
            os.startfile(lnk)
            return True
        if p.lower().endswith(".exe"):
            env = {k: v for k, v in os.environ.items() if not k.upper().startswith(("PYTHON", "PYWEBVIEW"))}
            subprocess.Popen([p], cwd=os.path.dirname(p), env=env, close_fds=True,
                             creationflags=0x00000008 | 0x00000200)   # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
        else:
            os.startfile(p)
    else:
        subprocess.Popen(["open", p])
    return True


def copy_text(text):
    """Put text on the clipboard (the .srt location, ready to paste in the
    editor's Open dialog). Unicode-safe: Amharic file names survive."""
    if IS_WIN:
        import ctypes
        from ctypes import wintypes
        k32, u32 = ctypes.windll.kernel32, ctypes.windll.user32
        k32.GlobalAlloc.restype = wintypes.HGLOBAL
        k32.GlobalAlloc.argtypes = (wintypes.UINT, ctypes.c_size_t)
        k32.GlobalLock.restype = ctypes.c_void_p
        k32.GlobalLock.argtypes = (wintypes.HGLOBAL,)
        k32.GlobalUnlock.argtypes = (wintypes.HGLOBAL,)
        u32.SetClipboardData.argtypes = (wintypes.UINT, wintypes.HANDLE)
        u32.SetClipboardData.restype = wintypes.HANDLE
        data = (text + "\0").encode("utf-16-le")
        for _ in range(10):                  # another program may hold it a moment
            if u32.OpenClipboard(None):
                break
            time.sleep(0.05)
        else:
            return False
        try:
            u32.EmptyClipboard()
            h = k32.GlobalAlloc(0x0002, len(data))          # GMEM_MOVEABLE
            ctypes.memmove(k32.GlobalLock(h), data, len(data))
            k32.GlobalUnlock(h)
            return bool(u32.SetClipboardData(13, h))       # CF_UNICODETEXT
        finally:
            u32.CloseClipboard()
    cmd = ["pbcopy"] if sys.platform == "darwin" else ["xclip", "-selection", "clipboard"]
    env = dict(os.environ, LANG="en_US.UTF-8", LC_ALL="en_US.UTF-8")
    return subprocess.run(cmd, input=text.encode("utf-8"), env=env, timeout=10).returncode == 0


def sync_op(op, a):
    if op == "existsSync":
        return os.path.exists(a[0])
    if op == "readBase64":
        # Small pictures only (the caption-style preview): the page cannot
        # read binary files through readFileSync, which is text. 1.58: and
        # the shipped caption fonts (the font buttons show ሰላም in each one).
        p = a[0]
        font = p.lower().endswith((".ttf", ".otf")) and os.path.basename(os.path.dirname(p)).lower() == "fonts"
        if not (font or p.lower().endswith((".webp", ".gif", ".png", ".jpg"))) or os.path.getsize(p) > 5 * 1024 * 1024:
            raise ValueError("not a small picture")
        import base64
        with open(p, "rb") as f:
            return base64.b64encode(f.read()).decode("ascii")
    if op == "fontRange":
        # 1.85: a part of a font file — the title studio reads a font's name,
        # sizes and whether it has Amharic letters (the computer's own fonts
        # and the font files the editor adds). Font files only.
        p = a[0]
        if not p.lower().endswith((".ttf", ".otf", ".ttc")):
            raise ValueError("not a font")
        off, n = int(a[1]), int(a[2])
        if off < 0 or n < 0 or n > 4 * 1024 * 1024:
            raise ValueError("bad range")
        import base64
        with open(p, "rb") as f:
            f.seek(off)
            return base64.b64encode(f.read(n)).decode("ascii")
    if op == "readFileSync":
        with open(a[0], "r", encoding="utf-8", errors="replace", newline="") as f:
            return f.read()
    if op == "writeFileSync":
        return _write(a[0], a[1], a[2] if len(a) > 2 else None)
    if op == "unlinkSync":
        return os.remove(a[0])
    if op == "statSync":
        return _stat(a[0])
    if op == "readdirSync":
        return os.listdir(a[0])
    if op == "mkdirSync":
        if (a[1] or {}).get("recursive"):
            return os.makedirs(a[0], exist_ok=True)
        return os.mkdir(a[0])
    if op == "renameSync":
        return os.replace(a[0], a[1])
    if op == "copyFileSync":
        return shutil.copyfile(a[0], a[1])
    if op == "chmodSync":
        return None if IS_WIN else os.chmod(a[0], a[1])
    if op == "hash":
        return hashlib.new(a[0], a[1].encode("utf-8")).hexdigest()
    if op == "dialog":
        return _dialog(a[0], a[1] if len(a) > 1 else "", a[2] if len(a) > 2 else None)
    if op == "reveal":
        return _reveal(a[0])
    if op == "play":
        return _play(a[0])
    if op == "editors":
        return editors()
    if op == "openEditor":
        return open_editor(a[0])
    if op == "openCapcut":                               # one project, opened by itself (Windows)
        import amh_ccopen
        return amh_ccopen.start(a[0], a[1])
    if op == "openCapcutState":
        import amh_ccopen
        return amh_ccopen.state["state"]
    if op == "openCapcutOther":                          # the project CapCut has open instead
        import amh_ccopen
        return amh_ccopen.state["other"]
    if op == "openCapcutSwitch":                         # the person's click: that one closed, ours opened
        import amh_ccopen
        return amh_ccopen.switch(a[0])
    if op == "closeCapcut":                              # this project closed in CapCut, before its captions are changed
        import amh_ccopen
        return amh_ccopen.close(a[0])
    if op == "leaveCapcut":                              # CapCut ends, to read a project afresh
        import amh_ccopen
        return amh_ccopen.leave(a[0])
    if op == "capcutFollow":                             # do the captions follow a cut made in CapCut: on / off / ""
        import amh_ccopen
        return amh_ccopen.follow()
    if op == "capcutFollowSet":                          # the person's click: CapCut closed, its setting changed
        import amh_ccopen
        return amh_ccopen.set_follow(a[0], bool(a[1]))
    if op == "copyText":
        return copy_text(str(a[0]))
    if op == "openURL":
        return webbrowser.open(a[0])
    if op == "appReady":
        # The page reached the end of app_mode.js: window, web engine, panel
        # code and app layer all work. Only recorded for automated checks
        # (tools/test/mac_smoke.py sets AMH_APP_READY_FILE); otherwise a no-op.
        ready = os.environ.get("AMH_APP_READY_FILE")
        if ready:
            info = dict(a[0] if a and isinstance(a[0], dict) else {}, port=PORT)
            with open(ready, "w", encoding="utf-8") as f:
                json.dump(info, f, ensure_ascii=False)
        return None
    if op == "spawn":
        c = Child(a[0], a[1], a[2] or None, a[3], a[4])
        cid = secrets.token_hex(6)
        CHILDREN[cid] = c
        return cid
    if op == "media":
        return media_url(a[0])
    if op == "peaks":
        return peaks_from_raw(a[0], int(a[1]), int(a[2]))
    raise ValueError("unknown op " + op)


# ── the Studio timeline's sound wave (1.17.0) ────────────────────────────────
# The page cannot read ffmpeg's binary output through the text bridge, so
# ffmpeg writes the sound (16-bit mono) to a temp file and this turns it into
# loudness steps 0-100, `per_sec` of them a second. Only our own temp files.
def peaks_from_raw(path, rate, per_sec):
    import array
    import tempfile
    path = os.path.realpath(path)
    if not os.path.basename(path).startswith("amh_peaks_") or \
            os.path.dirname(path) != os.path.realpath(tempfile.gettempdir()):
        raise ValueError("not a peaks file")
    a = array.array("h")
    with open(path, "rb") as f:
        a.frombytes(f.read())
    if sys.byteorder != "little":
        a.byteswap()
    step = max(1, int(rate // max(1, per_sec)))
    out = []
    top = 1
    for i in range(0, len(a), step):
        chunk = a[i:i + step]
        v = max(max(chunk), -min(chunk))
        out.append(v)
        if v > top:
            top = v
    try:
        os.remove(path)
    except OSError:
        pass
    return [int(round(v * 100.0 / top)) for v in out]


# ── the video for the review preview ─────────────────────────────────────────
# A <video> element cannot send our token header, so each file the page asks
# for gets an unguessable URL (/__media/<id>/<name>); only those files are
# served, only to our own page, with byte ranges (seeking needs them).
MEDIA = {}
MEDIA_TYPES = {".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/mp4",   # mov: H.264 plays as mp4
               ".webm": "video/webm", ".mkv": "video/webm", ".mp3": "audio/mpeg", ".wav": "audio/wav",
               ".m4a": "audio/mp4", ".aac": "audio/aac", ".ogg": "audio/ogg", ".opus": "audio/ogg",
               ".flac": "audio/flac",
               # photos and logos on the Studio's overlay track (1.21.0)
               ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
               # the shipped Amharic fonts, for the Studio's text preview (1.22.0)
               ".ttf": "font/ttf", ".otf": "font/otf"}


def media_url(path):
    path = os.path.realpath(path)
    if not os.path.isfile(path):
        raise FileNotFoundError(path)
    for mid, p in MEDIA.items():
        if p == path:
            break
    else:
        mid = secrets.token_hex(12)
        MEDIA[mid] = path
    return "/__media/%s/%s" % (mid, urllib.parse.quote(os.path.basename(path)))


# Only these env keys reach page scripts as process.env through boot.js. The
# rest of os.environ can hold tokens the editor never asked a web page to see
# (1.94.13). Keep this in step with process.env reads in panel/js and app/.
APP_ENV_KEYS = (
    "AMH_MACHINE_HOME", "AMH_CAPTIONS_DIR", "AMH_CACHE_FILE",
    "AMH_MODEL_HOME", "AMH_MODEL_DIR",
    "APPDATA", "LOCALAPPDATA", "WINDIR", "XDG_DATA_HOME",
)


def env_info():
    """What Node's process / os modules would report (node_shim.js)."""
    import getpass
    import platform
    import tempfile
    try:
        user = getpass.getuser()
    except Exception:
        user = ""
    machine = platform.machine().lower()
    total, free = memory_bytes()
    try:
        # as os.release(): "10.0.26200" on Windows, the Darwin kernel on a Mac
        release = platform.version() if sys.platform == "win32" else platform.release()
    except Exception:
        release = ""
    return {"platform": sys.platform,                       # win32 / darwin, as Node
            "arch": "arm64" if machine in ("arm64", "aarch64") else "x64",
            "pid": os.getpid(), "env": {k: os.environ[k] for k in APP_ENV_KEYS if k in os.environ},
            "home": os.path.expanduser("~"),
            "tmp": tempfile.gettempdir().rstrip("\\/"),
            "hostname": platform.node(), "username": user, "sep": os.sep,
            # for the problem report (1.69): it used to say "RAM GB · CPU"
            "release": release, "totalmem": total, "freemem": free,
            "cpus": os.cpu_count() or 0}


def memory_bytes():
    """(total, free) memory in bytes, as os.totalmem() / os.freemem(); 0 when unknown."""
    try:
        if sys.platform == "win32":
            import ctypes

            class MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                            ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                            ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                            ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                            ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]
            st = MEMORYSTATUSEX()
            st.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st)):
                return int(st.ullTotalPhys), int(st.ullAvailPhys)
            return 0, 0
        page = os.sysconf("SC_PAGE_SIZE")
        total = os.sysconf("SC_PHYS_PAGES") * page
        try:
            free = os.sysconf("SC_AVPHYS_PAGES") * page     # Linux; not on macOS
        except (ValueError, OSError, AttributeError):
            free = 0
        return int(total), int(free)
    except Exception:
        return 0, 0


# ── HTTP ─────────────────────────────────────────────────────────────────────
class Handler(BaseHTTPRequestHandler):
    ui_dir = ""
    ext_dir = ""
    files = []

    def log_message(self, *a):
        pass

    def _send(self, code, body, ctype="application/json; charset=utf-8"):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _host_ok(self):
        return self.headers.get("Host", "") in ("127.0.0.1:%d" % PORT, "localhost:%d" % PORT)

    def _api_ok(self):
        return self._host_ok() and self.headers.get("X-Amh-Token") == TOKEN

    def do_GET(self):
        if not self._host_ok():
            return self._send(403, "{}")
        url = urllib.parse.urlparse(self.path)
        if url.path == "/__api/poll":
            if not self._api_ok():
                return self._send(403, "{}")
            q = urllib.parse.parse_qs(url.query)
            c = CHILDREN.get((q.get("id") or [""])[0])
            if not c:
                return self._send(404, "{}")
            evs, finished = c.poll(int((q.get("since") or ["0"])[0]), 20.0)
            if finished:
                CHILDREN.pop((q.get("id") or [""])[0], None)
            return self._send(200, json.dumps({"events": evs, "done": finished}))
        if url.path.startswith("/__media/"):
            return self._media(url.path)
        return self._static(url.path)

    def _media(self, path):
        if self.headers.get("Sec-Fetch-Site", "same-origin") not in ("same-origin", "none"):
            return self._send(403, "")
        parts = path.split("/")
        full = MEDIA.get(parts[2] if len(parts) > 2 else "")
        if not full or not os.path.isfile(full):
            return self._send(404, "")
        size = os.path.getsize(full)
        start, end = 0, size - 1
        rng = self.headers.get("Range", "")
        if rng.startswith("bytes="):
            a, _, b = rng[6:].split(",")[0].strip().partition("-")
            try:
                if a:
                    start = int(a)
                    end = min(int(b), size - 1) if b else size - 1
                else:                                   # bytes=-N: the last N bytes
                    start, end = max(0, size - int(b)), size - 1
            except ValueError:
                start, end = 0, size - 1
            if start >= size or start > end:
                self.send_response(416)
                self.send_header("Content-Range", "bytes */%d" % size)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
        self.send_response(206 if rng else 200)
        self.send_header("Content-Type", MEDIA_TYPES.get(os.path.splitext(full)[1].lower(), "application/octet-stream"))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(end - start + 1))
        if rng:
            self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            with open(full, "rb") as f:
                f.seek(start)
                left = end - start + 1
                while left > 0:
                    chunk = f.read(min(1 << 20, left))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    left -= len(chunk)
        except (ConnectionError, OSError):
            pass        # the player moved on (a seek) and closed this request

    def do_POST(self):
        try:
            n = max(0, min(int(self.headers.get("Content-Length") or 0), 64 * 2**20))
        except ValueError:
            n = 0
        # Read the body even when refusing: answering with unread request
        # data in the socket makes Windows reset the connection, so the
        # caller saw a dropped connection instead of the 403.
        body = self.rfile.read(n) if n else b""
        if not self._api_ok():
            return self._send(403, "{}")
        try:
            req = json.loads(body.decode("utf-8") or "{}")
        except ValueError:
            return self._send(400, "{}")
        path = urllib.parse.urlparse(self.path).path
        if path == "/__api/sync":
            try:
                return self._send(200, json.dumps({"result": sync_op(req.get("op"), req.get("args") or [])}))
            except FileNotFoundError as e:
                return self._send(200, json.dumps({"err": {"code": "ENOENT", "message": str(e)}}))
            except Exception as e:
                return self._send(200, json.dumps({"err": {"code": "EIO", "message": str(e)}}))
        if path == "/__api/proxy":
            return self._proxy(req)
        if path == "/__api/stdin":
            c = CHILDREN.get(req.get("id"))
            return self._send(200, json.dumps({"ok": bool(c and c.write(req.get("data") or ""))}))
        if path == "/__api/kill":
            c = CHILDREN.get(req.get("id"))
            if c:
                c.kill()
            return self._send(200, "{}")
        return self._send(404, "{}")

    def _proxy(self, req):
        """The license server accepts the Premiere panel's origin only; the
        app's page is http://127.0.0.1:<port>, so its calls go through here —
        exactly like the SRT maker's (no Origin header). Our API host only."""
        url = str(req.get("url") or "")
        if not url.startswith(API_URL + "/"):
            return self._send(403, "{}")
        body = req.get("body")
        r = urllib.request.Request(
            url, data=body.encode("utf-8") if isinstance(body, str) else None,
            method=str(req.get("method") or "GET").upper(),
            headers={"Content-Type": "application/json", "User-Agent": "AmharicCaptions-App"})
        try:
            with urllib.request.urlopen(r, timeout=20) as res:
                status, data = res.status, res.read()
        except urllib.error.HTTPError as e:
            status, data = e.code, e.read()
        except Exception:
            status, data = 599, b""
        return self._send(200, json.dumps({"status": status, "body": data.decode("utf-8", "replace")}))

    def _static(self, path):
        rel = urllib.parse.unquote(path).lstrip("/") or "index.html"
        if rel == "__app/boot.js":
            # The per-launch token, as a script file (the panel's CSP forbids
            # inline scripts). Only for our own page: a cross-site <script>
            # include is refused.
            if self.headers.get("Sec-Fetch-Site", "same-origin") not in ("same-origin", "none"):
                return self._send(403, "")
            js = "window.__AMH_APP__=%s;" % json.dumps(
                {"token": TOKEN, "ext": self.ext_dir, "appdir": HERE, "api": API_URL, "info": env_info(),
                 "files": self.files})
            return self._send(200, js, "text/javascript; charset=utf-8")
        if rel.startswith("__app/vendor/"):
            base = os.path.realpath(os.path.join(HERE, "vendor"))
            full = os.path.realpath(os.path.join(base, rel[len("__app/vendor/"):]))
            ext = os.path.splitext(full)[1].lower()
            if not full.startswith(base + os.sep) or ext not in VENDOR_TYPES or not os.path.isfile(full):
                return self._send(404, "")
            with open(full, "rb") as f:
                return self._send(200, f.read(), VENDOR_TYPES[ext])
        if rel.startswith("__app/"):
            name = rel[len("__app/"):]
            if name not in APP_FILES:
                return self._send(404, "")
            full = os.path.join(HERE, name)
        else:
            full = os.path.realpath(os.path.join(self.ui_dir, rel))
            if not full.startswith(os.path.realpath(self.ui_dir) + os.sep):
                return self._send(403, "")
        if not os.path.isfile(full):
            return self._send(404, "")
        with open(full, "rb") as f:
            data = f.read()
        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
        if rel == "index.html":
            html = data.decode("utf-8")
            boot = ('<script src="/__app/boot.js"></script>\n'
                    '  <script src="/__app/node_shim.js"></script>\n  ')
            html = html.replace('<script src="./js/CSInterface.js">', boot + '<script src="./js/CSInterface.js">', 1)
            html = html.replace('</head>', '  <link rel="stylesheet" href="/__app/app.css">\n</head>', 1)
            # the Studio's live caption style runs libass as WebAssembly (1.29.0):
            # only WebAssembly is allowed, JavaScript eval stays forbidden (the
            # Premiere / After Effects panel keeps its own policy)
            html = html.replace("script-src 'self';", "script-src 'self' 'wasm-unsafe-eval';", 1)
            html = html.replace('<script src="./js/main.js"></script>',
                                '<script src="./js/main.js"></script>\n  <script src="/__app/app_mode.js"></script>'
                                '\n  <script src="/__app/studio_core.js"></script>\n  <script src="/__app/studio_edit_core.js"></script>\n  <script src="/__app/studio.js"></script>'
                                '\n  <script src="/__app/studio_script.js"></script>\n  <script src="/__app/studio_edit.js"></script>\n  <script src="/__app/studio_cuts.js"></script>'
                                '\n  <script src="/__app/studio_subs.js"></script>'
                                '\n  <script src="/__app/capcut_core.js"></script>\n  <script src="/__app/studio_capcut.js"></script>'
                                '\n  <script src="/__app/davinci_core.js"></script>\n  <script src="/__app/davinci_drt.js"></script>\n  <script src="/__app/studio_davinci.js"></script>\n  <script src="/__app/studio_dvlink.js"></script>', 1)
            data = html.encode("utf-8")
            ctype = "text/html; charset=utf-8"
        elif ctype.startswith("text/") or ctype.endswith("javascript"):
            ctype += "; charset=utf-8"
        return self._send(200, data, ctype)


# The page's localStorage (first-run guide seen, language, caption style,
# update snooze, …) belongs to its origin, and the origin includes the port:
# a random port made every launch a brand-new site — the guide came back
# each time and settings were lost. So the app prefers fixed ports; a random
# one only if all are taken (then that one launch starts fresh).
APP_PORTS = (47321, 47322, 47323)


class _OwnPortServer(ThreadingHTTPServer):
    """The app's server must own its port. Python's HTTP server sets
    SO_REUSEADDR, which on Windows lets a SECOND server bind a port that is
    already listening — with two Windows users on one PC both apps sat on the
    same port and one window talked to the OTHER account's app (wrong
    version, nothing clickable). Exclusive binding makes the second app move
    on to the next port instead."""
    allow_reuse_address = not IS_WIN

    def server_bind(self):
        if IS_WIN and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def start_server(ui_dir, ext_dir, files=(), ports=APP_PORTS):
    """Serve the panel on 127.0.0.1 (the first free port of `ports`, else a
    random one). Returns the server (also used by tools/test/test_app.py,
    without a window, with ports=())."""
    global PORT
    Handler.ui_dir = os.path.realpath(ui_dir)
    Handler.ext_dir = os.path.realpath(ext_dir or ui_dir)
    Handler.files = [os.path.abspath(f) for f in files if os.path.isfile(f)]
    srv = None
    for port in tuple(ports) + (0,):
        try:
            srv = _OwnPortServer(("127.0.0.1", port), Handler)
            break
        except OSError:
            continue
    srv.daemon_threads = True
    PORT = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def note_window_failure():
    """Why the window could not open, for support: %TEMP%/amharic-captions-app.log."""
    try:
        import tempfile
        import traceback
        with open(os.path.join(tempfile.gettempdir(), "amharic-captions-app.log"), "a", encoding="utf-8") as f:
            f.write(time.strftime("%Y-%m-%d %H:%M:%S") + " window failed, console opened instead\n")
            f.write(traceback.format_exc() + "\n")
    except Exception:
        pass


def console_fallback(ext_dir, files):
    """No window possible (e.g. an old Windows without the Edge WebView2
    runtime): open the classic console SRT maker instead, so the customer
    still gets their captions."""
    if IS_WIN:
        cmd = os.path.join(ext_dir, "Make Amharic Captions.cmd")
        env = dict(os.environ, AMH_CONSOLE="1")
        subprocess.Popen([cmd] + list(files), env=env, creationflags=0x00000010)  # CREATE_NEW_CONSOLE
    else:
        cmd = os.path.join(ext_dir, "Make Amharic Captions.command")
        subprocess.Popen(["open", "-a", "Terminal", cmd])


def unblock_window_files():
    """Windows: remove the "downloaded from the internet" mark from the
    window library's files. A zip unpacked with "Extract All" keeps the mark
    on every file, and .NET refuses to load a marked Python.Runtime.dll —
    the window then failed and the console opened instead (1.10.8). Older
    installs are fixed here on their next start; the installer removes the
    mark too."""
    if not IS_WIN:
        return
    try:
        import pythonnet
        root = os.path.dirname(os.path.abspath(pythonnet.__file__))
    except Exception:
        return
    for base, _dirs, names in os.walk(root):
        for n in names:
            if n.lower().endswith((".dll", ".exe", ".json")):
                try:
                    os.remove(os.path.join(base, n) + ":Zone.Identifier")
                except OSError:
                    pass


OLD_LINK, NEW_LINK = "Make Amharic Captions", "Amharic Captions Studio"


def rename_mac_link(desktop=None):
    """1.94.79 (Mac): the Desktop link "Make Amharic Captions.command" becomes
    "Amharic Captions Studio.command" (same target). Only our own symlink is
    touched, and only when the new name is free."""
    desk = desktop or os.path.join(os.path.expanduser("~"), "Desktop")
    old = os.path.join(desk, OLD_LINK + ".command")
    new = os.path.join(desk, NEW_LINK + ".command")
    try:
        if os.path.islink(old) and not os.path.lexists(new):
            os.symlink(os.readlink(old), new)
            os.remove(old)
            return True
    except OSError:
        pass
    return False


def refresh_shortcut_icon():
    """1.81: the owner's logo on the desktop icon. 1.94.79: the new AC mark,
    and the shortcut is called "Amharic Captions Studio" (it was "Make
    Amharic Captions"). A new install gets both from Install.cmd /
    Install.command; an install updated with one tap gets them here, the
    first time the Studio opens: the old shortcut (Desktop and Start menu) is
    replaced by one with the new name, the same target and the new icon (a new
    .lnk also makes Windows show the new icon at once). Nothing else is touched."""
    if os.environ.get("AMH_NO_SHORTCUT"):
        return
    if not IS_WIN:
        rename_mac_link()
        return
    # 1.94.80: amh_ac.ico - a new file name, so Windows (which caches an icon by
    # its path) shows the new mark at once; then its icon cache is refreshed
    ico = os.path.join(HERE, "amh_ac.ico")
    if not os.path.isfile(ico):
        ico = os.path.join(HERE, "amh.ico")
    if not os.path.isfile(ico):
        return
    ps = ("$w = New-Object -ComObject WScript.Shell; $changed = $false; $leaf = Split-Path -Leaf $env:AMH_ICON; "
          "foreach ($f in @('Desktop','Programs')) { "
          "$d = [Environment]::GetFolderPath($f); if (-not $d) { continue }; "
          "$old = Join-Path $d 'Make Amharic Captions.lnk'; $new = Join-Path $d 'Amharic Captions Studio.lnk'; "
          "if (Test-Path $old) { $o = $w.CreateShortcut($old); $s = $w.CreateShortcut($new); "
          "$s.TargetPath = $o.TargetPath; $s.Arguments = $o.Arguments; $s.WorkingDirectory = $o.WorkingDirectory; "
          "$s.Description = 'Amharic Captions Studio'; $s.IconLocation = $env:AMH_ICON + ',0'; $s.Save(); "
          "Remove-Item -Force $old; $changed = $true } "
          "elseif (Test-Path $new) { $s = $w.CreateShortcut($new); if ($s.IconLocation -notlike ('*' + $leaf + '*')) { "
          "$s.IconLocation = $env:AMH_ICON + ',0'; $s.Save(); $changed = $true } } }; "
          "$ie = Join-Path $env:SystemRoot 'System32\\ie4uinit.exe'; if ($changed -and (Test-Path $ie)) { & $ie -show }")
    env = dict(os.environ, AMH_ICON=ico)
    try:
        subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", ps],
                       env=env, timeout=30, capture_output=True, creationflags=0x08000000)  # CREATE_NO_WINDOW
    except Exception:
        pass


def main():
    global WINDOW
    ap = argparse.ArgumentParser()
    ap.add_argument("files", nargs="*", help="a video to open (dropped on the shortcut)")
    ap.add_argument("--ui", default=os.path.join(HERE, ".."))
    ap.add_argument("--ext", default=None)
    ap.add_argument("--debug", action="store_true")
    a = ap.parse_args()
    ext_dir = os.path.realpath(a.ext or a.ui)

    unblock_window_files()
    threading.Thread(target=refresh_shortcut_icon, daemon=True).start()
    try:
        import webview
        from webview.dom import DOMEventHandler
    except Exception:
        note_window_failure()
        return console_fallback(ext_dir, a.files)

    start_server(a.ui, ext_dir, a.files)
    print("Amharic Captions app: http://127.0.0.1:%d/index.html" % PORT, flush=True)

    def on_drop(e):
        files = (e.get("dataTransfer") or {}).get("files") or []
        paths = [f.get("pywebviewFullPath") for f in files if f.get("pywebviewFullPath")]
        if paths:
            WINDOW.evaluate_js("window.__amhDropped && window.__amhDropped(%s)" % json.dumps(paths))

    def on_start(w):
        w.dom.document.events.dragover += DOMEventHandler(lambda e: None, True, True)
        w.dom.document.events.drop += DOMEventHandler(on_drop, True, True)

    # Amharic Captions Studio (1.17.0): a desktop-sized window (the Studio
    # layout needs room); a small screen gets most of it, never more.
    w, h = 1280, 820
    try:
        sc = webview.screens[0]
        w, h = min(w, int(sc.width * 0.92)), min(h, int(sc.height * 0.88))
    except Exception:
        pass
    WINDOW = webview.create_window(
        "Amharic Captions Studio", "http://127.0.0.1:%d/index.html" % PORT,
        width=max(520, w), height=max(600, h), min_size=(420, 600), background_color="#1e1f22")
    storage = os.path.join(os.path.expanduser("~"), ".amharic_captions_app")
    try:
        webview.start(on_start, WINDOW, private_mode=False, storage_path=storage, debug=a.debug)
    except Exception:
        note_window_failure()
        console_fallback(ext_dir, a.files)
    for c in list(CHILDREN.values()):
        c.kill()


if __name__ == "__main__":
    main()
