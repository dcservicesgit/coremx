#!/usr/bin/env bash
set -Eeuo pipefail
[[ $(hostname) == coremx-lab && $(id -un) == coremxlab ]] || exit 1
export PATH=/opt/coremx-lab/node/bin:$PATH
acceptance_root=/home/coremxlab/acceptance
export CENTRAL_DIR="$acceptance_root/central"
export CENTRALFW_TEST_BINARY=/home/coremxlab/incoming/bin/centralfw-x86_64-unknown-linux-musl
export ENCRYPTEDKV_CONNECTOR_PATH="$CENTRALFW_TEST_BINARY"
export COREMX_MX_TEST_BINARY=/home/coremxlab/incoming/bin/coremx-mx-x86_64-unknown-linux-musl
mkdir -p "$acceptance_root/evidence" "$acceptance_root/coremx/.cache"
node --version > "$acceptance_root/evidence/node-version.txt"
sha256sum "$CENTRALFW_TEST_BINARY" "$COREMX_MX_TEST_BINARY" > "$acceptance_root/evidence/native-binaries.sha256"
npm ci --prefix "$CENTRAL_DIR/server" --no-audit --no-fund > "$acceptance_root/evidence/central-install.log" 2>&1
npm ci --prefix "$acceptance_root/coremx" --no-audit --no-fund > "$acceptance_root/evidence/coremx-install.log" 2>&1
cd "$acceptance_root/coremx"
npm test > "$acceptance_root/evidence/coremx-tests.log" 2>&1
printf '%s\n' 'CoreMX guest integration suite passed'
