$ErrorActionPreference='Stop'
if ($env:COMPUTERNAME -ne 'CENTRAL-WIN25') { throw 'Wrong Windows guest' }
$root='C:\CoreMXLab\Outlook'
if ((Get-Content "$root\.owner") -ne 'coremx-outlook-20261115') { throw 'Wrong fixture owner' }
$hosts="$env:SystemRoot\System32\drivers\etc\hosts"
$original=Get-Content $hosts -Raw
$marker='# BEGIN CoreMX Outlook lab 20261115'
if (-not $original.Contains($marker)) {
    foreach ($name in @('mail.coremx.test','autodiscover.alpha.coremx.test')) {
        if ($original -match ('(?m)^\s*[^#\r\n]+\s'+[regex]::Escape($name)+'(?:\s|$)')) { throw 'Preserve pre-existing private mail hostname mapping' }
    }
    Copy-Item $hosts "$root\hosts-before-outlook" -ErrorAction Stop
    Add-Content $hosts "`r`n$marker`r`n192.168.11.198 mail.coremx.test autodiscover.alpha.coremx.test`r`n# END CoreMX Outlook lab 20261115" -Encoding ASCII
}
Clear-DnsClientCache
@{ MailAddress=[Net.Dns]::GetHostAddresses('mail.coremx.test').IPAddressToString; AutodiscoverAddress=[Net.Dns]::GetHostAddresses('autodiscover.alpha.coremx.test').IPAddressToString; Port443=(Test-NetConnection 'mail.coremx.test' -Port 443 -InformationLevel Quiet); HostsBackup="$root\hosts-before-outlook" } | ConvertTo-Json
