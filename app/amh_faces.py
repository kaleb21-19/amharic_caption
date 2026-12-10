"""Where the speaker's face is, a few times a second (Amharic Captions Studio,
📱 Wide -> TikTok, 1.63).

    python amh_faces.py <ffmpeg> <video> <width> <height> <fps> [start end]

    python amh_faces.py <ffmpeg> <video> <width> <height> at <t1,t2,...>

The second form (1.95.27, Make it pro) looks at single moments only - a few
seconds' work even in an hour of video - and also measures the picture:
    {"ok": true, "faces": [...], "pic": {"p1", "p50", "p99", "rg", "bg", "neu"}}
p1 / p50 / p99 = how bright its darkest, middle and brightest parts are (0-1);
rg / bg = red and blue against green in what should be grey, away from faces
(1 = no colour cast); neu = how much of the picture that was.

    python amh_faces.py <ffmpeg> <video> <width> <height> people <seconds>

The third form (1.95.31) is for two or more people: everybody's face, four
times a second, with how much the MOUTH moves (more than the rest of the
face), and the moments the shot changes:
    {"ok": true, "fps": 4, "faces": [as above, the biggest face],
     "people": [[[cx, cy, fw, fh, mouth], ...] or 0 (one face or none), ...],
     "cuts": [seconds, ...]}

Prints "[faces] 0.42" progress lines, then one JSON line:
    {"ok": true, "fps": 2, "faces": [[t, cx, cy, fw, fh, score] | [t], ...]}
t = seconds in the file; cx, cy = the face's centre, fw, fh = its size, all
0-1 of the picture; [t] alone = no face in that frame.

The detector is the "Ultra-Light-Fast-Generic-Face-Detector-1MB" model
(version-RFB-320.onnx, MIT license, faces/LICENSE), run by the onnxruntime
that the speech engine already ships. Frames come from ffmpeg at 320x240
(letterboxed), so a minute of video takes a few seconds; nothing is written
to disk.
"""
import json
import os
import subprocess
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL = os.path.join(HERE, "faces", "version-RFB-320.onnx")
IW, IH = 320, 240


def nms(boxes, scores, iou=0.3, top=5):
    order = scores.argsort()[::-1]
    keep = []
    while order.size and len(keep) < top:
        i = order[0]
        keep.append(i)
        xx1 = np.maximum(boxes[i, 0], boxes[order[1:], 0])
        yy1 = np.maximum(boxes[i, 1], boxes[order[1:], 1])
        xx2 = np.minimum(boxes[i, 2], boxes[order[1:], 2])
        yy2 = np.minimum(boxes[i, 3], boxes[order[1:], 3])
        inter = np.maximum(0, xx2 - xx1) * np.maximum(0, yy2 - yy1)
        area = lambda b: (b[..., 2] - b[..., 0]) * (b[..., 3] - b[..., 1])
        o = inter / np.maximum(1e-9, area(boxes[i]) + area(boxes[order[1:]]) - inter)
        order = order[1:][o < iou]
    return keep


def people(ffmpeg, video, w, h, dur):
    import re
    import threading
    import onnxruntime as ort
    opts = ort.SessionOptions()
    opts.log_severity_level = 3
    opts.intra_op_num_threads = 4
    sess = ort.InferenceSession(MODEL, opts, providers=["CPUExecutionProvider"])
    FPS, VW, VH = 8, IW * 2, IH * 2                       # looked at 8 times a second, faces found every second time
    k = min(VW / max(1, w), VH / max(1, h))
    cw, ch = w * k, h * k
    ox, oy = (VW - cw) / 2, (VH - ch) / 2
    size = VW * VH * 3
    flags = 0x08000000 if os.name == "nt" else 0
    vf = ("scale=%d:%d:force_original_aspect_ratio=decrease,scdet=threshold=12,fps=%d,pad=%d:%d:(ow-iw)/2:(oh-ih)/2,format=rgb24" % (VW, VH, FPS, VW, VH))
    p = subprocess.Popen([ffmpeg, "-hide_banner", "-v", "info", "-nostats", "-nostdin", "-i", video, "-an", "-vf", vf, "-f", "rawvideo", "-"],
                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=flags)
    cuts = []

    def listen():
        for line in p.stderr:
            q = re.search(rb"lavfi\.scd\.time:\s*([0-9.]+)", line)
            if q:
                cuts.append(round(float(q.group(1)), 3))
    th = threading.Thread(target=listen, daemon=True)
    th.start()
    faces, ppl, boxes, acts, last = [], [], [], [], None

    def patch(g, b, x0, x1, y0, y1):
        """A 20 x 12 picture of a part of a face box (0-1 inside it)."""
        fx = b[0] + (b[2] - b[0]) * np.linspace(x0, x1, 20)
        fy = b[1] + (b[3] - b[1]) * np.linspace(y0, y1, 12)
        ix = np.clip(fx, 0, VW - 1).astype(int)
        iy = np.clip(fy, 0, VH - 1).astype(int)
        return g[np.ix_(iy, ix)]

    n = 0
    while True:
        buf = p.stdout.read(size)
        if not buf or len(buf) < size:
            break
        img = np.frombuffer(buf, np.uint8).reshape(VH, VW, 3)
        # (2 x 2 averages: less noise, and the detector's own size)
        g = None
        if n % 2 == 0:
            t = round(n / FPS, 3)
            a = img.astype(np.uint16)
            half = ((a[::2, ::2] + a[1::2, ::2] + a[::2, 1::2] + a[1::2, 1::2]) / 4).astype(np.float32)
            sc, bx = sess.run(None, {"input": ((half - 127.0) / 128.0).transpose(2, 0, 1)[None]})
            s = sc[0, :, 1]
            m = s > 0.7
            boxes, row = [], []
            if m.any():
                b, q = bx[0][m], s[m]
                for i in nms(b, q, top=8):
                    x1, y1, x2, y2 = b[i] * np.array([VW, VH, VW, VH])
                    cx, cy = ((x1 + x2) / 2 - ox) / cw, ((y1 + y2) / 2 - oy) / ch
                    if 0 <= cx <= 1 and 0 <= cy <= 1:
                        boxes.append((x1, y1, x2, y2))
                        row.append([round(float(cx), 3), round(float(cy), 3), round(float((x2 - x1) / cw), 3), round(float((y2 - y1) / ch), 3), float(q[i])])
            if row:
                i = max(range(len(row)), key=lambda j: row[j][2] * row[j][3] * row[j][4])
                r = row[i]
                faces.append([t, r[0], r[1], r[2], r[3], round(r[4], 2)])
            else:
                faces.append([t])
            ppl.append([r[:4] + [0.0] for r in row] if len(row) > 1 else 0)
        # the mouth, against the same place in the frame before (moved with the head)
        if ppl and ppl[-1]:
            g = img[..., 1].astype(np.float32)
            g[1:, 1:] = (g[1:, 1:] + g[:-1, 1:] + g[1:, :-1] + g[:-1, :-1]) / 4
        if g is not None and last is not None:
            for j, b in enumerate(boxes):
                def moved(y0, y1, dx, dy):
                    c = (b[0] + dx, b[1] + dy, b[2] + dx, b[3] + dy)
                    return patch(g, b, 0.22, 0.78, y0, y1), patch(last, c, 0.22, 0.78, y0, y1)
                best = None
                bw, bh = b[2] - b[0], b[3] - b[1]
                for dx in (-0.05, -0.02, 0, 0.02, 0.05):
                    for dy in (-0.05, -0.02, 0, 0.02, 0.05):
                        x, y = moved(0.1, 0.55, dx * bw, dy * bh)
                        d = float(np.abs(x - y).mean())
                        if best is None or d < best[0]:
                            best = (d, dx * bw, dy * bh, float(x.std()))
                x, y = moved(0.6, 1.0, best[1], best[2])
                d = float(np.abs(x - y).mean())
                ppl[-1][j][4] = round(ppl[-1][j][4] + max(0.0, d - best[0]) / (6.0 + best[3]), 3)
        last = g
        n += 1
        if n % 16 == 0:
            print("[faces] %.3f" % min(1.0, n / FPS / max(0.1, dur)), flush=True)
    p.wait()
    th.join(2)
    print(json.dumps({"ok": True, "fps": FPS / 2, "faces": faces, "people": ppl, "cuts": cuts}), flush=True)


def main(argv):
    ffmpeg, video, w, h = argv[0], argv[1], int(argv[2]), int(argv[3])
    if argv[4] == "people":
        return people(ffmpeg, video, w, h, float(argv[5]))
    at = [max(0.0, float(x)) for x in argv[5].split(",") if x] if argv[4] == "at" else None
    fps = 0.0 if at is not None else float(argv[4])
    start = float(argv[5]) if at is None and len(argv) > 5 else 0.0
    end = float(argv[6]) if at is None and len(argv) > 6 else None
    if os.name == "nt":   # 1.94.79: the VC++ runtime files in runtime/vcrt (see ethio_srt.py)
        vc = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "runtime", "vcrt")
        if os.path.isdir(vc):
            try:
                main._vcrt = os.add_dll_directory(vc)
            except (OSError, AttributeError):
                pass
    import onnxruntime as ort
    opts = ort.SessionOptions()
    opts.log_severity_level = 3
    opts.intra_op_num_threads = 2
    sess = ort.InferenceSession(MODEL, opts, providers=["CPUExecutionProvider"])
    # where the picture sits inside the letterboxed 320x240 frame
    k = min(IW / max(1, w), IH / max(1, h))
    cw, ch = w * k, h * k
    ox, oy = (IW - cw) / 2, (IH - ch) / 2
    size = IW * IH * 3
    flags = 0x08000000 if os.name == "nt" else 0          # no console window
    fit = "scale=%d:%d:force_original_aspect_ratio=decrease,pad=%d:%d:(ow-iw)/2:(oh-ih)/2,format=rgb24" % (IW, IH, IW, IH)

    def find(img, t):
        x = ((img - 127.0) / 128.0).transpose(2, 0, 1)[None]
        scores, boxes = sess.run(None, {"input": x})
        s = scores[0, :, 1]
        m = s > 0.7
        face = [t]
        if m.any():
            b, sc = boxes[0][m], s[m]
            keep = nms(b, sc)
            # the biggest clear face is the speaker
            best = max(keep, key=lambda i: (b[i, 2] - b[i, 0]) * (b[i, 3] - b[i, 1]) * sc[i])
            x1, y1, x2, y2 = b[best] * np.array([IW, IH, IW, IH])
            cx, cy = ((x1 + x2) / 2 - ox) / cw, ((y1 + y2) / 2 - oy) / ch
            face = [t, round(float(np.clip(cx, 0, 1)), 4), round(float(np.clip(cy, 0, 1)), 4),
                    round(float((x2 - x1) / cw), 4), round(float((y2 - y1) / ch), 4), round(float(sc[best]), 3)]
        return face

    if at is not None:
        faces, lums, rgs, bgs, neu, sg, sk = [], [], [], [], [], [], []
        for i, t in enumerate(at):
            r = subprocess.run([ffmpeg, "-v", "error", "-nostdin", "-ss", "%.3f" % t, "-i", video, "-an", "-frames:v", "1", "-vf", fit, "-f", "rawvideo", "-"],
                               stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=flags)
            print("[faces] %.3f" % ((i + 1) / len(at)), flush=True)
            if len(r.stdout) < size:
                continue
            img = np.frombuffer(r.stdout[:size], np.uint8).reshape(IH, IW, 3).astype(np.float32)
            f = find(img, round(t, 3))
            faces.append(f)
            x0, y0 = int(np.ceil(ox)), int(np.ceil(oy))
            q = img[y0:max(y0 + 1, int(oy + ch)), x0:max(x0 + 1, int(ox + cw))] / 255.0
            lum = q @ np.array([0.2126, 0.7152, 0.0722], np.float32)
            lums.append(lum.ravel())
            # the light's own colour (its bright parts count most), and the skin:
            # only when both say the same is there a colour cast (1.95.32)
            gw = np.power(np.power(q, 6).mean((0, 1)), 1 / 6.0)
            if gw[1] > 0.02:
                sg.append((float(gw[0] / gw[1]), float(gw[2] / gw[1])))
            if len(f) > 1:
                H, W = lum.shape
                bx = q[max(0, int((f[2] - f[4] * 0.25) * H)):int((f[2] + f[4] * 0.25) * H) + 1, max(0, int((f[1] - f[3] * 0.3) * W)):int((f[1] + f[3] * 0.3) * W) + 1].reshape(-1, 3)
                if len(bx) > 20:
                    bl = bx @ np.array([0.2126, 0.7152, 0.0722], np.float32)
                    s2 = np.median(bx[(bl >= np.percentile(bl, 40)) & (bl <= np.percentile(bl, 90))], 0)
                    gg = max(0.004, float(s2[1]))
                    sk.append((float(s2 @ np.array([0.2126, 0.7152, 0.0722], np.float32)), float(s2[0]) / gg, float(s2[2]) / gg))
            # what should be grey: not very colourful, neither black nor burnt, not the face
            mx, mn = q.max(2), q.min(2)
            ok = (mx - mn < 0.5 * mx) & (lum > 0.12) & (mx < 0.96)
            if len(f) > 1:
                H, W = lum.shape
                yy, xx = np.mgrid[0:H, 0:W]
                ok &= ~((np.abs(xx / W - f[1]) < f[3]) & (np.abs(yy / H - f[2]) < f[4]))
            neu.append(float(ok.mean()))
            if ok.sum() > 50:
                rgs.append(float(np.median(q[..., 0][ok] / np.maximum(0.02, q[..., 1][ok]))))
                bgs.append(float(np.median(q[..., 2][ok] / np.maximum(0.02, q[..., 1][ok]))))
        pic = None
        if lums:
            p = np.percentile(np.concatenate(lums), [1, 50, 99])
            pic = {"p1": round(float(p[0]), 3), "p50": round(float(p[1]), 3), "p99": round(float(p[2]), 3), "neu": round(float(np.mean(neu)), 3),
                   "rg": round(float(np.median(rgs)), 3) if rgs else 1, "bg": round(float(np.median(bgs)), 3) if bgs else 1}
            if sg:
                pic["sg"] = [round(float(v), 3) for v in np.median(np.array(sg), 0)]
            if sk:
                pic["sk"] = [round(float(v), 3) for v in np.median(np.array(sk), 0)]
        print(json.dumps({"ok": True, "faces": faces, "pic": pic}), flush=True)
        return

    cmd = [ffmpeg, "-v", "error", "-nostdin"]
    if start > 0:
        cmd += ["-ss", "%.3f" % start]
    cmd += ["-i", video]
    if end is not None:
        cmd += ["-t", "%.3f" % max(0.1, end - start)]
    cmd += ["-an", "-vf", "fps=%g,%s" % (fps, fit),
            "-f", "rawvideo", "-"]
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, creationflags=flags)
    total = ((end if end is not None else start + 1) - start) * fps
    out, n = [], 0
    while True:
        buf = p.stdout.read(size)
        if not buf or len(buf) < size:
            break
        t = round(start + n / fps, 3)
        img = np.frombuffer(buf, np.uint8).reshape(IH, IW, 3).astype(np.float32)
        out.append(find(img, t))
        n += 1
        if end is not None and n % 4 == 0:
            print("[faces] %.3f" % min(1.0, n / max(1.0, total)), flush=True)
    p.wait()
    print(json.dumps({"ok": True, "fps": fps, "faces": out}), flush=True)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception as e:  # one JSON line either way
        print(json.dumps({"ok": False, "error": str(e)}), flush=True)
        sys.exit(1)
