"""1.95.128 "Fix it for me": both repairers (amh_update.py and the panel's
Node.js twin panel/js/repair.js) on the same broken installs. A small web server
plays the release zip. Everything happens in a temporary folder."""
import http.server
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
PASS = []
FILES = {
    "runtime/python/python.exe": b"MZ python " * 900,
    "runtime/python/python311.dll": os.urandom(300000),
    "runtime/python/Lib/site-packages/numpy/core.pyd": os.urandom(5000),
    "runtime/python/Lib/site-packages/numpy/__init__.py": b"x = 1\n",
    "runtime/python/Lib/site-packages/py.typed": b"",
    "runtime/bin/ffmpeg.exe": os.urandom(900000),
}
KEEP = {"license.json": b"the customer's", "runtime/model/model.bin": b"model", "js/main.js": b"panel"}
RUN_JS = """
const [repair, ext, ...urls] = process.argv.slice(1);
const n = {}; ['fs', 'path', 'crypto', 'zlib', 'http', 'https'].forEach((k) => { n[k] = require(k); });
require(repair).make(n).repair({ ext, urls, onLine: (l) => console.log(l) }).then((r) => console.log(JSON.stringify(r)));
"""


def ok(name):
    PASS.append(name)
    print("  PASS  " + name)


class Server(http.server.BaseHTTPRequestHandler):
    blobs, sent, drops = {}, [0], [0]

    def do_GET(self):
        blob = self.blobs.get(self.path)
        if blob is None:
            self.send_error(404)
            return
        m = re.match(r"bytes=(\d+)-(\d+)$", self.headers["Range"])
        if not m:                                      # as GitHub's storage answers "bytes=-65536"
            self.send_error(501)
            return
        start, end = int(m.group(1)), min(len(blob), int(m.group(2)) + 1)
        part = blob[start:end]
        self.send_response(206)
        self.send_header("Content-Length", str(len(part)))
        self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end - 1, len(blob)))
        self.end_headers()
        if self.drops[0] and len(part) > 200000:       # the connection breaks halfway
            self.drops[0] -= 1
            part = part[:100000]
        self.sent[0] += len(part)
        self.wfile.write(part)

    def log_message(self, *_):
        pass


def put(ext, files):
    for rel, data in files.items():
        p = os.path.join(ext, *rel.split("/"))
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "wb") as f:
            f.write(data)


def get(ext, rel):
    with open(os.path.join(ext, *rel.split("/")), "rb") as f:
        return f.read()


def whole(ext):
    return all(get(ext, r) == d for r, d in list(FILES.items()) + list(KEEP.items()))


def cases(kind, base, addr):
    n = [0]

    def fresh():
        n[0] += 1
        ext = os.path.join(base, kind + str(n[0]), "com.amharic.captions")
        put(ext, FILES)
        put(ext, KEEP)
        subprocess.run([sys.executable, os.path.join(ROOT, "tools", "make_engine_manifest.py"),
                        os.path.join(ext, "runtime"), "9.9.9", "win-x64"], check=True, stdout=subprocess.DEVNULL)
        Server.sent[0] = 0
        return ext

    def start(ext, *names):
        urls = [addr + x for x in (names or ("/good.zip",))]
        if kind == "python":
            cmd = [sys.executable, os.path.join(ROOT, "amh_update.py"), "repair", "--ext", ext] + sum([["--url", u] for u in urls], [])
        else:
            cmd = ["node", "-e", RUN_JS, os.path.join(ROOT, "panel", "js", "repair.js"), ext] + urls
        return subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    def end(p):
        out, err = p.communicate(timeout=90)
        lines = out.splitlines()
        assert lines and lines[-1].startswith("{"), out + err
        return json.loads(lines[-1]), lines

    ext = fresh()
    r, _ = end(start(ext))
    assert r == {"ok": True, "checked": 6, "fixed": []} and Server.sent[0] == 0, r
    ok(kind + ": a healthy engine: nothing is downloaded")

    ext = fresh()
    os.remove(os.path.join(ext, "runtime", "python", "python.exe"))
    put(ext, {"runtime/python/Lib/site-packages/numpy/core.pyd": b"cut off"})
    r, lines = end(start(ext))
    assert r["ok"] and sorted(r["fixed"]) == ["runtime/python/Lib/site-packages/numpy/core.pyd", "runtime/python/python.exe"], r
    assert whole(ext) and Server.sent[0] < 700000 and any(l.startswith("[up] ") for l in lines), Server.sent
    ok(kind + ": a removed and a damaged file come back, only their part of the zip is fetched")

    ext = fresh()
    shutil.rmtree(os.path.join(ext, "runtime", "python"))
    os.remove(os.path.join(ext, "runtime", "bin", "ffmpeg.exe"))
    Server.drops[0] = 1
    r, _ = end(start(ext))
    assert r["ok"] and len(r["fixed"]) == 6 and whole(ext) and Server.drops[0] == 0, r
    ok(kind + ": everything gone and the connection breaks once: continues, all files are back")

    ext = fresh()
    os.remove(os.path.join(ext, "runtime", "bin", "ffmpeg.exe"))
    r, _ = end(start(ext, "/missing.zip", "/good.zip"))
    assert r["ok"] and whole(ext), r
    ok(kind + ": the first address fails: the second is used")

    ext = fresh()
    put(ext, {"runtime/bin/ffmpeg.exe": b"broken"})
    r, _ = end(start(ext, "/evil.zip"))
    assert not r["ok"] and r["error"] == "checksum" and get(ext, "runtime/bin/ffmpeg.exe") == b"broken", r
    ok(kind + ": a file that is not ours is refused (SHA-256), nothing is written")

    ext = fresh()
    lst = os.path.join(ext, "runtime", "engine_files.json")
    for bad in ("runtime/python/../../license.json", "js/main.js", "runtime/bin/C:/x"):
        with open(lst, "w") as f:
            json.dump({"version": "9.9.9", "target": "win-x64", "files": {bad: [1, "0" * 64]}}, f)
        r, _ = end(start(ext))
        assert not r["ok"] and "bad path" in r["error"], r
    assert whole(ext)
    ok(kind + ": a path outside the engine is refused")

    # an antivirus takes the new file again
    ext = fresh()
    victim = os.path.join(ext, "runtime", "python", "python.exe")
    os.remove(victim)
    p = start(ext)
    stop = time.time() + 40
    while time.time() < stop and p.poll() is None:
        try:
            os.remove(victim)
            break
        except OSError:
            time.sleep(0.02)
    r, _ = end(p)
    assert not r["ok"] and r["error"] == "blocked" and r["files"] == ["runtime/python/python.exe"], r
    ok(kind + ": a file that is removed again is reported as blocked, with its name")

    if sys.platform == "win32":                   # a damaged file that is running right now
        ext = fresh()
        exe = os.path.join(ext, "runtime", "bin", "ffmpeg.exe")
        shutil.copyfile(os.path.join(os.environ["SystemRoot"], "System32", "PING.EXE"), exe)
        busy = subprocess.Popen([exe, "-n", "60", "127.0.0.1"], stdout=subprocess.DEVNULL)
        try:
            r, _ = end(start(ext))
        finally:
            busy.kill()
            busy.wait()
        assert r["ok"] and whole(ext), r
        ok(kind + ": a file in use is replaced too")


base = tempfile.mkdtemp(prefix="amh_rep_")
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Server)
threading.Thread(target=srv.serve_forever, daemon=True).start()
try:
    for name, files in (("/good.zip", FILES), ("/evil.zip", {k: v[::-1] + b"!" for k, v in FILES.items()})):
        z = os.path.join(base, "z.zip")
        with zipfile.ZipFile(z, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("START HERE.html", os.urandom(200000))
            for rel, data in files.items():
                zf.writestr("com.amharic.captions/" + rel, data,
                            zipfile.ZIP_STORED if rel.endswith(".typed") else zipfile.ZIP_DEFLATED)
            zf.writestr("Install.cmd", "x")
        with open(z, "rb") as f:
            Server.blobs[name] = f.read()
    addr = "http://127.0.0.1:%d" % srv.server_port
    cases("python", base, addr)
    cases("node", base, addr)
finally:
    srv.shutdown()
    shutil.rmtree(base, ignore_errors=True)

print("\nALL PASS  (%d tests)" % len(PASS))
