#ifndef MyAppVersion
  #define MyAppVersion "0.3.0"
#endif

[Setup]
AppId={{B4E7F1C2-8D3A-4F6B-9E21-6C5A3D8E7F10}
AppName=LyricAligner Server
AppVersion={#MyAppVersion}
AppPublisher=MiHN
AppPublisherURL=https://github.com/SUlTlUS/LyricAligner
AppSupportURL=https://github.com/SUlTlUS/LyricAligner/issues
DefaultDirName={autopf}\LyricAlignerServer
DefaultGroupName=LyricAligner Server
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
DisableProgramGroupPage=yes
LicenseFile=..\LICENSE
SetupIconFile=tray.ico
UninstallDisplayIcon={app}\LyricAlignerServer.exe
OutputDir=dist
OutputBaseFilename=LyricAlignerServer-Setup-{#MyAppVersion}
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked
Name: "autostart"; Description: "Start LyricAligner Server automatically at Windows login"; GroupDescription: "Startup:"; Flags: unchecked

[Files]
Source: "dist\LyricAlignerServer\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Dirs]
Name: "{app}\data"

[Icons]
Name: "{autoprograms}\LyricAligner Server"; Filename: "{app}\LyricAlignerServer.exe"
Name: "{autodesktop}\LyricAligner Server"; Filename: "{app}\LyricAlignerServer.exe"; Tasks: desktopicon

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "LyricAlignerServer"; ValueData: """{app}\LyricAlignerServer.exe"""; Flags: uninsdeletevalue; Tasks: autostart
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "LyricAlignerServer"; Flags: uninsdeletevalue

[Run]
Filename: "{app}\LyricAlignerServer.exe"; Description: "{cm:LaunchProgram,LyricAligner Server}"; Flags: nowait postinstall skipifsilent
Filename: "{app}\LyricAlignerServer.exe"; Flags: nowait; Check: WizardSilent
