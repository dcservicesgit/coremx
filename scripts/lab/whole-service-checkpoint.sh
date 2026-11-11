#!/usr/bin/env bash
# Private synthetic lab only. Preserve both backup and replaced state for diagnosis.
set -Eeuo pipefail
umask 077
[[ $(hostname) == coremx-lab && $(id -u) == 0 ]] || exit 1
[[ $(cat /opt/coremx-lab/.owner) == coremx-lab-20261111 ]] || exit 1
checkpoint_label=${2:-whole-service}
[[ "$checkpoint_label" =~ ^[a-zA-Z0-9-]{1,64}$ ]] || exit 1
checkpoint_root=/var/lib/coremx-lab-checkpoints/$checkpoint_label
start_services() { systemctl start coremx-lab-kv coremx-lab coremx-lab-mx; }
case "${1:-}" in
capture)
    [[ ! -e "$checkpoint_root" ]] || { echo 'Preserve existing checkpoint'; exit 1; }
    install -d -m 700 "$checkpoint_root"
    systemctl stop coremx-lab-mx coremx-lab coremx-lab-kv
    trap start_services EXIT
    sync
    tar --acls --xattrs -C / -czf "$checkpoint_root/state.tar.gz" etc/coremx-lab var/lib/coremx var/lib/coremxkv
    sha256sum "$checkpoint_root/state.tar.gz" > "$checkpoint_root/SHA256SUMS"
    sha256sum /opt/coremx-lab/bin/dccengine /opt/coremx-lab/composite_server/centralfw-x86_64-unknown-linux-musl /opt/coremx-lab/composite_server/coremx-mx > "$checkpoint_root/artifacts.sha256"
    printf '%s\n' coremx-lab-20261111 > "$checkpoint_root/.owner"
    date -u +%FT%TZ > "$checkpoint_root/captured-at"
    echo 'Cold backup captured: full lab configuration/keys, identity datastore and application state'
    ;;
restore)
    [[ $(cat "$checkpoint_root/.owner") == coremx-lab-20261111 ]] || exit 1
    [[ ! -e "$checkpoint_root/before-restore" ]] || { echo 'Restore already exercised; preserve evidence'; exit 1; }
    sha256sum --check "$checkpoint_root/SHA256SUMS"
    sha256sum --check "$checkpoint_root/artifacts.sha256"
    systemctl stop coremx-lab-mx coremx-lab coremx-lab-kv
    install -d -m 700 "$checkpoint_root/before-restore"
    mv /etc/coremx-lab "$checkpoint_root/before-restore/configuration"
    mv /var/lib/coremx "$checkpoint_root/before-restore/application-state"
    mv /var/lib/coremxkv "$checkpoint_root/before-restore/datastore"
    # Trusted archive created above while all owned writers were stopped.
    tar --acls --xattrs -C / -xzf "$checkpoint_root/state.tar.gz"
    trap start_services EXIT
    date -u +%FT%TZ > "$checkpoint_root/restored-at"
    echo 'Cold backup restored into fresh original paths; replaced state retained'
    ;;
*) echo 'Usage: whole-service-checkpoint.sh capture|restore [checkpoint-label]'; exit 2;;
esac
