"""List every engine file (Python, its packages, ffmpeg) with its SHA-256.

  python tools/make_engine_manifest.py <runtime dir> <version> <target>

Writes <runtime dir>/engine_files.json, which `amh_update.py repair` and
panel/js/repair.js compare an install with (1.95.128). The compiled .pyc files
are left out: Python writes those itself, on every computer differently.
"""
import hashlib
import json
import os
import sys


def main(runtime, version, target):
    files = {}
    for top in ("python", "bin"):
        for root, dirs, names in os.walk(os.path.join(runtime, top)):
            dirs[:] = sorted(d for d in dirs if d != "__pycache__")
            for n in sorted(names):
                if n.endswith(".pyc"):
                    continue
                p = os.path.join(root, n)
                with open(p, "rb") as f:
                    data = f.read()
                files["runtime/" + os.path.relpath(p, runtime).replace(os.sep, "/")] = [
                    len(data), hashlib.sha256(data).hexdigest()]
    for must in ("runtime/python/python.exe", "runtime/bin/ffmpeg.exe") if target.startswith("win") else ():
        if must not in files:
            sys.exit("engine manifest: %s is missing" % must)
    with open(os.path.join(runtime, "engine_files.json"), "w", encoding="ascii", newline="\n") as f:
        json.dump({"version": version, "target": target, "files": files}, f, separators=(",", ":"))
    print("  [ok] engine list: %d files" % len(files))


if __name__ == "__main__":
    main(*sys.argv[1:4])
