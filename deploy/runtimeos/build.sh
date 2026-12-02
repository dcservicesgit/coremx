#!/usr/bin/env bash
set -euo pipefail
if [[ $# != 2 ]]; then
    echo 'Usage: build.sh HTTPS_MAIL_ORIGIN OUTPUT_DIRECTORY' >&2
    exit 2
fi
src=$(cd "$(dirname "$0")/../.." && pwd)
CENTRAL_DIR=$(realpath "${CENTRAL_DIR:-$src/../central}")
export CENTRAL_DIR
origin=$1
out=$(realpath -m "$2")
arch=$(uname -m)
[[ $(uname -s) == Linux && ($arch == x86_64 || $arch == aarch64) ]] || { echo 'Build on target-native Debian 13 Linux' >&2; exit 1; }
node_bin=$(node -p 'process.execPath')
node - "$origin" <<'NODE'
const [origin] = process.argv.slice(2);
const url = new URL(origin);
if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || /[\s{}\\]/.test(origin))
    throw new Error('Expected an HTTPS URL without credentials, whitespace, query or fragment');
if (origin !== url.origin || process.versions.node.split('.')[0] !== '24')
    throw new Error('Use Node.js 24 and a canonical HTTPS mail origin without a trailing slash');
NODE
case "$out/" in "$src/"*) echo "Choose an output directory outside the CoreMX checkout" >&2; exit 2 ;; esac
mkdir -p "$out"
work=$(mktemp -d "$out/.coremx-build.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
# The composer mirrors and deletes both outputs. Run it in a disposable checkout
# and include pending product source changes without copying installed services.
git clone -q --shared --no-checkout "$src" "$work/coremx"
git -C "$work/coremx" read-tree HEAD
git -C "$src" ls-files --cached --others --exclude-standard -z |
    rsync -a --ignore-missing-args --from0 --files-from=- "$src/" "$work/coremx/"
export CENTRALFW_BINARY="centralfw-$arch-unknown-linux-musl"
export COREMX_MX_BINARY="coremx-mx-$arch-unknown-linux-musl"
mkdir -p "$work/coremx/releases"
cp "$src/releases/$COREMX_MX_BINARY"{,.capabilities.json} "$work/coremx/releases/"
export COREMX_WEBSOCKET_ENDPOINT="wss://${origin#https://}/ws"
export NUXT_PUBLIC_CENTRAL_ENDPOINTS="$COREMX_WEBSOCKET_ENDPOINT"
cd "$work/coremx"
bash build_compositeserver.sh --no-install
npm ci --prefix composite_server --omit=dev --no-audit --no-fund
npm ci --prefix composite_portal --no-audit --no-fund
npm run generate --prefix composite_portal
bundle="$work/bundle"
mkdir -p "$bundle/server" "$bundle/lib" "$bundle/licenses"
# Package the runtime files only. Configuration and development tooling stay on the builder.
mv composite_server/{applications,assets,common,coremx,cron,darksys,database,executer,init,modules,node_modules,services,templates} "$bundle/server/"
cp composite_server/{logo.png,main.js,aux_services.js,fullruntime.js,defaultCategories.json,defaultStages.json,composition.json,package.json,"$CENTRALFW_BINARY",coremx-mx} "$bundle/server/"
mv composite_portal/.output/public "$bundle/public"
test -s "$bundle/public/index.html"
test -s "$bundle/public/_guard/assets.json"
rm -rf -- composite_portal
cp "$node_bin" "$bundle/node"
cp "$src/deploy/runtimeos/launch.cjs" "$bundle/"
printf '%s\n' "$origin" > "$bundle/origin"
# runtimeOS includes glibc and its loader. Supply Node's C++ runtime from the
# target-native Debian builder and reject Node builds needing other host libraries.
ldd "$node_bin" > "$work/node-libs"
while read -r lib arrow target rest; do
    [[ $arrow == '=>' ]] || continue
    case "$lib" in
        libstdc++.so.6|libgcc_s.so.1) cp -L "$target" "$bundle/lib/$lib" ;;
        libc.so.6|libdl.so.2|libm.so.6|libpthread.so.0|librt.so.1|libatomic.so.1)
            [[ $lib != libatomic.so.1 ]] || cp -L "$target" "$bundle/lib/$lib" ;;
        *) echo "Unsupported Node shared library: $lib (use the official Node.js 24 binary)" >&2; exit 1 ;;
    esac
done < "$work/node-libs"
cp /usr/share/doc/libstdc++6/copyright "$bundle/licenses/gcc-runtime"
cp "${NODE_LICENSE:-/usr/share/doc/nodejs/LICENSE}" "$bundle/licenses/node"
"$bundle/server/$CENTRALFW_BINARY" --capabilities > "$work/capabilities.json"
node -e 'const c=require(process.argv[1]); if (!c.unixWorkers || c.ekvConnectorLifecycleVersion !== 1) throw Error("Rebuild CentralFW with EKV connector support")' "$work/capabilities.json"
"$bundle/server/coremx-mx" --capabilities >/dev/null
tar -C "$bundle" --owner=0 --group=0 --mode='u+rwX,go+rX,go-w' -czf "$work/archive" .
sha=$(sha256sum "$work/archive" | cut -d' ' -f1)
name="coremx-$arch-$sha"
node - "$origin" "$sha" "$arch" > "$work/descriptor" <<'NODE'
const [origin, sha256, arch] = process.argv.slice(2);
console.log(JSON.stringify({ format: 'coremx-runtimeos-v1', origin, arch, sha256 }, null, 2));
NODE
mv "$work/archive" "$out/$name.tar.gz"
mv "$work/descriptor" "$out/$name.json"
echo "Release for Central L1: $out/$name.json"
