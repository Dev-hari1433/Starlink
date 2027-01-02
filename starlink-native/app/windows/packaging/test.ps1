<#
.SYNOPSIS
  Installs, starts and removes what package.ps1 has built, as a person would.
  For a throwaway Windows such as a GitHub runner: it ends running copies of
  Starlink and trusts a test certificate.
.PARAMETER Packages
  The output folder of package.ps1.
.PARAMETER Certificate
  Public part of the certificate that signed the package, to test it, too.
#>
param([Parameter(Mandatory)][string]$Packages, [string]$Certificate)
$ErrorActionPreference = 'Stop'
$Packages = (Resolve-Path $Packages).Path
$exe = 'starlink_app.exe'

function Assert([bool]$Condition, [string]$What) {
  if (-not $Condition) { throw "FAILED: $What" }
  Write-Host "ok: $What"
}
function Stop-App { Get-Process starlink_app -ErrorAction Ignore | Stop-Process -Force; Start-Sleep 1 }

# ---- It explains itself when it cannot run ----
function Test-Explanation([string]$Program, [string]$Title, [string]$What) {
  $process = Start-Process $Program -PassThru
  $seen = ''
  foreach ($try in 1..40) {
    Start-Sleep -Milliseconds 250
    $process.Refresh()
    if ($process.HasExited) { break }
    $seen = $process.MainWindowTitle
    if ($seen) { break }
  }
  Stop-Process $process -Force -ErrorAction Ignore
  # Windows keeps the file locked until the process is really gone.
  $null = $process.WaitForExit(10000)
  Start-Sleep 1
  Assert ($seen -eq $Title) "$What (window: '$seen')"
}
$archive = 'Starlink is still inside a compressed file'
foreach ($folder in 'Rar$EXa4711.123', '7zO0A1B2C3D', 'Temp1_starlink-windows.zip') {
  $target = New-Item (Join-Path $env:TEMP $folder) -ItemType Directory -Force
  # As 7-Zip does it: only the program, without its libraries.
  Copy-Item "$Packages\app\$exe" $target
  Test-Explanation "$target\$exe" $archive "explains a start from $folder"
  Remove-Item $target -Recurse -Force
}
$lonely = New-Item "$env:USERPROFILE\starlink-lonely" -ItemType Directory -Force
Copy-Item "$Packages\app\*" $lonely -Recurse
Remove-Item "$lonely\flutter_windows.dll"
Test-Explanation "$lonely\$exe" 'Files of Starlink are missing' 'explains a missing library'
Remove-Item "$lonely\*" -Recurse
Copy-Item "$Packages\app\$exe" $lonely
Test-Explanation "$lonely\$exe" 'Files of Starlink are missing' 'explains that it is alone'
Remove-Item $lonely -Recurse -Force

# ---- The installer ----
function Invoke-Setup([string]$File, [string[]]$Arguments) {
  $process = Start-Process $File $Arguments -PassThru -Wait
  Assert ($process.ExitCode -eq 0) "$(Split-Path $File -Leaf) ends well"
}
function Test-Running([string]$What) {
  Start-Sleep 12
  $running = Get-Process starlink_app -ErrorAction Ignore
  Assert ([bool]$running) "$What runs"
  return $running
}
$installed = "$env:LOCALAPPDATA\Programs\Starlink"
$state = "$env:LOCALAPPDATA\Starlink"
$menu = 'Registry::HKEY_CURRENT_USER\Software\Classes\Directory\shell\Starlink'
$shortcut = [Environment]::GetFolderPath('Programs') + '\Starlink.lnk'
$desktop = [Environment]::GetFolderPath('Desktop') + '\Starlink.lnk'
Stop-App
Invoke-Setup "$Packages\Starlink-Setup-x64.exe" '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'
Assert (Test-Path "$installed\$exe") 'the app is installed for this user'
if ($Certificate) {
  Assert ((Get-AuthenticodeSignature "$installed\unins000.exe").Status -eq 'Valid') 'the uninstaller is signed, too'
}
Assert ((Test-Path $shortcut) -and (Test-Path $desktop)) 'both shortcuts exist'
Assert ((Get-ItemProperty "$menu\command").'(default)' -eq "`"$installed\$exe`" `"%1`"") 'Explorer offers "Send with Starlink"'
$null = Start-Process "$installed\$exe"
$null = Test-Running 'the installed app'
Assert (Test-Path "$state\engine") 'state is below %LOCALAPPDATA%\Starlink'
$files = Get-Content "$installed\data\files.txt"
$extra = Get-ChildItem $installed -File | Where-Object { $_.Name -notin $files -and $_.Name -notmatch "^($exe|unins000\.(exe|dat|msg)|native_assets\.json)$" }
Assert (-not $extra) "nothing is written next to the program ($extra)"
Invoke-Setup "$Packages\Starlink-Setup-x64.exe" '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'
Assert (Test-Path "$state\engine") 'an update keeps the state, even while the app runs'
Invoke-Setup "$installed\unins000.exe" '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'
foreach ($try in 1..20) { if (Test-Path $installed) { Start-Sleep 1 } }
Assert (-not ((Test-Path $installed) -or (Test-Path $shortcut) -or (Test-Path $desktop) -or (Test-Path $menu) -or (Test-Path $state))) 'nothing stays behind'

# ---- The package ----
if ($Certificate) {
  $null = Import-Certificate $Certificate -CertStoreLocation Cert:\LocalMachine\TrustedPeople
  Add-AppxPackage "$Packages\starlink.msix"
  $package = Get-AppxPackage Starlink.FileTransfer
  Assert ([bool]$package) 'the package installs'
  Start-Process "shell:AppsFolder\$($package.PackageFamilyName)!Starlink"
  $running = Test-Running 'the packaged app'
  Assert ($running.Path -like "$($package.InstallLocation)*") 'it runs from the package'
  $rules = Get-NetFirewallApplicationFilter -ErrorAction Ignore | Where-Object Program -Like '*Starlink.FileTransfer*'
  Assert ([bool]$rules) 'the firewall lets it in'
  Stop-App
  Remove-AppxPackage $package.PackageFullName
  Assert (-not (Get-AppxPackage Starlink.FileTransfer)) 'the package is gone'
}
Write-Host 'All Windows packages work.'
