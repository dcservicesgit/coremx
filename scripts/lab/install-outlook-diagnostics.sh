#!/usr/bin/env bash
# Owned synthetic lab only: Windows HTTPS access plus metadata-only protocol logs.
set -Eeuo pipefail
umask 077
[[ $(id -u) == 0 && $(hostname) == coremx-lab ]]
[[ $(cat /opt/coremx-lab/.owner) == coremx-lab-20261111 ]]
checkpoint=/var/lib/coremx-lab-checkpoints/outlook-diagnostics-20261115
site=/etc/nginx/sites-available/coremx-lab
format=/etc/nginx/conf.d/coremx-outlook-log.conf
if [[ ! -d "$checkpoint" ]]; then
  install -d -m 700 "$checkpoint"
  cp -a "$site" "$checkpoint/nginx-site-before"
  printf '%s\n' coremx-outlook-20261115 > "$checkpoint/.owner"
fi
[[ $(cat "$checkpoint/.owner") == coremx-outlook-20261115 ]]
if [[ -e "$format" ]] && ! grep -Fq '# CoreMX Outlook metadata log 20261115' "$format"; then
  echo 'Preserve existing nginx log configuration' >&2; exit 1
fi
cat > "$format" <<'NGINX'
# CoreMX Outlook metadata log 20261115; never log credentials, cookies or bodies.
log_format coremx_outlook escape=json '{"at":"$time_iso8601","peer":"$remote_addr","method":"$request_method","path":"$uri","status":$status,"requestType":"$http_x_requesttype","mapiCapability":"$http_x_mapihttpcapability","responseCode":"$sent_http_x_responsecode","agent":"$http_user_agent"}';
NGINX
chmod 644 "$format"
if ! grep -Fq 'access_log /var/log/nginx/coremx-outlook.log coremx_outlook;' "$site"; then
  sed -i '/server_name /a\ access_log /var/log/nginx/coremx-outlook.log coremx_outlook;' "$site"
fi
nginx -t
systemctl reload nginx
if ! nft list chain inet coremx_lab input | grep -Fq 'coremx-outlook-20261115'; then
  nft insert rule inet coremx_lab input ip saddr 192.168.11.50 tcp dport 443 accept comment '"coremx-outlook-20261115"'
fi
echo 'Enabled metadata-only Outlook logging and HTTPS from the Windows test guest'
