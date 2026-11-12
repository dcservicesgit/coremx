#!/usr/bin/env bash
# Private DNS and independently served SMTP peers, confined to the owned lab guest.
set -Eeuo pipefail
umask 077
[[ $(hostname) == coremx-lab && $(id -u) == 0 ]] || exit 1
[[ $(cat /opt/coremx-lab/.owner) == coremx-lab-20261111 ]] || exit 1
domain_root=/etc/coremx-lab/domain-lab
if [[ -e "$domain_root" ]]; then
    [[ $(cat "$domain_root/.owner") == coremx-lab-20261111 ]] || exit 1
else
    install -d -m 755 "$domain_root"
    printf '%s\n' coremx-lab-20261111 > "$domain_root/.owner"
fi
command -v dnsmasq >/dev/null
[[ -f /home/coremxlab/incoming/domain-lab/dkim-public.txt ]]
install -m 644 /home/coremxlab/incoming/smtp-capture.py /opt/coremx-lab/fixture/smtp-capture.py
install -m 644 /etc/coremx-lab/tls/ca.pem "$domain_root/ca.pem"
# Keep the existing web key/SPKI and add the private discovery hostname.
if [[ ! -f /etc/coremx-lab/tls/mail.pem.before-domain-lab ]]; then
    cp -p /etc/coremx-lab/tls/mail.pem /etc/coremx-lab/tls/mail.pem.before-domain-lab
fi
printf 'subjectAltName=DNS:mail.coremx.test,DNS:autodiscover.alpha.coremx.test\nextendedKeyUsage=serverAuth\n' > "$domain_root/web.ext"
openssl x509 -req -days 30 -in /etc/coremx-lab/tls/mail.csr -CA /etc/coremx-lab/tls/ca.pem \
    -CAkey /etc/coremx-lab/tls/ca.key -CAcreateserial -extfile "$domain_root/web.ext" -out /etc/coremx-lab/tls/mail.pem
sed -i 's/server_name mail.coremx.test;/server_name mail.coremx.test autodiscover.alpha.coremx.test;/' /etc/nginx/sites-available/coremx-lab
nginx -t
for side in alpha beta; do
    if [[ ! -e "$domain_root/$side.key" ]]; then
        openssl req -newkey rsa:2048 -nodes -subj "/CN=mx.$side.coremx.test" \
            -keyout "$domain_root/$side.key" -out "$domain_root/$side.csr"
        printf 'subjectAltName=DNS:mx.%s.coremx.test,DNS:implicit.coremx.test\nextendedKeyUsage=serverAuth\n' "$side" > "$domain_root/$side.ext"
        openssl x509 -req -days 30 -in "$domain_root/$side.csr" -CA /etc/coremx-lab/tls/ca.pem \
            -CAkey /etc/coremx-lab/tls/ca.key -CAcreateserial -extfile "$domain_root/$side.ext" -out "$domain_root/$side.pem"
    fi
    openssl verify -x509_strict -CAfile "$domain_root/ca.pem" "$domain_root/$side.pem"
    chmod 644 "$domain_root/$side.pem"
done
chown root:coremx "$domain_root/alpha.key";chmod 640 "$domain_root/alpha.key"
chown root:coremxlab "$domain_root/beta.key";chmod 640 "$domain_root/beta.key"
python3 - <<'PY'
import json
from pathlib import Path
root=Path('/etc/coremx-lab/domain-lab')
records='''port=53
listen-address=127.0.0.2
bind-interfaces
no-resolv
no-hosts
user=coremxlab
group=coremxlab
local=/coremx.test/
local=/127.in-addr.arpa/
local-ttl=30
log-queries=extra
log-facility=-
host-record=mail.coremx.test,127.0.0.1
host-record=mx.alpha.coremx.test,127.0.0.1
host-record=autodiscover.alpha.coremx.test,127.0.0.1
host-record=mx.beta.coremx.test,127.0.0.3
host-record=offline.beta.coremx.test,127.0.0.4
host-record=mx.wrongcert.coremx.test,127.0.0.3
host-record=implicit.coremx.test,127.0.0.3
mx-host=alpha.coremx.test,mx.alpha.coremx.test,10
mx-host=beta.coremx.test,offline.beta.coremx.test,10
mx-host=beta.coremx.test,mx.beta.coremx.test,20
mx-host=null.coremx.test,.,0
mx-host=wrongcert.coremx.test,mx.wrongcert.coremx.test,10
mx-host=capture.coremx.test,mx.beta.coremx.test,10
srv-host=_autodiscover._tcp.alpha.coremx.test,mail.coremx.test,443,0,100
txt-record=alpha.coremx.test,"v=spf1 ip4:127.0.0.1 -all"
txt-record=beta.coremx.test,"v=spf1 ip4:127.0.0.1 -all"
txt-record=mx.beta.coremx.test,"v=spf1 ip4:127.0.0.1 -all"
txt-record=spoof.coremx.test,"v=spf1 -all"
txt-record=_dmarc.alpha.coremx.test,"v=DMARC1; p=reject"
txt-record=_dmarc.beta.coremx.test,"v=DMARC1; p=reject"
'''
key=Path('/home/coremxlab/incoming/domain-lab/dkim-public.txt').read_text().strip()
assert key and all(c.isalnum() or c in '+/=' for c in key)
txt='v=DKIM1; k=rsa; p='+key
records+='txt-record=lab._domainkey.beta.coremx.test,'+','.join(json.dumps(txt[i:i+200]) for i in range(0,len(txt),200))+'\n'
(root/'dnsmasq.conf').write_text(records);(root/'dnsmasq.conf').chmod(0o644)
PY
dnsmasq --test --conf-file="$domain_root/dnsmasq.conf"
cat > /etc/systemd/system/coremx-lab-dns.service <<'UNIT'
[Unit]
Description=CoreMX private test-domain DNS (loopback only)
After=network.target
[Service]
User=coremxlab
Group=coremxlab
ExecStart=/usr/sbin/dnsmasq --keep-in-foreground --conf-file=/etc/coremx-lab/domain-lab/dnsmasq.conf --pid-file=
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=true
ProtectHome=true
ProtectSystem=strict
Restart=on-failure
[Install]
WantedBy=multi-user.target
UNIT
install -d -o coremxlab -g coremxlab -m 700 /var/lib/coremx-lab-domain-peer
cat > /etc/systemd/system/coremx-lab-domain-peer.service <<'UNIT'
[Unit]
Description=CoreMX private beta-domain SMTP peer
After=coremx-lab-dns.service
[Service]
User=coremxlab
Group=coremxlab
Environment=COREMX_CAPTURE_DIRECTORY=/var/lib/coremx-lab-domain-peer
Environment=COREMX_CAPTURE_BIND=127.0.0.3
Environment=COREMX_CAPTURE_PORT=25
Environment=COREMX_CAPTURE_HOSTNAME=mx.beta.coremx.test
Environment=COREMX_CAPTURE_CERTIFICATE=/etc/coremx-lab/domain-lab/beta.pem
Environment=COREMX_CAPTURE_KEY=/etc/coremx-lab/domain-lab/beta.key
ExecStart=/usr/bin/python3 /opt/coremx-lab/fixture/smtp-capture.py
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
Restart=on-failure
UMask=0077
NoNewPrivileges=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths=/var/lib/coremx-lab-domain-peer
MemoryMax=128M
[Install]
WantedBy=multi-user.target
UNIT
# A real 421 endpoint records first-priority MX attempts before fallback.
sed -e 's/127.0.0.3/127.0.0.4/' -e 's/Environment=COREMX_CAPTURE_CERTIFICATE=.*/Environment=COREMX_CAPTURE_UNAVAILABLE=1/' \
    -e '/Environment=COREMX_CAPTURE_KEY=/d' /etc/systemd/system/coremx-lab-domain-peer.service \
    > /etc/systemd/system/coremx-lab-domain-unavailable.service
cat > /etc/systemd/system/coremx-lab-smtp-forward.socket <<'UNIT'
[Unit]
Description=CoreMX private alpha-domain port 25
[Socket]
ListenStream=127.0.0.1:25
NoDelay=true
[Install]
WantedBy=sockets.target
UNIT
cat > /etc/systemd/system/coremx-lab-smtp-forward.service <<'UNIT'
[Unit]
Description=CoreMX private port 25 forwarding to native SMTP
After=coremx-lab-mx.service
[Service]
User=coremxlab
Group=coremxlab
ExecStart=/usr/lib/systemd/systemd-socket-proxyd 127.0.0.1:2525
NoNewPrivileges=true
ProtectSystem=strict
UNIT
install -d -m 755 /etc/systemd/resolved.conf.d
printf '[Resolve]\nDNS=127.0.0.2\nDomains=~coremx.test ~127.in-addr.arpa\n' > /etc/systemd/resolved.conf.d/70-coremx-lab.conf
chmod 644 /etc/systemd/resolved.conf.d/70-coremx-lab.conf
python3 - <<'PY'
from pathlib import Path
import json,shutil
p=Path('/etc/coremx-lab/mx.json');c=json.loads(p.read_text())
assert c['bind']=='127.0.0.1:2525' and c['workerSocket']=='/run/coremx-lab/mx.sock'
backup=p.with_name('mx.json.before-domain-lab')
if not backup.exists():shutil.copy2(p,backup)
c['hostname']='mx.alpha.coremx.test'
c['dnsServer']='127.0.0.2:53'
c['caFile']='/etc/coremx-lab/domain-lab/ca.pem'
c['tls']={'certificate':'/etc/coremx-lab/domain-lab/alpha.pem','privateKey':'/etc/coremx-lab/domain-lab/alpha.key','requireTls':True}
c['delivery']={'mode':'direct','allowPrivateNetworks':True,'port':25,'requireTls':True}
p.write_text(json.dumps(c,indent=2)+'\n')
PY
chown root:coremx /etc/coremx-lab/mx.json
chmod 640 /etc/coremx-lab/mx.json
runuser -u coremx -- test -r /etc/coremx-lab/mx.json
systemctl daemon-reload
systemctl enable --now coremx-lab-dns coremx-lab-domain-peer coremx-lab-domain-unavailable coremx-lab-smtp-forward.socket
systemctl restart coremx-lab-dns coremx-lab-domain-peer coremx-lab-domain-unavailable
systemctl reset-failed coremx-lab-mx
systemctl restart systemd-resolved coremx-lab-mx
systemctl reload nginx
resolvectl flush-caches
for attempt in {1..10}; do
    if getent hosts mx.beta.coremx.test; then break; fi
    [[ $attempt -lt 10 ]] || exit 1
    sleep 0.5
done
for attempt in {1..60}; do
    sleep 1
    if systemctl is-active --quiet coremx-lab-mx && curl --silent --fail --max-time 3 \
        --cacert /etc/coremx-lab/tls/ca.pem https://mail.coremx.test/healthz; then break; fi
    [[ $attempt -lt 60 ]] || exit 1
done
printf '%s\n' 'Private domains installed; direct DNS/MX routing and strict SMTP TLS enabled only in owned lab'
