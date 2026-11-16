# Runs as the isolated interactive test user through its owned scheduled task.
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$root='C:\CoreMXLab\OutlookClient'
if ($env:COMPUTERNAME -ne 'CENTRAL-WIN25' -or $env:USERNAME -ne 'coremx-outlook') { throw 'Wrong test desktop' }
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms,System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class CoreMXWindow {
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
 [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
 [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
 public static void Click(int x, int y) { SetCursorPos(x,y); mouse_event(2,0,0,0,UIntPtr.Zero); System.Threading.Thread.Sleep(120); mouse_event(4,0,0,0,UIntPtr.Zero); }
}
'@
$result=@{ Completed=$false; User=$env:USERNAME; Session=(Get-Process -Id $PID).SessionId; At=[DateTime]::UtcNow.ToString('o') }
try {
    $action=Get-Content "$root\action.json" -Raw -Encoding UTF8 | ConvertFrom-Json
    $result.RequestId=$action.RequestId
    $result.Action=$action.Type
    $desktop=[Windows.Automation.AutomationElement]::RootElement
    if ($action.Type -eq 'prepare') {
        $cert=New-Object Security.Cryptography.X509Certificates.X509Certificate2 "$root\lab-ca.pem"
        $store=New-Object Security.Cryptography.X509Certificates.X509Store 'Root','CurrentUser'
        $store.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
        try { $store.Add($cert) } finally { $store.Close() }
        $result.TrustedLabCA=$cert.Thumbprint
        $response=Invoke-WebRequest -UseBasicParsing 'https://mail.coremx.test/healthz'
        $result.HTTPSStatus=$response.StatusCode
    } elseif ($action.Type -eq 'sessionInfo') {
        $outlook=[Runtime.InteropServices.Marshal]::GetActiveObject('Outlook.Application')
        $result.ProfileName=$outlook.Session.CurrentProfileName
        $result.ExchangeConnectionMode=[int]$outlook.Session.ExchangeConnectionMode
    } elseif ($action.Type -eq 'launch') {
        $sessionId=(Get-Process -Id $PID).SessionId
        if (@(Get-Process OUTLOOK -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $sessionId }).Count) { throw 'Preserve the existing Outlook process; complete its normal shutdown before launching' }
        $exe='C:\Program Files\Microsoft Office\root\Office16\OUTLOOK.EXE'
        if (-not (Test-Path $exe)) { throw 'Classic Outlook not installed' }
        Start-Process $exe -ArgumentList '/profiles'
    } elseif ($action.Type -eq 'attachmentFixtureInfo') {
        $path="$root\Fixtures\CoreMX attachment proof "+[char]0x2014+' caf'+[char]0x00e9+'.bin'
        $result.FixtureExists=Test-Path -LiteralPath $path -PathType Leaf
        if ($result.FixtureExists) {
            $result.FixtureSha256=(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
            $result.FixtureBytes=(Get-Item -LiteralPath $path).Length
        }
    } elseif ($action.Type -eq 'outlookCapabilities') {
        $outlook=[Runtime.InteropServices.Marshal]::GetActiveObject('Outlook.Application')
        $session=$outlook.Session
        if ($session.CurrentProfileName -ne 'CoreMX-Online-20261115') { throw 'Wrong Outlook profile' }
        $stores=@($session.Stores | Where-Object { $_.DisplayName -eq 'admin@alpha.coremx.test' })
        if ($stores.Count -ne 1) { throw 'Wrong Outlook store' }
        try { $result.StoreSupportMask=$stores[0].PropertyAccessor.GetProperty('http://schemas.microsoft.com/mapi/proptag/0x340D0003') }
        catch { $result.StoreSupportMaskError=$_.Exception.InnerException.HResult }
        $item=$outlook.ActiveInspector().CurrentItem
        if ($item.Subject -ne 'CoreMX Outlook attachment acceptance 20261115') { throw 'Wrong attachment fixture' }
        $result.AttachmentCount=$item.Attachments.Count
        $path='C:\CoreMXLab\OutlookClient\Fixtures\CoreMX attachment proof '+[char]0x2014+' caf'+[char]0x00e9+'.bin'
        $result.FixtureSha256=(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
    } elseif ($action.Type -eq 'appointmentFixtureState') {
        $outlook=[Runtime.InteropServices.Marshal]::GetActiveObject('Outlook.Application')
        if ($outlook.Session.CurrentProfileName -ne 'CoreMX-Online-20261115') { throw 'Wrong Outlook profile' }
        $item=$outlook.ActiveInspector().CurrentItem
        if ($item.Subject -ne 'CoreMX Outlook appointment acceptance 20261116' -or $item.Class -ne 26) { throw 'Wrong synthetic appointment' }
        $fixture='C:\CoreMXLab\OutlookClient\Fixtures\calendar-native-proof-20261116.msg'
        if (Test-Path $fixture) { throw 'Preserve the existing appointment proof' }
        $item.SaveAs($fixture,9)
        $result.MessageClass=$item.MessageClass
        $result.StartUtc=$item.StartUTC.ToString('o');$result.EndUtc=$item.EndUTC.ToString('o')
        $result.PropertyBlobs=@{}
        foreach ($schema in @('http://schemas.microsoft.com/mapi/id/{00062002-0000-0000-C000-000000000046}/825E0102','http://schemas.microsoft.com/mapi/id/{00062002-0000-0000-C000-000000000046}/825F0102','http://schemas.microsoft.com/mapi/id/{6ED8DA90-450B-101B-98DA-00AA003F1305}/00030102')) {
            try { $result.PropertyBlobs[$schema]=[Convert]::ToBase64String([byte[]]$item.PropertyAccessor.GetProperty($schema)) } catch { $result.PropertyBlobs[$schema]=@{ Error=$_.Exception.InnerException.HResult } }
        }
        $result.FixtureSha256=(Get-FileHash -LiteralPath $fixture -Algorithm SHA256).Hash
    } elseif ($action.Type -eq 'contactInspectorState') {
        # Read only the named synthetic fixture from the existing test session.
        $outlook=[Runtime.InteropServices.Marshal]::GetActiveObject('Outlook.Application')
        $session=$outlook.Session
        if ($session.CurrentProfileName -ne 'CoreMX-Online-20261115') { throw 'Wrong Outlook profile' }
        $inspector=$outlook.ActiveInspector()
        if ($null -eq $inspector) { throw 'No active contact inspector' }
        $item=$inspector.CurrentItem
        $fixturePattern='^Zo'+[char]0x00eb+' CoreMX(?:Codepage|Contact)20261116$'
        if ($action.FullName -notmatch $fixturePattern -or $item.FullName -ne $action.FullName -or $item.MessageClass -ne 'IPM.Contact') { throw 'Wrong synthetic contact' }
        $sha=[Security.Cryptography.SHA256]::Create()
        try {
            $result.Company=$item.CompanyName
            $result.BodySha256=([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($item.Body)))).Replace('-','').ToLowerInvariant()
            $result.ChangeKeySha256=([BitConverter]::ToString($sha.ComputeHash([byte[]]$item.PropertyAccessor.GetProperty('http://schemas.microsoft.com/mapi/proptag/0x65E20102')))).Replace('-','').ToLowerInvariant()
            $result.LastModificationUtc=$item.LastModificationTime.ToUniversalTime().ToString('o')
        } finally { $sha.Dispose() }
    } elseif ($action.Type -eq 'keys') {
        if ($action.Window) {
            $windows=@($desktop.FindAll([Windows.Automation.TreeScope]::Children,[Windows.Automation.Condition]::TrueCondition) | Where-Object { $_.Current.Name -match $action.Window })
            if ($windows.Count -ne 1) { throw 'Expected one keyboard target window' }
            if ([CoreMXWindow]::GetForegroundWindow() -ne [IntPtr]$windows[0].Current.NativeWindowHandle) { [CoreMXWindow]::SetForegroundWindow([IntPtr]$windows[0].Current.NativeWindowHandle) | Out-Null }
        }
        [Windows.Forms.SendKeys]::SendWait($action.Keys)
    } elseif ($action.Type -in @('invoke','set','read','type')) {
        $windows=@($desktop.FindAll([Windows.Automation.TreeScope]::Children,[Windows.Automation.Condition]::TrueCondition))
        $window=@($windows | Where-Object { $_.Current.Name -match $action.Window })
        if ($window.Count -ne 1) { throw "Expected one target window; found $($window.Count)" }
        if ([CoreMXWindow]::GetForegroundWindow() -ne [IntPtr]$window[0].Current.NativeWindowHandle) { [CoreMXWindow]::SetForegroundWindow([IntPtr]$window[0].Current.NativeWindowHandle) | Out-Null }
        $controls=@($window[0].FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition))
        $target=@($controls | Where-Object {
            (-not $_.Current.IsOffscreen) -and
            $_.Current.IsEnabled -and
            ((-not $action.Name) -or $_.Current.Name -eq $action.Name) -and
            ((-not $action.AutomationId) -or $_.Current.AutomationId -eq $action.AutomationId) -and
            ((-not $action.ControlType) -or $_.Current.ControlType.ProgrammaticName -eq ('ControlType.'+$action.ControlType))
        })
        if ($target.Count -ne 1) { throw "Expected one target control; found $($target.Count)" }
        if ($action.Type -eq 'read') {
            if ($target[0].Current.IsPassword) { throw 'Do not read password controls' }
            try {
                $pattern=$target[0].GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
                $result.Value=$pattern.Current.Value
            } catch {
                $pattern=$target[0].GetCurrentPattern([Windows.Automation.TextPattern]::Pattern)
                $result.Value=$pattern.DocumentRange.GetText(-1)
            }
        } elseif ($action.Type -in @('set','type')) {
            $pattern=$null
            if ($action.Type -eq 'set') {
                try { $pattern=$target[0].GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern) }
                catch { $pattern=$null }
            }
            if ($pattern) { $pattern.SetValue($action.Value) }
            else {
                $bounds=$target[0].Current.BoundingRectangle
                if ($bounds.IsEmpty -or $bounds.Width -le 0 -or $bounds.Height -le 0) { throw 'No visible keyboard target bounds' }
                [CoreMXWindow]::Click([int]($bounds.X+$bounds.Width/2),[int]($bounds.Y+$bounds.Height/2))
                [Windows.Forms.SendKeys]::SendWait('^a')
                $escaped=[regex]::Replace([string]$action.Value,'[+^%~(){}\[\]]',{ param($m) '{'+$m.Value+'}' })
                [Windows.Forms.SendKeys]::SendWait($escaped)
                if ($action.Type -eq 'type') { [Windows.Forms.SendKeys]::SendWait('{TAB}') }
            }
        } else {
            try { $pattern=$target[0].GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern) }
            catch { $pattern=$null }
            if ($pattern) { $pattern.Invoke() }
            else {
                $bounds=$target[0].Current.BoundingRectangle
                [CoreMXWindow]::Click([int]($bounds.X+$bounds.Width/2),[int]($bounds.Y+$bounds.Height/2))
            }
        }
    } elseif ($action.Type -ne 'inspect') { throw 'Unsupported desktop action' }
    Start-Sleep -Milliseconds 700
    $result.Completed=$true
} catch { $result.Error=$_.Exception.Message }
try {
    $desktop=[Windows.Automation.AutomationElement]::RootElement
    $result.Windows=@($desktop.FindAll([Windows.Automation.TreeScope]::Children,[Windows.Automation.Condition]::TrueCondition) | ForEach-Object {
        $w=$_
        @{ Name=$w.Current.Name; Class=$w.Current.ClassName; ProcessId=$w.Current.ProcessId; Controls=@($w.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition) | Select-Object -First 250 | ForEach-Object { @{ Name=$_.Current.Name; AutomationId=$_.Current.AutomationId; ControlType=$_.Current.ControlType.ProgrammaticName; Enabled=$_.Current.IsEnabled; Offscreen=$_.Current.IsOffscreen; Password=$_.Current.IsPassword } }) }
    })
    $bounds=[Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bitmap=New-Object Drawing.Bitmap $bounds.Width,$bounds.Height
    $graphics=[Drawing.Graphics]::FromImage($bitmap)
    $graphics.CopyFromScreen($bounds.Location,[Drawing.Point]::Empty,$bounds.Size)
    $bitmap.Save("$root\desktop.png",[Drawing.Imaging.ImageFormat]::Png)
    $graphics.Dispose(); $bitmap.Dispose()
} catch { $result.CaptureError=$_.Exception.Message }
$result | ConvertTo-Json -Depth 8 | Set-Content "$root\result.json" -Encoding UTF8
