$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
if ($env:COMPUTERNAME -ne 'CENTRAL-WIN25') { throw 'Wrong Windows guest' }
$root='C:\CoreMXLab\Outlook'
if ((Get-Content "$root\.owner") -ne 'coremx-outlook-20261115') { throw 'Wrong fixture owner' }
$config=Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Office\ClickToRun\Configuration'
$outlook='C:\Program Files\Microsoft Office\root\Office16\OUTLOOK.EXE'
$signature=Get-AuthenticodeSignature $outlook
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation') { throw 'Invalid installed Outlook signature' }
$ospp='C:\Program Files\Microsoft Office\Office16\OSPP.VBS'
$status=(& cscript.exe //NoLogo $ospp /dstatus 2>&1 | Out-String)
$status | Set-Content "$root\licensing-status.txt" -Encoding UTF8
$result=[ordered]@{ Computer=$env:COMPUTERNAME; Product=$config.ProductReleaseIds; Version=$config.VersionToReport; Platform=$config.Platform; OutlookVersion=(Get-Item $outlook).VersionInfo.FileVersion; OutlookSHA256=(Get-FileHash $outlook -Algorithm SHA256).Hash; Signature=$signature.Status.ToString(); LicenseStatus=@($status -split "`r?`n" | Where-Object { $_ -match 'LICENSE STATUS:|REMAINING GRACE:|LICENSE DESCRIPTION:' }); VerifiedAt=[DateTime]::UtcNow.ToString('o'); ActivationRequested=$false; GraceReset=$false }
$result | ConvertTo-Json -Depth 4 | Set-Content "$root\verified-install.json" -Encoding UTF8
$result | ConvertTo-Json -Depth 4
