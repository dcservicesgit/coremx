#!/usr/bin/env bash
set -Eeuo pipefail
ROOT_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
if ! command -v cargo >/dev/null && [[ -f "$HOME/.cargo/env" ]]; then source "$HOME/.cargo/env"; fi
command -v cargo >/dev/null
command -v python3 >/dev/null
if [[ "${1:-}" == --help ]]; then
    echo 'Build coremx-mx. Set COREMX_BUILD_TARGETS (space-separated Rust Linux targets), COREMX_CARGO_OFFLINE=1 for cached dependencies.'
    exit 0
fi
[[ $# == 0 ]] || { echo 'Unknown build argument' >&2; exit 1; }
case "$(uname -m)" in aarch64|arm64) default_target=aarch64-unknown-linux-musl ;; x86_64) default_target=x86_64-unknown-linux-musl ;; *) echo 'Set COREMX_BUILD_TARGETS for this architecture' >&2; exit 1 ;; esac
read -r -a targets <<< "${COREMX_BUILD_TARGETS:-$default_target}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT_DIR/.cache/cargo-mx}"
mkdir -p "$ROOT_DIR/releases"
flags=(--locked)
if [[ "${COREMX_CARGO_OFFLINE:-0}" == 1 ]]; then flags+=(--offline); fi
for target in "${targets[@]}"; do
    [[ "$target" =~ ^(aarch64|x86_64)-unknown-linux-(musl|gnu)$ ]] || { echo "Unsupported target: $target" >&2; exit 1; }
    cargo build "${flags[@]}" --release --target "$target" --manifest-path "$ROOT_DIR/coremx-mx/Cargo.toml"
    artifact="$ROOT_DIR/releases/coremx-mx-$target"
    install -m 755 "$CARGO_TARGET_DIR/$target/release/coremx-mx" "$artifact"
    python3 - "$artifact" "$target" "$ROOT_DIR/coremx-mx/src/main.rs" <<'PY'
import hashlib, json, re, sys
from pathlib import Path
binary, target, source = Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3])
capabilities = json.loads(re.search(r'const CAPABILITIES: &str = r#"(.*?)"#;', source.read_text()).group(1))
capabilities.update(sha256=hashlib.sha256(binary.read_bytes()).hexdigest(), target=target)
Path(str(binary) + '.capabilities.json').write_text(json.dumps(capabilities, indent=2) + '\n')
PY
    echo "Built $artifact"
done
