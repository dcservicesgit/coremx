#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
[[ $(hostname) == coremx-lab && $(id -u) == 0 ]] || exit 1
[[ $(cat /opt/coremx-lab/.owner) == coremx-lab-20261111 ]] || exit 1
python3 - <<'PY'
import json
from pathlib import Path
c=json.loads(Path('/etc/coremx-lab/config.json').read_text())
assert c['applicationProfile']=='coremx-lab' and c['coremx']['publicOrigin']=='https://mail.coremx.test'
PY
stamp=$(date -u +%Y%m%dT%H%M%S)
checkpoint_root="/var/lib/coremx-lab-checkpoints/$stamp"
[[ ! -e "$checkpoint_root" ]] || exit 1
install -d -m 700 "$checkpoint_root"
systemctl stop coremx-lab-mx.service coremx-lab.service coremx-lab-kv.service
cp -a /etc/coremx-lab "$checkpoint_root/configuration"
mv /var/lib/coremxkv "$checkpoint_root/datastore"
mv /var/lib/coremx "$checkpoint_root/application-state"
install -d -o coremxkv -g coremxkv -m 700 /var/lib/coremxkv
install -d -o coremx -g coremx -m 700 /var/lib/coremx
printf '%s\n' "Preserved synthetic service checkpoint: $checkpoint_root"
printf '%s\n' 'Owned fixture is ready for fresh bootstrap; keys/configuration were preserved'
