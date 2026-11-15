#!/usr/bin/env bash
# Replace only the owned lab SMTP executable; preserve the previous artifact.
set -Eeuo pipefail
umask 077
[[ $(id -u) == 0 && $(hostname) == coremx-lab ]]
[[ $(cat /opt/coremx-lab/.owner) == coremx-lab-20261111 ]]
checkpoint=/var/lib/coremx-lab-checkpoints/outlook-diagnostics-20261115
[[ $(cat "$checkpoint/.owner") == coremx-outlook-20261115 ]]
source=/home/coremxlab/incoming/outlook-mx/coremx-mx-x86_64-unknown-linux-musl
target=/opt/coremx-lab/composite_server/coremx-mx
/opt/coremx-lab/node/bin/node /home/coremxlab/incoming/outlook-mx/check-coremx-mx.js "$source"
python3 - "$source" <<'PY'
import json, pathlib, struct, sys
p=pathlib.Path(sys.argv[1]); manifest=json.loads(pathlib.Path(str(p)+'.capabilities.json').read_text())
assert manifest['target']=='x86_64-unknown-linux-musl'
header=p.read_bytes()[:20]
assert header[:6]==b'\x7fELF\x02\x01' and struct.unpack_from('<H',header,18)[0]==62
PY
"$source" --capabilities
if [[ ! -d "$checkpoint/mx-before-tls-flush" ]]; then
    install -d -m 700 "$checkpoint/mx-before-tls-flush"
    cp -a "$target" "$target.capabilities.json" "$checkpoint/mx-before-tls-flush/"
    sha256sum "$checkpoint/mx-before-tls-flush/"* > "$checkpoint/mx-before-tls-flush.sha256"
fi
install -o root -g root -m 755 "$source" "$target.outlook-next"
install -o root -g root -m 644 "$source.capabilities.json" "$target.capabilities.json.outlook-next"
systemctl stop coremx-lab-mx
trap 'systemctl start coremx-lab-mx' EXIT
mv "$target.outlook-next" "$target"
mv "$target.capabilities.json.outlook-next" "$target.capabilities.json"
systemctl start coremx-lab-mx
for attempt in {1..40}; do
    if systemctl is-active --quiet coremx-lab-mx && curl --silent --fail --max-time 2 --cacert /etc/coremx-lab/tls/ca.pem https://mail.coremx.test/healthz; then
        echo
        sha256sum "$target" "$target.capabilities.json"
        echo 'Owned SMTP executable updated; strict readiness passed'
        exit 0
    fi
    sleep 1
done
echo 'SMTP readiness timed out; previous artifact retained for diagnosis' >&2
exit 1
