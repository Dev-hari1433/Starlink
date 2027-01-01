<#
.SYNOPSIS
  Builds the packages once more with a throwaway certificate and tests them.
  For a throwaway Windows such as a GitHub runner: it trusts that certificate
  for the time of the test. The packages go to a temporary folder.
#>
$ErrorActionPreference = 'Stop'
$work = (New-Item (Join-Path $env:TEMP "starlink-signed-$PID") -ItemType Directory).FullName
$certificate = New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=Starlink test' `
  -CertStoreLocation Cert:\CurrentUser\My -NotAfter (Get-Date).AddDays(1)
$password = [guid]::NewGuid().ToString()
$secure = ConvertTo-SecureString $password -AsPlainText -Force
$null = Export-PfxCertificate $certificate "$work\test.pfx" -Password $secure
$null = Export-Certificate $certificate "$work\test.cer"
Remove-Item "Cert:\CurrentUser\My\$($certificate.Thumbprint)"
$null = Import-Certificate "$work\test.cer" -CertStoreLocation Cert:\LocalMachine\Root
try {
  $env:WINDOWS_CERT_PFX_BASE64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes("$work\test.pfx"))
  $env:WINDOWS_CERT_PASSWORD = $password
  & "$PSScriptRoot\package.ps1" -Out "$work\packages"
  & "$PSScriptRoot\test.ps1" -Packages "$work\packages" -Certificate "$work\test.cer"
} finally {
  Remove-Item Env:\WINDOWS_CERT_PFX_BASE64, Env:\WINDOWS_CERT_PASSWORD -ErrorAction Ignore
  foreach ($store in 'Root', 'TrustedPeople') {
    Remove-Item "Cert:\LocalMachine\$store\$($certificate.Thumbprint)" -ErrorAction Ignore
  }
  Remove-Item $work -Recurse -Force -ErrorAction Ignore
}
