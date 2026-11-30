#!/usr/bin/env python3
"""小克版 MV 編輯器：本機伺服器（只聽 127.0.0.1）

用法： python server.py --root "<專案資料夾>" [--port 8765]
       XiaokeMVEditor.exe            （打包版：開啟獨立視窗；專案資料夾在右上角切換）
       XiaokeMVEditor.exe --browser  （改用瀏覽器開啟）
       小克版MV編輯器.exe --check    （自我檢查：ffmpeg、字型、介面檔）
工作檔放在 <root>/_小克編輯器/ 底下；不修改 root 裡任何既有檔案，所有輸出都是新檔名。
"""
import argparse
import json
import mimetypes
import os
import re
import subprocess
import sys
import threading
import time
import traceback
import uuid
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

FROZEN = bool(getattr(sys, "frozen", False))
# 原始碼版：程式所在資料夾；打包版：exe 所在資料夾
HERE = os.path.dirname(os.path.abspath(sys.executable if FROZEN else __file__))
# 打包版的介面檔和 ffmpeg 解壓在 _MEIPASS
BASE = getattr(sys, "_MEIPASS", HERE)
# 使用者資料（常用名單、上次的專案資料夾）：打包版放在 %APPDATA%，原始碼版放在程式旁邊
DATA = os.path.join(os.environ.get("APPDATA") or os.path.expanduser("~"), "XiaokeMVEditor") if FROZEN else HERE

if FROZEN and (sys.stdout is None or sys.stderr is None):
    # 無主控台的打包版：訊息寫進 %APPDATA%\XiaokeMVEditor\log.txt，避免 print／traceback 失敗
    try:
        os.makedirs(DATA, exist_ok=True)
        _log = open(os.path.join(DATA, "log.txt"), "w", encoding="utf-8", buffering=1)
        sys.stdout = sys.stdout or _log
        sys.stderr = sys.stderr or _log
    except Exception:  # noqa: BLE001
        pass

if FROZEN and os.name == "nt":
    # 無主控台的打包版呼叫 ffmpeg 時不要跳出黑色視窗
    _Popen_init = subprocess.Popen.__init__

    def _popen_no_window(self, *args, **kw):
        if not kw.get("creationflags"):
            kw["creationflags"] = 0x08000000  # CREATE_NO_WINDOW
        _Popen_init(self, *args, **kw)

    subprocess.Popen.__init__ = _popen_no_window

sys.path.insert(0, HERE)
import align  # noqa: E402
import audio_prep  # noqa: E402
import fonts  # noqa: E402
import render  # noqa: E402

APP = os.path.join(BASE, "app")
WORK_NAME = "_小克編輯器"
MEDIA_EXT = render.VIDEO_EXT + render.IMAGE_EXT
AUDIO_EXT = (".mp3", ".wav", ".flac", ".m4a", ".aac", ".ogg")
TEXT_EXT = (".md", ".txt", ".lrc", ".srt", ".json", ".csv", ".ass")
mimetypes.add_type("video/x-matroska", ".mkv")
mimetypes.add_type("audio/wav", ".wav")
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("image/svg+xml", ".svg")

ROOT = WORK = None
JOBS = {}
FF = {"ffmpeg": None, "ffprobe": None}
LAST_PING = [0.0]  # 瀏覽器模式的打包版：頁面每幾秒回報一次，全部關掉一段時間後自動結束


def find_tools():
    """找 ffmpeg／ffprobe：環境變數 → PATH → 編輯器旁的 ffmpeg 資料夾 → winget 安裝位置 → C:\\ffmpeg"""
    import glob
    import shutil
    exe = ".exe" if os.name == "nt" else ""
    la = os.environ.get("LOCALAPPDATA", "")
    cands = []
    for name in ("ffmpeg", "ffprobe"):
        env = os.environ.get(name.upper())
        bundled = os.path.join(BASE, "ffmpeg", name + exe)
        if env and os.path.isfile(env):
            found = env
        elif FROZEN and os.path.isfile(bundled):
            found = bundled  # 打包版優先用內附、測過的那一份
        else:
            found = shutil.which(name)
        if not found:
            pats = [os.path.join(BASE, "ffmpeg", name + exe), os.path.join(BASE, "ffmpeg", "bin", name + exe),
                    os.path.join(HERE, "ffmpeg", "bin", name + exe), os.path.join(HERE, "ffmpeg", name + exe),
                    os.path.join(HERE, name + exe), os.path.join(la, "Microsoft", "WinGet", "Links", name + exe),
                    os.path.join(la, "Microsoft", "WinGet", "Packages", "*FFmpeg*", "*", "bin", name + exe),
                    os.path.join("C:" + os.sep, "ffmpeg", "bin", name + exe),
                    os.path.join(os.environ.get("ProgramFiles", "C:\\Program Files"), "ffmpeg", "bin", name + exe)]
            for pat in pats:
                hits = sorted(glob.glob(pat))
                if hits:
                    found = hits[-1]
                    break
        FF[name] = found
        if found:
            os.environ[name.upper()] = found
    return FF


def stamp():
    return time.strftime("%Y%m%d-%H%M%S")


def unique(path):
    """不覆蓋：同名就加流水號"""
    if not os.path.exists(path):
        return path
    b, e = os.path.splitext(path)
    i = 2
    while os.path.exists(f"{b}_{i}{e}"):
        i += 1
    return f"{b}_{i}{e}"


def rel(p):
    return os.path.relpath(p, ROOT).replace(os.sep, "/")


def safe_path(r):
    p = os.path.realpath(os.path.join(ROOT, unquote(r).replace("/", os.sep)))
    if not (p == ROOT or p.startswith(ROOT + os.sep)):
        raise PermissionError("路徑超出專案資料夾")
    return p


def scan():
    media, audio, text = [], [], []
    skip = {os.path.join(WORK, "render_tmp"), os.path.join(WORK, "audio")}
    count = 0
    for dp, dns, fns in os.walk(ROOT):
        dns[:] = [d for d in dns if not d.startswith(".") and d != "node_modules" and os.path.join(dp, d) not in skip
                  and dp[len(ROOT):].count(os.sep) < 6]
        in_work = dp == WORK or dp.startswith(WORK + os.sep)
        for fn in fns:
            count += 1
            if count > 20000:
                break
            low = fn.lower()
            p = os.path.join(dp, fn)
            if low.endswith(MEDIA_EXT):
                if in_work and not (os.sep + "frames" in dp):
                    continue
                media.append({"path": rel(p), "size": os.path.getsize(p)})
            elif low.endswith(AUDIO_EXT) and not in_work:
                audio.append(rel(p))
            elif low.endswith(TEXT_EXT) and not in_work:
                text.append(rel(p))
    key = lambda x: x.lower()
    media.sort(key=lambda m: m["path"].lower())
    return media, sorted(audio, key=key), sorted(text, key=key)


def latest(dirname, prefix, ext):
    d = os.path.join(WORK, dirname)
    if not os.path.isdir(d):
        return None
    fs = sorted(f for f in os.listdir(d) if f.startswith(prefix) and f.endswith(ext))
    return fs[-1] if fs else None


def state():
    media, audio, text = scan()
    rep_name = latest("audio", "audio_report_", ".json")
    rep = None
    if rep_name:
        with open(os.path.join(WORK, "audio", rep_name), encoding="utf-8") as f:
            rep = json.load(f)
    pdir = os.path.join(WORK, "projects")
    projects = sorted(os.listdir(pdir)) if os.path.isdir(pdir) else []
    find_tools()
    return {"root": ROOT, "ffmpeg": FF["ffmpeg"], "ffprobe": FF["ffprobe"], "audioRel": rel(os.path.join(WORK, "audio")), "media": media, "audio": audio, "text": text,
            "latestAudio": rep, "projects": projects, "latestProject": projects[-1] if projects else None}


def ffmpeg_frame(src, t, out, from_end=False):
    cmd = [render.ff(), "-hide_banner", "-v", "error", "-y"]
    if from_end:
        cmd += ["-sseof", "-3", "-i", src, "-update", "1", out]
    else:
        cmd += ["-ss", f"{max(0, t):.6f}", "-i", src, "-frames:v", "1", out]
    r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if r.returncode != 0 or not os.path.isfile(out):
        raise RuntimeError("抽幀失敗：" + r.stderr[-400:])
    return out


def ssim(a, b):
    r = subprocess.run([render.ff(), "-hide_banner", "-i", a, "-i", b, "-lavfi",
                        "[0]scale=640:360:force_original_aspect_ratio=increase,crop=640:360,format=yuv420p[x];"
                        "[1]scale=640:360:force_original_aspect_ratio=increase,crop=640:360,format=yuv420p[y];[x][y]ssim",
                        "-f", "null", "-"], capture_output=True, text=True, encoding="utf-8", errors="replace")
    m = re.search(r"All:([0-9.]+)", r.stderr)
    return float(m.group(1)) if m else None


def seams(pr):
    fps = int((pr.get("video") or {}).get("fps", 30))
    segs = sorted(pr["segments"], key=lambda s: s["start"])
    out_dir = os.path.join(WORK, "frames", f"seams_{stamp()}")
    os.makedirs(out_dir)
    res = []
    for a, b in zip(segs, segs[1:]):
        row = {"from": a["id"], "to": b["id"], "at": b["start"]}
        if abs(a["end"] - b["start"]) > 1e-3:
            row["note"] = "兩段之間有空隙（黑畫面）"
            res.append(row)
            continue
        if not a.get("media") or not b.get("media"):
            row["note"] = "有一邊待填素材"
            res.append(row)
            continue
        pa, pb = safe_path(a["media"]), safe_path(b["media"])
        fa, fb = os.path.join(out_dir, f"{a['id']}_last.png"), os.path.join(out_dir, f"{b['id']}_first.png")
        try:
            if pa.lower().endswith(render.IMAGE_EXT):
                fa = pa
            else:
                ta = float(a.get("mediaIn") or 0) + (a["end"] - a["start"]) + (1 / fps if a.get("dropFirstFrame") else 0) - 1 / fps
                d = render.probe_duration(pa) or 0
                ffmpeg_frame(pa, ta, fa, from_end=ta >= d - 1.5 / fps)
            if pb.lower().endswith(render.IMAGE_EXT):
                fb = pb
            else:
                ffmpeg_frame(pb, float(b.get("mediaIn") or 0) + (1 / fps if b.get("dropFirstFrame") else 0), fb)
            row["ssim"] = ssim(fa, fb)
            row["identical"] = row["ssim"] is not None and row["ssim"] >= 0.995
            row["a"], row["b"] = rel(fa), rel(fb)
        except Exception as e:  # noqa: BLE001
            row["note"] = str(e)
        res.append(row)
    return res


SHOT_ROW = re.compile(r"^\s*\|\s*\**\s*(P\d+|S\d+[A-Z]?)(?:\s*HOLD)?\s*\**\s*\|.*\d{1,2}:\d{2}(?:\.\d+)?\s*`?\s*[–—\-~～]\s*`?\d{1,2}:\d{2}", re.M)
LRC_TAG = re.compile(r"^\s*\[\d{1,2}:\d{2}(?:[.:]\d+)?\]", re.M)
SRT_CUE = re.compile(r"\d{1,2}:\d{2}:\d{2}[,.]\d+\s*-->", re.M)
RANGE_LINE = re.compile(r"\d{1,2}:\d{2}(?:\.\d+)?\s*[–—\-~～]\s*\d{1,2}:\d{2}")


def probe(path):
    r = subprocess.run([FF["ffprobe"] or "ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", path],
                       capture_output=True, text=True, encoding="utf-8", errors="replace")
    if r.returncode != 0:
        raise RuntimeError("讀不到這個檔案的資訊：" + r.stderr[-300:])
    j = json.loads(r.stdout or "{}")
    st = j.get("streams", [])
    v = next((x for x in st if x.get("codec_type") == "video" and not (x.get("disposition") or {}).get("attached_pic")), None)
    fr = None
    if v and v.get("avg_frame_rate", "0/0") not in ("0/0", ""):
        a, b = v["avg_frame_rate"].split("/")
        fr = float(a) / float(b) if float(b) else None
    try:
        dur = float((j.get("format") or {}).get("duration"))
    except (TypeError, ValueError):
        dur = None
    return {"duration": dur, "width": v and v.get("width"), "height": v and v.get("height"), "fps": fr,
            "vcodec": v and v.get("codec_name"),
            "audio": [{"codec": x.get("codec_name"), "channels": x.get("channels"), "lang": (x.get("tags") or {}).get("language")}
                      for x in st if x.get("codec_type") == "audio"],
            "subtitles": [{"codec": x.get("codec_name"), "lang": (x.get("tags") or {}).get("language")}
                          for x in st if x.get("codec_type") == "subtitle"]}


def detect():
    """依「內容」判斷哪個是歌曲音檔、哪個是分鏡表、哪個是歌詞／字幕檔"""
    find_tools()
    media, audio, text = scan()
    au = []
    for a in audio:
        p = safe_path(a)
        info = {"path": a, "size": os.path.getsize(p), "mtime": os.path.getmtime(p), "duration": None}
        try:
            info["duration"] = probe(p)["duration"] if FF["ffprobe"] else None
        except Exception:  # noqa: BLE001
            pass
        au.append(info)
    # 最可能的歌曲：最長的那個（同長度取最新）；名字像「1」「2」這種分段的排後面
    def akey(x):
        d = x["duration"] or 0
        part = 1 if re.fullmatch(r"\d+", os.path.splitext(os.path.basename(x["path"]))[0]) else 0
        return (-part, round(d), x["mtime"])
    au.sort(key=akey, reverse=True)
    tx = []
    for t in text:
        p = safe_path(t)
        if os.path.getsize(p) > 3 << 20:
            continue
        with open(p, encoding="utf-8-sig", errors="replace") as f:
            body = f.read()
        shots = len(SHOT_ROW.findall(body))
        lrc, srt = len(LRC_TAG.findall(body)), len(SRT_CUE.findall(body))
        ranges = len(RANGE_LINE.findall(body))
        kind, score = None, 0
        if shots >= 3:
            kind, score = "storyboard", shots * 10 + (20 if "成片時間" in body else 0)
        elif lrc >= 3 or srt >= 3:
            kind, score = "lyrics", max(lrc, srt) + 50
        elif ranges >= 5 and t.lower().endswith((".md", ".txt", ".csv")):
            kind, score = "storyboard", min(ranges, 20)  # 只有時間範圍、沒有鏡號：可能是時間軸，分數壓低
        elif re.search(r"歌詞|lyrics", os.path.basename(t), re.I):
            kind, score = "lyrics", 5
        pre = None
        m = re.search(r"成片時間碼\s*[＝=]\s*歌曲時間碼\s*[＋+]\s*(\d+(?:\.\d+)?)\s*s", body)
        if m:
            pre = float(m.group(1))
        if kind:
            tx.append({"path": t, "kind": kind, "score": score, "shots": shots, "lrc": lrc, "srt": srt,
                       "preroll": pre, "mtime": os.path.getmtime(p)})
    sb = sorted([x for x in tx if x["kind"] == "storyboard"], key=lambda x: (x["score"], x["mtime"]), reverse=True)
    ly = sorted([x for x in tx if x["kind"] == "lyrics"], key=lambda x: (x["score"], x["mtime"]), reverse=True)
    return {"audio": au, "storyboards": sb, "lyrics": ly, "media": media,
            "suggest": {"audio": au[0]["path"] if au else None, "storyboard": sb[0]["path"] if sb else None,
                        "lyrics": ly[0]["path"] if ly else None, "preroll": sb[0]["preroll"] if sb else None}}


def external_align(master, lines, model, lang, log):
    """打包版沒有內建語音辨識（模型和套件太大），改用電腦上另外裝好 faster-whisper 的 Python 來跑"""
    import tempfile
    cands = [["py", "-3"], ["python"], ["python3"]]
    py = None
    for c in cands:
        try:
            r = subprocess.run(c + ["-c", "import faster_whisper"], capture_output=True, timeout=60)
            if r.returncode == 0:
                py = c
                break
        except Exception:  # noqa: BLE001
            continue
    if not py:
        raise RuntimeError("打包版的自動對時要用電腦上另外安裝的 Python：先安裝 Python 3（winget install --id Python.Python.3.12 -e），"
                           "再在終端機執行 python -m pip install faster-whisper，然後重新按一次「開始對時」。")
    td = tempfile.mkdtemp(prefix="xiaoke_align_")
    lp, op = os.path.join(td, "lines.json"), os.path.join(td, "out.json")
    with open(lp, "w", encoding="utf-8") as f:
        json.dump(lines, f, ensure_ascii=False)
    script = os.path.join(BASE, "align.py")
    p = subprocess.Popen(py + [script, master, lp, op, model or "small", lang or "auto"], stdout=subprocess.PIPE,
                         stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace")
    for line in p.stdout:
        log(line.rstrip())
    p.wait()
    if p.returncode != 0 or not os.path.isfile(op):
        raise RuntimeError("語音辨識失敗，請看上面的訊息")
    with open(op, encoding="utf-8") as f:
        return [tuple(w) for w in json.load(f)["words"]]


def run_align(job, body):
    j = JOBS[job]
    try:
        master = os.path.join(WORK, "audio", os.path.basename(body["master"]))
        lines = body["lines"]
        prompt = " ".join(l.get("text", "") for l in lines)[:600]
        log = lambda s: (j["log"].append(s), j.__setitem__("progress", s))  # noqa: E731
        if FROZEN:
            words = external_align(master, lines, body.get("model", "small"), body.get("language", "en"), log)
        else:
            words = align.transcribe(master, body.get("model", "small"), body.get("language", "en"), prompt=prompt, log=log)
        j["log"].append(f"辨識到 {len(words)} 個字，開始對齊歌詞")
        j["result"] = {"lines": align.align_lines(lines, words), "words": len(words)}
        d = os.path.join(WORK, "reports")
        os.makedirs(d, exist_ok=True)
        with open(unique(os.path.join(d, f"align_{stamp()}.json")), "w", encoding="utf-8") as f:
            json.dump({"words": words, "result": j["result"]}, f, ensure_ascii=False, indent=1)
        j["status"], j["progress"] = "done", "完成"
    except Exception as e:  # noqa: BLE001
        j["log"].append(str(e))
        j["status"], j["progress"] = "error", str(e).splitlines()[0]


ROSTER_DIR = os.path.join(DATA, "常用名單")


def list_rosters():
    """常用演唱者名單：存在編輯器資料夾裡，所有歌曲共用；同名的取最新一份"""
    if not os.path.isdir(ROSTER_DIR):
        return []
    latest = {}
    for fn in sorted(os.listdir(ROSTER_DIR)):
        if not fn.endswith(".json"):
            continue
        try:
            with open(os.path.join(ROSTER_DIR, fn), encoding="utf-8") as f:
                j = json.load(f)
            latest[j["name"]] = {"name": j["name"], "roles": j["roles"], "file": fn, "saved": j.get("saved")}
        except Exception:  # noqa: BLE001
            continue
    return sorted(latest.values(), key=lambda x: x["name"])


def resolve_out_dir(d):
    """自訂輸出資料夾：空白＝專案資料夾裡的 _小克編輯器/exports；相對路徑以專案資料夾為準"""
    d = (d or "").strip().strip('"')
    if not d:
        return os.path.join(WORK, "exports")
    p = os.path.normpath(d if os.path.isabs(d) else os.path.join(ROOT, d))
    os.makedirs(p, exist_ok=True)
    if not os.access(p, os.W_OK):
        raise RuntimeError(f"輸出資料夾不能寫入：{p}")
    return p


def pick_folder(initial, title="選擇匯出的資料夾", mustexist=False):
    """在這台電腦上跳出選資料夾的視窗（伺服器和瀏覽器在同一台電腦）"""
    import tkinter
    from tkinter import filedialog
    tk = tkinter.Tk()
    tk.withdraw()
    tk.attributes("-topmost", True)
    d = filedialog.askdirectory(title=title, initialdir=initial or ROOT, mustexist=mustexist)
    tk.destroy()
    return d or None


def run_export(job, body):
    j = JOBS[job]
    try:
        pp = os.path.join(WORK, "projects", os.path.basename(body["projectName"]))
        od = resolve_out_dir(body.get("outDir"))
        j["log"].append(f"輸出資料夾：{od}")
        out = render.render(pp, ROOT, WORK, outputs=body.get("outputs", "both"), quality=body.get("quality", "standard"),
                            log=lambda s: j["log"].append(s), progress=lambda s: j.__setitem__("progress", s), out_dir=od)
        j["outputs"] = out["outputs"]
        j["outDir"] = out["out_dir"]
        j["status"] = "done"
        j["progress"] = "完成"
    except Exception as e:  # noqa: BLE001
        j["log"].append(str(e))
        j["log"].append(traceback.format_exc())
        j["status"] = "error"
        j["progress"] = str(e).splitlines()[0]


class H(BaseHTTPRequestHandler):
    server_version = "XiaokeMV/1"

    def log_message(self, fmt, *args):
        pass

    def head(self, code, ctype, length=None, extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        if length is not None:
            self.send_header("Content-Length", str(length))
        # 跨來源隔離：讓 SharedArrayBuffer 可用（母帶 PCM 播放器與介面共用一份記憶體）
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()

    def json(self, obj, code=200):
        b = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.head(code, "application/json; charset=utf-8", len(b))
        self.wfile.write(b)

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n).decode("utf-8")) if n else {}

    def send_file(self, p):
        size = os.path.getsize(p)
        ctype = mimetypes.guess_type(p)[0] or "application/octet-stream"
        rng = self.headers.get("Range")
        start, end = 0, size - 1
        code = 200
        if rng:
            m = re.match(r"bytes=(\d*)-(\d*)", rng)
            if m:
                if m.group(1):
                    start = int(m.group(1))
                    end = int(m.group(2)) if m.group(2) else size - 1
                else:
                    start = max(0, size - int(m.group(2)))
                end = min(end, size - 1)
                code = 206
        length = end - start + 1
        extra = {"Accept-Ranges": "bytes"}
        if code == 206:
            extra["Content-Range"] = f"bytes {start}-{end}/{size}"
        self.head(code, ctype, length, extra)
        with open(p, "rb") as f:
            f.seek(start)
            left = length
            try:
                while left > 0:
                    b = f.read(min(1 << 20, left))
                    if not b:
                        break
                    self.wfile.write(b)
                    left -= len(b)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

    def do_GET(self):
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        try:
            if u.path == "/api/state":
                return self.json(state())
            if u.path == "/api/file":
                p = safe_path(q["path"])
                with open(p, encoding="utf-8-sig", errors="replace") as f:
                    return self.json({"text": f.read()})
            if u.path == "/api/project":
                p = os.path.join(WORK, "projects", os.path.basename(q["name"]))
                with open(p, encoding="utf-8") as f:
                    return self.json({"project": json.load(f)})
            if u.path == "/api/rosters":
                return self.json({"rosters": list_rosters()})
            if u.path == "/api/fonts":
                return self.json({"fonts": fonts.list_fonts()})
            if u.path == "/api/detect":
                return self.json(detect())
            if u.path == "/api/job":
                j = JOBS.get(q.get("id"))
                return self.json(j or {"error": "沒有這個工作"}, 200 if j else 404)
            if u.path.startswith("/media/"):
                p = safe_path(u.path[len("/media/"):])
                if not os.path.isfile(p):
                    return self.json({"error": "找不到檔案"}, 404)
                return self.send_file(p)
            name = "index.html" if u.path in ("/", "") else os.path.basename(unquote(u.path))
            p = os.path.join(APP, name)
            if os.path.isfile(p):
                return self.send_file(p)
            self.json({"error": "not found"}, 404)
        except Exception as e:  # noqa: BLE001
            self.json({"error": str(e)}, 500)

    def do_POST(self):
        u = urlparse(self.path)
        try:
            b = self.body()
            if u.path in ("/api/prepare-audio", "/api/export", "/api/lastframe", "/api/seams", "/api/probe", "/api/align") and not all(find_tools().values()):
                return self.json({"error": "找不到 ffmpeg／ffprobe。請在終端機執行 winget install --id Gyan.FFmpeg -e ，"
                                           "裝好後關掉編輯器視窗重新啟動；或把 ffmpeg.exe、ffprobe.exe 放進編輯器資料夾裡的 ffmpeg 子資料夾。"}, 500)
            if u.path == "/api/prepare-audio":
                srcs = [safe_path(s) for s in b["sources"]]
                rep = audio_prep.prepare(srcs, os.path.join(WORK, "audio"), stamp(), preroll=float(b.get("preroll") or 0))
                return self.json({"report": rep})
            if u.path == "/api/save":
                d = os.path.join(WORK, "projects")
                os.makedirs(d, exist_ok=True)
                p = unique(os.path.join(d, f"project_{stamp()}.json"))
                with open(p, "w", encoding="utf-8") as f:
                    json.dump(b["project"], f, ensure_ascii=False, indent=1)
                return self.json({"name": os.path.basename(p)})
            if u.path == "/api/pick-folder":
                init = resolve_out_dir(b.get("initial")) if b.get("initial") else ROOT
                try:
                    return self.json({"path": pick_folder(init)})
                except Exception as e:  # noqa: BLE001
                    return self.json({"error": "無法開啟選資料夾的視窗，請直接貼上路徑。（" + str(e) + "）"}, 500)
            if u.path == "/api/ping":
                LAST_PING[0] = time.time()
                return self.json({"ok": True})
            if u.path == "/api/switch-root":
                if any(j.get("status") == "running" for j in JOBS.values()):
                    return self.json({"error": "還有匯出或對齊在進行中，完成後再切換專案資料夾。"}, 409)
                try:
                    d = pick_folder(ROOT, "選擇 MV 專案資料夾（放音檔、分鏡、素材的那個資料夾）", True)
                except Exception as e:  # noqa: BLE001
                    return self.json({"error": "無法開啟選資料夾的視窗。（" + str(e) + "）"}, 500)
                if not d or not os.path.isdir(d):
                    return self.json({"changed": False, "root": ROOT})
                set_root(d)
                return self.json({"changed": True, "root": ROOT})
            if u.path == "/api/open-folder":
                p = resolve_out_dir(b.get("path"))
                if os.name == "nt":
                    os.startfile(p)  # noqa: S606  只開資料夾
                else:
                    subprocess.Popen(["xdg-open" if sys.platform.startswith("linux") else "open", p])
                return self.json({"ok": True})
            if u.path == "/api/rosters":
                name = str(b.get("name") or "").strip()[:40]
                roles = [{"name": str(r["name"])[:40], "color": str(r.get("color") or "#ffffff")[:9]} for r in b.get("roles", [])][:64]
                if not name or not roles:
                    return self.json({"error": "名單名稱和演唱者都不能是空的"}, 400)
                os.makedirs(ROSTER_DIR, exist_ok=True)
                safe = re.sub(r'[\\/:*?"<>|]', "_", name)
                p = unique(os.path.join(ROSTER_DIR, f"{safe}_{stamp()}.json"))  # 不覆蓋：每次存成新檔，同名取最新
                with open(p, "w", encoding="utf-8") as f:
                    json.dump({"name": name, "roles": roles, "saved": stamp()}, f, ensure_ascii=False, indent=1)
                return self.json({"saved": os.path.basename(p)})
            if u.path == "/api/report":
                d = os.path.join(WORK, "reports")
                os.makedirs(d, exist_ok=True)
                kind = re.sub(r"[^a-z0-9_-]", "", b.get("kind", "report"))
                p = unique(os.path.join(d, f"{kind}_{stamp()}.json"))
                with open(p, "w", encoding="utf-8") as f:
                    json.dump(b["data"], f, ensure_ascii=False, indent=1)
                return self.json({"name": rel(p)})
            if u.path == "/api/lastframe":
                src = safe_path(b["media"])
                d = os.path.join(WORK, "frames")
                os.makedirs(d, exist_ok=True)
                out = unique(os.path.join(d, f"{os.path.splitext(os.path.basename(src))[0]}_last_{stamp()}.png"))
                ffmpeg_frame(src, 0, out, from_end=True)
                return self.json({"png": rel(out)})
            if u.path == "/api/probe":
                out = {}
                for m in b.get("media", [])[:200]:
                    try:
                        out[m] = probe(safe_path(m))
                    except Exception as e:  # noqa: BLE001
                        out[m] = {"error": str(e)}
                return self.json({"probe": out})
            if u.path == "/api/align":
                job = uuid.uuid4().hex[:10]
                JOBS[job] = {"status": "running", "log": [], "progress": "開始", "outputs": []}
                threading.Thread(target=run_align, args=(job, b), daemon=True).start()
                return self.json({"job": job})
            if u.path == "/api/seams":
                return self.json({"results": seams(b["project"])})
            if u.path == "/api/export":
                job = uuid.uuid4().hex[:10]
                JOBS[job] = {"status": "running", "log": [], "progress": "開始", "outputs": []}
                threading.Thread(target=run_export, args=(job, b), daemon=True).start()
                return self.json({"job": job})
            self.json({"error": "not found"}, 404)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            self.json({"error": str(e)}, 500)


def _load_cfg():
    try:
        with open(os.path.join(DATA, "config.json"), encoding="utf-8") as f:
            return json.load(f)
    except Exception:  # noqa: BLE001
        return {}


def _save_cfg(cfg):
    try:
        os.makedirs(DATA, exist_ok=True)
        with open(os.path.join(DATA, "config.json"), "w", encoding="utf-8") as f:
            json.dump(cfg, f, ensure_ascii=False, indent=1)
    except Exception:  # noqa: BLE001
        pass


def default_root(last):
    """打包版：沿用上次的專案資料夾；第一次用就放在「文件\\小克MV專案」，之後在編輯畫面右上角切換"""
    if last and os.path.isdir(last):
        return last
    docs = os.path.join(os.path.expanduser("~"), "Documents")
    d = os.path.join(docs if os.path.isdir(docs) else os.path.expanduser("~"), "小克MV專案")
    os.makedirs(d, exist_ok=True)
    return d


def set_root(root):
    """設定專案資料夾，建立工作子資料夾並記住"""
    global ROOT, WORK
    ROOT = os.path.realpath(root)
    WORK = os.path.join(ROOT, WORK_NAME)
    for d in ("audio", "projects", "exports", "reports", "frames"):
        os.makedirs(os.path.join(WORK, d), exist_ok=True)
    cfg = _load_cfg()
    cfg["last_root"] = ROOT
    _save_cfg(cfg)


def self_check():
    ok = True
    print(f"小克版 MV 編輯器自我檢查（{'打包版' if FROZEN else '原始碼版'}）")
    print("  Python：", sys.version.split()[0])
    print("  介面檔：", APP, "✓" if os.path.isfile(os.path.join(APP, "index.html")) else "✗ 找不到")
    ok &= os.path.isfile(os.path.join(APP, "index.html"))
    find_tools()
    for k in ("ffmpeg", "ffprobe"):
        p = FF[k]
        if not p:
            print(f"  {k}：✗ 找不到")
            ok = False
            continue
        r = subprocess.run([p, "-version"], capture_output=True, text=True, encoding="utf-8", errors="replace")
        print(f"  {k}：{p}\n      {(r.stdout.splitlines() or ['?'])[0]}")
        ok &= r.returncode == 0
    try:
        print("  字型：找到", len(fonts.list_fonts()), "個")
    except Exception as e:  # noqa: BLE001
        print("  字型：讀取失敗", e)
    print("結果：", "全部正常" if ok else "有問題")
    return 0 if ok else 1


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default=None)
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--no-browser", action="store_true", help="只啟動伺服器，不開任何視窗")
    ap.add_argument("--browser", action="store_true", help="用瀏覽器開啟，不用桌面視窗")
    ap.add_argument("--check", action="store_true", help="自我檢查後結束")
    a = ap.parse_args()
    try:
        sys.stdout.reconfigure(errors="replace")
    except Exception:  # noqa: BLE001
        pass
    if a.check:
        sys.exit(self_check())
    root = a.root
    if not root:
        root = default_root(_load_cfg().get("last_root")) if FROZEN else os.path.dirname(HERE)
    if not os.path.isdir(root):
        print("專案資料夾不存在：", root)
        sys.exit(1)
    set_root(root)
    find_tools()
    if not FF["ffmpeg"] or not FF["ffprobe"]:
        print("[注意] 找不到 ffmpeg／ffprobe。編輯畫面可以先開，但「準備音訊」和「匯出」需要它們。")
        print("       安裝：在終端機執行  winget install --id Gyan.FFmpeg -e  ，裝好後關掉這個視窗重新啟動。")
        print("       或把 ffmpeg.exe、ffprobe.exe 放進：" + os.path.join(HERE, "ffmpeg"))
    else:
        print(f"ffmpeg：{FF['ffmpeg']}")
    srv = None
    for port in range(a.port, a.port + 20):  # 埠號被占用就往後找
        try:
            srv = ThreadingHTTPServer(("127.0.0.1", port), H)
            break
        except OSError:
            continue
    if not srv:
        print("找不到可用的連接埠。")
        sys.exit(1)
    url = f"http://127.0.0.1:{srv.server_address[1]}/"
    print(f"小克版 MV 編輯器：{url}\n專案資料夾：{ROOT}\n關掉這個視窗就會停止。要換專案資料夾，按編輯畫面右上角的「專案資料夾」。", flush=True)
    if a.no_browser:
        srv.serve_forever()
        return
    if not a.browser and open_window(url, srv):
        return  # 視窗關掉就結束
    open_browser(url)
    if FROZEN:
        threading.Thread(target=watch_pings, daemon=True).start()
    srv.serve_forever()


WINDOW_TITLE = "小克版 MV 編輯器"


def open_window(url, srv):
    """用獨立的桌面視窗開啟（pywebview／WebView2）；沒有 pywebview 或開啟失敗就回傳 False"""
    try:
        import webview  # type: ignore
    except Exception:  # noqa: BLE001
        return False
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        webview.create_window(WINDOW_TITLE, url, width=1600, height=960, min_size=(1100, 680),
                              maximized=True, background_color="#14161b")
        webview.start()
    except Exception as e:  # noqa: BLE001
        print("無法開啟桌面視窗，改用瀏覽器：", e)
        srv.shutdown()
        t.join(timeout=5)
        return False
    srv.shutdown()
    return True


def open_browser(url):
    """沒有桌面視窗時：優先用 Edge／Chrome 的 App 模式（沒有網址列），再不行就用預設瀏覽器"""
    import shutil
    if os.name == "nt":
        pf = [os.environ.get(k, "") for k in ("ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA")]
        cands = [os.path.join(b, *rel) for b in pf if b for rel in (
            ("Microsoft", "Edge", "Application", "msedge.exe"),
            ("Google", "Chrome", "Application", "chrome.exe"))]
        cands += [shutil.which("msedge") or "", shutil.which("chrome") or ""]
        for exe in cands:
            if exe and os.path.isfile(exe):
                try:
                    subprocess.Popen([exe, f"--app={url}", "--start-maximized"])
                    return
                except Exception:  # noqa: BLE001
                    pass
    threading.Timer(0.8, lambda: webbrowser.open(url)).start()


def watch_pings():
    """打包版沒有主控台可以關：編輯畫面全部關掉超過 3 分鐘、也沒有工作在跑，就自動結束"""
    start = time.time()
    while True:
        time.sleep(10)
        busy = any(j.get("status") == "running" for j in JOBS.values())
        last = LAST_PING[0] or start
        if not busy and time.time() - last > 180:
            print("編輯畫面已關閉，結束。")
            os._exit(0)


if __name__ == "__main__":
    main()
