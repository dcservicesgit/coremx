#!/usr/bin/env bash
# Deploy only CoreMX product modules to the owned mail fixture, never shared Central.
set -Eeuo pipefail
umask 077
[[ $(id -u) == 0 && $(hostname) == coremx-lab ]]
[[ $(cat /opt/coremx-lab/.owner) == coremx-lab-20261111 ]]
checkpoint=/var/lib/coremx-lab-checkpoints/outlook-diagnostics-20261115
[[ $(cat "$checkpoint/.owner") == coremx-outlook-20261115 ]]
[[ -f /home/coremxlab/incoming/outlook-coremx/mapi.js ]]
if [[ ! -d "$checkpoint/coremx-before-outlook" ]]; then
  cp -a /opt/coremx-lab/composite_server/coremx "$checkpoint/coremx-before-outlook"
fi
python3 - <<'PY'
from pathlib import Path
import json,os,shutil,tempfile
p=Path('/etc/coremx-lab/config.json')
backup=Path('/var/lib/coremx-lab-checkpoints/outlook-diagnostics-20261115/config-before-diagnostics.json')
if not backup.exists(): shutil.copy2(p,backup)
config=json.loads(p.read_text())
assert config['coremx']['publicOrigin']=='https://mail.coremx.test'
config['coremx']['mapiDiagnostics']=True
stat=p.stat()
with tempfile.NamedTemporaryFile(mode='w',dir=p.parent,prefix='.outlook-config-',delete=False) as f:
    json.dump(config,f,indent=2);f.write('\n');f.flush();os.fsync(f.fileno());name=f.name
os.chmod(name,stat.st_mode & 0o777);os.chown(name,stat.st_uid,stat.st_gid)
os.replace(name,p)
PY
rsync -a --delete /home/coremxlab/incoming/outlook-coremx/ /opt/coremx-lab/composite_server/coremx/
sha256sum /opt/coremx-lab/composite_server/coremx/mapi*.js > "$checkpoint/latest-module-sha256"
previous_pid=$(systemctl show coremx-lab -p MainPID --value)
systemctl restart --no-block coremx-lab
for attempt in {1..150}; do
  current_pid=$(systemctl show coremx-lab -p MainPID --value)
  if [[ "$current_pid" != 0 && "$current_pid" != "$previous_pid" ]] && systemctl is-active --quiet coremx-lab; then
    if curl --silent --fail --max-time 2 --cacert /etc/coremx-lab/tls/ca.pem https://mail.coremx.test/healthz; then
      echo; echo 'Updated owned lab product modules; new application process is ready'; exit 0
    fi
  fi
  sleep 1
done
echo 'Owned application readiness timed out; preserve diagnostic evidence' >&2
exit 1
