#!/usr/bin/env python3
"""Reopen only the owned Windows lab RDP desktop, with pinned SSH/TLS identities."""
import json
import os
from pathlib import Path
import socket
import subprocess
import time

ROOT = Path(__file__).resolve().parents[2]
STATE = ROOT / '.cache/live-acceptance/windows'
BIN = STATE / 'rdp-tools/root/usr/bin'
ENV = {**os.environ, 'DISPLAY': ':91', 'XAUTHORITY': str(STATE / 'Xauthority'),
       'LD_LIBRARY_PATH': str(STATE / 'rdp-tools/root/usr/lib/aarch64-linux-gnu')}

def private_json(name, value):
    p = STATE / name
    p.write_text(json.dumps(value) + '\n')
    p.chmod(0o600)

def private_log(name):
    return os.fdopen(os.open(STATE / name, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), 'ab')

def main():
    for name in ['rdp-pid.json', 'xvfb-pid.json']:
        p = STATE / name
        if p.exists():
            pid = json.loads(p.read_text())['pid']
            assert not Path(f'/proc/{pid}').exists(), 'Preserve existing transport; inspect recorded PID first'
    credential_file = STATE / 'desktop-credential.json'
    assert credential_file.stat().st_mode & 0o077 == 0, 'Restrict desktop credentials first'
    assert (STATE / 'Xauthority').is_file(), 'Owned display authorization required'
    with socket.socket() as probe:
        assert probe.connect_ex(('127.0.0.1', 13389)) != 0, 'Preserve existing tunnel listener'
    subprocess.run(['ssh', '-fN', '-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
        '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3',
        '-L127.0.0.1:13389:192.168.11.50:3389', 'root@192.168.11.101'], check=True, timeout=20)
    with private_log('xvfb-reconnect.log') as log:
        display = subprocess.Popen([str(BIN/'Xvfb'), ':91', '-screen', '0', '1440x1000x24',
            '-nolisten', 'tcp', '-auth', str(STATE/'Xauthority'), '-noreset'], env=ENV,
            stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
    private_json('xvfb-pid.json', {'pid':display.pid, 'display':':91'})
    for _ in range(50):
        assert display.poll() is None, 'Inspect owned display log'
        if Path('/tmp/.X11-unix/X91').exists(): break
        time.sleep(0.1)
    else: raise RuntimeError('Owned display did not start')
    credential = json.loads(credential_file.read_text(encoding='utf-8-sig'))
    assert credential['User'] == 'coremx-outlook', 'Wrong desktop account'
    # Fingerprint obtained through the guest-agent-pinned Windows SSH connection.
    fingerprint = '2F2E6CA05212BFDD8A0F8DFE2EF9318D340C3525'
    with private_log('rdp-reconnect.log') as log:
        desktop = subprocess.Popen([str(BIN/'xfreerdp3'), '/v:127.0.0.1:13389', '/u:coremx-outlook',
            '/d:CENTRAL-WIN25', '/from-stdin:force', '/cert:fingerprint:sha1:'+fingerprint,
            '/size:1440x1000', '/sec:nla', '/log-level:WARN', '-clipboard', '/network:lan', '+auto-reconnect'],
            env=ENV, stdin=subprocess.PIPE, stdout=log, stderr=log, start_new_session=True)
        desktop.stdin.write((credential['Password']+'\n').encode())
        desktop.stdin.close()
    private_json('rdp-pid.json', {'pid':desktop.pid})
    time.sleep(1)
    assert desktop.poll() is None, 'Inspect owned RDP log'
    print('Owned Windows RDP desktop transport started; SSH and RDP certificate verification required')

if __name__ == '__main__':
    main()
