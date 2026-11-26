# 第三方軟體說明 / Third-party notices

## FFmpeg（只有 Windows 打包版內附）

Windows 打包版的 `_internal\ffmpeg\` 資料夾內附 FFmpeg（`ffmpeg.exe`、`ffprobe.exe`），來自 gyan.dev 的 FFmpeg 9.0.2 essentials 組建（GPL 版）。
FFmpeg 是獨立的程式：本編輯器只用命令列呼叫它，沒有和它連結。

- FFmpeg 版權屬於 FFmpeg 開發者，以 GNU General Public License v3（GPL 版本）授權發布；授權全文見打包版裡的 `FFMPEG_LICENSE.txt`。
- 組建來源（固定版本）：https://github.com/GyanD/codexffmpeg/releases/tag/9.0.2 （`ffmpeg-9.0.2-essentials_build.zip`，SHA-256 `60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba`，打包時自動核對）
- 對應的原始碼：這份二進位確切的原始碼提交與組建設定，記在打包版附帶的 `FFMPEG_BUILD_README.txt`（即 gyan.dev 組建內附的 README）；FFmpeg 9.0.2 原始碼：https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz
- 這個組建整體屬 GPL，是因為包含 libx264、libx265 等 GPL 元件；其中各函式庫保有自己的授權（例如 libass 是 ISC）。

FFmpeg is a trademark of Fabrice Bellard, originator of the FFmpeg project. The bundled binaries are unmodified gyan.dev FFmpeg 9.0.2 essentials builds (GPL) and are invoked as separate processes.

## Python 執行環境（打包版）

打包版用 PyInstaller 打包，內含 Python 執行環境與標準函式庫（Python Software Foundation License）。

## 選用：faster-whisper

「自動對時」功能會在使用者電腦上另外安裝的 Python 裡呼叫 faster-whisper（MIT License），沒有包含在本程式或打包版裡。
