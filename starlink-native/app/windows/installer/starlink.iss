; Installs Starlink for the current user, without administrator rights.
; Built by ..\packaging\package.ps1, which passes AppVersion and Source.

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef Source
  #define Source "..\..\build\windows\x64\runner\Release"
#endif
#define Program "starlink_app.exe"

[Setup]
AppId={{6E0E6C0B-3F0A-4B0F-9B5B-2C8C1F7D5A21}
AppName=Starlink
AppVersion={#AppVersion}
AppPublisher=Starlink
VersionInfoVersion={#AppVersion}
DefaultDirName={localappdata}\Programs\Starlink
DisableProgramGroupPage=yes
DisableDirPage=auto
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
OutputBaseFilename=Starlink-Setup-x64
SetupIconFile=..\runner\resources\app_icon.ico
UninstallDisplayIcon={app}\{#Program}
WizardStyle=modern
Compression=lzma2/max
SolidCompression=yes
; Closing the window only hides the app in the tray, so an update ends it.
CloseApplications=force
RestartApplications=no
#ifdef Signed
SignTool=starlink
SignedUninstaller=yes
#endif

[Tasks]
Name: desktopicon; Description: "Create a &desktop shortcut"
Name: explorermenu; Description: "Add ""Send with Starlink"" to the right-click menu of files and folders"
Name: firewall; Description: "Allow Starlink on &private networks, for full speed on your own Wi-Fi (Windows asks for permission once)"

[InstallDelete]
; Libraries that an older version needed must not stay behind.
Type: files; Name: "{app}\*.dll"
Type: filesandordirs; Name: "{app}\data"

[Files]
Source: "{#Source}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\Starlink"; Filename: "{app}\{#Program}"
Name: "{autodesktop}\Starlink"; Filename: "{app}\{#Program}"; Tasks: desktopicon

[Registry]
; The same entries as lib/core/explorer_menu.dart. They go away with the app,
; also when the app itself has added them.
Root: HKCU; Subkey: "Software\Classes\*\shell\Starlink"; Flags: dontcreatekey uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\Directory\shell\Starlink"; Flags: dontcreatekey uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\*\shell\Starlink"; ValueType: string; ValueData: "Send with Starlink"; Tasks: explorermenu
Root: HKCU; Subkey: "Software\Classes\*\shell\Starlink"; ValueType: string; ValueName: "Icon"; ValueData: "{app}\{#Program}"; Tasks: explorermenu
Root: HKCU; Subkey: "Software\Classes\*\shell\Starlink"; ValueType: string; ValueName: "MultiSelectModel"; ValueData: "Player"; Tasks: explorermenu
Root: HKCU; Subkey: "Software\Classes\*\shell\Starlink\command"; ValueType: string; ValueData: """{app}\{#Program}"" ""%1"""; Tasks: explorermenu
Root: HKCU; Subkey: "Software\Classes\Directory\shell\Starlink"; ValueType: string; ValueData: "Send with Starlink"; Tasks: explorermenu
Root: HKCU; Subkey: "Software\Classes\Directory\shell\Starlink"; ValueType: string; ValueName: "Icon"; ValueData: "{app}\{#Program}"; Tasks: explorermenu
Root: HKCU; Subkey: "Software\Classes\Directory\shell\Starlink"; ValueType: string; ValueName: "MultiSelectModel"; ValueData: "Player"; Tasks: explorermenu
Root: HKCU; Subkey: "Software\Classes\Directory\shell\Starlink\command"; ValueType: string; ValueData: """{app}\{#Program}"" ""%1"""; Tasks: explorermenu

[Run]
Filename: "{app}\{#Program}"; Description: "Start Starlink"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
; Identity, settings and unfinished transfers. Received files stay.
Type: filesandordirs; Name: "{localappdata}\Starlink"

[Code]
const
  Netsh = 'netsh advfirewall firewall ';
  Own = 'Software\Starlink';

{ One question from Windows, whatever the answer. Without permission Starlink
  still works: the other device then accepts the connection. }
procedure Elevated(Commands: String);
var
  Code: Integer;
begin
  ShellExec('runas', ExpandConstant('{cmd}'), '/c "' + Commands + '"', '',
    SW_HIDE, ewWaitUntilTerminated, Code);
end;

{ Also removes the rules that Windows makes when somebody once answered its own
  question with "Cancel". Those block the app for good. }
function ForgetRules: String;
begin
  Result := Netsh + 'delete rule name=all program="' + ExpandConstant('{app}\{#Program}') + '"';
end;

procedure CurStepChanged(Step: TSetupStep);
begin
  if (Step = ssPostInstall) and WizardIsTaskSelected('firewall') and not WizardSilent then
  begin
    Elevated(ForgetRules + ' & ' + Netsh + 'add rule name="Starlink" dir=in action=allow ' +
      'profile=private enable=yes program="' + ExpandConstant('{app}\{#Program}') + '"');
    RegWriteDWordValue(HKCU, Own, 'FirewallRule', 1);
  end;
end;

procedure CurUninstallStepChanged(Step: TUninstallStep);
var
  Code: Integer;
  Rule: Cardinal;
begin
  if Step = usUninstall then
  begin
    { It may still run in the tray. }
    Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /IM {#Program}', '', SW_HIDE,
      ewWaitUntilTerminated, Code);
    Sleep(500);
  end;
  if Step = usPostUninstall then
  begin
    if RegQueryDWordValue(HKCU, Own, 'FirewallRule', Rule) and not UninstallSilent then
      Elevated(ForgetRules);
    RegDeleteKeyIncludingSubkeys(HKCU, Own);
  end;
end;
