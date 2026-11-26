@echo off
chcp 65001 >nul
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$d=[Environment]::GetFolderPath('Desktop'); $p=Join-Path $d '小克版MV編輯器.lnk'; $s=(New-Object -ComObject WScript.Shell).CreateShortcut($p); $s.TargetPath=(Join-Path (Get-Location) '啟動小克MV編輯器.bat'); $s.WorkingDirectory=(Get-Location).Path; $ico=Join-Path (Get-Location) 'icon.ico'; if(Test-Path $ico){$s.IconLocation=$ico + ',0'}else{$s.IconLocation=(Join-Path $env:SystemRoot 'System32\imageres.dll') + ',18'}; $s.Description='小克版 MV 編輯器'; $s.Save(); Write-Host ('已建立：' + $p)"
pause
