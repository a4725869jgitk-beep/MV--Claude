#!/usr/bin/env python3
"""小克版 MV 編輯器：ffmpeg 匯出

1. 核對母帶 SHA-256 和專案記錄一致，不一致就停。
2. 依分鏡逐段渲染成固定幀數的中間檔（幀數由母帶時鐘換算：round(t*fps)，加總必等於全片幀數）。
3. 串接後燒字幕，只編碼一次畫面，存成母帶 mkv（音訊＝母帶 PCM float32，直接複製）。
4. 交付 mp4：畫面直接複製，音訊由同一份母帶編成 AAC 320k。
5. 驗證：幀數、長度；mkv 音訊和母帶逐位元比對。
"""
import hashlib
import json
import os
import shutil
import struct
import subprocess
import time

VIDEO_EXT = (".mp4", ".mov", ".webm", ".mkv", ".m4v")
IMAGE_EXT = (".png", ".jpg", ".jpeg", ".webp", ".bmp")


def ff():
    return os.environ.get("FFMPEG", "ffmpeg")


def ffprobe():
    return os.environ.get("FFPROBE", "ffprobe")


def wav_info(path):
    with open(path, "rb") as f:
        head = f.read(4096)
    if head[:4] != b"RIFF" or head[8:12] != b"WAVE":
        raise ValueError("母帶不是 WAV")
    p, fmt = 12, None
    while p + 8 <= len(head):
        cid, size = head[p:p + 4], struct.unpack("<I", head[p + 4:p + 8])[0]
        if cid == b"fmt ":
            tag, ch, sr = struct.unpack("<HHI", head[p + 8:p + 16])
            bits = struct.unpack("<H", head[p + 22:p + 24])[0]
            fmt = (tag, ch, sr, bits)
        elif cid == b"data":
            tag, ch, sr, bits = fmt
            return {"sr": sr, "channels": ch, "bits": bits, "tag": tag, "data_offset": p + 8,
                    "samples": size // (ch * bits // 8)}
        p += 8 + size + (size & 1)
    raise ValueError("WAV 找不到 data")


def sha256_file(path, offset=0, length=None):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        f.seek(offset)
        left = length
        while True:
            n = 4 << 20 if left is None else min(4 << 20, left)
            if n == 0:
                break
            b = f.read(n)
            if not b:
                break
            h.update(b)
            if left is not None:
                left -= len(b)
    return h.hexdigest()


def run(cmd, log, cwd=None, total_us=None, prog=None):
    log("$ " + " ".join(f'"{c}"' if " " in c else c for c in cmd))
    p = subprocess.Popen(cmd + ["-progress", "pipe:1", "-nostats"], cwd=cwd, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace")
    import threading
    err = []
    t = threading.Thread(target=lambda: err.extend(p.stderr.readlines()), daemon=True)
    t.start()
    for line in p.stdout:
        if total_us and prog and line.startswith("out_time_us="):
            try:
                prog(min(1.0, int(line.split("=")[1]) / total_us))
            except ValueError:
                pass
    p.wait()
    t.join()
    if p.returncode != 0:
        tail = "".join(err[-25:])
        raise RuntimeError(f"ffmpeg 失敗（{p.returncode}）：\n{tail}")


def probe_duration(path):
    r = subprocess.run([ffprobe(), "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
                       capture_output=True, text=True)
    try:
        return float(r.stdout.strip())
    except ValueError:
        return None


def count_frames(path):
    r = subprocess.run([ffprobe(), "-v", "error", "-select_streams", "v:0", "-count_packets",
                        "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", path],
                       capture_output=True, text=True)
    try:
        return int(r.stdout.strip().split(",")[0])
    except ValueError:
        return None


def fit_filter(W, H, fit, scale=1):
    w, h = W * scale, H * scale
    if fit == "contain":
        return (f"scale={w}:{h}:force_original_aspect_ratio=decrease:flags=lanczos,"
                f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1")
    return f"scale={w}:{h}:force_original_aspect_ratio=increase:flags=lanczos,crop={w}:{h},setsar=1"


def build_items(pr, D):
    """把分鏡段落排成覆蓋 [0, D) 的連續序列；空隙補黑。"""
    segs = sorted([s for s in pr["segments"] if s["end"] > s["start"]], key=lambda s: s["start"])
    items, t, warns = [], 0.0, []
    for s in segs:
        a, b = max(s["start"], t), min(s["end"], D)
        if s["start"] < t - 1e-6:
            warns.append(f"{s['id']} 和上一段重疊，從 {t:.3f}s 開始")
        if a > t + 1e-6:
            items.append({"id": f"(空隙)", "start": t, "end": a, "media": None})
        if b > a:
            items.append(dict(s, start=a, end=b))
            t = b
        if t >= D:
            break
    if t < D - 1e-6:
        items.append({"id": "(片尾空隙)", "start": t, "end": D, "media": None})
    return items, warns


def segment_cmd(it, root, W, H, fps, N, crf, out):
    fi, fo = float(it.get("fadeIn") or 0), float(it.get("fadeOut") or 0)
    seg_dur = N / fps
    fades = []
    if fi > 0:
        fades.append(f"fade=t=in:st=0:d={min(fi, seg_dur):.4f}:color=black")
    if fo > 0:
        fades.append(f"fade=t=out:st={max(0, seg_dur - fo):.4f}:d={min(fo, seg_dur):.4f}:color=black")
    media = it.get("media")
    path = os.path.join(root, media) if media else None
    fit = it.get("fit") or "cover"
    if path and media.lower().endswith(VIDEO_EXT):
        inp = ["-ss", f"{float(it.get('mediaIn') or 0):.6f}", "-i", path, "-an", "-sn"]
        vf = ["setpts=PTS-STARTPTS", fit_filter(W, H, fit), f"fps={fps}"]
        if it.get("dropFirstFrame"):
            vf += ["trim=start_frame=1", "setpts=PTS-STARTPTS"]
        vf += ["tpad=stop_mode=clone:stop=-1"]  # 素材不夠長：停在最後一幀
    elif path and media.lower().endswith(IMAGE_EXT):
        inp = ["-loop", "1", "-framerate", str(fps), "-i", path]
        kb = it.get("kenburns") or "none"
        if kb in ("in", "out"):
            z = f"1+0.1*in/{max(1, N - 1)}" if kb == "in" else f"1.1-0.1*in/{max(1, N - 1)}"
            vf = [fit_filter(W, H, fit, 2),
                  f"zoompan=z='{z}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s={W}x{H}:fps={fps}", "setsar=1"]
        else:
            vf = [fit_filter(W, H, fit), f"fps={fps}"]
    else:
        inp = ["-f", "lavfi", "-i", f"color=c=black:s={W}x{H}:r={fps}"]
        vf = []
    vf += fades + ["format=yuv420p"]
    return [ff(), "-hide_banner", "-y", *inp, "-vf", ",".join(vf), "-frames:v", str(N), "-r", str(fps),
            "-c:v", "libx264", "-preset", "veryfast", "-crf", str(crf), "-pix_fmt", "yuv420p",
            "-g", str(fps * 2), out]


def ass_time(t):
    cs = int(round(t * 100))
    h, cs = divmod(cs, 360000)
    m, cs = divmod(cs, 6000)
    s, cs = divmod(cs, 100)
    return f"{h}:{m:02d}:{s:02d}.{cs:02d}"


DEFAULT_SUB = {"font": "Microsoft JhengHei", "size": 54, "bold": True, "vpos": "bottom", "halign": "center",
               "marginV": 70, "marginH": 60, "free": False, "x": 50, "y": 88, "outline": 3,
               "outlineColor": "#000000", "shadow": 1, "fadeMs": 150, "singerColors": True,
               "roles": [], "defaultColor": "#ffffff"}


def ass_color(hexc, alpha=0):
    h = (hexc or "#ffffff").lstrip("#")
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    r, g, b = h[0:2], h[2:4], h[4:6]
    return f"&H{alpha:02X}{b}{g}{r}".upper()


def sub_style(pr):
    raw = dict(pr.get("subtitle") or {})
    st = dict(DEFAULT_SUB)
    st.update({k: v for k, v in raw.items() if v is not None})
    # 舊版設定（colors / position）轉成新格式
    if "roles" not in raw and isinstance(raw.get("colors"), dict):
        st["roles"] = [{"name": k, "color": v} for k, v in raw["colors"].items() if k != "預設"]
        st["defaultColor"] = raw["colors"].get("預設", st["defaultColor"])
    if "vpos" not in raw and raw.get("position"):
        st["vpos"] = raw["position"]
    return st


def lyric_events(pr):
    for l in sorted(pr.get("lyrics") or [], key=lambda x: x["start"]):
        text = (l.get("text") or "").strip()
        if text and not l.get("_untimed") and l["end"] > l["start"]:
            yield l, text


def _style_name(name):
    return "".join(c for c in name if c not in ",\\{}") or "Role"


def _font_ratio(family):
    try:
        import fonts
        return fonts.size_ratio(family)
    except Exception:  # noqa: BLE001
        return 1.0


def write_ass(pr, path, W, H):
    st = sub_style(pr)
    k = H / 1080
    # 預覽的字級是 CSS em；ASS 的字級是字型的整體高度，依字型換算讓兩邊一樣大
    size, mv, mh = round(float(st["size"]) * k * _font_ratio(st["font"])), round(float(st["marginV"]) * k), round(float(st["marginH"]) * W / 1920)
    ol, sh = float(st["outline"]) * k, float(st["shadow"]) * k
    row = {"top": 7, "middle": 4}.get(st["vpos"], 1)
    align = row + {"left": 0, "right": 2}.get(st["halign"], 1)
    bold = -1 if st["bold"] else 0
    styles = {"Default": st["defaultColor"]}
    role_style = {}
    if st["singerColors"]:
        for r in st["roles"]:
            sn = _style_name(r["name"])
            while sn in styles:
                sn += "_"
            styles[sn] = r["color"]
            role_style[r["name"]] = sn
    lines = ["[Script Info]", "ScriptType: v4.00+", f"PlayResX: {W}", f"PlayResY: {H}", "WrapStyle: 0",
             "ScaledBorderAndShadow: yes", "", "[V4+ Styles]",
             "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, "
             "Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding"]
    for name, c in styles.items():
        lines.append(f"Style: {name},{st['font']},{size},{ass_color(c)},&H000000FF,{ass_color(st['outlineColor'])},&H80000000,"
                     f"{bold},0,0,0,100,100,0,0,1,{ol:g},{sh:g},{align},{mh},{mh},{mv},1")
    lines += ["", "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"]
    fd = int(st["fadeMs"] or 0)
    n = 0
    for l, text in lyric_events(pr):
        t = text.replace("{", "（").replace("}", "）").replace("\n", "\\N")
        style = role_style.get(l.get("singer"), "Default")
        o = l.get("style") or {}
        tags = [f"\\fad({fd},{fd})"] if fd else []
        if o.get("font"):
            tags.append("\\fn" + o["font"])
        if o.get("size") or o.get("font"):
            tags.append(f"\\fs{round(float(o.get('size') or st['size']) * k * _font_ratio(o.get('font') or st['font']))}")
        if o.get("color"):
            tags.append("\\c" + ass_color(o["color"])[4:].join(["&H", "&"]))
        if o.get("bold") is not None:
            tags.append("\\b1" if o["bold"] else "\\b0")
        if o.get("x") is not None and o.get("y") is not None:
            tags.append(f"\\an5\\pos({float(o['x']) * W / 100:.1f},{float(o['y']) * H / 100:.1f})")
        elif st.get("free"):
            tags.append(f"\\an5\\pos({float(st['x']) * W / 100:.1f},{float(st['y']) * H / 100:.1f})")
        pre = "{" + "".join(tags) + "}" if tags else ""
        lines.append(f"Dialogue: 0,{ass_time(l['start'])},{ass_time(l['end'])},{style},,0,0,0,,{pre}{t}")
        n += 1
    with open(path, "w", encoding="utf-8-sig") as f:
        f.write("\n".join(lines) + "\n")
    return n


def write_srt(pr, path):
    def ts(t):
        ms = int(round(t * 1000))
        h, ms = divmod(ms, 3600000)
        m, ms = divmod(ms, 60000)
        s_, ms = divmod(ms, 1000)
        return f"{h:02d}:{m:02d}:{s_:02d},{ms:03d}"
    out = []
    for i, (l, text) in enumerate(lyric_events(pr), 1):
        who = f"{l['singer']}：" if l.get("singer") and l.get("singer") != "合" else ""
        out.append(f"{i}\n{ts(l['start'])} --> {ts(l['end'])}\n{who}{text}\n")
    with open(path, "w", encoding="utf-8-sig") as f:
        f.write("\n".join(out))
    return len(out)


def render(project_path, root, work, outputs="both", quality="standard", log=print, progress=None, keep_temp=False, out_dir=None):
    prog = progress or (lambda msg: None)
    with open(project_path, encoding="utf-8") as f:
        pr = json.load(f)
    au = pr.get("audio") or {}
    master = os.path.join(work, "audio", au.get("master", ""))
    if not au.get("master") or not os.path.isfile(master):
        raise RuntimeError("專案沒有母帶，或母帶檔不存在")
    prog("核對母帶 SHA-256")
    digest = sha256_file(master)
    if digest != au.get("sha256"):
        raise RuntimeError(f"母帶雜湊和專案記錄不同（{digest[:12]}… ≠ {str(au.get('sha256'))[:12]}…），停止匯出")
    wi = wav_info(master)
    sr, n_samples = wi["sr"], wi["samples"]
    D = n_samples / sr
    V = pr.get("video") or {}
    W, H, fps = int(V.get("width", 1920)), int(V.get("height", 1080)), int(V.get("fps", 30))
    best = quality == "best"
    crf_mid, crf_final, preset = (10, 14, "slow") if best else (12, 16, "veryfast")
    F = lambda t: int(round(t * fps))
    total_frames = F(D)
    items, warns = build_items(pr, D)
    for w in warns:
        log("⚠ " + w)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    tmp = os.path.join(work, "render_tmp", stamp)
    os.makedirs(tmp)
    exports = out_dir or os.path.join(work, "exports")  # 可以自訂輸出資料夾；預設在專案資料夾裡
    os.makedirs(exports, exist_ok=True)
    log(f"母帶 {au['master']}：{sr} Hz・{wi['channels']}ch・{n_samples} 樣本（{D:.6f}s）→ 全片 {total_frames} 幀 @ {fps}fps")
    listing, frame_sum = [], 0
    for k, it in enumerate(items):
        N = F(it["end"]) - F(it["start"])
        if N <= 0:
            log(f"略過 {it['id']}（短於一幀）")
            continue
        out = os.path.join(tmp, f"seg_{k:04d}.mkv")
        prog(f"渲染段落 {k + 1}/{len(items)}：{it['id']}")
        run(segment_cmd(it, root, W, H, fps, N, crf_mid, out), log)
        got = count_frames(out)
        if got != N:
            raise RuntimeError(f"{it['id']} 幀數不符：應為 {N}，實得 {got}")
        listing.append(f"file '{os.path.basename(out)}'")
        frame_sum += N
    if frame_sum != total_frames:
        raise RuntimeError(f"段落幀數加總 {frame_sum} ≠ 全片 {total_frames}")
    with open(os.path.join(tmp, "list.txt"), "w", encoding="utf-8") as f:
        f.write("\n".join(listing) + "\n")
    burn = (pr.get("subtitle") or {}).get("burn", True)
    n_ass = write_ass(pr, os.path.join(tmp, "subs.ass"), W, H)
    n_sub = n_ass if burn else 0
    title = "".join(c for c in pr.get("title", "MV") if c not in '\\/:*?"<>|').strip() or "MV"
    base = os.path.join(exports, f"{title}_小克版_{stamp}")
    mkv = base + "_母帶.mkv" if outputs in ("both", "mkv") else os.path.join(tmp, "video_master.mkv")
    vf = ["ass=subs.ass"] if n_sub else []
    prog("編碼全片畫面（燒字幕）＋ 封裝母帶音訊")
    cmd = [ff(), "-hide_banner", "-y", "-f", "concat", "-safe", "0", "-i", "list.txt", "-i", master,
           "-map", "0:v:0", "-map", "1:a:0"]
    if vf:
        cmd += ["-vf", ",".join(vf)]
    cmd += ["-c:v", "libx264", "-preset", preset, "-crf", str(crf_final), "-pix_fmt", "yuv420p", "-r", str(fps),
            "-g", str(fps * 2), "-c:a", "copy", mkv]  # 不用 -frames:v：畫面幀數已由各段保證，限制幀數會在畫面結束時切掉音訊尾巴
    run(cmd, log, cwd=tmp, total_us=int(D * 1e6), prog=lambda x: prog(f"編碼全片 {x * 100:.0f}%"))
    outs, checks = [], {}
    if outputs in ("both", "mkv"):
        outs.append(mkv)
    if outputs in ("both", "mp4"):
        mp4 = base + ".mp4"
        prog("封裝交付 mp4（AAC 320k，來自同一份母帶）")
        run([ff(), "-hide_banner", "-y", "-i", mkv, "-i", master, "-map", "0:v:0", "-map", "1:a:0",
             "-c:v", "copy", "-c:a", "aac", "-b:a", "320k", "-ar", str(sr), "-movflags", "+faststart", mp4], log)
        outs.append(mp4)
    if (pr.get("subtitle") or {}).get("sidecar") and n_ass:
        shutil.copyfile(os.path.join(tmp, "subs.ass"), base + "_字幕.ass")
        write_srt(pr, base + "_字幕.srt")
        log(f"另存字幕檔：{os.path.basename(base)}_字幕.ass／.srt（{n_ass} 句）")
    # 驗證
    prog("驗證輸出")
    pcm_sha = sha256_file(master, wi["data_offset"], n_samples * wi["channels"] * wi["bits"] // 8)
    for o in outs:
        c = {"frames": count_frames(o), "expected_frames": total_frames, "duration": probe_duration(o)}
        acodec = "pcm_f32le" if wi["tag"] == 3 else f"pcm_s{wi['bits']}le"
        r = subprocess.run([ff(), "-v", "error", "-i", o, "-map", "0:a:0", "-f", acodec[4:], "-c:a", acodec, "-"],
                           capture_output=True)
        c["audio_samples"] = len(r.stdout) // (wi["channels"] * wi["bits"] // 8)
        c["expected_samples"] = n_samples
        ok = c["frames"] == total_frames and c["audio_samples"] >= n_samples
        if o.endswith(".mkv"):
            c["audio_bit_identical"] = hashlib.sha256(r.stdout).hexdigest() == pcm_sha
            ok = ok and c["audio_bit_identical"] and c["audio_samples"] == n_samples
        c["pass"] = ok
        checks[os.path.basename(o)] = c
        log(f"{'✓' if ok else '✗'} {os.path.basename(o)}：{c}")
    report = {"project": os.path.basename(project_path), "master": au["master"], "master_sha256": digest,
              "fps": fps, "size": [W, H], "total_frames": total_frames, "segments": len(items),
              "subtitles": n_sub, "quality": quality, "outputs": [os.path.basename(o) for o in outs],
              "checks": checks, "all_pass": all(c["pass"] for c in checks.values()), "warnings": warns}
    with open(base + "_匯出報告.json", "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    if not keep_temp:
        shutil.rmtree(tmp, ignore_errors=True)  # 只清本次自己產生的中間檔
    def shown(o):
        try:
            r = os.path.relpath(o, root)
            return o if r.startswith("..") else r.replace(os.sep, "/")
        except ValueError:  # Windows：不同磁碟機
            return o
    return {"outputs": [shown(o) for o in outs], "out_dir": exports, "report": report}
