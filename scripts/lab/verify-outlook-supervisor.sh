#!/usr/bin/env bash
# Repeat only the bounded restart check after the canonical supervisor is installed.
set -Eeuo pipefail
umask 077
[[ $(id -u) == 0 && $(hostname) == coremx-lab ]]
[[ $(cat /opt/coremx-lab/.owner) == coremx-lab-20261111 ]]
checkpoint=/var/lib/coremx-lab-checkpoints/outlook-diagnostics-20261115
[[ $(cat "$checkpoint/.owner") == coremx-outlook-20261115 ]]
expected=9ec47a797b2810e6010016f63bea352643c657e535513ed8d97faefe510e34a9
[[ $(sha256sum /opt/coremx-lab/composite_server/fullruntime.js | cut -d' ' -f1) == "$expected" ]]
[[ $(sha256sum "$checkpoint/fullruntime-before-graceful-stop.js" | cut -d' ' -f1) == 09b38bbdf0d083e949866c8c2d7f8c3c862b1fb87fb87743bbd49503a6fafc9c ]]
proof="$checkpoint/supervisor-shutdown-proof-20261116-retry.json"
[[ ! -e "$proof" ]]
since=$(date -u '+%Y-%m-%d %H:%M:%S.%6N UTC')
started=$(date +%s%N)
previous=$(systemctl show coremx-lab -p MainPID --value)
systemctl restart --no-block coremx-lab
ready=false
for attempt in {1..60}; do
    current=$(systemctl show coremx-lab -p MainPID --value)
    if [[ "$current" != 0 && "$current" != "$previous" ]] && systemctl is-active --quiet coremx-lab; then
        if curl --silent --fail --max-time 2 --cacert /etc/coremx-lab/tls/ca.pem https://mail.coremx.test/healthz; then
            printf '\n'; ready=true; break
        fi
    fi
    sleep 1
done
[[ "$ready" == true ]]
ended=$(date +%s%N)
log="$checkpoint/supervisor-retry-restart-20261116.log"
journalctl -u coremx-lab --since "$since" --no-pager -o cat > "$log"
python3 - "$proof" "$log" "$started" "$ended" "$expected" <<'PY'
import json,sys
from pathlib import Path
proof,log,started,ended,sha=sys.argv[1:]
text=Path(log).read_text();elapsed=(int(ended)-int(started))/1e9
assert "State 'stop-sigterm' timed out" not in text
assert 'with signal SIGKILL' not in text
assert elapsed<60
with Path(proof).open('x') as f:
 json.dump({'owner':'coremx-outlook-20261115','centralSourceCommit':'a982e44212b125ce12b01fc8ce86f866fcfab1df','supervisorSha256':sha,
  'restartSeconds':round(elapsed,3),'strictReadiness':True,'systemdStopTimeout':False,'systemdForcedKill':False},f,indent=2);f.write('\n')
print(json.dumps({'supervisorProof':Path(proof).name,'restartSeconds':round(elapsed,3),'strictReadiness':True}))
PY
