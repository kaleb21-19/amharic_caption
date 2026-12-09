"""Stand-ins for `unzip` and `file -b` when a build machine has neither.

tools/prepare_python.sh uses them only when the real command is missing
(1.95.21: a GitHub Windows image without one stopped build-win with exit 127).

  python ci_fallbacks.py unzip [-o] [-q] [-t] ARCHIVE [MEMBER ...] [-d DIR]
  python ci_fallbacks.py file -b PATH

unzip: -o / -q are accepted (it always overwrites, never chatters); -t tests
every member's CRC; MEMBER patterns are matched like unzip (fnmatch, whole
name); no match -> exit 11, as unzip. file: says what the binary is in the
words prepare_python.sh greps for (PE32+ x86-64, Mach-O arm64 / x86_64).
"""
import fnmatch
import os
import struct
import sys
import zipfile


def do_unzip(args):
    test = False
    dest = "."
    names = []
    i = 0
    while i < len(args):
        a = args[i]
        if a == "-d":
            dest = args[i + 1]
            i += 2
            continue
        if a.startswith("-") and len(a) > 1:
            test = test or "t" in a[1:]
        else:
            names.append(a)
        i += 1
    if not names:
        print("unzip: no archive", file=sys.stderr)
        return 10
    archive, pats = names[0], names[1:]
    with zipfile.ZipFile(archive) as z:
        if test:
            bad = z.testzip()
            if bad:
                print("unzip: bad CRC in " + bad, file=sys.stderr)
                return 2
            return 0
        members = z.namelist()
        if pats:
            members = [m for m in members if any(fnmatch.fnmatchcase(m, p) for p in pats)]
            if not members:
                return 11
        for m in members:
            z.extract(m, dest)
            info = z.getinfo(m)
            mode = (info.external_attr >> 16) & 0o777
            if mode and not m.endswith("/"):
                try:
                    os.chmod(os.path.join(dest, m), mode)
                except OSError:
                    pass
    return 0


MACHO_CPU = {0x01000007: "x86_64", 0x0100000C: "arm64", 7: "i386", 12: "arm"}


def describe(path):
    with open(path, "rb") as f:
        head = f.read(4096)
    if head[:2] == b"MZ" and len(head) >= 0x40:
        pe = struct.unpack_from("<I", head, 0x3C)[0]
        with open(path, "rb") as f:
            f.seek(pe)
            sig = f.read(6)
        if sig[:4] == b"PE\0\0":
            machine = struct.unpack_from("<H", sig, 4)[0]
            if machine == 0x8664:
                return "PE32+ executable (console) x86-64, for MS Windows"
            if machine == 0xAA64:
                return "PE32+ executable (console) Aarch64, for MS Windows"
            if machine == 0x14C:
                return "PE32 executable (console) Intel 80386, for MS Windows"
            return "PE executable, machine 0x%x" % machine
    magic = head[:4]
    if magic in (b"\xcf\xfa\xed\xfe", b"\xce\xfa\xed\xfe"):
        cpu = struct.unpack_from("<I", head, 4)[0]
        return "Mach-O 64-bit executable " + MACHO_CPU.get(cpu, "cpu 0x%x" % cpu)
    if magic in (b"\xca\xfe\xba\xbe", b"\xbe\xba\xfe\xca"):
        n = struct.unpack_from(">I", head, 4)[0]
        archs = []
        for k in range(min(n, 8)):
            cpu = struct.unpack_from(">I", head, 8 + k * 20)[0]
            archs.append(MACHO_CPU.get(cpu, "cpu 0x%x" % cpu))
        return "Mach-O universal binary with %d architectures: [%s]" % (n, " ".join(archs))
    if head[:4] == b"\x7fELF":
        return "ELF executable"
    return "data"


def main(argv):
    if len(argv) < 2:
        print(__doc__, file=sys.stderr)
        return 2
    cmd, rest = argv[1], argv[2:]
    if cmd == "unzip":
        return do_unzip(rest)
    if cmd == "file":
        paths = [a for a in rest if not a.startswith("-")]
        for p in paths:
            print(describe(p))
        return 0
    print("unknown command: " + cmd, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
