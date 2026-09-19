; H3 剧情创作工作台 - Inno Setup 打包脚本
; 用法：ISCC.exe installer.iss（需先 flutter build windows --release）

#define MyAppName "H3 剧情创作工作台"
#define MyAppExeName "xiaoshuo_client.exe"
#define MyAppVersion "0.5.0"
#define MyAppPublisher "autoxiaoshuo"
#define BuildDir "build\windows\x64\runner\Release"

[Setup]
AppId={{8F3D2C71-6B54-4A9E-9C2D-7E1A5F0B3D48}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={autopf}\xiaoshuo_client
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
OutputDir=installer_output
OutputBaseFilename=H3剧情工作台_Setup_{#MyAppVersion}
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
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "附加任务："

[Files]
; story_draft.json 是运行期草稿（exe 同级自动生成），client_error.log 是运行期日志，均不进安装包
Source: "{#BuildDir}\*"; DestDir: "{app}"; Excludes: "story_draft.json,client_error.log,*.log"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{group}\卸载 {#MyAppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "立即运行 {#MyAppName}"; Flags: nowait postinstall skipifsilent
