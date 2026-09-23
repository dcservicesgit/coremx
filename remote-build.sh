#!/usr/bin/env bash
set -Eeuo pipefail
ROOT_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# Same builder convention as Central, with a separate directory and overrides.
MX_BUILD_USER="${COREMX_BUILD_USER:-dcdev}"
MX_BUILD_HOST="${COREMX_BUILD_HOST:-192.168.48.2}"
MX_BUILD_DIR="${COREMX_BUILD_REMOTE_DIR:-/home/$MX_BUILD_USER/remote-build/coremx-mx}"
MX_TARGETS="${COREMX_BUILD_TARGETS:-x86_64-unknown-linux-musl}"
if [[ "${1:-}" == --help ]]; then
    echo 'Usage: ./remote-build.sh [--dry-run]'
    echo 'Overrides: COREMX_BUILD_USER, COREMX_BUILD_HOST, COREMX_BUILD_REMOTE_DIR, COREMX_BUILD_TARGETS'
    echo 'Requires SSH access, rsync, Python 3, Cargo and target toolchains on the builder.'
    exit 0
fi
[[ "$MX_BUILD_USER" =~ ^[a-z_][a-z0-9_-]*$ && "$MX_BUILD_HOST" =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]] || { echo 'Invalid builder identity' >&2; exit 1; }
[[ "$MX_BUILD_DIR" =~ ^/[a-zA-Z0-9_./-]+$ && "$MX_BUILD_DIR" == */remote-build/coremx-mx && "$MX_BUILD_DIR" != *..* ]] || { echo 'Use a dedicated remote-build/coremx-mx directory' >&2; exit 1; }
read -r -a targets <<< "$MX_TARGETS"
[[ ${#targets[@]} -gt 0 ]] || exit 1
for target in "${targets[@]}"; do [[ "$target" =~ ^(aarch64|x86_64)-unknown-linux-(musl|gnu)$ ]] || { echo 'Invalid build target' >&2; exit 1; }; done
MX_TARGETS="${targets[*]}"
if [[ "${1:-}" == --dry-run ]]; then
    echo "Builder: $MX_BUILD_USER@$MX_BUILD_HOST:$MX_BUILD_DIR"
    echo "Targets: $MX_TARGETS"
    echo 'Upload: build.sh, coremx-mx/Cargo.toml, coremx-mx/Cargo.lock, coremx-mx/src/*.rs'
    echo 'Download: requested binaries and their capability manifests only'
    exit 0
fi
[[ $# == 0 ]] || { echo 'Unknown build argument' >&2; exit 1; }
ssh -o BatchMode=yes "$MX_BUILD_USER@$MX_BUILD_HOST" "mkdir -p '$MX_BUILD_DIR'"
rsync -az --include='/build.sh' --include='/coremx-mx/' --include='/coremx-mx/Cargo.toml' \
    --include='/coremx-mx/Cargo.lock' --include='/coremx-mx/src/' --include='/coremx-mx/src/*.rs' \
    --exclude='*' "$ROOT_DIR/" "$MX_BUILD_USER@$MX_BUILD_HOST:$MX_BUILD_DIR/"
ssh -o BatchMode=yes "$MX_BUILD_USER@$MX_BUILD_HOST" "cd '$MX_BUILD_DIR' && COREMX_BUILD_TARGETS='$MX_TARGETS' bash ./build.sh"
mkdir -p "$ROOT_DIR/releases"
for target in "${targets[@]}"; do
    artifact="coremx-mx-$target"
    rsync -az "$MX_BUILD_USER@$MX_BUILD_HOST:$MX_BUILD_DIR/releases/$artifact" "$ROOT_DIR/releases/"
    rsync -az "$MX_BUILD_USER@$MX_BUILD_HOST:$MX_BUILD_DIR/releases/$artifact.capabilities.json" "$ROOT_DIR/releases/"
    node "$ROOT_DIR/scripts/check-coremx-mx.js" "$ROOT_DIR/releases/$artifact"
done
