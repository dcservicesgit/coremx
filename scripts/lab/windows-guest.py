#!/usr/bin/env python3
"""Run lab PowerShell via the pinned testserver's QEMU agent; no Windows password needed.

VM 100 is explicitly authorized for Outlook testing. Never target another guest.
Results may contain private fixture state: redirect into restricted ignored evidence.
"""
import argparse
import base64
import json
from pathlib import Path
import re
import shlex
import subprocess
import sys

SSH = ['ssh', '-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
       '-o', 'ConnectTimeout=8', 'root@192.168.11.101']

def remote(argv):
    return subprocess.check_output(SSH + [shlex.join(argv)], text=True, timeout=55)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('script', nargs='?', type=Path)
    parser.add_argument('--status', type=int, help='Read an existing guest process result')
    parser.add_argument('--ssh', action='store_true', help='Run synchronously over the guest-agent-pinned Windows SSH key')
    args = parser.parse_args()
    if args.ssh:
        if args.script is None or args.status is not None:
            parser.error('--ssh requires a script and cannot read a QEMU process status')
        known = Path(__file__).resolve().parents[2] / '.cache/live-acceptance/windows/known_hosts'
        assert known.is_file(), 'Obtain the Windows host public key through the trusted guest agent first'
        # Windows' outer SSH shell can swallow powershell.exe's failure status.
        # Require an explicit completion frame; a missing frame fails closed.
        script = r'''
$coremxLabStatus=0
try {
    & {
        $ErrorActionPreference='Stop'
        if ($env:COMPUTERNAME -ne 'CENTRAL-WIN25') { throw 'Wrong Windows guest' }
''' + args.script.read_text() + r'''
    }
    if (-not $?) { $coremxLabStatus=1 }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    $coremxLabStatus=1
}
[Console]::Out.WriteLine('__COREMX_LAB_EXIT_20261116__:'+$coremxLabStatus)
exit $coremxLabStatus
'''
        encoded = base64.b64encode(script.encode('utf-16le')).decode('ascii')
        result = subprocess.run(SSH[:-1] + ['-o', f'UserKnownHostsFile={known}', 'Administrator@192.168.11.50',
            shlex.join(['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded])],
            check=False, capture_output=True, text=True)
        frames=re.findall(r'(?m)^__COREMX_LAB_EXIT_20261116__:(\d+)\r?$',result.stdout)
        output=re.sub(r'(?m)^__COREMX_LAB_EXIT_20261116__:\d+\r?\n?', '',result.stdout)
        sys.stdout.write(output)
        sys.stderr.write(result.stderr)
        if result.returncode or len(frames)!=1 or frames[0]!='0':
            raise SystemExit(result.returncode or 1)
        return
    assert remote(['hostname']).strip() == 'testserver', 'Wrong Proxmox node'
    config = remote(['qm', 'config', '100'])
    assert '\nname: central-lab-win25\n' in '\n' + config, 'Unexpected Windows VM'
    if args.status is not None:
        result = remote(['qm', 'guest', 'exec-status', '100', str(args.status)])
    else:
        if args.script is None:
            parser.error('A PowerShell script or --status PID is required')
        encoded = base64.b64encode(args.script.read_text().encode('utf-16le')).decode('ascii')
        result = remote(['qm', 'guest', 'exec', '100', '--synchronous', '0', '--',
                         'powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive',
                         '-EncodedCommand', encoded])
    print(json.dumps(json.loads(result), indent=2))

if __name__ == '__main__':
    main()
