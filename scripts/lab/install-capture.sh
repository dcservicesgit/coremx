#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
[[ $(hostname) == coremx-lab && $(id -u) == 0 ]] || exit 1
[[ $(cat /opt/coremx-lab/.owner) == coremx-lab-20261111 ]] || exit 1
install -d -m 755 /opt/coremx-lab/fixture
install -d -o coremxlab -g coremxlab -m 700 /var/lib/coremx-lab-capture
install -m 644 /home/coremxlab/incoming/smtp-capture.py /opt/coremx-lab/fixture/smtp-capture.py
cat > /etc/systemd/system/coremx-lab-capture.service <<'UNIT'
[Unit]
Description=CoreMX owned lab SMTP capture
[Service]
User=coremxlab
Group=coremxlab
ExecStart=/usr/bin/python3 /opt/coremx-lab/fixture/smtp-capture.py
Restart=on-failure
UMask=0077
NoNewPrivileges=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths=/var/lib/coremx-lab-capture
MemoryMax=128M
[Install]
WantedBy=multi-user.target
UNIT
python3 - <<'PY'
from pathlib import Path
import json,shutil
p=Path('/etc/coremx-lab/mx.json');c=json.loads(p.read_text())
assert c['bind']=='127.0.0.1:2525' and c['workerSocket']=='/run/coremx-lab/mx.sock'
if c['delivery']['mode']=='relay':assert c['delivery']['relay']['host']=='127.0.0.1' and c['delivery']['relay']['port']==2526
backup=p.with_name('mx.json.before-capture')
if not backup.exists():shutil.copy2(p,backup)
c['delivery']={'mode':'relay','allowPrivateNetworks':True,'relay':{'host':'127.0.0.1','port':2526,'tls':'none'}}
p.write_text(json.dumps(c,indent=2)+'\n')
PY
systemctl daemon-reload
systemctl enable coremx-lab-capture.service
systemctl start coremx-lab-capture.service
systemctl restart coremx-lab-mx.service
printf '%s\n' 'Owned SMTP capture peer active on loopback 2526; native relay targets only that peer'
