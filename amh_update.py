"""One-tap update (1.80): replace the program's own files with a newer release.

88% of the program opens in Ethiopia (7 days, 2026-10-27) ran a version
older than the last fixes: updating meant the website, a 110 MB zip and the
installer again. The panel now asks this script to fetch the small update
package of the newest release and put its files in place.

  python amh_update.py runtime-id <runtime dir>
      what this install's Python + ffmpeg are (the build stores the same id in
      the update package; a different one needs the full installer).

  python amh_update.py apply --url URL --sha256 HEX --size N --ext DIR --version V
      download (continues after a dropped connection), check the SHA-256 the
      panel already checked against our server's signature, then replace the
      changed files. Every replaced file is kept in <ext>.update-backup until
      everything is in place; any failure puts every file back.

Never touched: runtime/python, runtime/bin, runtime/model (not in the
package), and any file of this install that the package does not have
(licenses, settings). Prints "[up] <bytes> <total>" while downloading and one
JSON line at the end: {"ok": true, "changed": N} or {"ok": false, "error": …}.

1.95.75: one update at a time. The Studio and the Premiere / After Effects
panel share this folder but not their memory, so two windows could update at
once: both wrote the same download file (it ended 128 KB too long, the
checksum failed). A second run now waits for the first ("[wait]" lines), then
finds the version already in place. The lock is the operating system's, so a
run that crashed never blocks the next one.

1.95.108: closing Premiere halfway no longer ends the update. The lines for
the panel had nowhere to go any more, which looked like a lost connection; now
they are dropped and the update finishes. A file an antivirus holds for a
moment is tried again for a few seconds before everything is put back.

1.95.128: `repair --url URL --ext DIR` puts the engine itself right (Python,
its packages, ffmpeg): an antivirus that removed a file, or a download that
was not fully unzipped. The build lists every engine file with its SHA-256
(runtime/engine_files.json, tools/make_engine_manifest.py; it reaches older
installs with a signed update). Every file is compared, and only the wrong
ones are fetched: single files out of the release zip, by HTTP Range (a broken
python.exe is 45 KB, not 150 MB). It never touches a security setting. A file
that is gone again a moment later is reported as "blocked", with its name.
Panel twin for a Python that cannot start: panel/js/repair.js.
"""
import argparse
import hashlib
import json
import os
import shutil
import ssl
import struct
import sys
import time
import urllib.request
import zipfile
import zlib

KEEP_OUT = ("runtime/python/", "runtime/bin/", "runtime/model/")
CHUNK = 1 << 16
READ_TIMEOUT = 60
TRIES = 6
LOCK_WAIT = 30 * 60          # the longest a second window waits (a slow download)
ENGINE_DIRS = ("runtime/python/", "runtime/bin/")   # what `repair` may write
GROUP_GAP = 1 << 16          # neighbours in the zip closer than this: one request
GROUP_MAX = 8 << 20
RECHECK_S = 2.0              # an antivirus removes a new file within moments


def runtime_id(runtime_dir):
    """Python version + every installed package (name-version) + the ffmpeg
    size: what a package's compiled files and scripts depend on."""
    py = os.path.join(runtime_dir, "python")
    parts = []
    for root, dirs, _files in os.walk(py):
        for d in dirs:
            if d.endswith(".dist-info"):
                parts.append(d.lower())
        # site-packages is never deeper than this; skip the package trees
        if root.count(os.sep) - py.count(os.sep) >= 4:
            dirs[:] = []
    for name in ("python.exe", "python3", "python"):
        for sub in ("", "bin"):
            p = os.path.join(py, sub, name)
            if os.path.isfile(p):
                parts.append("exe:%s:%d" % (name, os.path.getsize(p)))
                break
    for d in (py, os.path.join(py, "lib")):  # python311.dll (Windows), libpython3.11.dylib (Mac)
        try:
            names = os.listdir(d)
        except OSError:
            continue
        for f in names:
            if f.lower().startswith(("python3", "libpython3")) and f.lower().endswith((".dll", ".dylib", ".so")):
                parts.append("lib:" + f.lower())
    for name in ("ffmpeg.exe", "ffmpeg"):
        p = os.path.join(runtime_dir, "bin", name)
        if os.path.isfile(p):
            parts.append("ffmpeg:%d" % os.path.getsize(p))
    parts.sort()
    return hashlib.sha256("\n".join(parts).encode("utf-8")).hexdigest()[:16]


def own_target():
    """The package this install needs (a Mac under Rosetta runs the x64 one)."""
    import platform
    if sys.platform == "win32":
        return "win-x64"
    if sys.platform == "darwin":
        return "mac-arm64" if platform.machine().lower() in ("arm64", "aarch64") else "mac-x64"
    return ""


def line(text):
    """One line for the panel. The window may be closed: the update goes on."""
    try:
        sys.stdout.write(text + "\n")
        sys.stdout.flush()
    except (OSError, ValueError):
        try:
            sys.stdout = open(os.devnull, "w")
        except OSError:
            pass


def say(obj):
    line(json.dumps(obj))


def replace_file(tmp, dst):
    """os.replace; on Windows a file held for a moment (antivirus) is tried again."""
    for wait in (0.2, 0.5, 1, 2, 0):
        try:
            os.replace(tmp, dst)
            return
        except PermissionError:
            if not wait or sys.platform != "win32" or os.path.isdir(dst):
                raise
            time.sleep(wait)


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(CHUNK), b""):
            h.update(b)
    return h.hexdigest()


def fetch(url, dest, size):
    """Download url to dest, continuing a partial file (HTTP Range)."""
    if url.startswith("file://"):            # tests
        shutil.copyfile(urllib.request.url2pathname(url[7:]), dest)
        return
    ctx = None
    try:
        import certifi  # noqa: F401  (bundled with the runtime when present)
        ctx = ssl.create_default_context(cafile=certifi.where())
    except Exception:
        ctx = ssl.create_default_context()
    last = None
    for attempt in range(TRIES):
        have = os.path.getsize(dest) if os.path.exists(dest) else 0
        if size and have >= size:
            return
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "amharic-captions-update",
                                                       "Range": "bytes=%d-" % have})
            with urllib.request.urlopen(req, timeout=READ_TIMEOUT, context=ctx) as res:
                mode = "ab" if res.status == 206 and have else "wb"
                got = have if mode == "ab" else 0
                with open(dest, mode) as f:
                    while True:
                        b = res.read(CHUNK)
                        if not b:
                            break
                        f.write(b)
                        got += len(b)
                        line("[up] %d %d" % (got, size or 0))
            if not size or os.path.getsize(dest) >= size:
                return
        except Exception as e:  # dropped connection: wait, continue where it stopped
            last = e
        time.sleep(min(30, 3 * (attempt + 1)))
    raise RuntimeError("download failed: %s" % last)


def safe_members(zf):
    """(name, info) of every file to install; refuses anything that could
    write outside the program folder or into the parts we never touch."""
    out = []
    for info in zf.infolist():
        name = info.filename.replace("\\", "/")
        while name.startswith("./"):
            name = name[2:]
        if name.endswith("/") or not name:
            continue
        parts = name.split("/")
        if name.startswith("/") or ":" in parts[0] or ".." in parts or "." in parts or "" in parts:
            raise ValueError("bad path in package: %r" % name)
        if any(name.startswith(k) for k in KEEP_OUT):
            raise ValueError("package touches %r" % name)
        out.append((name, info))
    return out


def _try_lock(f):
    """True when this process now holds the lock of open file f (non-blocking).
    The operating system frees it when the process ends, even after a crash."""
    try:
        if sys.platform == "win32":
            import msvcrt
            f.seek(0)
            msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except OSError:
        return False


def installed_version(ext):
    import re
    try:
        with open(os.path.join(ext, "CSXS", "manifest.xml"), encoding="utf-8") as f:
            m = re.search(r'ExtensionBundleVersion="([\d.]+)"', f.read())
        return m.group(1) if m else ""
    except OSError:
        return ""


def apply(args):
    ext = os.path.realpath(args.ext)
    if not os.path.isfile(os.path.join(ext, "CSXS", "manifest.xml")):
        return {"ok": False, "error": "not the program folder"}
    lock = open(ext + ".update.lock", "a+b")
    try:
        t0 = time.time()
        said = False
        while not _try_lock(lock):
            if time.time() - t0 > LOCK_WAIT:
                return {"ok": False, "error": "busy"}
            if not said:
                line("[wait] another window is updating")
                said = True
            time.sleep(1)
        if said and installed_version(ext) == args.version:
            return {"ok": True, "changed": 0, "version": args.version}    # the other window did it
        return _apply(args, ext)
    finally:
        lock.close()                         # (closing frees the lock)


def _apply(args, ext):
    work = ext + ".update"
    os.makedirs(work, exist_ok=True)
    pkg = os.path.join(work, "update-%s.zip" % args.version)
    last = None
    for url in args.url:                     # the fast address first, then GitHub
        try:
            fetch(url, pkg, args.size)
            last = None
            break
        except Exception as e:
            last = e
    if last is not None:
        raise last
    if sha256_of(pkg) != args.sha256.lower():
        os.remove(pkg)                       # never reuse a wrong file
        return {"ok": False, "error": "checksum"}
    with zipfile.ZipFile(pkg) as zf:
        members = safe_members(zf)
        meta_info = dict(members).get("update.json")
        if meta_info is None:
            return {"ok": False, "error": "no update.json"}
        meta = json.loads(zf.read(meta_info).decode("utf-8"))
        if meta.get("version") != args.version:
            return {"ok": False, "error": "version"}
        if meta.get("target") and meta.get("target") != own_target():
            return {"ok": False, "error": "target"}
        here = runtime_id(os.path.join(ext, "runtime"))
        if meta.get("runtime_id") != here:
            # new Python / packages / ffmpeg: only the full installer has them
            return {"ok": False, "error": "runtime", "need": meta.get("runtime_id"), "have": here}
        stage = os.path.join(work, "stage")
        shutil.rmtree(stage, ignore_errors=True)
        todo = []
        for name, info in members:
            if name == "update.json":
                continue
            dst = os.path.join(ext, *name.split("/"))
            data = zf.read(info)
            if os.path.isfile(dst):
                with open(dst, "rb") as f:
                    if hashlib.sha256(f.read()).digest() == hashlib.sha256(data).digest():
                        continue             # unchanged: leave it (it may be in use)
            tmp = os.path.join(stage, *name.split("/"))
            os.makedirs(os.path.dirname(tmp), exist_ok=True)
            with open(tmp, "wb") as f:
                f.write(data)
            todo.append((name, tmp, dst))
    backup = ext + ".update-backup"
    shutil.rmtree(backup, ignore_errors=True)
    done = []
    try:
        for name, tmp, dst in todo:
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            if os.path.exists(dst):
                bak = os.path.join(backup, *name.split("/"))
                os.makedirs(os.path.dirname(bak), exist_ok=True)
                shutil.copy2(dst, bak)
                done.append((dst, bak))
            else:
                done.append((dst, None))
            replace_file(tmp, dst)
    except Exception as e:
        for dst, bak in reversed(done):      # put every file back
            try:
                if bak:
                    shutil.copy2(bak, dst)
                elif os.path.exists(dst):
                    os.remove(dst)
            except Exception:
                pass
        return {"ok": False, "error": "replace: %s" % e}
    shutil.rmtree(work, ignore_errors=True)
    shutil.rmtree(backup, ignore_errors=True)
    return {"ok": True, "changed": len(todo), "version": args.version}


# ── repair the engine (1.95.128) ─────────────────────────────────────────────
def engine_list(ext):
    """{relative path: (size, sha256)} from the build; only engine paths."""
    with open(os.path.join(ext, "runtime", "engine_files.json"), encoding="utf-8") as f:
        d = json.load(f)
    out = {}
    for name, (size, sha) in d["files"].items():
        parts = name.split("/")
        if not name.startswith(ENGINE_DIRS) or ".." in parts or "." in parts or "" in parts or ":" in name or "\\" in name:
            raise ValueError("bad path in the engine list: %r" % name)
        out[name] = (int(size), str(sha).lower())
    return out


def engine_file_ok(path, size, sha):
    try:
        return os.path.getsize(path) == size and sha256_of(path) == sha
    except OSError:                          # missing, or Windows refuses to open it
        return False


def _ssl_ctx():
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except Exception:
        return ssl.create_default_context()


class RemoteZip:
    """Single files out of a zip on a web server (HTTP Range)."""

    def __init__(self, url, progress=None):
        self.url, self.progress, self.ctx = url, progress, _ssl_ctx()
        self.total = 0
        self.read(0, 1)                      # GitHub's storage refuses "the last N bytes": ask for the size first
        tail = self.read(max(0, self.total - (1 << 16)), self.total)
        i = tail.rfind(b"PK\x05\x06")
        if i < 0:
            raise RuntimeError("not a zip")
        n, cd_size, cd_off = struct.unpack("<HII", tail[i + 10:i + 20])
        cd = self.read(cd_off, cd_off + cd_size)
        self.items, p = {}, 0                # name -> (offset, method, packed size)
        for _ in range(n):
            if cd[p:p + 4] != b"PK\x01\x02":
                raise RuntimeError("bad zip directory")
            method, = struct.unpack("<H", cd[p + 10:p + 12])
            csize, = struct.unpack("<I", cd[p + 20:p + 24])
            ln, le, lc = struct.unpack("<HHH", cd[p + 28:p + 34])
            off, = struct.unpack("<I", cd[p + 42:p + 46])
            name = cd[p + 46:p + 46 + ln].decode("utf-8", "replace").replace("\\", "/")
            self.items[name] = (off, method, csize)
            p += 46 + ln + le + lc
        ends = sorted([v[0] for v in self.items.values()] + [cd_off])
        self.end = {a: b for a, b in zip(ends, ends[1:])}

    def _get(self, rng, sink):
        req = urllib.request.Request(self.url, headers={"User-Agent": "amharic-captions-update", "Range": rng})
        with urllib.request.urlopen(req, timeout=READ_TIMEOUT, context=self.ctx if self.url.startswith("https") else None) as res:
            if res.status != 206:
                raise RuntimeError("the server cannot send parts of a file")
            self.total = int(res.headers["Content-Range"].rsplit("/", 1)[1])
            while True:
                b = res.read(CHUNK)
                if not b:
                    break
                sink += b
                if self.progress:
                    self.progress(len(b))

    def read(self, start, end):
        """Bytes start..end, continuing after a dropped connection."""
        buf, last = bytearray(), None
        for attempt in range(TRIES):
            try:
                self._get("bytes=%d-%d" % (start + len(buf), end - 1), buf)
                if len(buf) >= end - start:
                    return bytes(buf[:end - start])
            except Exception as e:
                last = e
                if getattr(e, "code", 0) in (403, 404):
                    break
            time.sleep(min(15, 2 * (attempt + 1)))
        raise RuntimeError("download failed: %s" % last)

    def groups(self, names):
        """[(start, end, [name…])]: neighbours come in one request."""
        out = []
        for name in sorted(names, key=lambda n: self.items[n][0]):
            a = self.items[name][0]
            b = self.end[a]
            if out and a - out[-1][1] <= GROUP_GAP and b - out[-1][0] <= GROUP_MAX:
                out[-1][1] = b
                out[-1][2].append(name)
            else:
                out.append([a, b, [name]])
        return out

    def unpack(self, name, blob, start):
        off, method, csize = self.items[name]
        p = off - start
        ln, le = struct.unpack("<HH", blob[p + 26:p + 30])
        data = blob[p + 30 + ln + le:p + 30 + ln + le + csize]
        return zlib.decompress(data, -15) if method == 8 else data


def write_engine_file(ext, name, data):
    dst = os.path.join(ext, *name.split("/"))
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    tmp = dst + ".amhnew"
    try:
        with open(tmp, "wb") as f:
            f.write(data)
        try:
            replace_file(tmp, dst)
        except PermissionError:              # in use: Windows lets a running file be renamed
            old = "%s.amhold%d" % (dst, int(time.time()))
            os.rename(dst, old)
            os.replace(tmp, dst)
            try:
                os.remove(old)
            except OSError:
                pass
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def repair(args):
    ext = os.path.realpath(args.ext)
    want = engine_list(ext)
    lock = open(ext + ".update.lock", "a+b")
    try:
        t0 = time.time()
        while not _try_lock(lock):           # an update is running: after it
            if time.time() - t0 > LOCK_WAIT:
                return {"ok": False, "error": "busy"}
            line("[wait] another window is updating")
            time.sleep(1)
        return _repair(args, ext, want)
    finally:
        lock.close()


def _repair(args, ext, want):
    def check(names):
        return [n for n in names if not engine_file_ok(os.path.join(ext, *n.split("/")), *want[n])]
    line("[check] %d" % len(want))
    bad = check(want)
    if not bad:
        return {"ok": True, "checked": len(want), "fixed": []}
    last, left = None, bad
    for url in args.url:                     # the fast address first, then GitHub
        got = [0, 0]

        def progress(n):
            got[0] += n
            line("[up] %d %d" % (min(got[0], got[1] or got[0]), got[1]))
        try:
            z = RemoteZip(url)
            inside = {}
            for name in left:
                hit = [k for k in (args.root + name, name) if k in z.items]
                if not hit:
                    raise RuntimeError("not in the download: " + name)
                inside[hit[0]] = name
            groups = z.groups(inside)
            got[1] = sum(b - a for a, b, _ in groups)
            z.progress = progress
            for a, b, names in groups:
                blob = z.read(a, b)
                for k in names:
                    data = z.unpack(k, blob, a)
                    size, sha = want[inside[k]]
                    if len(data) != size or hashlib.sha256(data).hexdigest() != sha:
                        raise RuntimeError("checksum")
                    try:
                        write_engine_file(ext, inside[k], data)
                    except OSError as e:
                        if getattr(e, "winerror", 0) in (225, 226):   # "contains a virus"
                            return {"ok": False, "error": "blocked", "files": [inside[k]], "bad": bad}
                        return {"ok": False, "error": "replace: %s" % e, "files": [inside[k]], "bad": bad}
            last = None
            break
        except (OSError, RuntimeError, ValueError, zlib.error, struct.error) as e:
            last = e
            left = check(left)               # keep what already arrived
            if not left:
                last = None
                break
    if last is not None:
        return {"ok": False, "error": str(last)[:300], "bad": bad}
    time.sleep(RECHECK_S)
    gone = check(bad)
    if gone:
        return {"ok": False, "error": "blocked", "files": gone[:20], "bad": bad}
    return {"ok": True, "checked": len(want), "fixed": bad}


def main(argv=None):
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("target")
    r = sub.add_parser("runtime-id")
    r.add_argument("runtime")
    a = sub.add_parser("apply")
    a.add_argument("--url", required=True, action="append")
    a.add_argument("--sha256", required=True)
    a.add_argument("--size", type=int, default=0)
    a.add_argument("--ext", required=True)
    a.add_argument("--version", required=True)
    f = sub.add_parser("repair")
    f.add_argument("--url", required=True, action="append")
    f.add_argument("--ext", required=True)
    f.add_argument("--root", default="com.amharic.captions/")   # the folder inside the zip
    args = ap.parse_args(argv)
    if args.cmd == "target":
        print(own_target())
        return 0
    if args.cmd == "runtime-id":
        print(runtime_id(args.runtime))
        return 0
    try:
        out = repair(args) if args.cmd == "repair" else apply(args)
    except Exception as e:
        out = {"ok": False, "error": str(e)[:300]}
    say(out)
    return 0 if out.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
