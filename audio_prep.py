#!/usr/bin/env python3
"""小克版 MV 編輯器：音訊前處理

把多個 mp3（預設 1.mp3、2.mp3）解碼成未壓縮的 32-bit float，
依 LAME/Xing 標頭去掉編碼器空白（開頭的 encoder delay + 解碼器延遲 529，
結尾的 padding），再無縫接成一條 master WAV。

錄音室品質原則：不正規化、不加抖動、取樣率一致時不重新取樣；
解碼結果超過 0 dBFS 的樣本照原樣保留（float 不會削波），只在報告裡標出。

只用 Python 標準函式庫＋ffmpeg。輸出一律是新檔名，不覆蓋既有檔案。
"""
import array
import hashlib
import json
import os
import struct
import subprocess
import sys
import time

DECODER_DELAY = 529  # mp3 解碼器固有延遲（與 ffmpeg / LAME 慣例一致：528 + 1）

BITRATES = {
    # (mpeg1?, layer3) kbps table index 1..14
    True: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
    False: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
}
SAMPLE_RATES = {3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000]}


def ffmpeg_bin():
    return os.environ.get("FFMPEG", "ffmpeg")


def parse_mp3_header(path):
    """回傳 dict：sr, channels, spf, frames, delay, padding, encoder, has_gapless"""
    with open(path, "rb") as f:
        data = f.read(256 * 1024)
    pos = 0
    if data[:3] == b"ID3":
        size = (data[6] & 0x7F) << 21 | (data[7] & 0x7F) << 14 | (data[8] & 0x7F) << 7 | (data[9] & 0x7F)
        pos = 10 + size + (10 if data[5] & 0x10 else 0)
        if pos + 4 > len(data):
            with open(path, "rb") as f:
                f.seek(pos)
                data = data[:pos] + f.read(256 * 1024)
    # 找第一個合法的 frame sync
    n = len(data)
    while pos + 4 <= n:
        if data[pos] == 0xFF and (data[pos + 1] & 0xE0) == 0xE0:
            b1, b2, b3 = data[pos + 1], data[pos + 2], data[pos + 3]
            ver = (b1 >> 3) & 3
            layer = (b1 >> 1) & 3
            br_idx = b2 >> 4
            sr_idx = (b2 >> 2) & 3
            if ver != 1 and layer == 1 and 0 < br_idx < 15 and sr_idx < 3:
                break
        pos += 1
    else:
        raise ValueError(f"{path}: 找不到 MPEG Layer III 音框")
    mpeg1 = ver == 3
    sr = SAMPLE_RATES[ver][sr_idx]
    mono = (b3 >> 6) == 3
    spf = 1152 if mpeg1 else 576
    side = (17 if mono else 32) if mpeg1 else (9 if mono else 17)
    info = {"sr": sr, "channels": 1 if mono else 2, "spf": spf, "frames": None,
            "delay": None, "padding": None, "encoder": None, "has_gapless": False,
            "tag": None, "first_frame_offset": pos}
    x = pos + 4 + side
    tag = data[x:x + 4]
    if tag in (b"Xing", b"Info"):
        info["tag"] = tag.decode()
        flags = struct.unpack(">I", data[x + 4:x + 8])[0]
        p = x + 8
        if flags & 1:
            info["frames"] = struct.unpack(">I", data[p:p + 4])[0]
            p += 4
        if flags & 2:
            p += 4
        if flags & 4:
            p += 100
        if flags & 8:
            p += 4
        enc = data[p:p + 9]
        if enc[:4] in (b"LAME", b"Lavc", b"Lavf", b"GOGO") or enc[:1].isalpha():
            info["encoder"] = enc.decode("latin-1").strip("\x00 ")
            d = data[p + 21:p + 24]
            if len(d) == 3:
                info["delay"] = (d[0] << 4) | (d[1] >> 4)
                info["padding"] = ((d[1] & 0x0F) << 8) | d[2]
                if info["frames"] is not None:
                    info["has_gapless"] = True
    elif data[pos + 36:pos + 40] == b"VBRI":
        info["tag"] = "VBRI"
    return info


def run_decode(path, manual):
    cmd = [ffmpeg_bin(), "-hide_banner", "-v", "error"]
    if manual:
        cmd += ["-flags2", "+skip_manual"]
    cmd += ["-i", path, "-map", "0:a:0", "-f", "f32le", "-c:a", "pcm_f32le", "-"]
    r = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if r.returncode != 0:
        raise RuntimeError(f"ffmpeg 解碼失敗：{path}\n{r.stderr.decode(errors='replace')}")
    return r.stdout


def decode_trimmed(path):
    """回傳 (pcm_bytes(f32le interleaved), info, notes)"""
    info = parse_mp3_header(path)
    ch = info["channels"]
    bps = 4 * ch  # bytes per sample frame
    notes = []
    raw = run_decode(path, manual=True)
    auto = run_decode(path, manual=False)
    info["raw_samples"] = len(raw) // bps
    info["ffmpeg_auto_samples"] = len(auto) // bps
    if info["has_gapless"]:
        total = info["frames"] * info["spf"]
        gapless = total - info["delay"] - info["padding"]
        start = info["delay"] + DECODER_DELAY
        info["trim_start"] = start
        info["trim_end"] = max(0, info["raw_samples"] - start - gapless)
        info["gapless_samples"] = gapless
        if info["raw_samples"] != total:
            notes.append(f"原始解碼長度 {info['raw_samples']} 和標頭推算 {total} 不同，以標頭為準裁切")
        pcm = raw[start * bps:(start + gapless) * bps]
        if len(pcm) // bps != gapless:
            raise RuntimeError(f"{path}: 裁切後長度不足（{len(pcm)//bps} < {gapless}）")
        info["matches_ffmpeg_auto"] = (pcm == auto)
        if not info["matches_ffmpeg_auto"]:
            notes.append("手動裁切結果和 ffmpeg 自動 gapless 結果不完全相同（以手動依標頭裁切為準）")
        info["method"] = "依 LAME 標頭手動裁切"
    else:
        pcm = auto
        info["method"] = "標頭沒有 gapless 資訊，使用 ffmpeg 預設解碼，未額外裁切"
        notes.append("此檔沒有 LAME/Info 的 delay/padding，無法確定編碼空白；未做任何猜測性裁切")
    return pcm, info, notes


def resample(pcm, src_sr, src_ch, dst_sr, dst_ch):
    """只在取樣率或聲道數不一致時使用；優先 soxr 高精度。"""
    base = [ffmpeg_bin(), "-hide_banner", "-v", "error", "-f", "f32le", "-ar", str(src_sr),
            "-ac", str(src_ch), "-i", "-"]
    tail = ["-ac", str(dst_ch), "-ar", str(dst_sr), "-f", "f32le", "-c:a", "pcm_f32le", "-"]
    for af in (["-af", "aresample=resampler=soxr:precision=28"], ["-af", "aresample=filter_size=64:cutoff=0.97"]):
        r = subprocess.run(base + af + tail, input=pcm, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if r.returncode == 0:
            return r.stdout, af[1]
    raise RuntimeError("重新取樣失敗：" + r.stderr.decode(errors="replace"))


def wav_float_header(n_samples, sr, ch):
    data_bytes = n_samples * ch * 4
    fmt = struct.pack("<HHIIHH", 3, ch, sr, sr * ch * 4, ch * 4, 32)
    fact = struct.pack("<I", n_samples)
    riff_size = 4 + (8 + len(fmt)) + (8 + len(fact)) + (8 + data_bytes)
    return (b"RIFF" + struct.pack("<I", riff_size) + b"WAVE" +
            b"fmt " + struct.pack("<I", len(fmt)) + fmt +
            b"fact" + struct.pack("<I", len(fact)) + fact +
            b"data" + struct.pack("<I", data_bytes))


def peak_stats(pcm):
    a = array.array("f")
    a.frombytes(pcm)
    if sys.byteorder != "little":
        a.byteswap()
    mx = 0.0
    overs = 0
    for v in a:
        av = v if v >= 0 else -v
        if av > mx:
            mx = av
        if av > 1.0:
            overs += 1
    return mx, overs


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(4 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def prepare(sources, out_dir, stamp=None, preroll=0.0):
    os.makedirs(out_dir, exist_ok=True)
    stamp = stamp or time.strftime("%Y%m%d-%H%M%S")
    parts, infos, notes_all = [], [], []
    for s in sources:
        pcm, info, notes = decode_trimmed(s)
        if not info["has_gapless"] and info["tag"] is None:
            est = subprocess.run([os.environ.get("FFPROBE", "ffprobe"), "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", s],
                                 capture_output=True, text=True).stdout.strip()
            try:
                est = float(est)
                real = len(pcm) / (4 * info["channels"]) / info["sr"]
                info["estimated_duration"] = est
                if abs(est - real) > 0.05:
                    notes.append(f"這個 mp3 沒有 Xing/Info 標頭：用位元率估的長度是 {est:.3f}s，實際解碼是 {real:.3f}s（差 {real - est:+.3f}s）。"
                                 "任何靠 duration 估算時間的工具都會因此對不準")
            except ValueError:
                pass
        info["file"] = os.path.basename(s)
        info["source_sha256"] = sha256_file(s)
        parts.append(pcm)
        infos.append(info)
        notes_all += [f"{info['file']}：{n}" for n in notes]
    sr, ch = infos[0]["sr"], infos[0]["channels"]
    for i in range(1, len(parts)):
        if infos[i]["sr"] != sr or infos[i]["channels"] != ch:
            parts[i], how = resample(parts[i], infos[i]["sr"], infos[i]["channels"], sr, ch)
            notes_all.append(f"{infos[i]['file']} 的格式和第一段不同，已轉成 {sr} Hz / {ch} 聲道（{how}）")
            infos[i]["resampled"] = how
    bps = 4 * ch
    pre_n = int(round(max(0.0, float(preroll or 0)) * sr))
    if pre_n:
        # 片頭前導：在母帶最前面補數位靜音（成片時間碼 = 歌曲時間碼 + 前導秒數）
        parts.insert(0, bytes(pre_n * bps))
        infos.insert(0, {"file": f"(片頭前導 {pre_n / sr:.3f}s 靜音)", "sr": sr, "channels": ch, "method": "數位靜音",
                         "has_gapless": False, "preroll": True})
        notes_all.append(f"母帶最前面補了 {pre_n} 個樣本（{pre_n / sr:.3f} 秒）的數位靜音當片頭前導；之後的時間都是成片時間碼")
    junctions, acc = [], 0
    for i, p in enumerate(parts):
        n = len(p) // bps
        infos[i]["master_start_sample"] = acc
        infos[i]["master_samples"] = n
        acc += n
        if i < len(parts) - 1 and not infos[i].get("preroll"):
            junctions.append({"after": infos[i]["file"], "sample": acc, "seconds": acc / sr})
    pcm = b"".join(parts)
    n_samples = len(pcm) // bps
    name = f"master_{stamp}.wav"
    path = os.path.join(out_dir, name)
    if os.path.exists(path):
        raise FileExistsError(path)
    with open(path, "wb") as f:
        f.write(wav_float_header(n_samples, sr, ch))
        f.write(pcm)
    peak, overs = peak_stats(pcm)
    report = {
        "created": stamp,
        "master": name,
        "format": "WAV IEEE float 32-bit",
        "sampleRate": sr,
        "channels": ch,
        "samples": n_samples,
        "seconds": n_samples / sr,
        "sha256": sha256_file(path),
        "pcm_sha256": hashlib.sha256(pcm).hexdigest(),
        "peak": peak,
        "peak_dbfs": (20 * __import__("math").log10(peak)) if peak > 0 else None,
        "samples_over_0dbfs": overs,
        "junctions": junctions,
        "preroll_samples": pre_n,
        "preroll_seconds": pre_n / sr,
        "sources": infos,
        "notes": notes_all,
    }
    if overs:
        report["notes"].append(f"解碼後有 {overs} 個樣本超過 0 dBFS；float 母帶照原樣保留，未做限幅（交付 mp4 時由 AAC 編碼器處理）")
    with open(os.path.join(out_dir, f"audio_report_{stamp}.json"), "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    return report


if __name__ == "__main__":
    import argparse
    ap = argparse.ArgumentParser(description="解碼並無縫接合 mp3 成 float32 母帶")
    ap.add_argument("sources", nargs="+")
    ap.add_argument("--out", required=True)
    ap.add_argument("--preroll", type=float, default=0.0)
    a = ap.parse_args()
    rep = prepare(a.sources, a.out, preroll=a.preroll)
    print(json.dumps({k: v for k, v in rep.items() if k != "sources"}, ensure_ascii=False, indent=2))
