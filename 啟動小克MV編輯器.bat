@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "ROOT=%~dp0.."
set "CHK=import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)"
rem Windows 內建的 python「捷徑」只會開微軟商店，不能用；所以要真的跑得起來才算數
python -c "%CHK%" >nul 2>nul && (python server.py --root "%ROOT%" & goto :end)
py -3 -c "%CHK%" >nul 2>nul && (py -3 server.py --root "%ROOT%" & goto :end)
echo.
echo [找不到可以用的 Python 3.9 以上]
echo 請在終端機執行下面這行安裝，裝好後關掉這個視窗再雙擊一次：
echo     winget install --id Python.Python.3.12 -e
echo.
:end
pause
