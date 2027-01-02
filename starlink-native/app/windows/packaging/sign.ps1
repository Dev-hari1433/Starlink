<#
.SYNOPSIS
  Signs Windows files: SHA-256, with an RFC 3161 time stamp.
.DESCRIPTION
  Uses whichever credentials the environment holds:

  * A certificate file: WINDOWS_CERT_PFX_BASE64 and WINDOWS_CERT_PASSWORD.
  * Azure Artifact Signing: AZURE_TENANT_ID, AZURE_CLIENT_ID,
    AZURE_CLIENT_SECRET, AZURE_SIGNING_ENDPOINT, AZURE_SIGNING_ACCOUNT,
    AZURE_SIGNING_PROFILE and AZURE_SIGNING_DLIB, the path of
    Azure.CodeSigning.Dlib.dll.

  Without any of them it changes nothing and says so.
.PARAMETER Path
  Files to sign.
.PARAMETER Status
  Only prints `pfx`, `azure` or `none`: what it would sign with.
.PARAMETER Subject
  Only prints the subject of the certificate file.
.PARAMETER Verify
  Checks the signatures of the files instead, as Windows does.
#>
param(
  [Parameter(ValueFromRemainingArguments)][string[]]$Path,
  [switch]$Status,
  [switch]$Subject,
  [switch]$Verify
)
$ErrorActionPreference = 'Stop'
$timestamp = 'http://timestamp.digicert.com'

function Get-Mode {
  if ($env:WINDOWS_CERT_PFX_BASE64) { return 'pfx' }
  $azure = 'AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET',
    'AZURE_SIGNING_ENDPOINT', 'AZURE_SIGNING_ACCOUNT', 'AZURE_SIGNING_PROFILE', 'AZURE_SIGNING_DLIB'
  $missing = $azure | Where-Object { -not [Environment]::GetEnvironmentVariable($_) }
  if (-not $missing) { return 'azure' }
  return 'none'
}

function Get-SignTool {
  $tool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\10.*\x64\signtool.exe" |
    Sort-Object { [version]$_.Directory.Parent.Name } | Select-Object -Last 1
  if (-not $tool) { throw 'signtool.exe is missing: install the Windows SDK' }
  return $tool.FullName
}

# Opens the certificate file without leaving its key anywhere on the disk.
function Get-Certificate {
  $bytes = [Convert]::FromBase64String($env:WINDOWS_CERT_PFX_BASE64)
  $flags = [Security.Cryptography.X509Certificates.X509KeyStorageFlags]::UserKeySet
  $all = [Security.Cryptography.X509Certificates.X509Certificate2Collection]::new()
  $all.Import($bytes, $env:WINDOWS_CERT_PASSWORD, $flags)
  $own = $all | Where-Object HasPrivateKey | Select-Object -First 1
  if (-not $own) { throw 'WINDOWS_CERT_PFX_BASE64 holds no private key' }
  return $own
}

$mode = Get-Mode
if ($Status) { return $mode }
if ($Subject) { return (Get-Certificate).Subject }
if (-not $Path) { throw 'nothing to sign' }

if ($Verify) {
  foreach ($file in $Path) {
    & (Get-SignTool) verify /pa /all /tw /q $file
    if ($LASTEXITCODE) { throw "the signature of $file is not valid" }
  }
  Write-Host "Verified the signatures of $($Path.Count) files."
  return
}

if ($mode -eq 'none') {
  Write-Host "SKIPPED signing $($Path.Count) files: there is neither a certificate" `
    '(WINDOWS_CERT_PFX_BASE64) nor an Azure Artifact Signing account.'
  return
}

# Files that Microsoft has signed keep that signature next to the new one.
# Packages can carry only one.
$signed, $unsigned = $Path.Where({
    $_ -notlike '*.msix' -and (Get-AuthenticodeSignature $_).Status -eq 'Valid'
  }, 'Split')
$common = 'sign', '/fd', 'SHA256', '/tr', $timestamp, '/td', 'SHA256', '/q'

if ($mode -eq 'pfx') {
  $certificate = Get-Certificate
  $store = [Security.Cryptography.X509Certificates.X509Store]::new('My', 'CurrentUser')
  $store.Open('ReadWrite')
  $known = $store.Certificates.Find('FindByThumbprint', $certificate.Thumbprint, $false).Count
  if (-not $known) { $store.Add($certificate) }
  $common += '/sha1', $certificate.Thumbprint
} else {
  $metadata = Join-Path ([IO.Path]::GetTempPath()) "starlink-signing-$PID.json"
  @{
    Endpoint               = $env:AZURE_SIGNING_ENDPOINT
    CodeSigningAccountName = $env:AZURE_SIGNING_ACCOUNT
    CertificateProfileName = $env:AZURE_SIGNING_PROFILE
  } | ConvertTo-Json | Set-Content $metadata
  $common += '/dlib', $env:AZURE_SIGNING_DLIB, '/dmdf', $metadata
}
try {
  foreach ($group in @{ files = $unsigned; extra = @() }, @{ files = $signed; extra = @('/as') }) {
    if (-not $group.files) { continue }
    # The time server is not always there at once.
    foreach ($try in 1..4) {
      & (Get-SignTool) @common @($group.extra) @($group.files)
      if (-not $LASTEXITCODE) { break }
      if ($try -eq 4) { throw 'signing failed' }
      Start-Sleep (5 * $try)
    }
  }
} finally {
  if ($mode -eq 'pfx') {
    if (-not $known) { $store.Remove($certificate) }
    $store.Close()
  } else {
    Remove-Item $metadata -ErrorAction Ignore
  }
}
Write-Host "Signed $($Path.Count) files."
