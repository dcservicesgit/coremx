# Creates only the owned Outlook test account and a node-restricted RDP rule.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:COMPUTERNAME -ne 'CENTRAL-WIN25') { throw 'Wrong Windows guest' }
$root = 'C:\CoreMXLab\Outlook'
if ((Get-Content "$root\.owner") -ne 'coremx-outlook-20261115') { throw 'Wrong fixture owner' }
$user = 'coremx-outlook'
$description = 'CoreMX isolated Outlook acceptance 20261115'
$existing = Get-LocalUser -Name $user -ErrorAction SilentlyContinue
if ($existing -and $existing.Description -ne $description) { throw 'Preserve existing account' }
if (-not $existing) {
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($bytes)
    $rng.Dispose()
    $password = 'Cx!' + [Convert]::ToBase64String($bytes)
    New-LocalUser -Name $user -Description $description -Password (ConvertTo-SecureString $password -AsPlainText -Force) -AccountExpires ([DateTime]::Now.AddDays(14)) | Out-Null
    Add-LocalGroupMember -SID 'S-1-5-32-555' -Member $user
    @{ User=$user; Password=$password } | ConvertTo-Json | Set-Content "$root\desktop-credential.json" -Encoding UTF8
}
$rule = 'CoreMX-Outlook-RDP-20261115'
if (-not (Get-NetFirewallRule -Name $rule -ErrorAction SilentlyContinue)) {
    @{ RDPDenied=(Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server').fDenyTSConnections; TermServiceStart=(Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Services\TermService').Start } | ConvertTo-Json | Set-Content "$root\desktop-before.json" -Encoding UTF8
    New-NetFirewallRule -Name $rule -DisplayName 'CoreMX Outlook lab RDP from Proxmox only' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 3389 -RemoteAddress '192.168.11.101' | Out-Null
}
Set-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server' -Name fDenyTSConnections -Value 0
Set-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp' -Name UserAuthentication -Value 1
Start-Service TermService
$client = 'C:\CoreMXLab\OutlookClient'
if (-not (Test-Path $client)) { New-Item $client -ItemType Directory | Out-Null }
$sid = (Get-LocalUser $user).SID.Value
& icacls.exe $client /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "*${sid}:(OI)(CI)F" | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Cannot restrict client fixture directory' }
[ordered]@{ User=$user; Administrator=$false; Expires=(Get-LocalUser $user).AccountExpires; RDPFirewallSource='192.168.11.101'; NetworkAuthenticationRequired=$true; ClientDirectory=$client } | ConvertTo-Json
