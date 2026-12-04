; H3 剧情工作台 v2 —— Inno Setup 打包脚本（v2 客户端；版本 0.6.1）
; 用法：ISCC.exe installer.iss（需先 flutter build windows --release）
;
; 【依赖如实声明】本安装包**不是独立绿色包**：
;   · 「启动/关闭工作台」的快捷方式调用**本机仓库**里的 scripts\start-v2.ps1 / stop-v2.ps1；
;   · 因此依赖 ①本机仓库路径（默认 E:\autoxiaoshuo，可用 ISCC /DRepoDir=你的路径 覆盖）②本机已装 node。
;   仓库被移动/删除，或没装 node，这两个快捷方式就用不了（客户端本身可以独立跑，但要连到已在跑的 v2 服务端）。
;   开源用户也可以不用这两个快捷方式：客户端「服务端地址 → 自动拉起」填服务端目录即可。

#define MyAppName "H3 剧情工作台 v2"
#define MyAppExeName "xiaoshuo_v2_client.exe"
#define MyAppVersion "0.9.32"
#define MyAppPublisher "autoxiaoshuo"
#define BuildDir "build\windows\x64\runner\Release"
; 本机仓库路径：默认作者机器；其他人打包时用 ISCC /DRepoDir=你的路径 覆盖。
#ifndef RepoDir
  #define RepoDir "E:\autoxiaoshuo"
#endif
#define PowerShellExe "{sys}\WindowsPowerShell\v1.0\powershell.exe"

[Setup]
AppId={{B2E4D1A9-7C63-4F58-9E41-3A0D6F2C8B57}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={autopf}\xiaoshuo_v2_client
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
OutputDir=installer_output
OutputBaseFilename=H3剧情工作台_v2_Setup_{#MyAppVersion}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
SetupIconFile=windows\runner\resources\app_icon.ico
UninstallDisplayIcon={app}\{#MyAppExeName}

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "创建客户端桌面快捷方式"; GroupDescription: "附加任务："
Name: "desktopworkbench"; Description: "创建「启动/关闭工作台」桌面快捷方式"; GroupDescription: "附加任务："

[Files]
Source: "{#BuildDir}\*"; DestDir: "{app}"; Excludes: "*.log"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\{#MyAppName}（客户端）"; Filename: "{app}\{#MyAppExeName}"
Name: "{group}\启动工作台（v2 服务端 + 客户端）"; Filename: "{#PowerShellExe}"; Parameters: "-ExecutionPolicy Bypass -File ""{#RepoDir}\scripts\start-v2.ps1"""; WorkingDir: "{#RepoDir}"
Name: "{group}\关闭工作台（v2 服务端）"; Filename: "{#PowerShellExe}"; Parameters: "-ExecutionPolicy Bypass -File ""{#RepoDir}\scripts\stop-v2.ps1"""; WorkingDir: "{#RepoDir}"
Name: "{group}\卸载 {#MyAppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon
Name: "{autodesktop}\启动工作台（v2）"; Filename: "{#PowerShellExe}"; Parameters: "-ExecutionPolicy Bypass -File ""{#RepoDir}\scripts\start-v2.ps1"""; WorkingDir: "{#RepoDir}"; Tasks: desktopworkbench

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "立即运行 {#MyAppName}"; Flags: nowait postinstall skipifsilent
