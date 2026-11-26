#!/usr/bin/env python3
"""小克版 MV 編輯器：列出電腦裡已安裝的字型（只讀字型檔的 name 表，不需要任何套件）"""
import os
import struct

LANG_LOCAL = {0x0404: "zh-TW", 0x0C04: "zh-HK", 0x1404: "zh-MO", 0x0804: "zh-CN", 0x1004: "zh-SG", 0x0411: "ja", 0x0412: "ko"}


def _names(data, base):
    """回傳 {(nameID, lang): str}"""
    if data[base:base + 4] not in (b"\x00\x01\x00\x00", b"OTTO", b"true"):
        return {}
    num = struct.unpack(">H", data[base + 4:base + 6])[0]
    for i in range(num):
        rec = base + 12 + 16 * i
        tag = data[rec:rec + 4]
        if tag == b"name":
            off, length = struct.unpack(">II", data[rec + 8:rec + 16])
            break
    else:
        return {}
    fmt, count, so = struct.unpack(">HHH", data[off:off + 6])
    out = {}
    for i in range(count):
        p = off + 6 + 12 * i
        plat, enc, lang, nid, ln, so2 = struct.unpack(">HHHHHH", data[p:p + 12])
        if nid not in (1, 2, 16, 17):
            continue
        raw = data[off + so + so2: off + so + so2 + ln]
        if plat == 3:
            s = raw.decode("utf-16-be", errors="ignore")
            out.setdefault((nid, lang), s)
        elif plat == 1 and enc == 0 and lang == 0:
            out.setdefault((nid, 0x0409), raw.decode("mac_roman", errors="ignore"))
    return out


def _ratio(data, base):
    """(usWinAscent + usWinDescent) / unitsPerEm。libass（ASS 字幕）的字級等於這個高度，
    瀏覽器的 font-size 等於 1 em，兩邊要換算才會一樣大。"""
    num = struct.unpack(">H", data[base + 4:base + 6])[0]
    t = {}
    for i in range(num):
        r = base + 12 + 16 * i
        t[data[r:r + 4]] = struct.unpack(">II", data[r + 8:r + 16])
    ho = t[b"head"][0]
    upem = struct.unpack(">H", data[ho + 18:ho + 20])[0]
    if b"OS/2" in t:
        oo = t[b"OS/2"][0]
        wa, wd = struct.unpack(">HH", data[oo + 74:oo + 78])
        if wa + wd > 0:
            return (wa + wd) / upem
    hh = t[b"hhea"][0]
    a, d = struct.unpack(">hh", data[hh + 4:hh + 8])
    return (a - d) / upem


def font_families(path):
    with open(path, "rb") as f:
        data = f.read()
    bases = [0]
    if data[:4] == b"ttcf":
        n = struct.unpack(">I", data[8:12])[0]
        bases = list(struct.unpack(">" + "I" * n, data[12:12 + 4 * n]))
    fams = []
    for b in bases:
        nm = _names(data, b)
        en = nm.get((1, 0x0409)) or next((v for (i, l), v in nm.items() if i == 1), None)
        if not en:
            continue
        local = next((nm[(1, l)] for l in LANG_LOCAL if (1, l) in nm), None)
        try:
            ratio = round(_ratio(data, b), 4)
        except Exception:  # noqa: BLE001
            ratio = None
        fams.append({"family": en.strip(), "local": (local or "").strip() or None, "ratio": ratio})
    return fams


def font_dirs():
    d = []
    if os.name == "nt":
        d.append(os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts"))
        la = os.environ.get("LOCALAPPDATA")
        if la:
            d.append(os.path.join(la, "Microsoft", "Windows", "Fonts"))
    else:
        d += ["/usr/share/fonts", "/usr/local/share/fonts", os.path.expanduser("~/.fonts"),
              os.path.expanduser("~/Library/Fonts"), "/Library/Fonts", "/System/Library/Fonts"]
    return [x for x in d if os.path.isdir(x)]


_cache = None


def list_fonts():
    global _cache
    if _cache is not None:
        return _cache
    seen = {}
    for d in font_dirs():
        for dp, _, fns in os.walk(d):
            for fn in fns:
                if not fn.lower().endswith((".ttf", ".otf", ".ttc")):
                    continue
                try:
                    for f in font_families(os.path.join(dp, fn)):
                        k = f["family"].lower()
                        if k not in seen or (f["local"] and not seen[k]["local"]):
                            seen[k] = f
                except Exception:  # noqa: BLE001  壞掉的字型檔就略過
                    continue
    # 有中日韓名稱的排前面，其餘照字母
    _cache = sorted(seen.values(), key=lambda f: (f["local"] is None, (f["local"] or f["family"]).lower()))
    return _cache


def size_ratio(family):
    """給匯出用：這個字型在 ASS 裡要放大幾倍，才會和預覽（CSS em）一樣大；找不到字型就回 1.0"""
    if not family:
        return 1.0
    k = family.strip().lower()
    for f in list_fonts():
        if f["family"].lower() == k or (f["local"] or "").lower() == k:
            return f.get("ratio") or 1.0
    return 1.0


if __name__ == "__main__":
    fs = list_fonts()
    print(len(fs))
    for f in fs[:30]:
        print(f)
