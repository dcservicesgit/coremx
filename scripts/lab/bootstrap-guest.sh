#!/usr/bin/env bash
set -Eeuo pipefail
[[ $(hostname) == coremx-lab && $(id -u) == 0 ]] || { echo 'Wrong lab guest'; exit 1; }
lab_root=/opt/coremx-lab
if [[ -d "$lab_root" ]]; then
    [[ $(cat "$lab_root/.owner") == coremx-lab-20261111 ]] || exit 1
else
    install -d -m 755 "$lab_root"
    printf '%s\n' coremx-lab-20261111 > "$lab_root/.owner"
fi
node_version=v24.22.1
node_dir="$lab_root/node-$node_version"
if [[ ! -x "$node_dir/bin/node" ]]; then
    build_tmp=$(mktemp -d /tmp/coremx-node.XXXXXX)
    trap 'rm -rf "$build_tmp"' EXIT
    node_archive="node-$node_version-linux-x64.tar.xz"
    curl --fail --silent --show-error --proto '=https' "https://nodejs.org/dist/$node_version/$node_archive" -o "$build_tmp/$node_archive"
    curl --fail --silent --show-error --proto '=https' "https://nodejs.org/dist/$node_version/SHASUMS256.txt" -o "$build_tmp/SHASUMS256.txt"
    (cd "$build_tmp" && sha256sum --check --ignore-missing SHASUMS256.txt)
    install -d "$node_dir"
    tar -xJf "$build_tmp/$node_archive" --strip-components=1 -C "$node_dir"
fi
[[ $("$node_dir/bin/node" --version) == "$node_version" ]] || exit 1
ln -sfn "node-$node_version" "$lab_root/node"
for service_user in coremx coremxkv; do
    if ! id "$service_user" >/dev/null 2>&1; then
        useradd --system --home-dir "/var/lib/$service_user" --shell /usr/sbin/nologin "$service_user"
    fi
    install -d -o "$service_user" -g "$service_user" -m 700 "/var/lib/$service_user"
done
install -d -o root -g coremx -m 750 /etc/coremx-lab
install -d -m 755 "$lab_root/bin" "$lab_root/evidence"
"$node_dir/bin/node" --version
printf '%s\n' 'Owned lab runtime prerequisites ready'
