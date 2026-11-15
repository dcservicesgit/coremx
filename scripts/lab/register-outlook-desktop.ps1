$ErrorActionPreference='Stop'
$root='C:\CoreMXLab\OutlookClient'
if ($env:COMPUTERNAME -ne 'CENTRAL-WIN25') { throw 'Wrong Windows guest' }
if ((Get-Content 'C:\CoreMXLab\Outlook\.owner') -ne 'coremx-outlook-20261115') { throw 'Wrong fixture owner' }
if (-not (Test-Path "$root\outlook-desktop-action.ps1")) { throw 'Copy the owned desktop runner first' }
$name='CoreMX-Outlook-Desktop-20261115'
$description='CoreMX isolated Outlook desktop acceptance 20261115'
$existing=Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
if ($existing -and $existing.Description -ne $description) { throw 'Preserve existing task' }
$action=New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -File C:\CoreMXLab\OutlookClient\outlook-desktop-action.ps1'
$principal=New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\coremx-outlook" -LogonType Interactive -RunLevel Limited
$settings=New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $name -Description $description -Action $action -Principal $principal -Settings $settings -Force | Out-Null
@{ Type='inspect'; RequestId='initial-desktop' } | ConvertTo-Json | Set-Content "$root\action.json" -Encoding UTF8
Start-ScheduledTask -TaskName $name
@{ Task=$name; User='coremx-outlook'; Administrative=$false } | ConvertTo-Json
