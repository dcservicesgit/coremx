#!/usr/bin/env python3
"""Measure one guarded restart of the owned lab, retaining strict readiness proof."""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import time


def main():
    os.umask(0o077)
    assert os.geteuid() == 0
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--label', required=True)
    parser.add_argument('--source-commit', required=True)
    parser.add_argument('--health-sha256', required=True)
    args = parser.parse_args()
    assert re.fullmatch(r'[a-zA-Z0-9-]+', args.label)
    assert re.fullmatch(r'[0-9a-f]{40}', args.source_commit)
    assert re.fullmatch(r'[0-9a-f]{64}', args.health_sha256)
    assert socket.gethostname() == 'coremx-lab'
    assert Path('/opt/coremx-lab/.owner').read_text().strip() == 'coremx-lab-20261111'
    checkpoint = Path('/var/lib/coremx-lab-checkpoints/outlook-diagnostics-20261115')
    assert (checkpoint / '.owner').read_text().strip() == 'coremx-outlook-20261115'
    source = Path('/opt/coremx-lab/composite_server/coremx/health.js')
    assert hashlib.sha256(source.read_bytes()).hexdigest() == args.health_sha256
    proof = checkpoint / ('readiness-proof-' + args.label + '.json')
    assert not proof.exists(), 'Preserve the previous restart proof'
    def systemctl(*arguments):
        return subprocess.check_output(['systemctl', *arguments, 'coremx-lab'], text=True).strip()
    previous = systemctl('show', '-p', 'MainPID', '--value')
    since = datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%d %H:%M:%S.%f UTC')
    started = time.monotonic()
    systemctl('restart', '--no-block')
    ready = None
    while time.monotonic() - started < 60:
        current = systemctl('show', '-p', 'MainPID', '--value')
        if current not in ('0', previous) and subprocess.run(['systemctl', 'is-active', '--quiet', 'coremx-lab']).returncode == 0:
            result = subprocess.run(['curl', '--silent', '--fail', '--max-time', '2', '--cacert',
                '/etc/coremx-lab/tls/ca.pem', 'https://mail.coremx.test/healthz'], capture_output=True, text=True)
            if result.returncode == 0:
                try:
                    health = json.loads(result.stdout)
                    if all(health.get(key) is True for key in ('ready', 'storage', 'submission')):
                        ready = health
                        break
                except ValueError:
                    pass
        time.sleep(0.25)
    elapsed = round(time.monotonic() - started, 3)
    journal = subprocess.check_output(['journalctl', '-u', 'coremx-lab', '--since', since, '--no-pager', '-o', 'cat'], text=True)
    (checkpoint / ('readiness-journal-' + args.label + '.log')).write_text(journal)
    assert ready is not None and elapsed < 60, 'Strict readiness deadline exceeded; journal retained'
    assert "State 'stop-sigterm' timed out" not in journal and 'with signal SIGKILL' not in journal
    result = {'owner': 'coremx-outlook-20261115', 'sourceCommit': args.source_commit,
        'healthSha256': args.health_sha256, 'restartSeconds': elapsed,
        'strictReadiness': True, 'storage': True, 'submission': True,
        'systemdStopTimeout': False, 'systemdForcedKill': False}
    with proof.open('x') as output:
        json.dump(result, output, indent=2)
        output.write('\n')
    print(json.dumps(result))


if __name__ == '__main__':
    main()
