#!/usr/bin/env python3
"""打包成 exe（Windows）／可執行檔（其他系統）。

用法：
  1. pip install pyinstaller pywebview   （有 pywebview 就打包成獨立桌面視窗、沒有黑色主控台）
  2. 把 ffmpeg 和 ffprobe 放進 ./ffmpeg/（Windows 是 ffmpeg.exe、ffprobe.exe）
  3. python build_exe.py
產出：dist/XiaokeMVEditor/（整個資料夾一起發布；裡面的 XiaokeMVEditor.exe 就是主程式）
GitHub Actions 會自動做這些步驟（見 .github/workflows/build.yml）。
"""
import os
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
NAME = "XiaokeMVEditor"
EXE = ".exe" if os.name == "nt" else ""


def main():
    try:  # Windows 主控台常是 cp1252／cp950，避免中文訊息讓打包失敗
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:  # noqa: BLE001
        pass
    os.chdir(HERE)
    sep = os.pathsep
    args = [sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean", "--onedir", "--name", NAME,
            "--add-data", f"app{sep}app", "--add-data", f"align.py{sep}.",
            "--hidden-import", "tkinter", "--hidden-import", "tkinter.filedialog",
            "--exclude-module", "pkg_resources", "--exclude-module", "faster_whisper"]
    tools = [os.path.join("ffmpeg", t + EXE) for t in ("ffmpeg", "ffprobe")]
    docs = [os.path.join("ffmpeg", "LICENSE.txt"), os.path.join("ffmpeg", "BUILD_README.txt")]
    if os.path.isdir("ffmpeg") and os.listdir("ffmpeg"):  # ffmpeg/ 只要不是空的，就必須四樣齊全
        missing = [p for p in tools + docs if not os.path.isfile(p)]
        if missing:
            sys.exit("[錯誤] ffmpeg 資料夾缺少：" + "、".join(missing))
        for p in tools:
            args += ["--add-data", f"{p}{sep}ffmpeg"]  # 當資料原樣複製，不讓 PyInstaller 分析／改動
    else:
        print("[注意] ffmpeg/ 不存在或是空的，這次打包不會內附 ffmpeg（使用者需自行安裝）")
    try:
        import webview  # noqa: F401
        args += ["--windowed"]  # 有 pywebview：桌面視窗版，不顯示主控台
        print("[桌面視窗] 已安裝 pywebview，打包成獨立視窗版")
    except Exception:  # noqa: BLE001
        print("[注意] 沒有安裝 pywebview，這次打包會用瀏覽器開啟、並保留主控台視窗")
    if os.path.isfile("icon.ico"):
        args += ["--icon", "icon.ico"]
    args.append("server.py")
    print(" ".join(args))
    subprocess.check_call(args)
    out = os.path.join("dist", NAME)
    for f in ("LICENSE", "THIRD_PARTY_NOTICES.md", "README.md", "使用說明.md"):
        if os.path.isfile(f):
            shutil.copy(f, out)
    lic = os.path.join("ffmpeg", "LICENSE.txt")
    if os.path.isfile(lic):
        shutil.copy(lic, os.path.join(out, "FFMPEG_LICENSE.txt"))
    rd = os.path.join("ffmpeg", "BUILD_README.txt")
    if os.path.isfile(rd):
        shutil.copy(rd, os.path.join(out, "FFMPEG_BUILD_README.txt"))
    print("完成：", os.path.abspath(out))


if __name__ == "__main__":
    main()
