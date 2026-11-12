#!/usr/bin/env python3
"""Observe only the pinned owned guest, without repairing a failed boot."""
import argparse,json,re,subprocess,time
from pathlib import Path

parser=argparse.ArgumentParser()
parser.add_argument('--before-boot-id',required=True)
args=parser.parse_args()
assert re.fullmatch(r'[0-9a-f-]{36}',args.before_boot_id)
root=Path(__file__).resolve().parents[2]
command=['ssh','-F',str(root/'.cache/live-acceptance/ssh_config'),'-o','ConnectTimeout=3','coremx-lab',
    'set -e; cat /proc/sys/kernel/random/boot_id; getent hosts mx.beta.coremx.test; '
    'systemctl is-active coremx-lab-dns coremx-lab-domain-peer coremx-lab-domain-unavailable coremx-lab-mx; '
    'sudo -n curl --silent --fail --max-time 5 --cacert /etc/coremx-lab/tls/ca.pem https://mail.coremx.test/healthz']
start=time.monotonic()
last='No response'
while time.monotonic()-start<240:
    try:
        result=subprocess.run(command,capture_output=True,text=True,timeout=14)
        lines=result.stdout.splitlines()
        if result.returncode==0 and lines and lines[0]!=args.before_boot_id and '127.0.0.3' in result.stdout:
            print(json.dumps({'status':'passed','elapsedObservationSeconds':round(time.monotonic()-start,2),
                'beforeBootId':args.before_boot_id,'afterBootId':lines[0],'output':result.stdout}))
            raise SystemExit(0)
        last=result.stderr.strip() or ('Guest services not ready: '+str(result.returncode))
    except subprocess.TimeoutExpired:
        last='SSH probe timeout'
    time.sleep(2)
print(json.dumps({'status':'failed','elapsedObservationSeconds':round(time.monotonic()-start,2),'lastError':last}))
raise SystemExit(1)
