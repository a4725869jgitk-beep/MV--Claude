# 第三方軟體說明 / Third-party notices

## FFmpeg（只有 Windows 打包版內附）

Windows 打包版的 `_internal\ffmpeg\` 資料夾內附 FFmpeg（`ffmpeg.exe`、`ffprobe.exe`），來自 BtbN/FFmpeg-Builds 的 win64 GPL 版本。
FFmpeg 是獨立的程式：本編輯器只用命令列呼叫它，沒有和它連結。

- FFmpeg 版權屬於 FFmpeg 開發者，以 GNU General Public License v3（GPL 版本）授權發布；授權全文見打包版裡的 `FFMPEG_LICENSE.txt`。
- 原始碼：https://ffmpeg.org/download.html ；本次使用的組建與其原始碼：https://github.com/BtbN/FFmpeg-Builds
- 每次打包下載的 ffmpeg 壓縮檔 SHA-256，記錄在 GitHub Actions 的執行紀錄裡。

FFmpeg is a trademark of Fabrice Bellard, originator of the FFmpeg project. The bundled binaries are unmodified builds from BtbN/FFmpeg-Builds (GPL variant) and are invoked as separate processes.

## Python 執行環境（打包版）

打包版用 PyInstaller 打包，內含 Python 執行環境與標準函式庫（Python Software Foundation License）。

## 選用：faster-whisper

「自動對時」功能會在使用者電腦上另外安裝的 Python 裡呼叫 faster-whisper（MIT License），沒有包含在本程式或打包版裡。
