#!/usr/bin/env python3
"""Take ONE file out of a zip on the web without downloading the whole zip.

Usage: python3 tools/zip_member.py URL MEMBER SHA256 OUT

For the Mac builds' ffmpeg (tools/prepare_python.sh): osxexperts.net went away
(2026-12-29) and the Internet Archive answered 429, so three releases came out
without Mac files. The same binary is inside our own published Mac packages;
this reads just that file (about 25 of 200 MB, by HTTP ranges). OUT is written
only when the file's SHA-256 is the pinned one.
"""
import hashlib
import io
import os
import sys
import time
import urllib.request
import zipfile


class Remote(io.RawIOBase):
    def __init__(self, url):
        super().__init__()
        self.url, self.pos = url, 0
        self.size = int(self._get(0, 0)[1].rsplit("/", 1)[1])

    def _get(self, a, b):
        for left in (3, 2, 1, 0):
            try:
                q = urllib.request.Request(self.url, headers={"User-Agent": "build", "Range": "bytes=%d-%d" % (a, b)})
                with urllib.request.urlopen(q, timeout=60) as r:
                    if r.status != 206:
                        raise ValueError("the server does not send parts of a file")
                    data = r.read()
                    if len(data) != b - a + 1:
                        raise OSError("a part came in short")
                    return data, r.headers["Content-Range"]
            except OSError:
                if not left:
                    raise
                time.sleep(4)

    def seekable(self):
        return True

    def readable(self):
        return True

    def tell(self):
        return self.pos

    def seek(self, to, whence=0):
        self.pos = max(0, to + (0, self.pos, self.size)[whence])
        return self.pos

    def readinto(self, buf):
        n = min(len(buf), self.size - self.pos)
        if n <= 0:
            return 0
        buf[:n] = self._get(self.pos, self.pos + n - 1)[0]
        self.pos += n
        return n


def main(url, member, want, out):
    with zipfile.ZipFile(io.BufferedReader(Remote(url), 4 << 20)) as z:
        data = z.read(member)
    got = hashlib.sha256(data).hexdigest()
    if got != want:
        raise SystemExit("%s: SHA-256 is %s, not the pinned %s" % (member, got, want))
    with open(out + ".part", "wb") as f:
        f.write(data)
    os.replace(out + ".part", out)
    print("  [ok] %s: %d MB, sha256 verified" % (member, len(data) >> 20))


if __name__ == "__main__":
    try:
        main(*sys.argv[1:5])
    except (OSError, ValueError, KeyError, TypeError, zipfile.BadZipFile) as e:
        raise SystemExit("zip_member: %s" % (e,))
