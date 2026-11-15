# Authorized synthetic lab only. Uses the official Office Deployment Tool.
# No activation, product keys, grace resets, existing-product removal or forced reboots.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:COMPUTERNAME -ne 'CENTRAL-WIN25') { throw 'Wrong Windows test guest' }
if (-not [Environment]::Is64BitOperatingSystem) { throw 'Expected x64 Windows' }
$root = 'C:\CoreMXLab\Outlook'
if (Test-Path $root) {
    if ((Get-Content "$root\.owner" -ErrorAction Stop) -ne 'coremx-outlook-20261115') { throw 'Unowned fixture directory' }
} else {
    New-Item $root -ItemType Directory -Force | Out-Null
    & icacls.exe $root /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Cannot restrict fixture directory' }
    Set-Content "$root\.owner" 'coremx-outlook-20261115' -Encoding ASCII
}
if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Office\ClickToRun\Configuration') { throw 'Preserve existing Office installation' }
if ((Get-PSDrive C).Free -lt 12GB) { throw 'Insufficient installation headroom' }
Start-Transcript "$root\install-transcript.txt" -NoClobber | Out-Null
try {
    $source = 'https://download.microsoft.com/download/6c1eeb25-cf8b-41d9-8d0d-cc1dbc032140/officedeploymenttool_20430-20146.exe'
    $download = "$root\officedeploymenttool.exe"
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -UseBasicParsing -Uri $source -OutFile $download
    $signature = Get-AuthenticodeSignature $download
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation') { throw 'Invalid Microsoft installer signature' }
    New-Item "$root\odt" -ItemType Directory -Force | Out-Null
    $extract = Start-Process $download -ArgumentList @('/quiet', "/extract:$root\odt") -Wait -PassThru
    if ($extract.ExitCode -ne 0) { throw "ODT extraction failed: $($extract.ExitCode)" }
    $setup = "$root\odt\setup.exe"
    $setupSignature = Get-AuthenticodeSignature $setup
    if ($setupSignature.Status -ne 'Valid' -or $setupSignature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation') { throw 'Invalid ODT setup signature' }
    @'
<Configuration>
  <Add OfficeClientEdition="64" Channel="PerpetualVL2024">
    <Product ID="ProPlus2024Volume">
      <Language ID="en-gb" />
      <ExcludeApp ID="Groove" />
      <ExcludeApp ID="OneDrive" />
      <ExcludeApp ID="Teams" />
      <ExcludeApp ID="Lync" />
    </Product>
  </Add>
  <Display Level="None" AcceptEULA="TRUE" />
  <Property Name="AUTOACTIVATE" Value="0" />
  <Property Name="FORCEAPPSHUTDOWN" Value="FALSE" />
  <Updates Enabled="TRUE" />
</Configuration>
'@ | Set-Content "$root\configuration.xml" -Encoding UTF8
    [ordered]@{ Source=$source; InstallerSHA256=(Get-FileHash $download -Algorithm SHA256).Hash; SetupSHA256=(Get-FileHash $setup -Algorithm SHA256).Hash; Signer=$setupSignature.SignerCertificate.Subject; StartedAt=[DateTime]::UtcNow.ToString('o'); Product='ProPlus2024Volume'; Channel='PerpetualVL2024'; ActivationRequested=$false } | ConvertTo-Json | Set-Content "$root\install-inputs.json" -Encoding UTF8
    $install = Start-Process $setup -ArgumentList @('/configure', "$root\configuration.xml") -Wait -PassThru
    if ($install.ExitCode -notin @(0,3010)) { throw "Office installation failed: $($install.ExitCode)" }
    $outlook = 'C:\Program Files\Microsoft Office\root\Office16\OUTLOOK.EXE'
    if (-not (Test-Path $outlook)) { throw 'Installer finished without classic Outlook' }
    $config = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Office\ClickToRun\Configuration'
    $ospp = @('C:\Program Files\Microsoft Office\Office16\OSPP.VBS','C:\Program Files\Microsoft Office\root\Office16\OSPP.VBS') | Where-Object { Test-Path $_ } | Select-Object -First 1
    $licensing = if ($ospp) { (& cscript.exe //NoLogo $ospp /dstatus 2>&1 | Out-String) } else { 'OSPP status script unavailable' }
    $licensing | Set-Content "$root\licensing-status.txt" -Encoding UTF8
    $report = [ordered]@{ Computer=$env:COMPUTERNAME; Product=$config.ProductReleaseIds; Version=$config.VersionToReport; OutlookVersion=(Get-Item $outlook).VersionInfo.FileVersion; OutlookSHA256=(Get-FileHash $outlook -Algorithm SHA256).Hash; Platform=$config.Platform; InstallExitCode=$install.ExitCode; RebootRequired=($install.ExitCode -eq 3010); CompletedAt=[DateTime]::UtcNow.ToString('o'); LicenseStatus=@($licensing -split "`r?`n" | Where-Object { $_ -match 'LICENSE STATUS:|REMAINING GRACE:|LICENSE DESCRIPTION:' }); ActivationRequested=$false }
    $report | ConvertTo-Json -Depth 4 | Set-Content "$root\install-result.json" -Encoding UTF8
    $report | ConvertTo-Json -Depth 4
} catch {
    [ordered]@{ Error=$_.Exception.Message; FailedAt=[DateTime]::UtcNow.ToString('o') } | ConvertTo-Json | Set-Content "$root\install-failure.json" -Encoding UTF8
    throw
} finally {
    Stop-Transcript | Out-Null
}
