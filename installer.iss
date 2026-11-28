; Inno Setup 安裝檔腳本（三份 MV 編輯器共用格式；由 GitHub Actions 以 /D 參數帶入版本）
; 安裝到使用者自己的資料夾，不需要系統管理員權限；附開始選單／桌面捷徑與解除安裝。

#ifndef AppVersion
  #define AppVersion "0.0.0-dev"
#endif
#define AppName "小克版 MV 編輯器"
#define AppExe "XiaokeMVEditor.exe"
#define SrcDir "dist\XiaokeMVEditor"

[Setup]
AppId={{B555DF40-9973-49AC-8977-F77EFE6E91EA}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher=shirasu_koyuki
DefaultDirName={localappdata}\Programs\XiaokeMVEditor
DefaultGroupName={#AppName}
PrivilegesRequired=lowest
DisableProgramGroupPage=yes
LicenseFile=LICENSE
SetupIconFile=icon.ico
UninstallDisplayIcon={app}\{#AppExe}
OutputDir=.
OutputBaseFilename=XiaokeMVEditor-{#AppVersion}-win64-Setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible

[Tasks]
Name: "desktopicon"; Description: "建立桌面捷徑"; GroupDescription: "其他："

[Files]
Source: "{#SrcDir}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{group}\{#AppName}"; Filename: "{app}\{#AppExe}"
Name: "{group}\解除安裝 {#AppName}"; Filename: "{uninstallexe}"
Name: "{userdesktop}\{#AppName}"; Filename: "{app}\{#AppExe}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#AppExe}"; Description: "立即啟動 {#AppName}"; Flags: nowait postinstall skipifsilent
