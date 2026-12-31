#!/usr/bin/env python3
"""
test_app.py — the desktop app's local server (app/amh_app.py), without a window.

The app shows the Premiere panel in a web view and stands in for the Node
calls CEP normally provides. This checks that stand-in over real HTTP:

  * security: wrong Host, missing token, cross-site boot.js, CORS preflight
    and path traversal are all refused
  * index.html is served with the app scripts injected around the panel's
    own (and the panel's CSP still forbids inline scripts)
  * fs / hash operations behave like Node's *Sync functions (Amharic text
    round-trips, ENOENT on a missing file)
  * spawn: stdout / stderr / exit code arrive in order, stdin reaches the
    child, kill stops it
  * license-server calls are proxied to the API host only

No model, no network, no pywebview needed.

  python tools/test/test_app.py
"""
import hashlib
import http.client
import json
import os
import shutil
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))


# ── a stand-in license server for the proxy test ─────────────────────────────
class Api(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        body = json.dumps({"path": self.path, "origin": self.headers.get("Origin")}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        got = self.rfile.read(n).decode()
        body = json.dumps({"echo": json.loads(got)}).encode()
        self.send_response(429)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


api = ThreadingHTTPServer(("127.0.0.1", 0), Api)
threading.Thread(target=api.serve_forever, daemon=True).start()
API = "http://127.0.0.1:%d" % api.server_address[1]
os.environ["AMH_API_URL"] = API          # read by amh_app at import

sys.path.insert(0, os.path.join(REPO, "app"))
import amh_app  # noqa: E402

EXT = tempfile.mkdtemp(prefix="amh_app_ext_")
WORK = tempfile.mkdtemp(prefix="amh_app_work_")
srv = amh_app.start_server(os.path.join(REPO, "panel"), EXT, files=[os.path.join(REPO, "README.md")], ports=())
PORT = amh_app.PORT
HOST = "127.0.0.1:%d" % PORT
TOKEN = amh_app.TOKEN

passed = failed = 0


def t(name, fn):
    global passed, failed
    try:
        fn()
        passed += 1
        print("  [OK] " + name)
    except AssertionError as e:
        failed += 1
        print("  [FAIL] %s\n         %s" % (name, e))


def req(method, path, body=None, headers=None, host=HOST, token=True):
    c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=30)
    h = {"Host": host}
    if token:
        h["X-Amh-Token"] = TOKEN
    if body is not None:
        h["Content-Type"] = "application/json"
    h.update(headers or {})
    c.request(method, path, body=json.dumps(body) if body is not None else None, headers=h)
    r = c.getresponse()
    data = r.read().decode("utf-8", "replace")
    c.close()
    return r.status, data


def sync(op, *args):
    st, data = req("POST", "/__api/sync", {"op": op, "args": list(args)})
    assert st == 200, (op, st, data)
    return json.loads(data)


def t_security():
    assert req("GET", "/index.html", host="evil.example:%d" % PORT, token=False)[0] == 403, "foreign Host (DNS rebinding)"
    assert req("POST", "/__api/sync", {"op": "existsSync", "args": [EXT]}, token=False)[0] == 403, "no token"
    assert req("POST", "/__api/sync", {"op": "existsSync", "args": [EXT]}, headers={"X-Amh-Token": "x" * 32})[0] == 403, "wrong token"
    assert req("POST", "/__api/sync", {"op": "existsSync", "args": [EXT]}, host="evil.example:%d" % PORT)[0] == 403, "token but foreign Host"
    assert req("GET", "/__api/poll?id=x&since=0", token=False)[0] == 403, "poll needs the token"
    assert req("GET", "/__app/boot.js", headers={"Sec-Fetch-Site": "cross-site"}, token=False)[0] == 403, "cross-site boot.js"
    st, _ = req("OPTIONS", "/__api/sync", headers={"Origin": "https://evil.example",
                                                    "Access-Control-Request-Method": "POST",
                                                    "Access-Control-Request-Headers": "x-amh-token"}, token=False)
    assert st >= 400, "CORS preflight must never be approved (got %d)" % st
    assert req("GET", "/..%2F..%2FREADME.md", token=False)[0] in (403, 404), "path traversal"
    assert req("GET", "/__app/amh_app.py", token=False)[0] == 404, "only the app's web files are served"


def t_index():
    st, html = req("GET", "/index.html", token=False)
    assert st == 200
    i_boot, i_shim = html.find("/__app/boot.js"), html.find("/__app/node_shim.js")
    i_csi, i_main, i_mode = html.find("./js/CSInterface.js"), html.find("./js/main.js"), html.find("/__app/app_mode.js")
    assert 0 < i_boot < i_shim < i_csi < i_main < i_mode, "boot, shim before CSInterface; app_mode after main.js"
    i_core, i_studio, i_script = html.find("/__app/studio_core.js"), html.find("/__app/studio.js"), html.find("/__app/studio_script.js")
    assert i_script < html.find("/__app/studio_cuts.js"), "Clean up after the Script view"
    assert i_core < html.find("/__app/studio_edit_core.js") < i_studio, "the editor's pure part with the other pure part"
    assert i_script < html.find("/__app/studio_edit.js") < html.find("/__app/studio_cuts.js"), "the editor after the Script view, before Clean up"
    assert i_mode < i_core < i_studio < i_script, "the Studio after app_mode.js: its pure part, the shell, the Script view"
    assert "/__app/app.css" in html
    assert "script-src 'self'" in html, "the panel's CSP stays strict (no inline script needed)"
    assert "script-src 'self' 'wasm-unsafe-eval';" in html and "unsafe-eval'" not in html.replace("'wasm-unsafe-eval'", ""), \
        "only WebAssembly is added (live caption style), never eval"
    st, js = req("GET", "/__app/boot.js", token=False)
    boot = json.loads(js[js.index("=") + 1:].rstrip(";"))
    assert st == 200 and boot["token"] == TOKEN and boot["ext"] == os.path.realpath(EXT)
    assert boot["api"] == API and boot["files"] == [os.path.join(REPO, "README.md")]
    assert boot["info"]["platform"] == sys.platform and boot["info"]["tmp"]
    # the problem report's system line (1.69)
    assert boot["info"]["totalmem"] > 1e8 and boot["info"]["cpus"] >= 1 and boot["info"]["release"], boot["info"]
    # 1.94.13: boot.js is readable by every page script - only the env keys the
    # panel/app actually use may leave the server, never a stray secret.
    os.environ["AMH_TEST_SECRET"] = "never-show-this"
    old_local = os.environ.get("LOCALAPPDATA")
    os.environ["LOCALAPPDATA"] = os.path.join(EXT, "local")
    try:
        st, js = req("GET", "/__app/boot.js", token=False)
        boot = json.loads(js[js.index("=") + 1:].rstrip(";"))
        env = boot["info"]["env"]
        assert "AMH_TEST_SECRET" not in env and "AMH_API_URL" not in env, env
        assert env.get("LOCALAPPDATA") == os.path.join(EXT, "local"), "the keys the panel uses still pass"
    finally:
        del os.environ["AMH_TEST_SECRET"]
        if old_local is None:
            os.environ.pop("LOCALAPPDATA", None)
        else:
            os.environ["LOCALAPPDATA"] = old_local
    for f in ("node_shim.js", "app_mode.js", "app.css", "studio_core.js", "studio.js", "studio_script.js", "studio_cuts.js", "studio_edit_core.js", "studio_edit.js", "studio_subs.js"):
        assert req("GET", "/__app/" + f, token=False)[0] == 200, f
    assert html.find("/__app/studio_cuts.js") < html.find("/__app/studio_subs.js"), "the live caption style last"
    # app/vendor (JASSUB): served with the types a browser needs, never outside the folder
    import urllib.request
    def raw(path):
        try:
            with urllib.request.urlopen("http://127.0.0.1:%d%s" % (amh_app.PORT, path), timeout=10) as r:
                return r.status, r.headers.get("Content-Type", ""), r.read()
        except urllib.error.HTTPError as e:
            return e.code, "", b""
    st, ct, body = raw("/__app/vendor/jassub/dist/jassub.js")
    assert st == 200 and ct.startswith("text/javascript") and b"../../abslink/src/abslink.js" in body, (st, ct)
    st, ct, body = raw("/__app/vendor/jassub/dist/wasm/jassub-worker.wasm")
    assert st == 200 and ct == "application/wasm" and body[:4] == b"\0asm", (st, ct)
    for bad in ("/__app/vendor/../amh_app.py", "/__app/vendor/%2e%2e/amh_app.py", "/__app/vendor/NOTICE.txt", "/__app/vendor/nope.js"):
        assert raw(bad)[0] == 404, bad


def t_peaks():
    # the Studio timeline's sound wave: ffmpeg's raw sound -> loudness steps
    import array
    raw = os.path.join(tempfile.gettempdir(), "amh_peaks_test_%d.raw" % os.getpid())
    a = array.array("h", [0] * 40 + [16000] * 40 + [-32000] * 40)      # quiet, half, full (negative)
    with open(raw, "wb") as f:
        f.write(a.tobytes() if sys.byteorder == "little" else a.byteswap() or a.tobytes())
    r = sync("peaks", raw, 2000, 50)                                    # 40 samples a step
    assert r["result"] == [0, 50, 100], r
    assert not os.path.exists(raw), "the temp file is removed"
    # only our own temp files
    other = os.path.join(WORK, "amh_peaks_x.raw")
    with open(other, "wb") as f:
        f.write(b"\0\0")
    assert "err" in sync("peaks", other, 2000, 50)
    assert "err" in sync("peaks", os.path.join(tempfile.gettempdir(), "secret.raw"), 2000, 50)


def t_packed():
    # every file the app serves is packed by BOTH builds (1.17.0: the Studio's
    # two new files were almost left out of the zips)
    win = open(os.path.join(REPO, "tools", "build_win.ps1"), encoding="utf-8").read()
    mac = open(os.path.join(REPO, "tools", "build.sh"), encoding="utf-8").read()
    for f in sorted(amh_app.APP_FILES | {"amh_app.py"}):
        assert '"%s"' % f in win, "build_win.ps1 does not pack app/" + f
        assert (" %s " % f in mac) or (" %s;" % f in mac), "build.sh does not pack app/" + f
    assert 'Copy-Item -Recurse (Join-Path $ROOT "app\\vendor")' in win and 'cp -R "$ROOT/app/vendor"' in mac, "app/vendor (JASSUB) is packed"
    assert os.path.isfile(os.path.join(REPO, "app", "vendor", "NOTICE.txt")), "the vendored code's licenses are listed"
    assert not os.path.exists(os.path.join(REPO, "app", "vendor", "rvfc-polyfill")), "no GPL code in app/vendor"


def t_fs():
    p = os.path.join(WORK, "ሙከራ", "a.srt")
    assert sync("mkdirSync", os.path.dirname(p), {"recursive": True}) == {"result": None}
    text = "1\r\n00:00:00,000 --> 00:00:01,000\r\nሰላም ለዓለም\r\n"
    sync("writeFileSync", p, text, {"encoding": "utf8", "mode": 0o600})
    assert sync("readFileSync", p)["result"] == text, "Amharic + CRLF round-trip unchanged"
    assert sync("existsSync", p)["result"] is True
    st = sync("statSync", p)["result"]
    assert st["size"] == len(text.encode("utf-8")) and st["isFile"] and not st["isDirectory"] and st["mtimeMs"] > 0
    q = p + ".bak"
    sync("copyFileSync", p, q)
    sync("renameSync", q, q + "2")
    assert sorted(sync("readdirSync", os.path.dirname(p))["result"]) == ["a.srt", "a.srt.bak2"]
    sync("unlinkSync", q + "2")
    r = sync("readFileSync", q + "2")
    assert r.get("err", {}).get("code") == "ENOENT", r
    assert sync("existsSync", q + "2")["result"] is False
    assert sync("hash", "sha1", "ab:ሀ")["result"] == hashlib.sha1("ab:ሀ".encode()).hexdigest()
    assert sync("hash", "sha256", "x")["result"] == hashlib.sha256(b"x").hexdigest()
    assert "err" in sync("noSuchOp"), "unknown operations are refused"


def poll_all(cid, timeout=20):
    events, since, t0 = [], 0, time.time()
    while time.time() - t0 < timeout:
        st, data = req("GET", "/__api/poll?id=%s&since=%d" % (cid, since))
        if st == 404:
            break
        r = json.loads(data)
        events += r["events"]
        since += len(r["events"])
        if r["done"]:
            break
    return events


def t_spawn():
    code = ("import sys; print('out1', flush=True); sys.stderr.write('err1\\n'); sys.stderr.flush();"
            "line = sys.stdin.readline(); print('got:' + line.strip(), flush=True); sys.exit(3)")
    cid = sync("spawn", sys.executable, ["-c", code], None, None, 0)["result"]
    st, data = req("POST", "/__api/stdin", {"id": cid, "data": "ሰላም\n"})
    assert st == 200 and json.loads(data)["ok"]
    ev = poll_all(cid)
    out = "".join(e["d"] for e in ev if e["t"] == "stdout")
    err = "".join(e["d"] for e in ev if e["t"] == "stderr")
    assert "out1" in out and "got:ሰላም" in out, out
    assert "err1" in err, err
    assert ev[-1] == {"t": "exit", "code": 3}, ev[-1]
    assert req("GET", "/__api/poll?id=%s&since=0" % cid)[0] == 404, "a finished child is forgotten"


def t_kill():
    cid = sync("spawn", sys.executable, ["-c", "import time; time.sleep(60)"], None, None, 0)["result"]
    time.sleep(0.5)
    req("POST", "/__api/kill", {"id": cid})
    t0 = time.time()
    ev = poll_all(cid, timeout=15)
    assert ev and ev[-1]["t"] == "exit" and time.time() - t0 < 10, ev


def t_timeout():
    cid = sync("spawn", sys.executable, ["-c", "import time; time.sleep(60)"], None, None, 800)["result"]
    t0 = time.time()
    ev = poll_all(cid, timeout=15)
    assert ev and ev[-1]["t"] == "exit" and time.time() - t0 < 10, "timeout_ms kills the child"


def t_env():
    # 1.94.13: the page sends only its own keys; the child must still inherit
    # the server's real environment (PATH, TEMP, SYSTEMROOT, ...).
    os.environ["AMH_PARENT_MARK"] = "parent"
    try:
        cid = sync("spawn", sys.executable,
                   ["-c", "import os; print(os.environ.get('AMH_X'), os.environ.get('AMH_PARENT_MARK'))"],
                   {"AMH_X": "ok42"}, WORK, 0)["result"]
        out = "".join(e["d"] for e in poll_all(cid) if e["t"] == "stdout")
        assert "ok42 parent" in out, out
    finally:
        del os.environ["AMH_PARENT_MARK"]


def t_proxy():
    st, data = req("POST", "/__api/proxy", {"url": "https://evil.example/api/x", "method": "GET"})
    assert st == 403, "only the license server is reachable"
    st, data = req("POST", "/__api/proxy", {"url": API + "/api/trial?mid=abc", "method": "GET"})
    r = json.loads(data)
    assert st == 200 and r["status"] == 200, r
    assert json.loads(r["body"]) == {"path": "/api/trial?mid=abc", "origin": None}, "no Origin header, like the SRT maker"
    st, data = req("POST", "/__api/proxy", {"url": API + "/api/validate", "method": "POST", "body": json.dumps({"mid": "m"})})
    r = json.loads(data)
    assert r["status"] == 429 and json.loads(r["body"]) == {"echo": {"mid": "m"}}, "status and body passed through"
    assert req("POST", "/__api/proxy", {"url": API + "/x"}, token=False)[0] == 403


def t_fixed_port():
    # Settings live in localStorage, which belongs to the page's origin
    # (host + PORT): the app must come back on the same port every launch.
    import socket
    blocker = socket.socket()
    blocker.bind(("127.0.0.1", 0))
    taken = blocker.getsockname()[1]
    free = socket.socket(); free.bind(("127.0.0.1", 0)); want = free.getsockname()[1]; free.close()
    s1 = amh_app.start_server(os.path.join(REPO, "panel"), EXT, ports=(taken, want))
    got = amh_app.PORT
    s1.shutdown(); s1.server_close(); blocker.close()
    amh_app.PORT = PORT
    assert got == want, "first FREE preferred port is used (%d busy, wanted %d, got %d)" % (taken, want, got)
    assert amh_app.APP_PORTS and all(1024 < p < 65536 for p in amh_app.APP_PORTS)
    # Another app ALREADY SERVING the preferred port (a second Windows user on
    # the same PC): this one must not share it, it moves to the next port.
    free = socket.socket(); free.bind(("127.0.0.1", 0)); p1 = free.getsockname()[1]; free.close()
    free = socket.socket(); free.bind(("127.0.0.1", 0)); p2 = free.getsockname()[1]; free.close()
    other = amh_app.start_server(os.path.join(REPO, "panel"), EXT, ports=(p1,))
    assert amh_app.PORT == p1
    mine = amh_app.start_server(os.path.join(REPO, "panel"), EXT, ports=(p1, p2))
    got2 = amh_app.PORT
    mine.shutdown(); mine.server_close(); other.shutdown(); other.server_close()
    amh_app.PORT = PORT
    assert got2 == p2, "a port another app is serving is never shared (wanted %d, got %d)" % (p2, got2)


def t_media():
    # The review preview: a <video> cannot send our token, so a file the page
    # asked for gets an unguessable URL; byte ranges make seeking work.
    vid = os.path.join(WORK, "ቪዲዮ clip(2).mp4")
    data = bytes(range(256)) * 40                      # 10240 bytes
    with open(vid, "wb") as f:
        f.write(data)
    url = sync("media", vid)["result"]
    assert url.startswith("/__media/") and len(url.split("/")[2]) == 24, url
    assert sync("media", vid)["result"] == url, "same file, same URL"

    def get(path, headers=None):
        c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=30)
        h = {"Host": HOST}
        h.update(headers or {})
        c.request("GET", path, headers=h)
        r = c.getresponse()
        body = r.read()
        c.close()
        return r.status, dict(r.getheaders()), body

    st, h, body = get(url)                              # no token needed: the URL is the secret
    assert st == 200 and body == data and h["Content-Type"] == "video/mp4" and h["Accept-Ranges"] == "bytes", (st, h)
    st, h, body = get(url, {"Range": "bytes=100-199"})
    assert st == 206 and body == data[100:200] and h["Content-Range"] == "bytes 100-199/10240", (st, h)
    st, h, body = get(url, {"Range": "bytes=10000-"})
    assert st == 206 and body == data[10000:] and h["Content-Range"] == "bytes 10000-10239/10240"
    st, h, body = get(url, {"Range": "bytes=-40"})
    assert st == 206 and body == data[-40:]
    st, h, _ = get(url, {"Range": "bytes=99999-"})
    assert st == 416 and h["Content-Range"] == "bytes */10240"
    assert get(url, {"Sec-Fetch-Site": "cross-site"})[0] == 403, "other websites cannot read it"
    assert get("/__media/" + "0" * 24 + "/x.mp4")[0] == 404, "only files the page asked for"
    assert get(url, {"Host": "evil.example:%d" % PORT})[0] == 403
    assert sync("media", os.path.join(WORK, "missing.mp4")).get("err", {}).get("code") == "ENOENT"
    wav = os.path.join(WORK, "a.wav")
    open(wav, "wb").write(b"RIFF")
    assert get(sync("media", wav)["result"])[1]["Content-Type"] == "audio/wav"


def read_clipboard():
    if sys.platform == "win32":
        import ctypes
        u32, k32 = ctypes.windll.user32, ctypes.windll.kernel32
        u32.GetClipboardData.restype = ctypes.c_void_p
        k32.GlobalLock.restype = ctypes.c_wchar_p
        k32.GlobalLock.argtypes = (ctypes.c_void_p,)
        k32.GlobalUnlock.argtypes = (ctypes.c_void_p,)
        for _ in range(20):
            if u32.OpenClipboard(None):
                break
            time.sleep(0.05)
        try:
            h = u32.GetClipboardData(13)
            text = k32.GlobalLock(h) if h else None
            if h:
                k32.GlobalUnlock(h)
            return text
        finally:
            u32.CloseClipboard()
    import subprocess
    if sys.platform == "darwin":
        return subprocess.run(["pbpaste"], capture_output=True,
                              env=dict(os.environ, LANG="en_US.UTF-8")).stdout.decode("utf-8")
    return None


def t_editors():
    # "Open in CapCut / DaVinci Resolve": found where each installer puts it,
    # only those two names can be opened, and the .srt location is copied.
    found = sync("editors")["result"]
    assert set(found) == {"capcut", "davinci"} and all(isinstance(v, bool) for v in found.values()), found
    assert "err" in sync("openEditor", "C:/Windows/System32/calc.exe"), "only known editors, never a path"
    fake = os.path.join(WORK, "fake home ቤት")
    keep = {k: os.environ.get(k) for k in ("LOCALAPPDATA", "PROGRAMFILES", "PROGRAMW6432", "PROGRAMFILES(X86)",
                                           "APPDATA", "PROGRAMDATA", "HOME")}
    try:
        for k in keep:
            os.environ[k] = fake
        if sys.platform == "win32":
            exe = os.path.join(fake, "CapCut", "Apps", "CapCut.exe")
            os.makedirs(os.path.dirname(exe))
            open(exe, "wb").close()
            assert amh_app.find_editor("capcut") == exe
            assert amh_app.find_editor("davinci") is None
            lnk = os.path.join(fake, "Microsoft", "Windows", "Start Menu", "Programs", "Blackmagic Design", "DaVinci Resolve.lnk")
            os.makedirs(os.path.dirname(lnk))
            open(lnk, "wb").close()
            assert amh_app.find_editor("davinci") == lnk, "a Start-menu shortcut counts"
            # 1.50: started like the person does (shortcut), else the .exe from
            # its own folder — never os.startfile on a bare .exe
            calls = []
            real_sf, real_po, real_fw = os.startfile, amh_app.subprocess.Popen, amh_app._front_window
            os.startfile = lambda p: calls.append(("startfile", p))
            amh_app.subprocess.Popen = lambda a, **k: calls.append(("popen", a[0], k.get("cwd")))
            amh_app._front_window = lambda e: False
            try:
                assert amh_app.open_editor("davinci") is True and calls[-1] == ("startfile", lnk), calls
                assert amh_app.open_editor("capcut") is True and calls[-1] == ("popen", exe, os.path.dirname(exe)), calls
                # 1.53: already open -> its window to the front, nothing started again
                n = len(calls)
                amh_app._front_window = lambda e: e == "capcut.exe"
                assert amh_app.open_editor("capcut") is True and len(calls) == n, calls
            finally:
                os.startfile, amh_app.subprocess.Popen, amh_app._front_window = real_sf, real_po, real_fw
        elif sys.platform == "darwin":
            app = os.path.join(fake, "Applications", "DaVinci Resolve", "DaVinci Resolve.app")
            os.makedirs(app)
            found = amh_app.find_editor("davinci")
            assert found == app or (found or "").startswith("/Applications/"), found
            if not os.path.isdir("/Applications/CapCut.app"):
                cc = os.path.join(fake, "Applications", "CapCut.app")
                os.makedirs(cc)
                assert amh_app.find_editor("capcut") == cc, amh_app.find_editor("capcut")
    finally:
        for k, v in keep.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
    if sys.platform in ("win32", "darwin"):
        before = read_clipboard()
        path = os.path.join(WORK, "ቪዲዮ clip (2).srt")
        try:
            assert sync("copyText", path)["result"] is True
            assert read_clipboard() == path, (read_clipboard(), path)
        finally:
            if before is not None:
                amh_app.copy_text(before)


print("desktop app server (app/amh_app.py) on %s" % HOST)
t("security: foreign Host, no/wrong token, cross-site boot.js, CORS preflight, traversal refused", t_security)
t("index.html: app scripts injected around the panel's own; CSP unchanged; boot.js carries token + dropped file", t_index)
t("peaks: the Studio timeline's sound wave from ffmpeg's raw sound; only our own temp files", t_peaks)
t("builds: every app file is packed for Windows and Mac", t_packed)
t("fs: Amharic round-trip, stat, copy/rename/readdir/unlink, ENOENT, hashes like Node", t_fs)
t("spawn: stdout, stderr, stdin (Amharic) and exit code arrive in order", t_spawn)
t("spawn: kill stops a running child", t_kill)
t("spawn: timeout kills a hung child", t_timeout)
def t_base64():
    # the caption-style preview is a binary picture: read as base64, pictures only
    import base64
    pic = os.path.join(WORK, "prev.webp")
    raw = bytes(range(256)) * 4
    with open(pic, "wb") as f:
        f.write(raw)
    assert base64.b64decode(sync("readBase64", pic)["result"]) == raw, "binary picture read intact"
    txt = os.path.join(WORK, "notes.txt")
    with open(txt, "w") as f:
        f.write("x")
    assert "err" in sync("readBase64", txt), "only pictures"


t("readBase64: the style preview picture arrives intact; only small pictures", t_base64)
t("spawn: env and cwd are passed to the child", t_env)
t("proxy: license-server calls only, status + body passed through, token required", t_proxy)
t("fixed port: the first free preferred port, so saved settings survive a restart", t_fixed_port)
t("media: review video served by unguessable URL with byte ranges (seek); cross-site, foreign Host, unknown refused", t_media)
def t_rename_link():
    if os.name == "nt":
        return   # Windows: the .lnk rename runs in PowerShell (checked by test_cmd_syntax.py)
    d = tempfile.mkdtemp(prefix="amh_desk_")
    try:
        target = os.path.join(d, "launcher.command")
        open(target, "w").close()
        old = os.path.join(d, "Make Amharic Captions.command")
        os.symlink(target, old)
        assert amh_app.rename_mac_link(d) is True, "the old link is renamed"
        new = os.path.join(d, "Amharic Captions Studio.command")
        assert os.path.islink(new) and os.readlink(new) == target and not os.path.lexists(old), os.listdir(d)
        assert amh_app.rename_mac_link(d) is False, "nothing to do the second time"
        open(old, "w").close()   # a real file (not our link) is never touched
        assert amh_app.rename_mac_link(d) is False and os.path.isfile(old)
    finally:
        shutil.rmtree(d, ignore_errors=True)


def t_capcut_closes():
    """Update in CapCut: our project is closed like with its own X, never under an export, never another one."""
    import amh_ccopen as O
    root = tempfile.mkdtemp()
    d, two = os.path.join(root, "ours"), os.path.join(root, "two")
    os.mkdir(d), os.mkdir(two)
    lock = os.path.join(d, ".locked")

    class Win:
        ws, small, at_home, ok, did = [1], [1], False, True, ()

        def windows(self, small=False): return self.small if small else self.ws
        def size(self, h): return 1410, 900
        def home(self, h): return self.at_home
        def free(self, h): return self.ok
        def close(self, h): self.did += ("close",)
        def show(self): self.did += ("show",)
    w, now = Win(), [100.0]
    ask = lambda: O.close(d, w, lambda: now[0])
    assert ask() == "closed" and not w.did, "not open"
    open(lock, "w").close()
    w.ok = False
    assert ask() == "dialog" and not w.did, "an export in front is never closed"
    w.ok = True
    assert ask() == "wait" and ask() == "wait" and w.did == ("close",), "one X, then wait"
    now[0] += 9
    assert ask() == "wait" and w.did == ("close",) * 2, "still open: once more"
    os.remove(lock)
    assert ask() == "closed"
    open(lock, "w").close()
    now[0] += 9
    w.did, w.ws = (), []
    assert ask() == "wait" and w.did == ("show",), "down in the taskbar"
    w.small = []
    assert ask() == "closed", "a mark left from a crash"
    w.ws = w.small = [1]
    open(os.path.join(two, ".locked"), "w").close()
    os.utime(os.path.join(two, ".locked"), (time.time() + 60,) * 2)
    assert ask() == "closed" and "close" not in w.did, "another project is on the screen: it stays"
    shutil.rmtree(root)


def t_capcut_follow():
    """Captions follow my cuts: one line of CapCut's settings, only when CapCut has ended, only on the click."""
    import amh_ccopen as O
    root = tempfile.mkdtemp()
    f, d = os.path.join(root, "globalSetting"), os.path.join(root, "p", "ours")
    os.makedirs(d)
    A, B = b"[General]\r\nx=C:/\xc3\xa9\r\nlinkageEnableTypes=", b"\r\nlast=1\r\n"
    was = A + b"text, effect, sticker, filter, adjust, sound, tts" + B

    def put(data):
        with open(f, "wb") as h:
            h.write(data)

    def got():
        with open(f, "rb") as h:
            return h.read()

    class Win:
        ws, small, at_home, ok, did = [1], [1], False, True, ()

        def windows(self, small=False): return self.small if small else self.ws
        def size(self, h): return 1410, 900
        def home(self, h): return self.at_home
        def free(self, h): return self.ok
        def close(self, h): self.did += ("close",)
        def show(self): self.did += ("show",)
    w, now, runs = Win(), [100.0], [True]
    ask = lambda on=True: O.set_follow(d, on, w, f, lambda: runs[0], lambda: now[0])
    assert O.follow(f) == "" and ask() == "", "no such file: no button"
    for odd in (b"[General]\nx=1\n", A + B, A + b"text" + B + b"linkageEnableTypes=text\n"):
        put(odd)
        assert O.follow(f) == "" and ask() == "" and got() == odd, "another CapCut: hands off"
    put(was)
    assert O.follow(f) == "off"
    lock = os.path.join(d, ".locked")
    open(lock, "w").close()
    w.ok = False
    assert ask() == "dialog" and not w.did, "never under an export"
    w.ok = True
    assert ask() == "wait" and w.did == ("close",), "our project first"
    os.remove(lock)
    now[0] += 1
    assert ask() == "wait" and w.did == ("close",), "its first page is not there yet"
    now[0] += 9
    assert ask() == "other" and w.did == ("close",), "another project on the screen: it stays"
    w.at_home, w.ok = True, False
    assert ask() == "dialog" and w.did == ("close",)
    w.ok = True
    assert ask() == "wait" and ask() == "wait" and w.did == ("close",) * 2, "then CapCut itself, one X"
    w.ws = w.small = []
    assert ask() == "wait"
    now[0] += 20
    assert ask() == "wait", "it needs its time"
    now[0] += 30
    assert ask() == "stay" and got() == was, "nothing is written while it runs"
    runs[0] = False
    assert ask() == "done" and O.follow(f) == "on"
    assert got() == A + b"text, effect, sticker, filter, adjust, vice, sound, tts" + B, "only this line, as CapCut writes it"
    assert ask() == "done" and ask(False) == "done" and got() == was, "and back, byte for byte"
    assert os.listdir(root) == ["globalSetting", "p"]
    shutil.rmtree(root)


def t_capcut_opens():
    """CapCut opens our project by itself: only on its own strip, only by one click, and it says so only when it is true."""
    import amh_ccopen as O
    try:
        import numpy as np
    except ImportError:
        return print("       (skipped: no numpy)")
    bits, other = "1011001001011011", "1101001011010011"
    assert O.start(WORK, bits) is False and O.start(WORK, "x") is False, "not a CapCut project: nothing is started"

    def tile(b, n):                                    # as studio_capcut.js coverFilter draws it, n pixels wide
        a = np.full((480, 480, 3), (30, 110, 75), np.uint8)
        a[24:58, 36:444] = (6, 17, 12)
        for i, c in enumerate(b):
            if c == "1":
                a[29:53, 48 + 24 * i:72 + 24 * i] = (52, 209, 127)
        k = np.linspace(0, 480, n + 1)
        return np.array([[a[int(k[y]):max(int(k[y]) + 1, int(k[y + 1])), int(k[x]):max(int(k[x]) + 1, int(k[x + 1]))].mean((0, 1)) for x in range(n)] for y in range(n)]).astype(np.uint8)

    def page(*tiles):
        a = np.full((900, 1410, 3), 14, np.uint8)
        a[60:230, 300:1360] = (20, 185, 220)            # "New project"
        for img, x, y in tiles:
            h = min(img.shape[0], 900 - y)
            a[y:y + h, x:x + img.shape[1]] = img[:h]
        return a
    for n in (99, 123, 155, 186, 248):                  # screens at 80 % - 200 %
        p = O.find_strip(page((tile(other, n), 306, 500), (tile(bits, n), 306 + n + 40, 500)), bits)
        assert p and 346 + n < p[0] < 346 + 2 * n and 500 < p[1] < 500 + n, ("the second project is ours", n, p)
    assert O.find_strip(page((tile(other, 123), 306, 500)), bits) is None, "another project of ours is never clicked"
    assert O.find_strip(page(), bits) is None
    assert O.find_strip(page((tile(bits, 155), 306, 780)), bits), "the lower part cut off by the window"

    root0 = tempfile.mkdtemp()
    d = os.path.join(root0, "ours")
    os.mkdir(d)
    ours = page((tile(bits, 123), 306, 500))

    class Win:
        def __init__(self, pages, opens=True):
            self.pages, self.opens, self.did, self.n = pages, opens, [], 0

        def windows(self, small=False):
            return [1]

        def size(self, h):
            return 1410, 900

        def free(self, h):
            return True

        def blocked(self, ws):
            return O._Win.blocked(self, ws) if ws else False

        def image(self, h):
            self.n += 1
            return self.pages(self)

        def home(self, h):
            return True

        def click(self, h, x, y):
            self.did.append("click")
            if self.opens:
                open(os.path.join(d, ".locked"), "w").close()

        def scroll(self, h, n):
            self.did.append(n)
    now = [0.0]

    def go(win, **k):
        now[0], said = 0.0, []
        if os.path.exists(os.path.join(d, ".locked")):
            os.remove(os.path.join(d, ".locked"))
        r = O.run(d, bits, win, lambda s, o='': said.append((s, o) if o else s), wait=60, sleep=lambda s: now.__setitem__(0, now[0] + s), clock=lambda: now[0] + 1000, **k)
        return r, said, win.did
    try:
        assert go(Win(lambda w: ours)) == (True, ["open"], ["click"]), "one click, then CapCut's own mark says it is open"
        assert go(Win(lambda w: page() if w.n < 40 else ours))[0] is True, "it waits while another project is open"
        assert go(Win(lambda w: ours if -3 in w.did and w.did[-1] != 30 else page()))[0] is True, "a small window: scrolled to"
        r = go(Win(lambda w: page()))
        assert r[:2] == (False, ["no"]) and "click" not in r[2] and 30 in r[2], "not seen: no click, back at the top, the card asks for the click"
        r = go(Win(lambda w: ours, opens=False))
        assert r[:2] == (False, ["no"]) and r[2] == ["click"] * 3, "never more than three clicks"
        assert go(Win(lambda w: ours), wanted=lambda: False)[2] == [], "a newer send took over"
        # 1.95.148: an advert stands in front of CapCut's first page (seen on the
        # owner's computer: three clicks into nothing, then "no")
        ad = Win(lambda w: ours)
        ad.free = lambda h: now[0] > 100
        r = go(ad)
        assert r[0] is True and r[1][0] == "popup" and r[1][-2:] == ["wait", "open"] and r[2] == ["click"], "an advert: said, waited for, one click after it"
    finally:
        shutil.rmtree(root0, ignore_errors=True)

    # another project is open in CapCut (seen on the owner's computer: the
    # second video of the day never opened)
    root = tempfile.mkdtemp()
    d, mine, crash = [os.path.join(root, n) for n in ("new", "yesterday", "crashed")]
    for x in (d, mine, crash):
        os.mkdir(x)
    mark = os.path.join(mine, ".locked")

    class Busy(Win):
        dialog = False

        def home(self, h):
            return not os.path.exists(mark)

        def free(self, h):
            return not self.dialog

        def close(self, h):
            self.did.append("close")
            os.remove(mark)

    def busy(win, **k):
        for f, at in ((mark, 2000), (os.path.join(crash, ".locked"), 1000)):
            open(f, "w").close()
            os.utime(f, (at, at))
        win.pages = lambda w: page() if os.path.exists(mark) else ours
        return go(win, **k)
    try:
        r = busy(Busy(None), longest=200)
        assert r[0] is False and set(r[1][:-1]) == {("busy", "yesterday")} and r[2] == [], "never closed unasked; the newest mark is the one on the screen"
        assert 190 < now[0] < 300, "it waits longer than usual, not for ever"
        r = busy(Busy(None), switch=lambda: now[0] > 5)
        assert r[0] is True and r[2] == ["close", "click"] and r[1][-2:] == ["wait", "open"], "asked for: closed once, then ours is opened"
        w = Busy(None)
        w.dialog = True
        r = busy(w, switch=lambda: True, longest=100)
        assert r[0] is False and r[2] == [] and r[1][0] == ("dialog", "yesterday"), "an export is never interrupted, not even when asked"
        w = Busy(None)
        w.windows = lambda small=False: [] if small else [1]
        assert O.others(d) == {"yesterday": 2000.0, "crashed": 1000.0}
        w.home = lambda h: False
        assert "close" not in busy(w, switch=lambda: True)[2], "marks from before CapCut was started mean nothing"
        w = Busy(None)                                  # put down to the taskbar: up first, then closed
        up = []
        w.windows = lambda small=False: [1] if small or up else []
        w.show = lambda: up.append(1)
        r = busy(w, switch=lambda: True)
        assert r[0] is True and up == [1] and r[2] == ["close", "click"], "minimised CapCut is brought up"
    finally:
        shutil.rmtree(root, ignore_errors=True)
    assert O.switch(root) is False, "nothing waits: nothing to switch"


t("Update in CapCut: our project closed like with its own X, never under an export or another one", t_capcut_closes)
t("Captions follow my cuts: one line of CapCut's settings, only when CapCut has ended, back byte for byte", t_capcut_follow)
t("CapCut opens the project we made by itself (its strip, one click, true or not)", t_capcut_opens)
t("1.94.79: the Desktop link becomes 'Amharic Captions Studio' (same target, only our own link)", t_rename_link)
t("editors: CapCut / DaVinci found where installed (or by Start-menu shortcut), no other program can be opened, Amharic .srt path copied", t_editors)
srv.shutdown()
api.shutdown()
shutil.rmtree(EXT, ignore_errors=True)
shutil.rmtree(WORK, ignore_errors=True)
print("\n" + ("ALL PASS" if failed == 0 else "FAILURES: %d" % failed) + "  (%d passed, %d failed)" % (passed, failed))
sys.exit(0 if failed == 0 else 1)
