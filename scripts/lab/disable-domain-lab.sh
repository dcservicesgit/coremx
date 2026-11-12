#!/usr/bin/env bash
# Restore the earlier loopback relay fixture; retain DNS keys, records and evidence.
set -Eeuo pipefail
[[ $(hostname) == coremx-lab && $(id -u) == 0 ]] || exit 1
[[ $(cat /opt/coremx-lab/.owner) == coremx-lab-20261111 ]] || exit 1
[[ $(cat /etc/coremx-lab/domain-lab/.owner) == coremx-lab-20261111 ]] || exit 1
[[ -f /etc/coremx-lab/mx.json.before-domain-lab ]]
[[ -f /etc/coremx-lab/tls/mail.pem.before-domain-lab ]]
systemctl stop coremx-lab-smtp-forward.socket coremx-lab-smtp-forward.service
systemctl disable coremx-lab-smtp-forward.socket
systemctl disable --now coremx-lab-domain-peer coremx-lab-domain-unavailable coremx-lab-dns
if [[ -f /etc/systemd/resolved.conf.d/70-coremx-lab.conf ]]; then
    mv /etc/systemd/resolved.conf.d/70-coremx-lab.conf /etc/coremx-lab/domain-lab/resolved.disabled
fi
install -o root -g coremx -m 640 /etc/coremx-lab/mx.json.before-domain-lab /etc/coremx-lab/mx.json
cp -p /etc/coremx-lab/tls/mail.pem.before-domain-lab /etc/coremx-lab/tls/mail.pem
sed -i 's/server_name mail.coremx.test autodiscover.alpha.coremx.test;/server_name mail.coremx.test;/' /etc/nginx/sites-available/coremx-lab
nginx -t
systemctl reset-failed coremx-lab-mx
systemctl restart systemd-resolved coremx-lab-mx
systemctl start coremx-lab-capture
systemctl reload nginx
for attempt in {1..60}; do
    sleep 1
    if systemctl is-active --quiet coremx-lab-mx && curl --silent --fail --max-time 3 \
        --cacert /etc/coremx-lab/tls/ca.pem https://mail.coremx.test/healthz; then break; fi
    [[ $attempt -lt 60 ]] || exit 1
done
echo 'Earlier private relay fixture restored; domain records/keys and all mail/evidence retained'
