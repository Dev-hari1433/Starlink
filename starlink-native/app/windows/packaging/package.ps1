<#
.SYNOPSIS
  Turns the output of `flutter build windows --release` into everything that
  people download: Starlink-Setup-x64.exe, starlink.msix and the ZIP file.
.DESCRIPTION
  Signs every program and library, the installer with its uninstaller, and the
  package when sign.ps1 finds credentials. Needs the Windows SDK and Inno Setup 6.

  For the Microsoft Store, set MSIX_IDENTITY_NAME, MSIX_PUBLISHER and
  MSIX_PUBLISHER_NAME to the values that Partner Center shows. That adds
  starlink-store.msix, which the Store signs itself.
#>
param(
  [string]$Bundle = "$PSScriptRoot\..\..\build\windows\x64\runner\Release",
  [string]$Out = "$PSScriptRoot\..\..\build\windows\packages"
)
$ErrorActionPreference = 'Stop'
$sign = "$PSScriptRoot\sign.ps1"
$mode = & $sign -Status
$version = (Select-String "$PSScriptRoot\..\..\pubspec.yaml" -Pattern '^version: ([\d.]+)').Matches[0].Groups[1].Value

Remove-Item $Out -Recurse -Force -ErrorAction Ignore
$Out = (New-Item $Out -ItemType Directory).FullName
$app = "$Out\app"
Copy-Item $Bundle $app -Recurse
# Only needed to link other programs against the app.
Get-ChildItem $app -Recurse -Include *.lib, *.exp, *.pdb | Remove-Item

$binaries = (Get-ChildItem $app -Recurse -Include *.exe, *.dll).FullName
& $sign -Path $binaries

function New-Msix([string]$File, [string]$Identity, [string]$Publisher, [string]$PublisherName) {
  $makeappx = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\10.*\x64\makeappx.exe" |
    Sort-Object { [version]$_.Directory.Parent.Name } | Select-Object -Last 1
  $stage = "$Out\msix"
  Copy-Item $app $stage -Recurse
  Copy-Item "$PSScriptRoot\msix\assets" "$stage\packaging" -Recurse
  $manifest = Get-Content "$PSScriptRoot\msix\AppxManifest.xml" -Raw
  $values = @{
    IDENTITY = $Identity; PUBLISHER = $Publisher; PUBLISHER_NAME = $PublisherName
    DISPLAY_NAME = 'Starlink'; VERSION = "$version.0"
  }
  foreach ($name in $values.Keys) {
    $value = [Security.SecurityElement]::Escape($values[$name])
    $manifest = $manifest.Replace("@$name@", $value)
  }
  Set-Content "$stage\AppxManifest.xml" $manifest -Encoding utf8
  & $makeappx.FullName pack /d $stage /p "$Out\$File" /o /h SHA256 | Select-Object -Last 3
  if ($LASTEXITCODE) { throw "makeappx failed for $File" }
  Remove-Item $stage -Recurse
}

# Windows accepts a package only if its publisher is the one in the certificate.
$publisher = switch ($mode) {
  'pfx' { & $sign -Subject }
  'azure' { $env:AZURE_SIGNING_SUBJECT }
  default { 'CN=Starlink' }
}
if (-not $publisher) { throw 'set AZURE_SIGNING_SUBJECT to the subject of the certificate' }
New-Msix 'starlink.msix' 'Starlink.FileTransfer' $publisher 'Starlink'
& $sign -Path "$Out\starlink.msix"
if ($env:MSIX_IDENTITY_NAME -and $env:MSIX_PUBLISHER) {
  $name = if ($env:MSIX_PUBLISHER_NAME) { $env:MSIX_PUBLISHER_NAME } else { 'Starlink' }
  New-Msix 'starlink-store.msix' $env:MSIX_IDENTITY_NAME $env:MSIX_PUBLISHER $name
}

$iscc = "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe"
if (-not (Test-Path $iscc)) { throw 'Inno Setup 6 is missing: winget install JRSoftware.InnoSetup' }
$arguments = "/DAppVersion=$version", "/DSource=$app", "/O$Out", '/Qp'
if ($mode -ne 'none') {
  # Inno Setup signs its uninstaller and the finished installer with this.
  $arguments += '/DSigned', "/Sstarlink=pwsh.exe -NoProfile -ExecutionPolicy Bypass -File `$q$sign`$q `$f"
}
& $iscc @arguments "$PSScriptRoot\..\installer\starlink.iss"
if ($LASTEXITCODE) { throw 'Inno Setup failed' }

Compress-Archive "$app\*" "$Out\starlink-windows.zip"

$targets = @($binaries) + "$Out\Starlink-Setup-x64.exe" + "$Out\starlink.msix"
if ($mode -ne 'none') { & $sign -Verify -Path $targets }
$targets | ForEach-Object { [IO.Path]::GetRelativePath($Out, $_) } | Set-Content "$Out\signing-targets.txt"
Write-Host "Files that signing covers ($(if ($mode -eq 'none') { 'SKIPPED, no certificate' } else { 'signed and verified' })):"
Get-Content "$Out\signing-targets.txt"
Get-ChildItem $Out -File | Format-Table Name, Length
