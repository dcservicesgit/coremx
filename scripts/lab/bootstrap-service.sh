#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
[[ $(hostname) == coremx-lab && $(id -u) == 0 ]] || exit 1
[[ $(cat /opt/coremx-lab/.owner) == coremx-lab-20261111 ]] || exit 1
export PATH=/opt/coremx-lab/node/bin:$PATH
lab_root=/opt/coremx-lab
[[ ! -e /var/lib/coremx/bootstrap-complete ]] || { echo 'Already bootstrapped; inspect service state'; exit 1; }
trap 'systemctl stop coremx-lab-bootstrap-validator.service >/dev/null 2>&1 || true' EXIT
systemctl start coremx-lab-kv.service
for ((attempt=0; attempt<60; attempt++)); do
    if (exec 3<>/dev/tcp/127.0.0.1/9000) 2>/dev/null; then break; fi
    sleep 1
done
systemd-run --unit coremx-lab-bootstrap-validator --property User=coremx --property Group=coremx \
    --property WorkingDirectory="$lab_root/composite_server" --property RuntimeMaxSec=300 \
    --property KillMode=control-group \
    /bin/sh -c 'exec /opt/coremx-lab/node/bin/node main.js cluster_validator < /etc/coremx-lab/config.json'
if [[ -f "$lab_root/evidence/bootstrap.log" ]]; then
    cp -p "$lab_root/evidence/bootstrap.log" "$lab_root/evidence/bootstrap-before-$(date -u +%Y%m%dT%H%M%S).log"
fi
systemd-run --unit coremx-lab-bootstrap --wait --pipe --collect \
    --property User=coremx --property Group=coremx \
    --property WorkingDirectory="$lab_root/composite_server" --property RuntimeMaxSec=180 \
    --property Environment=COREMX_LAB_BOOTSTRAP=1 --property Environment=PATH=/opt/coremx-lab/node/bin:/usr/bin:/bin \
    --property KillMode=control-group \
    /bin/sh -c 'exec /opt/coremx-lab/node/bin/node main.js dbinit < /etc/coremx-lab/config.json' \
    > "$lab_root/evidence/bootstrap.log" 2>&1
[[ -e /var/lib/coremx/bootstrap-complete ]] || exit 1
systemctl stop coremx-lab-bootstrap-validator.service
systemctl start coremx-lab.service coremx-lab-mx.service nginx.service
for ((attempt=0; attempt<90; attempt++)); do
    if curl --silent --show-error --fail --cacert /etc/coremx-lab/tls/ca.pem \
        --resolve mail.coremx.test:443:127.0.0.1 https://mail.coremx.test/healthz \
        > "$lab_root/evidence/health.json" 2>/dev/null; then
        cat "$lab_root/evidence/health.json"
        exit 0
    fi
    sleep 2
done
echo 'CoreMX HTTPS health readiness deadline failed; retain logs for diagnosis'
exit 1
