"""Open ONE project in CapCut (Windows), so that the person does not have to.

CapCut has no way to be told which project to open: its --draft_path ends on
its home page (9.6), and it gives Windows no names for what it shows. So the
project's picture (draft_cover.jpg, ours) carries a small strip of 16 green and
dark fields, another one for every project. This looks at CapCut's own window
(also when it stands behind others), finds exactly that strip and sends CapCut
one click there. The mouse does not move. No strip, no click: the card in the
Studio then says which project to click, as before.
CapCut writes ".locked" into the folder of a project it has open: that is how
we know it worked - nothing is guessed.
"""
import os
import re
import threading
import time

if os.name == "nt":   # the VC++ runtime files in runtime/vcrt, for numpy (see ethio_srt.py)
    _vc = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "runtime", "vcrt")
    if os.path.isdir(_vc):
        try:
            _vcrt = os.add_dll_directory(_vc)
        except (OSError, AttributeError):
            pass

N = 16                   # fields in the strip
INSET = 0.10             # the strip: from 10 % to 90 % of the picture's width ...
STRIP_MID = 0.085        # ... its middle at 8.5 % of the height
# state: wait | open | no | busy (CapCut has ANOTHER project open: `other`)
#        | dialog (the same, with a window of CapCut's on top: an export)
state = {"dir": "", "state": "", "n": 0, "other": "", "switch": False}


def find_strip(img, bits):
    """img: rows x columns x RGB (numpy). bits: '1011...' -> (x, y) to click, or None."""
    import numpy as np
    if len(bits) != N or bits[0] != "1" or bits[-1] != "1":
        return None
    a = img.astype(np.int16)
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    green = (g > 125) & (g - r > 55) & (g - b > 30)
    dark = a.max(axis=2) < 75
    want = np.array([c == "1" for c in bits])
    H, W = green.shape
    size = np.arange(2.5, 24.01, 0.25)                                   # one field, in pixels
    mid = np.rint((np.arange(N) + 0.5)[None, :] * size[:, None]).astype(int)   # sizes x fields
    hits = []
    for y in np.flatnonzero(green.sum(axis=1) >= 14):
        row, dk = green[y], dark[y]
        start = np.flatnonzero(row & ~np.concatenate(([False], row[:-1])))
        if not len(start) or len(start) > 400:
            continue
        x = start[:, None, None] + mid[None, :, :]
        ok = x[:, :, -1] < W
        x = np.minimum(x, W - 1)
        good = ok & np.where(want, row[x], dk[x]).all(axis=2)
        for i, j in zip(*np.nonzero(good)):
            hits.append((int(y), int(start[i]), float(size[j])))
    if not hits:
        return None
    # the topmost, leftmost place seen on at least two rows
    y0, x0, _ = min(hits, key=lambda h: (h[0] // 8, h[1]))
    near = [h for h in hits if abs(h[1] - x0) <= 4 and h[0] - y0 < 40]
    if len({h[0] for h in near}) < 2:
        return None
    s = sorted(h[2] for h in near)[len(near) // 2]
    tile = N * s / (1 - 2 * INSET)
    y = (min(h[0] for h in near) + max(h[0] for h in near)) / 2
    return int(x0 + N * s / 2), int(min(H - 4, y + tile * 0.3))


class _Win:
    """CapCut's windows: see, scroll, click - by message, never the real mouse."""

    def __init__(self):
        import ctypes as C
        from ctypes import wintypes as W
        self.C, self.W = C, W
        self.u, self.g, self.k = C.WinDLL("user32"), C.WinDLL("gdi32"), C.WinDLL("kernel32")
        u, g, k = self.u, self.g, self.k
        P = C.c_void_p
        for f, res, args in (
                (u.GetDC, P, [P]), (u.ReleaseDC, C.c_int, [P, P]), (u.PrintWindow, C.c_int, [P, P, W.UINT]),
                (u.GetClientRect, C.c_int, [P, P]), (u.ClientToScreen, C.c_int, [P, P]), (u.IsIconic, C.c_int, [P]),
                (u.IsWindowVisible, C.c_int, [P]), (u.IsWindowEnabled, C.c_int, [P]), (u.FindWindowW, P, [W.LPCWSTR, W.LPCWSTR]), (u.GetWindowThreadProcessId, W.DWORD, [P, P]),
                (u.PostMessageW, C.c_int, [P, W.UINT, C.c_size_t, C.c_ssize_t]),
                (g.CreateCompatibleDC, P, [P]), (g.CreateCompatibleBitmap, P, [P, C.c_int, C.c_int]), (g.SelectObject, P, [P, P]),
                (g.GetDIBits, C.c_int, [P, P, W.UINT, W.UINT, P, P, W.UINT]), (g.DeleteObject, C.c_int, [P]), (g.DeleteDC, C.c_int, [P]),
                (k.OpenProcess, P, [W.DWORD, C.c_int, W.DWORD]), (k.CloseHandle, C.c_int, [P]),
                (k.QueryFullProcessImageNameW, C.c_int, [P, W.DWORD, P, P])):
            f.restype, f.argtypes = res, args
        try:                                     # real pixels on scaled screens, for this thread only
            u.SetThreadDpiAwarenessContext.argtypes = [P]
            u.SetThreadDpiAwarenessContext.restype = P
            u.SetThreadDpiAwarenessContext(P(-4)) or u.SetThreadDpiAwarenessContext(P(-3))
        except Exception:
            pass

    def _exe(self, hwnd):
        pid = self.W.DWORD()
        self.u.GetWindowThreadProcessId(hwnd, self.C.byref(pid))
        h = self.k.OpenProcess(0x1000, 0, pid.value)
        if not h:
            return ""
        try:
            buf, n = self.C.create_unicode_buffer(1024), self.W.DWORD(1024)
            return os.path.basename(buf.value).lower() if self.k.QueryFullProcessImageNameW(h, 0, buf, self.C.byref(n)) else ""
        finally:
            self.k.CloseHandle(h)

    def windows(self, small=False):
        """CapCut's windows on the screen; small=True: also the ones put down to the taskbar."""
        out = []

        def each(hwnd, _):
            if self.u.IsWindowVisible(hwnd) and (small or not self.u.IsIconic(hwnd)):
                w, h = self.size(hwnd)
                if (small or (w >= 600 and h >= 400)) and self._exe(hwnd) == "capcut.exe":
                    out.append(hwnd)
            return True
        self.u.EnumWindows(self.C.WINFUNCTYPE(self.C.c_int, self.C.c_void_p, self.C.c_void_p)(each), 0)
        return out

    def size(self, hwnd):
        r = self.W.RECT()
        self.u.GetClientRect(hwnd, self.C.byref(r))
        return r.right, r.bottom

    def image(self, hwnd):
        import numpy as np
        w, h = self.size(hwnd)
        if w < 1 or h < 1:
            return None
        dc = self.u.GetDC(hwnd)
        mem = self.g.CreateCompatibleDC(dc)
        bmp = self.g.CreateCompatibleBitmap(dc, w, h)
        old = self.g.SelectObject(mem, bmp)
        try:
            if not self.u.PrintWindow(hwnd, mem, 3):                  # its content only, also behind other windows
                return None
            self.g.SelectObject(mem, old)
            head = (self.C.c_uint32 * 11)(40, w, (-h) & 0xffffffff, 1 | (32 << 16))
            a = np.zeros((h, w, 4), np.uint8)
            self.g.GetDIBits(mem, bmp, 0, h, a.ctypes.data, self.C.byref(head), 0)
            return a[:, :, 2::-1]
        finally:
            self.g.DeleteDC(mem)
            self.g.DeleteObject(bmp)
            self.u.ReleaseDC(hwnd, dc)

    def home(self, hwnd):
        """CapCut's first page: its wide blue "Create project" field at the top."""
        a = self.image(hwnd)
        if a is None:
            return False
        t = a[:max(1, a.shape[0] * 2 // 5)].astype(int)
        return bool(((t[..., 2] > 170) & (t[..., 1] > 140) & (t[..., 0] < 150)).mean() > 0.12)

    def click(self, hwnd, x, y):
        at = (int(y) << 16) | int(x)
        self.u.PostMessageW(hwnd, 0x0200, 0, at)                      # WM_MOUSEMOVE, LBUTTONDOWN, LBUTTONUP
        time.sleep(0.15)
        self.u.PostMessageW(hwnd, 0x0201, 1, at)
        time.sleep(0.06)
        self.u.PostMessageW(hwnd, 0x0202, 0, at)

    def close(self, hwnd):
        """The same as the window's own X: CapCut saves the project and goes to its first page."""
        self.u.PostMessageW(hwnd, 0x0010, 0, 0)                       # WM_CLOSE

    def show(self):
        """CapCut put down to the taskbar: up again, without taking the keyboard."""
        for hwnd in self.windows(True):
            if self.u.IsIconic(hwnd):
                self.u.ShowWindow(hwnd, 4)                            # SW_SHOWNOACTIVATE

    def free(self, hwnd):
        """False while CapCut shows a window that must be answered first (Export)."""
        return bool(self.u.IsWindowEnabled(hwnd))

    def blocked(self, ws):
        """A small window of CapCut's own must be answered before a project can be clicked."""
        if any(self.home(h) for h in ws if not self.free(h)):
            return True
        if ws:
            return False
        h = self.u.FindWindowW(None, "Environment testing")
        return bool(h) and bool(self.u.IsWindowVisible(h)) and self._exe(h) == "vedetector.exe"

    def scroll(self, hwnd, steps):
        w, h = self.size(hwnd)
        p = self.W.POINT(int(w * 0.55), int(h * 0.7))
        self.u.ClientToScreen(hwnd, self.C.byref(p))
        self.u.PostMessageW(hwnd, 0x020A, ((120 * steps) & 0xffff) << 16, ((p.y & 0xffff) << 16) | (p.x & 0xffff))


def is_open(folder):
    return os.path.exists(os.path.join(folder, ".locked"))


def others(folder):
    """The other projects CapCut has open: name -> since when. (A crash leaves
    old marks behind, so the newest one is the one on the screen.)"""
    root, me = os.path.split(folder)
    out = {}
    try:
        for n in os.listdir(root):
            if n != me:
                try:
                    out[n] = os.path.getmtime(os.path.join(root, n, ".locked"))
                except OSError:
                    pass
    except OSError:
        pass
    return out


def run(folder, bits, win, tell, wait=90.0, sleep=time.sleep, clock=time.time, wanted=lambda: True, switch=lambda: False, longest=1800.0):
    """Until the project is open, the time is over, or another send took over.

    CapCut has another project open: it stays as it is. We say so ("busy"), and
    wait up to half an hour. It is closed only when the person asks for it here
    (switch()), and once; or by themselves in CapCut. Then ours is opened."""
    t0 = clock()
    end = t0 + wait
    # a mark left from a crash: CapCut is not even running, so nothing is open
    old = others(folder) if not win.windows(True) else {}
    clicks, seen, looks, last, inuse, shut, held = 0, None, 0, 0.0, 0, 0.0, 0
    while clock() < end and wanted():
        if is_open(folder):
            tell("open")
            return True
        now = {n: t for n, t in others(folder).items() if old.get(n) != t}
        ws = win.windows()
        if now and not clicks and not any(win.home(w) for w in ws):
            inuse += 1
            if inuse >= 4 and clock() - shut > 8:
                name = max(now, key=now.get)
                main = max(ws, key=lambda h: win.size(h)[0] * win.size(h)[1]) if ws else None
                if main and not win.free(main):         # never close it under an export
                    switch()
                    tell("dialog", name)
                else:
                    tell("busy", name)
                    if switch():
                        if not main:                    # minimised: nothing to see or close yet
                            win.show()
                            sleep(1.0)
                            ws = win.windows()
                            main = max(ws, key=lambda h: win.size(h)[0] * win.size(h)[1]) if ws else None
                        if not main or not win.free(main):
                            continue
                        shut = clock()
                        tell("wait")
                        win.close(main)
            end = max(end, min(clock() + wait, t0 + longest))
            sleep(0.5 if inuse < 4 or shut else 1.0)
            continue
        # an advert or CapCut's own computer check in front of its first page: a
        # click does nothing there, and our time must not run out (1.95.148)
        if win.blocked(ws):
            held += 1
            if held >= 4:
                tell("popup")
            end = max(end, min(clock() + wait, t0 + longest))
            sleep(0.5)
            continue
        if inuse >= 4 or held >= 4:
            tell("wait")
        inuse = held = 0
        spot = None
        for hwnd in ws:
            img = win.image(hwnd)
            p = find_strip(img, bits) if img is not None else None
            if p:
                spot = (hwnd,) + p
                break
        if spot and spot == seen:                       # stands still: the list has been drawn
            if clicks >= 3:
                break
            if clock() - last > 6 and wanted() and not is_open(folder):
                win.click(*spot)
                clicks, last = clicks + 1, clock()
        elif not spot and not clicks:
            # A small window: the projects are further down. Only on CapCut's
            # first page, never at once (it is still loading), and back up again
            if len(ws) == 1 and win.home(ws[0]):
                looks += 1
                k = looks % 24
                if k in (10, 13, 16):
                    win.scroll(ws[0], -3)
                elif k == 19:
                    win.scroll(ws[0], 30)
        seen = spot
        sleep(0.5)
    ok = is_open(folder)
    tell("open" if ok else "no")
    return ok


_shut = {"dir": "", "at": 0.0, "win": None}


def close(folder, win=None, clock=time.time):
    """Before "Update in CapCut" (the person's click): asked again and again until
    "closed". CapCut has this project open: the same as its own X, CapCut saves it
    and goes to its first page. "dialog": an export stands in front, never closed."""
    folder = os.path.abspath(str(folder))
    if win is None:
        if os.name != "nt" or not os.path.isfile(os.path.join(folder, "draft_content.json")):
            return ""
        win = _shut["win"] = _shut["win"] or _Win()
    if not is_open(folder):
        return "closed"
    every = win.windows(True)
    if not every:
        return "closed"                                  # a mark left from a crash
    mine = os.path.getmtime(os.path.join(folder, ".locked")) if is_open(folder) else 0
    if any(t > mine for t in others(folder).values()):
        return "closed"                                  # another project is the one on the screen
    if _shut["dir"] == folder and clock() - _shut["at"] < 8:
        return "wait"
    ws = win.windows()
    if not ws:
        win.show()                                       # down in the taskbar
        return "wait"
    main = max(ws, key=lambda h: win.size(h)[0] * win.size(h)[1])
    if win.home(main):
        return "closed"
    if not win.free(main):
        return "dialog"
    _shut.update(dir=folder, at=clock())
    win.close(main)
    return "wait"


# "Captions follow my cuts": CapCut's own Linkage settings > Overlay. One line in
# its settings file, for all its projects: changed only on the person's click
KEY = b"linkageEnableTypes="


def _settings():
    base = os.environ.get("LOCALAPPDATA", "") if os.name == "nt" else ""
    return os.path.join(base, "CapCut", "User Data", "Config", "globalSetting") if base else ""


def _kinds(data):
    """The line's place and its words; None when this CapCut has no such line."""
    if data.count(b"\n" + KEY) != 1:
        return None
    i = data.index(b"\n" + KEY) + 1 + len(KEY)
    ends = [k for k in (data.find(b"\r", i), data.find(b"\n", i)) if k >= 0]
    j = min(ends) if ends else len(data)
    return i, j, [w.strip() for w in data[i:j].split(b",") if w.strip()]


def follow(path=None):
    """"on" / "off"; "" = not known here (a Mac, another CapCut): no button then."""
    try:
        with open(path or _settings(), "rb") as f:
            k = _kinds(f.read())
    except OSError:
        return ""
    return "" if not k or b"text" not in k[2] else "on" if b"vice" in k[2] else "off"


def _write_follow(path, on):
    with open(path, "rb") as f:
        data = f.read()
    i, j, words = _kinds(data)
    words = [w for w in words if w != b"vice"]
    if on:
        words.insert(words.index(b"adjust") + 1 if b"adjust" in words else len(words), b"vice")
    tmp = path + ".amh"
    with open(tmp, "wb") as f:
        f.write(data[:i] + b", ".join(words) + data[j:])
    os.replace(tmp, path)


def _running():
    import subprocess
    try:
        out = subprocess.run(["tasklist", "/FI", "IMAGENAME eq CapCut.exe", "/NH"], capture_output=True, timeout=20,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
        return b"capcut.exe" in out.lower()
    except Exception:
        return True                                      # not known: do not write


_quit = {"at": 0.0, "none": 0.0, "work": 0.0}


def leave(folder, win=None, running=_running, clock=time.time):
    """CapCut ends completely, by its own X and never by force; asked again and
    again until "gone". "dialog": an export in front. "other": another project is on
    the screen, it stays. "stay": no window left, but CapCut has not ended (9.6
    needs about 20 seconds for it)."""
    now = clock()
    if not running():
        _quit.update(at=0.0, none=0.0, work=0.0)
        return "gone"
    if win is None:
        if os.name != "nt":
            return ""
        win = _shut["win"] = _shut["win"] or _Win()
    s = close(folder, win, clock)
    if s != "closed":
        return s
    if not win.windows(True):
        _quit["none"] = _quit["none"] or now
        return "stay" if now - _quit["none"] > 45 else "wait"
    _quit["none"] = 0.0
    ws = win.windows()
    if not ws:
        win.show()
        return "wait"
    main = max(ws, key=lambda h: win.size(h)[0] * win.size(h)[1])
    if not win.home(main):                               # (a moment of this is our own project closing)
        _quit["work"] = _quit["work"] or now
        return "other" if now - _quit["work"] > 6 else "wait"
    _quit["work"] = 0.0
    if not win.free(main):
        return "dialog"
    if now - _quit["at"] > 8:
        _quit["at"] = now
        win.close(main)
    return "wait"


def set_follow(folder, on, win=None, path=None, running=_running, clock=time.time):
    """The person's click, asked again and again until "done" (or what leave() says).
    CapCut writes its settings when it ends, so it must have ended first."""
    path = path or _settings()
    want = "on" if on else "off"
    if follow(path) not in ("on", "off"):
        return ""
    s = leave(folder, win, running, clock)
    if s != "gone":
        return s
    if follow(path) != want:
        _write_follow(path, on)
    return "done" if follow(path) == want else ""


def start(folder, bits):
    """In the background; ask `state` how it goes. False: not on this computer."""
    folder = os.path.abspath(str(folder))
    if os.name != "nt" or not re.fullmatch(r"[01]{%d}" % N, str(bits)) or not os.path.isfile(os.path.join(folder, "draft_content.json")):
        return False
    state.update(dir=folder, state="wait", n=state["n"] + 1, other="", switch=False)
    me = state["n"]

    def work():
        def tell(s, other=""):
            if state["n"] == me:
                state.update(state=s, other=other)

        def switch():                                    # asked for once, done once
            asked = state["n"] == me and state["switch"]
            if asked:
                state["switch"] = False
            return asked
        try:
            run(folder, str(bits), _Win(), tell, wanted=lambda: state["n"] == me, switch=switch)
        except Exception:
            tell("no")
    threading.Thread(target=work, daemon=True).start()
    return True


def switch(folder):
    """The person's click in the Studio: close the other project (CapCut saves it) and open ours."""
    if state["state"] not in ("busy", "dialog") or state["dir"] != os.path.abspath(str(folder)):
        return False
    state["switch"] = True
    return True
