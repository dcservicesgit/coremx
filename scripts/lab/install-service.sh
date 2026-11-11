#!/usr/bin/env bash
set -Eeuo pipefail
[[ $(hostname) == coremx-lab && $(id -u) == 0 ]] || exit 1
[[ $(cat /opt/coremx-lab/.owner) == coremx-lab-20261111 ]] || exit 1
for config_file in config.json kv.json mx.json admin.json; do
    [[ ! -e "/etc/coremx-lab/$config_file" ]] || { echo 'Existing lab configuration requires an explicit update path'; exit 1; }
done
export PATH=/opt/coremx-lab/node/bin:$PATH
lab_root=/opt/coremx-lab
# Keep the private TLS/RP hostname resolvable across cloud-init guest reboots.
# The original seed explicitly enables hosts management, overriding cloud.cfg.d.
# Update its Debian source template as well as the current generated hosts file.
if ! grep -Fq '127.0.0.1 mail.coremx.test' /etc/cloud/templates/hosts.debian.tmpl; then
    printf '127.0.0.1 mail.coremx.test\n' >> /etc/cloud/templates/hosts.debian.tmpl
fi
if ! getent hosts mail.coremx.test >/dev/null; then
    printf '127.0.0.1 mail.coremx.test\n' >> /etc/hosts
fi
# Config files enforce their separate service groups; permit path traversal only.
chmod 0711 /etc/coremx-lab
[[ -f /home/coremxlab/incoming/application/composite_server/composition.json ]] || exit 1
for unit in coremx-lab coremx-lab-kv coremx-lab-mx; do
    if systemctl is-active --quiet "$unit"; then echo "Refusing to replace active $unit"; exit 1; fi
done
rsync -a --delete /home/coremxlab/incoming/application/composite_server/ "$lab_root/composite_server/"
rsync -a --delete /home/coremxlab/incoming/application/public/ "$lab_root/public/"
install -m 755 /home/coremxlab/incoming/bin/dccengine "$lab_root/bin/dccengine"
install -m 644 /home/coremxlab/incoming/seed-profile.cjs "$lab_root/composite_server/applications/coremx-lab.js"
npm ci --prefix "$lab_root/composite_server" --no-audit --no-fund
python3 - <<'PY'
import base64,grp,json,os,secrets
from pathlib import Path
root=Path('/etc/coremx-lab')
def key():return {'key':base64.b64encode(secrets.token_bytes(32)).decode(),'method':'aes-256-gcm'}
def write(name,value,group='coremx'):
 p=root/name
 assert not p.exists(), 'Preserve existing lab configuration: '+name
 p.write_text(json.dumps(value,indent=2)+'\n');p.chmod(0o640);os.chown(p,0,grp.getgrnam(group).gr_gid)
ekv=key()
write('kv.json',{'kvserver':True,'kvport':9000,'kvkey':ekv['key']},'coremxkv')
write('config.json',{'_recoveryManaged':True,'applicationProfile':'coremx-lab','development':True,
 'sysenclocal':{'key':key(),'search':{'key':secrets.token_hex(32)}},'ekvkey':ekv,'ekvservers':['ws://127.0.0.1:9000'],
 'status_endpoints':[],'meta':{'hostname':'coremx-lab'},'stripe':{},
 'thirdpartyconfig':{'telemetrys3':{'region':'us-east-1','host':'127.0.0.1:9449','id':'coremx-lab-unused','key':secrets.token_hex(32)}},
 'smtp':{'name':'mail.coremx.test','from':'admin@mail.coremx.test','host':'127.0.0.1','port':2525,'secure':False},
 'webauthnOrigin':'https://mail.coremx.test','webauthnRpId':'mail.coremx.test','webauthnRpName':'CoreMX Lab',
 'coremx':{'publicOrigin':'https://mail.coremx.test','ingressAddress':'127.0.0.1:30100',
 'trustedProxyAddresses':['127.0.0.1','::1'],'runDirectory':'/run/coremx-lab',
 'portalDirectory':'/opt/coremx-lab/public','experimentalActiveSync':True,'experimentalMAPI':True,
 'experimentalNativeMX':True,'maintenanceOnStartup':False}})
write('mx.json',{'bind':'127.0.0.1:2525','hostname':'mail.coremx.test','workerSocket':'/run/coremx-lab/mx.sock',
 'delivery':{'mode':'direct','allowPrivateNetworks':False,'port':25}})
write('admin.json',{'email':'admin@mail.coremx.test','password':secrets.token_urlsafe(32)})
PY
install -d -m 700 /etc/coremx-lab/tls
openssl req -x509 -newkey rsa:3072 -nodes -days 30 -subj '/CN=CoreMX isolated lab CA' \
    -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
    -addext 'keyUsage=critical,keyCertSign,cRLSign' \
    -keyout /etc/coremx-lab/tls/ca.key -out /etc/coremx-lab/tls/ca.pem
openssl req -newkey rsa:3072 -nodes -subj '/CN=mail.coremx.test' -keyout /etc/coremx-lab/tls/mail.key -out /etc/coremx-lab/tls/mail.csr
printf '%s\n' 'subjectAltName=DNS:mail.coremx.test' 'extendedKeyUsage=serverAuth' > /etc/coremx-lab/tls/mail.ext
openssl x509 -req -days 30 -in /etc/coremx-lab/tls/mail.csr -CA /etc/coremx-lab/tls/ca.pem -CAkey /etc/coremx-lab/tls/ca.key -CAcreateserial -extfile /etc/coremx-lab/tls/mail.ext -out /etc/coremx-lab/tls/mail.pem
chmod 600 /etc/coremx-lab/tls/*.key
cat > /etc/systemd/system/coremx-lab-kv.service <<'UNIT'
[Unit]
Description=CoreMX owned lab encrypted datastore
After=network-online.target
[Service]
User=coremxkv
Group=coremxkv
WorkingDirectory=/var/lib/coremxkv
ExecStart=/bin/sh -c 'exec /opt/coremx-lab/bin/dccengine < /etc/coremx-lab/kv.json'
Restart=on-failure
KillMode=control-group
TimeoutStopSec=30
UMask=0077
NoNewPrivileges=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths=/var/lib/coremxkv
[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/systemd/system/coremx-lab.service <<'UNIT'
[Unit]
Description=CoreMX owned lab application
After=coremx-lab-kv.service
Requires=coremx-lab-kv.service
[Service]
User=coremx
Group=coremx
WorkingDirectory=/opt/coremx-lab/composite_server
RuntimeDirectory=coremx-lab
RuntimeDirectoryMode=0750
Environment=PATH=/opt/coremx-lab/node/bin:/usr/bin:/bin
ExecStart=/bin/sh -c 'exec /opt/coremx-lab/node/bin/node main.js fullruntime < /etc/coremx-lab/config.json'
Restart=on-failure
KillMode=control-group
TimeoutStopSec=45
UMask=0077
NoNewPrivileges=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths=/var/lib/coremx /run/coremx-lab
[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/systemd/system/coremx-lab-mx.service <<'UNIT'
[Unit]
Description=CoreMX owned lab SMTP interface (loopback only)
After=coremx-lab.service
Requires=coremx-lab.service
[Service]
User=coremx
Group=coremx
WorkingDirectory=/opt/coremx-lab/composite_server
Environment=COREMX_MX_CONFIG=/etc/coremx-lab/mx.json
ExecStart=/opt/coremx-lab/composite_server/coremx-mx
Restart=on-failure
KillMode=control-group
UMask=0077
NoNewPrivileges=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths=/run/coremx-lab
[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/nginx/sites-available/coremx-lab <<'NGINX'
server {
 listen 443 ssl;
 server_name mail.coremx.test;
 ssl_certificate /etc/coremx-lab/tls/mail.pem;
 ssl_certificate_key /etc/coremx-lab/tls/mail.key;
 client_max_body_size 40m;
 location / {
  proxy_pass http://127.0.0.1:30100;
  proxy_http_version 1.1;
  proxy_set_header Host mail.coremx.test;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header X-Forwarded-For $remote_addr;
  proxy_read_timeout 1900s;
 }
}
NGINX
rm -f /etc/nginx/sites-enabled/default
ln -sfn /etc/nginx/sites-available/coremx-lab /etc/nginx/sites-enabled/coremx-lab
nginx -t
systemctl daemon-reload
systemctl enable coremx-lab-kv coremx-lab coremx-lab-mx nginx
printf '%s\n' 'Lab services/configuration installed; bootstrap and acceptance still required'
