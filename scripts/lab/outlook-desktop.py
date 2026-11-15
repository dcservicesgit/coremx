#!/usr/bin/env python3
"""Drive only the owned Outlook test desktop; keep action files/credentials ignored."""
import argparse
import base64
import json
import os
from pathlib import Path
import shlex
import subprocess
import struct
import uuid
import zlib

ROOT = Path(__file__).resolve().parents[2]
EVIDENCE = ROOT / '.cache/live-acceptance/windows'
SSH = ['ssh', '-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
       '-o', f'UserKnownHostsFile={EVIDENCE / "known_hosts"}', 'Administrator@192.168.11.50']

def capture_rdp(target):
    # Credential UI can switch Windows desktops; capture the actual RDP display then.
    env = {**os.environ, 'DISPLAY': ':91', 'XAUTHORITY': str(EVIDENCE / 'Xauthority')}
    data = subprocess.check_output(['xwd', '-root', '-silent'], env=env, timeout=10)
    h = struct.unpack('>25I', data[:100])
    size, _, _, _, width, height, _, order, _, _, _, bpp, stride, _, red, green, blue, _, _, colors, *_ = h
    assert bpp == 32 and order == 0 and (red, green, blue) == (0xff0000, 0xff00, 0xff)
    pixels = data[size + colors * 12:]
    raw = bytearray()
    for y in range(height):
        row = pixels[y * stride:y * stride + width * 4]
        raw.append(0)
        for x in range(width):
            raw.extend((row[x * 4 + 2], row[x * 4 + 1], row[x * 4]))
    def chunk(kind, body):
        return struct.pack('>I', len(body)) + kind + body + struct.pack('>I', zlib.crc32(kind + body) & 0xffffffff)
    target.write_bytes(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0)) +
        chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b''))
    target.chmod(0o600)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', type=Path, help='Private JSON action; values are never logged')
    parser.add_argument('--label', default='desktop-current')
    args = parser.parse_args()
    assert args.label.replace('-', '').replace('_', '').isalnum(), 'Use a simple evidence label'
    action = json.loads(args.action.read_text())
    action['RequestId'] = str(uuid.uuid4())
    script = r'''
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false)
if ($env:COMPUTERNAME -ne 'CENTRAL-WIN25') { throw 'Wrong Windows guest' }
if ((Get-Content 'C:\CoreMXLab\Outlook\.owner') -ne 'coremx-outlook-20261115') { throw 'Wrong owner' }
$root='C:\CoreMXLab\OutlookClient'
$raw=[Console]::In.ReadToEnd()
$action=$raw | ConvertFrom-Json
$task=Get-ScheduledTask -TaskName 'CoreMX-Outlook-Desktop-20261115'
if ($task.State -eq 'Running') { throw 'Preserve the running desktop action' }
Set-Content "$root\action.json" $raw -Encoding UTF8
Start-ScheduledTask -TaskName $task.TaskName
for ($i=0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 500
    if (Test-Path "$root\result.json") {
        try {
            $result=Get-Content "$root\result.json" -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($result.RequestId -eq $action.RequestId -and (Get-ScheduledTask -TaskName $task.TaskName).State -ne 'Running') { $result | ConvertTo-Json -Depth 8; exit 0 }
        } catch {}
    }
}
throw 'Desktop action timed out; inspect the existing task before retrying'
'''
    encoded = base64.b64encode(script.encode('utf-16le')).decode('ascii')
    response = subprocess.run(SSH + [shlex.join(['powershell.exe', '-NoLogo', '-NoProfile',
        '-NonInteractive', '-EncodedCommand', encoded])], input=json.dumps(action),
        text=True, capture_output=True, timeout=45)
    if response.returncode:
        raise RuntimeError(response.stderr[:2000])
    result = json.loads(response.stdout.lstrip('\ufeff'))
    report = EVIDENCE / (args.label + '.json')
    report.write_text(json.dumps(result, indent=2) + '\n')
    report.chmod(0o600)
    if result.get('CaptureError'):
        capture_rdp(EVIDENCE / (args.label + '.png'))
    else:
        subprocess.run(['scp', *SSH[1:-1], 'Administrator@192.168.11.50:C:/CoreMXLab/OutlookClient/desktop.png',
            str(EVIDENCE / (args.label + '.png'))], check=True, timeout=15)
    print(json.dumps({k:v for k,v in result.items() if k != 'Windows'}))
    for window in result.get('Windows', []):
        if window['Class'] in ['Shell_TrayWnd', 'Progman', 'CASCADIA_HOSTING_WINDOW_CLASS']:
            continue
        controls = [{k:c[k] for k in ['Name','AutomationId','ControlType','Enabled']}
                    for c in window['Controls'] if not c['Offscreen']]
        print(json.dumps({'window': window['Name'], 'controls': controls[:65]}))
    if not result.get('Completed'):
        raise SystemExit(1)

if __name__ == '__main__':
    main()
