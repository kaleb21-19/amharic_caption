"""1.80 one-tap update: amh_update.py replaces exactly the changed files,
refuses anything unsafe, and puts every file back when something fails.
Everything happens in a temporary folder; the real install is never touched."""
import hashlib
import io
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, ROOT)
import amh_update  # noqa: E402

PASS = []


def ok(name):
    PASS.append(name)
    print("  PASS  " + name)


def make_install(base):
    ext = os.path.join(base, "com.amharic.captions")
    for rel, text in {
        "CSXS/manifest.xml": '<ExtensionManifest ExtensionBundleVersion="1.79.0"/>',
        "js/main.js": "old main",
        "js/core.js": "same core",
        "app/studio.js": "old studio",
        "runtime/ethio_srt.pyc": "old engine",
        "runtime/python/Lib/site-packages/numpy-2.1.0.dist-info/METADATA": "x",
        "runtime/python/python.exe": "py" * 50,
        "runtime/python/python311.dll": "dll",
        "runtime/bin/ffmpeg.exe": "ff" * 100,
        "runtime/model/model.bin": "the model",
        "license.json": "the customer's license",
    }.items():
        p = os.path.join(ext, *rel.split("/"))
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "w", encoding="utf-8") as f:
            f.write(text)
    return ext


def make_package(path, files, version="1.80.0", rid=None):
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("update.json", json.dumps({"version": version, "runtime_id": rid}))
        for name, text in files.items():
            zf.writestr(name, text)
    h = hashlib.sha256(pathlib.Path(path).read_bytes()).hexdigest()
    return pathlib.Path(path).as_uri(), h, os.path.getsize(path)


def run(url, sha, size, ext, version="1.80.0"):
    urls = url if isinstance(url, list) else [url]
    p = subprocess.run([sys.executable, os.path.join(ROOT, "amh_update.py"), "apply"] + sum([["--url", u] for u in urls], []) + ["--sha256", sha,
                        "--size", str(size), "--ext", ext, "--version", version], capture_output=True, text=True)
    last = [l for l in p.stdout.splitlines() if l.startswith("{")][-1]
    return json.loads(last)


def read(ext, rel):
    with open(os.path.join(ext, *rel.split("/")), encoding="utf-8") as f:
        return f.read()


base = tempfile.mkdtemp(prefix="amh_upd_")
try:
    ext = make_install(base)
    rid = amh_update.runtime_id(os.path.join(ext, "runtime"))
    assert len(rid) == 16
    # the same install twice: the same id; another package version: another id
    assert amh_update.runtime_id(os.path.join(ext, "runtime")) == rid
    other = make_install(os.path.join(base, "other"))
    os.rename(os.path.join(other, "runtime/python/Lib/site-packages/numpy-2.1.0.dist-info"),
              os.path.join(other, "runtime/python/Lib/site-packages/numpy-2.2.0.dist-info"))
    assert amh_update.runtime_id(os.path.join(other, "runtime")) != rid, "a new numpy changes the id"
    ok("runtime id: the same for the same Python/packages/ffmpeg, different when a package changes")

    # a normal update: changed files replaced, unchanged kept, new files added,
    # the license, Python, ffmpeg and the model never touched
    pkg = os.path.join(base, "u1.zip")
    url, sha, size = make_package(pkg, {
        "CSXS/manifest.xml": '<ExtensionManifest ExtensionBundleVersion="1.80.0"/>',
        "js/main.js": "new main",
        "js/core.js": "same core",
        "app/studio.js": "new studio",
        "app/new_file.js": "brand new",
        "runtime/ethio_srt.pyc": "new engine",
    }, rid=rid)
    r = run(url, sha, size, ext)
    assert r == {"ok": True, "changed": 5, "version": "1.80.0"}, r
    assert read(ext, "js/main.js") == "new main" and read(ext, "app/new_file.js") == "brand new"
    assert read(ext, "runtime/ethio_srt.pyc") == "new engine"
    assert "1.80.0" in read(ext, "CSXS/manifest.xml")
    assert read(ext, "license.json") == "the customer's license", "files not in the package are kept"
    assert read(ext, "runtime/model/model.bin") == "the model"
    assert not os.path.exists(ext + ".update") and not os.path.exists(ext + ".update-backup"), "nothing left behind"
    ok("update: 5 changed files replaced, unchanged files and the license / Python / model left alone, nothing left behind")

    # a wrong checksum (a broken or swapped download): nothing changes
    url2, sha2, size2 = make_package(os.path.join(base, "u2.zip"), {"js/main.js": "evil"}, version="1.80.1", rid=rid)
    r = run(url2, "0" * 64, size2, ext, "1.80.1")
    assert r["ok"] is False and r["error"] == "checksum", r
    assert read(ext, "js/main.js") == "new main"
    ok("a download that does not match the signed checksum is refused, nothing changes")

    # unsafe paths: outside the folder, or into Python / ffmpeg / the model
    for bad in ("../outside.txt", "runtime/python/evil.py", "runtime/bin/ffmpeg.exe", "runtime/model/model.bin", "/abs.txt"):
        u, s, z = make_package(os.path.join(base, "bad.zip"), {bad: "x"}, version="1.80.2", rid=rid)
        r = run(u, s, z, ext, "1.80.2")
        assert r["ok"] is False and ("bad path" in r["error"] or "touches" in r["error"]), (bad, r)
    assert not os.path.exists(os.path.join(base, "outside.txt"))
    assert read(ext, "runtime/model/model.bin") == "the model"
    ok("packages that write outside the folder or into Python / ffmpeg / the model are refused")

    # built for another Python: the full installer is needed, nothing changes
    u, s, z = make_package(os.path.join(base, "u3.zip"), {"js/main.js": "needs new python"}, version="1.80.3", rid="ffffffffffffffff")
    r = run(u, s, z, ext, "1.80.3")
    assert r["ok"] is False and r["error"] == "runtime", r
    assert read(ext, "js/main.js") == "new main"
    # a package that says another version than the one signed
    u, s, z = make_package(os.path.join(base, "u4.zip"), {"js/main.js": "x"}, version="1.99.0", rid=rid)
    r = run(u, s, z, ext, "1.80.4")
    assert r["ok"] is False and r["error"] == "version", r
    ok("a package for another Python / packages, or another version than signed, is refused")

    # a file that cannot be replaced halfway: every replaced file is put back
    u, s, z = make_package(os.path.join(base, "u5.zip"), {"js/a_first.js": "A", "js/main.js": "B", "js/z_last": "C"},
                           version="1.80.5", rid=rid)
    os.makedirs(os.path.join(ext, "js", "z_last"))   # a folder where the file must go: os.replace fails
    r = run(u, s, z, ext, "1.80.5")
    assert r["ok"] is False and r["error"].startswith("replace"), r
    assert read(ext, "js/main.js") == "new main", "rolled back"
    assert not os.path.exists(os.path.join(ext, "js", "a_first.js")), "a new file from the failed update is removed"
    ok("a failure halfway puts every file back (old files restored, new ones removed)")

    # the fast address is down: the next address (GitHub) is used
    u, s, z = make_package(os.path.join(base, "u6.zip"), {"js/main.js": "via second address"}, version="1.80.6", rid=rid)
    dead = pathlib.Path(os.path.join(base, "no-such-file.zip")).as_uri()
    r = run([dead, u], s, z, ext, "1.80.6")
    assert r["ok"] is True, r
    assert read(ext, "js/main.js") == "via second address"
    ok("the fast address failing falls back to the next one (GitHub)")

    # 1.95.75: two windows (Studio + Premiere panel) update at the same time
    def start(u, s, z, v):
        return subprocess.Popen([sys.executable, os.path.join(ROOT, "amh_update.py"), "apply", "--url", u, "--sha256", s,
                                 "--size", str(z), "--ext", ext, "--version", v], stdout=subprocess.PIPE, text=True)

    def result(p):
        out = p.communicate(timeout=120)[0]
        return out, json.loads([l for l in out.splitlines() if l.startswith("{")][-1])
    u, s, z = make_package(os.path.join(base, "u7.zip"), {"CSXS/manifest.xml": '<ExtensionManifest ExtensionBundleVersion="1.80.7"/>',
                                                          "js/main.js": "both windows"}, version="1.80.7", rid=rid)
    a, b = start(u, s, z, "1.80.7"), start(u, s, z, "1.80.7")
    (_, ra), (_, rb) = result(a), result(b)
    assert ra["ok"] and rb["ok"], (ra, rb)
    assert read(ext, "js/main.js") == "both windows" and "1.80.7" in read(ext, "CSXS/manifest.xml")
    assert not os.path.exists(ext + ".update") and not os.path.exists(ext + ".update-backup")
    ok("two updates at once both end well, the files are right")

    # the second one waits while the first holds the lock, then finds it done
    u, s, z = make_package(os.path.join(base, "u8.zip"), {"CSXS/manifest.xml": '<ExtensionManifest ExtensionBundleVersion="1.80.8"/>',
                                                          "js/main.js": "first window"}, version="1.80.8", rid=rid)
    held = open(ext + ".update.lock", "a+b")
    assert amh_update._try_lock(held)
    b = start(u, s, z, "1.80.8")
    line = b.stdout.readline()
    assert line.startswith("[wait]"), line
    with open(os.path.join(ext, "CSXS", "manifest.xml"), "w", encoding="utf-8") as f:
        f.write('<ExtensionManifest ExtensionBundleVersion="1.80.8"/>')   # the first window finished
    held.close()
    _, rb = result(b)
    assert rb == {"ok": True, "changed": 0, "version": "1.80.8"}, rb
    ok("a second window waits for the first, then finds the update in place")

    # a window that died while updating never blocks the next one
    dead_holder = subprocess.Popen([sys.executable, "-c", "import sys, time; sys.path.insert(0, sys.argv[1]); import amh_update; "
                                    "f = open(sys.argv[2], 'a+b'); assert amh_update._try_lock(f); print('held', flush=True); time.sleep(60)",
                                    ROOT, ext + ".update.lock"], stdout=subprocess.PIPE, text=True)
    assert dead_holder.stdout.readline().strip() == "held"
    dead_holder.kill(); dead_holder.wait()
    u, s, z = make_package(os.path.join(base, "u9.zip"), {"js/main.js": "after a crash"}, version="1.80.9", rid=rid)
    r = run(u, s, z, ext, "1.80.9")
    assert r["ok"] is True and read(ext, "js/main.js") == "after a crash", r
    ok("a lock left by a closed or crashed window is free again")

    # 1.95.108: Premiere is closed halfway through the download: the update still finishes
    import http.server
    import threading
    import time
    u, s, z = make_package(os.path.join(base, "u10.zip"), {"js/main.js": "finished alone", "js/big.txt": os.urandom(300000).hex()}, version="1.81.0", rid=rid)
    blob = pathlib.Path(os.path.join(base, "u10.zip")).read_bytes()

    class Slow(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Length", str(len(blob)))
            self.end_headers()
            for i in range(0, len(blob), 40000):
                self.wfile.write(blob[i:i + 40000])
                time.sleep(0.1)

        def log_message(self, *_):
            pass

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Slow)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    p = subprocess.Popen([sys.executable, os.path.join(os.environ.get("AMH_UPDATER_DIR") or ROOT, "amh_update.py"), "apply",
                          "--url", "http://127.0.0.1:%d/u.zip" % srv.server_port,
                          "--sha256", s, "--size", str(z), "--ext", ext, "--version", "1.81.0"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    assert p.stdout.readline().startswith(b"[up]")
    p.stdout.close()                         # the window is gone
    try:
        p.wait(timeout=20)
    except subprocess.TimeoutExpired:
        p.kill(); p.wait()
    srv.shutdown()
    assert read(ext, "js/main.js") == "finished alone", "the update stopped with the window"
    ok("the program closed halfway: the update finishes by itself")

    # a file held for a moment (an antivirus reading it) is tried again
    if sys.platform == "win32":
        import ctypes
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.CreateFileW.restype = ctypes.c_void_p
        h = k32.CreateFileW(os.path.join(ext, "js", "main.js"), 0x80000000, 1, None, 3, 0, None)   # read, nobody may replace it
        assert h not in (None, ctypes.c_void_p(-1).value)
        threading.Timer(1.0, lambda: k32.CloseHandle(ctypes.c_void_p(h))).start()
        u, s, z = make_package(os.path.join(base, "u11.zip"), {"js/main.js": "after the antivirus"}, version="1.81.1", rid=rid)
        r = run(u, s, z, ext, "1.81.1")
        assert r["ok"] is True and read(ext, "js/main.js") == "after the antivirus", r
        ok("a file held for a second is replaced a moment later")

    # not the program folder
    r = run(url, sha, size, os.path.join(base, "nowhere"))
    assert r["ok"] is False and "program folder" in r["error"], r
    ok("refuses a folder that is not the program")
finally:
    shutil.rmtree(base, ignore_errors=True)

print("\nALL PASS  (%d tests)" % len(PASS))
