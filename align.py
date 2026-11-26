#!/usr/bin/env python3
"""小克版 MV 編輯器：歌詞自動對時

1. 用 faster-whisper 對母帶做語音辨識，取得逐字時間（需要先 pip install faster-whisper；
   第一次會下載模型）。
2. 把歌詞每一行拆成單字，和辨識出的單字做「序列對齊」（類似比對兩段文字的差異），
   容許辨識錯字、漏字、多字。
3. 每一行取對到的第一個字開頭、最後一個字結尾；對不到的行用前後行內插，並標低信心。

結果只是「建議」，由介面列出前後差異，院長確認後才套用。
"""
import re
import unicodedata

WORD_RE = re.compile(r"[a-z0-9']+|[㐀-鿿]")


def norm_words(text):
    t = unicodedata.normalize("NFKC", text or "").lower().replace("’", "'")
    t = t.replace("...", " ").replace("—", " ").replace("–", " ")
    return [w.strip("'") for w in WORD_RE.findall(t) if w.strip("'")]


def _lev(a, b):
    if a == b:
        return 0
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def sim(a, b):
    if a == b:
        return 1.0
    if len(a) >= 3 and len(b) >= 3 and (a.startswith(b) or b.startswith(a)):
        return 0.7
    m = max(len(a), len(b))
    r = 1 - _lev(a, b) / m
    return r if r >= 0.6 else 0.0


def align_words(lyr, hyp, gap_lyr=-0.6, gap_hyp=-0.25):
    """lyr: 歌詞字串列表；hyp: 辨識字串列表。回傳 lyr 每個字對到的 hyp 索引（或 None）。
    辨識結果常多出雜音字，所以跳過 hyp 的代價比較小；兩端多出來的 hyp 不計代價。"""
    n, m = len(lyr), len(hyp)
    NEG = -1e9
    S = [[0.0] * (m + 1) for _ in range(n + 1)]
    B = [[0] * (m + 1) for _ in range(n + 1)]  # 0 對角, 1 上（略過歌詞字）, 2 左（略過辨識字）
    for i in range(1, n + 1):
        S[i][0] = S[i - 1][0] + gap_lyr
        B[i][0] = 1
    for j in range(1, m + 1):
        S[0][j] = 0.0  # 開頭多出的辨識字免費
        B[0][j] = 2
    for i in range(1, n + 1):
        li = lyr[i - 1]
        Si, Sp = S[i], S[i - 1]
        Bi = B[i]
        for j in range(1, m + 1):
            s = sim(li, hyp[j - 1])
            d = Sp[j - 1] + (s * 2 - 0.2 if s > 0 else -1.0)
            u = Sp[j] + gap_lyr
            l = Si[j - 1] + (0.0 if i == n else gap_hyp)  # 結尾多出的辨識字免費
            if d >= u and d >= l:
                Si[j], Bi[j] = d, 0
            elif u >= l:
                Si[j], Bi[j] = u, 1
            else:
                Si[j], Bi[j] = l, 2
    i, j = n, m
    out = [None] * n
    while i > 0 and j >= 0:
        b = B[i][j] if j > 0 else 1
        if b == 0:
            if sim(lyr[i - 1], hyp[j - 1]) > 0:
                out[i - 1] = j - 1
            i, j = i - 1, j - 1
        elif b == 1:
            i -= 1
        else:
            j -= 1
    return out


def align_lines(lines, words, min_conf=0.34):
    """lines: [{'text':..., 'start':..., 'end':...}]；words: [(word, start, end)]
    回傳每行 {'start','end','conf','matched','total','method'}"""
    hyp = []
    hyp_t = []
    for w, s, e in words:
        for t in norm_words(w):
            hyp.append(t)
            hyp_t.append((s, e))
    lyr, owner = [], []
    for k, ln in enumerate(lines):
        for t in norm_words(ln.get("text", "")):
            lyr.append(t)
            owner.append(k)
    res = [{"start": None, "end": None, "conf": 0.0, "matched": 0, "total": 0, "method": "未對到"} for _ in lines]
    for k in owner:
        res[k]["total"] += 1
    if not lyr or not hyp:
        return res
    m = align_words(lyr, hyp)
    for idx, j in enumerate(m):
        if j is None:
            continue
        r = res[owner[idx]]
        s, e = hyp_t[j]
        r["matched"] += 1
        r["start"] = s if r["start"] is None else min(r["start"], s)
        r["end"] = e if r["end"] is None else max(r["end"], e)
    for r in res:
        r["conf"] = r["matched"] / r["total"] if r["total"] else 0.0
        if r["start"] is not None and r["conf"] >= min_conf:
            r["method"] = "辨識對齊"
        else:
            r["start"] = r["end"] = None
    # 對不到的行：夾在前後已知行之間平均分配
    known = [i for i, r in enumerate(res) if r["start"] is not None]
    for i, r in enumerate(res):
        if r["start"] is not None:
            continue
        prev = max([k for k in known if k < i], default=None)
        nxt = min([k for k in known if k > i], default=None)
        if prev is None or nxt is None:
            continue
        gap_s, gap_e = res[prev]["end"], res[nxt]["start"]
        span = [k for k in range(prev + 1, nxt)]
        if gap_e - gap_s < 0.2 * len(span):
            continue
        step = (gap_e - gap_s) / len(span)
        pos = span.index(i)
        r["start"], r["end"] = gap_s + step * pos, gap_s + step * (pos + 1)
        r["method"] = "前後內插"
    return res


def transcribe(wav_path, model_size="small", language="en", device="auto", prompt=None, log=print):
    try:
        from faster_whisper import WhisperModel
    except ImportError as e:
        raise RuntimeError("還沒安裝語音辨識套件。請在終端機執行：python -m pip install faster-whisper"
                           "（第一次對時會再下載模型，small 約 500 MB）") from e
    log(f"載入模型 {model_size}（第一次會下載）…")
    try:
        model = WhisperModel(model_size, device=device, compute_type="auto")
    except Exception:  # noqa: BLE001  CUDA 不可用時退回 CPU
        try:
            model = WhisperModel(model_size, device="cpu", compute_type="int8")
        except Exception as e:  # noqa: BLE001
            raise RuntimeError(f"模型 {model_size} 載入失敗：第一次使用需要連上 huggingface.co 下載模型；"
                               f"請確認網路後再試一次。（{str(e).splitlines()[0][:200]}）") from e
    log("開始辨識（6 分鐘的歌，CPU 約 2–6 分鐘）…")
    segs, info = model.transcribe(wav_path, language=language, word_timestamps=True, vad_filter=False,
                                  condition_on_previous_text=False, initial_prompt=prompt, beam_size=5)
    words = []
    for sg in segs:
        for w in (sg.words or []):
            words.append((w.word, float(w.start), float(w.end)))
        log(f"…{sg.end:.0f}s")
    return words


if __name__ == "__main__":
    # 打包版（exe）會用電腦上另外安裝的 Python 執行這支程式來做語音辨識：
    #   python align.py <master.wav> <lines.json> <out.json> [model] [language]
    import json
    import sys
    wav, lines_p, out_p = sys.argv[1:4]
    model = sys.argv[4] if len(sys.argv) > 4 else "small"
    lang = sys.argv[5] if len(sys.argv) > 5 and sys.argv[5] not in ("", "auto", "None") else None
    with open(lines_p, encoding="utf-8") as f:
        lines = json.load(f)
    prompt = " ".join(l.get("text", "") for l in lines)[:600]
    words = transcribe(wav, model, lang, prompt=prompt, log=lambda s: print(s, flush=True))
    with open(out_p, "w", encoding="utf-8") as f:
        json.dump({"words": words, "lines": align_lines(lines, words)}, f, ensure_ascii=False)
    print("DONE", flush=True)
