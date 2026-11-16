#!/usr/bin/env bash
# Install only the committed Central supervisor fix in the explicitly owned lab.
set -Eeuo pipefail
umask 077
[[ $(id -u) == 0 && $(hostname) == coremx-lab ]]
[[ $(cat /opt/coremx-lab/.owner) == coremx-lab-20261111 ]]
checkpoint=/var/lib/coremx-lab-checkpoints/outlook-diagnostics-20261115
[[ $(cat "$checkpoint/.owner") == coremx-outlook-20261115 ]]
incoming=/home/coremxlab/incoming/outlook-supervisor
[[ $(cat "$incoming/.owner") == coremx-outlook-20261115 ]]
proof="$checkpoint/supervisor-shutdown-proof-20261116.json"
[[ ! -e "$proof" ]]
expected_before=09b38bbdf0d083e949866c8c2d7f8c3c862b1fb87fb87743bbd49503a6fafc9c
expected_after=9ec47a797b2810e6010016f63bea352643c657e535513ed8d97faefe510e34a9
target=/opt/coremx-lab/composite_server/fullruntime.js
[[ $(sha256sum "$target" | cut -d' ' -f1) == "$expected_before" ]]
[[ $(sha256sum "$incoming/fullruntime.js" | cut -d' ' -f1) == "$expected_after" ]]
/opt/coremx-lab/node/bin/node --check "$incoming/fullruntime.js"
[[ ! -e "$checkpoint/fullruntime-before-graceful-stop.js" ]]
cp -a "$target" "$checkpoint/fullruntime-before-graceful-stop.js"
install -m 644 "$incoming/fullruntime.js" "$target"
[[ $(sha256sum "$target" | cut -d' ' -f1) == "$expected_after" ]]
ready_after_restart() {
    local previous_pid="$1" attempts="$2"
    for ((attempt=0; attempt<attempts; attempt++)); do
        local current_pid
        current_pid=$(systemctl show coremx-lab -p MainPID --value)
        if [[ "$current_pid" != 0 && "$current_pid" != "$previous_pid" ]] && systemctl is-active --quiet coremx-lab; then
            if curl --silent --fail --max-time 2 --cacert /etc/coremx-lab/tls/ca.pem https://mail.coremx.test/healthz; then
                printf '\n'
                return 0
            fi
        fi
        sleep 1
    done
    return 1
}
# The first stop still runs the old supervisor and may reach its old timeout.
previous_pid=$(systemctl show coremx-lab -p MainPID --value)
systemctl restart --no-block coremx-lab
ready_after_restart "$previous_pid" 150
# The second stop runs the corrected supervisor. Observe its actual bounded exit.
second_since=$(date -u '+%Y-%m-%d %H:%M:%S.%6N UTC')
started_ns=$(date +%s%N)
previous_pid=$(systemctl show coremx-lab -p MainPID --value)
systemctl restart --no-block coremx-lab
ready_after_restart "$previous_pid" 30
ended_ns=$(date +%s%N)
second_log="$checkpoint/supervisor-second-restart-20261116.log"
journalctl -u coremx-lab --since "$second_since" --no-pager -o cat > "$second_log"
python3 - "$proof" "$second_log" "$started_ns" "$ended_ns" "$expected_after" <<'PY'
import json,sys
from pathlib import Path
proof,log,started,ended,sha=sys.argv[1:]
text=Path(log).read_text()
assert "State 'stop-sigterm' timed out" not in text, 'Supervisor stop still timed out'
assert 'with signal SIGKILL' not in text, 'Systemd forced a kill during corrected restart'
elapsed=(int(ended)-int(started))/1e9
assert elapsed<30, 'Corrected restart exceeded its acceptance window'
with Path(proof).open('x') as f:
 json.dump({'owner':'coremx-outlook-20261115','centralSourceCommit':'a982e44212b125ce12b01fc8ce86f866fcfab1df',
  'supervisorSha256':sha,'secondRestartSeconds':round(elapsed,3),'strictReadiness':True,'systemdStopTimeout':False,'systemdForcedKill':False},f,indent=2);f.write('\n')
print(json.dumps({'supervisorProof':Path(proof).name,'secondRestartSeconds':round(elapsed,3),'strictReadiness':True}))
PY
