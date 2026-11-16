#!/usr/bin/env bash
# Replace only the owned CoreMX fixture's CentralFW gateway; retain its artifact.
set -Eeuo pipefail
umask 077
[[ $(id -u) == 0 && $(hostname) == coremx-lab ]]
[[ $(cat /opt/coremx-lab/.owner) == coremx-lab-20261111 ]]
checkpoint=/var/lib/coremx-lab-checkpoints/outlook-diagnostics-20261115
[[ $(cat "$checkpoint/.owner") == coremx-outlook-20261115 ]]
incoming=/home/coremxlab/incoming/outlook-gateway
target=/opt/coremx-lab/composite_server/centralfw-x86_64-unknown-linux-musl
python3 - "$incoming" "$target" <<'PY'
import hashlib,json,pathlib,struct,subprocess,sys
root=pathlib.Path(sys.argv[1]); artifact=root/'centralfw-x86_64-unknown-linux-musl'
manifest=json.loads((root/'manifest.json').read_text()); data=artifact.read_bytes()
assert manifest['owner']=='coremx-outlook-20261115' and manifest['target']=='x86_64-unknown-linux-musl'
assert hashlib.sha256(data).hexdigest()==manifest['sha256']
assert data[:6]==b'\x7fELF\x02\x01' and struct.unpack_from('<H',data,18)[0]==62
before=json.loads(subprocess.check_output([sys.argv[2],'--capabilities']))
after=json.loads(subprocess.check_output([str(artifact),'--capabilities']))
assert all(after.get(key)==value for key,value in before.items()), 'Preserve existing gateway capabilities'
assert after['httpWorkerVersion']==1 and after['unixWorkers'] is True
print(json.dumps({'centralCommit':manifest['centralCommit'],'sha256':manifest['sha256'],'existingCapabilitiesPreserved':True}))
PY
backup="$checkpoint/gateway-before-mapi-timeout"
if [[ ! -d "$backup" ]]; then
  install -d -m 700 "$backup"
  cp -p "$target" "$backup/centralfw-x86_64-unknown-linux-musl"
  sha256sum "$backup/centralfw-x86_64-unknown-linux-musl" > "$backup/sha256"
fi
install -o root -g root -m 755 "$incoming/centralfw-x86_64-unknown-linux-musl" "$target.outlook-next"
mv "$target.outlook-next" "$target"
cp "$incoming/manifest.json" "$checkpoint/latest-gateway-manifest.json"
previous_pid=$(systemctl show coremx-lab -p MainPID --value)
systemctl restart --no-block coremx-lab
for attempt in {1..150}; do
  current_pid=$(systemctl show coremx-lab -p MainPID --value)
  if [[ "$current_pid" != 0 && "$current_pid" != "$previous_pid" ]] && systemctl is-active --quiet coremx-lab; then
    if curl --silent --fail --max-time 2 --cacert /etc/coremx-lab/tls/ca.pem https://mail.coremx.test/healthz; then
      echo
      sha256sum "$target"
      echo 'Owned gateway updated; original artifact retained; strict readiness passed'
      exit 0
    fi
  fi
  sleep 1
done
echo 'Gateway readiness timed out; preserve diagnostic evidence and retained original artifact' >&2
exit 1
