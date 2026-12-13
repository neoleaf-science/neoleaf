#!/usr/bin/env bash
# Build the Portuguese Harper WebAssembly runtime (fork with pt-BR vocabulary and
# imported LanguageTool rules) into static/harper-pt/1.0.0/, with a checksum manifest.
#
# Needs: cargo with wasm32-unknown-unknown and a wasm-bindgen-cli matching the lockfile.
# Override the fork location with HARPER_FORK=/path/to/harper.
set -euo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
FORK="${HARPER_FORK:-$HOME/Desenvolvimento/harper-ptbr}"
DEST="$HERE/static/harper-pt/1.0.0"

WBG_VERSION="$(python3 - "$FORK/Cargo.lock" <<'EOF'
import re, sys
lock = open(sys.argv[1], encoding="utf8").read()
m = re.search(r'name = "wasm-bindgen"\nversion = "([^"]+)"', lock)
print(m.group(1))
EOF
)"

if [ ! -f "$DEST/harper_wasm_slim_bg.wasm" ] || [ "${REFRESH_HARPER_PT:-0}" = "1" ]; then
  echo "Building harper-wasm (slim) from $FORK with wasm-bindgen $WBG_VERSION…"
  (cd "$FORK" && cargo build -p harper-wasm --target wasm32-unknown-unknown --release --no-default-features)

  BIN="$HOME/.local/bin/wasm-bindgen"
  if ! "$BIN" --version 2>/dev/null | grep -q "$WBG_VERSION"; then
    if cargo +stable install -f wasm-bindgen-cli --version "$WBG_VERSION" --root /tmp/wbg-harper-pt >/dev/null 2>&1; then
      BIN=/tmp/wbg-harper-pt/bin/wasm-bindgen
    else
      echo "Could not install wasm-bindgen-cli $WBG_VERSION." >&2
      exit 1
    fi
  fi

  mkdir -p "$DEST"
  (cd "$FORK" && "$BIN" target/wasm32-unknown-unknown/release/harper_wasm.wasm --target web --out-dir "$DEST" --out-name harper_wasm_slim)
  cp "$FORK/LICENSE" "$DEST/LICENSE.txt"
  python3 - "$DEST" <<'LICEOF'
import sys, os
d = sys.argv[1]
open(os.path.join(d, "PT-RULES-LICENSE.txt"), "w", encoding="utf8").write(
"""The file pt-rules.weirpack contains style and typo rules converted from the Portuguese
rule data of LanguageTool (https://languagetool.org), Copyright (C) LanguageTool contributors,
distributed under the GNU Lesser General Public License version 2.1 or later.
The full LGPL text is at https://www.gnu.org/licenses/old-licenses/lgpl-2.1.html
Conversion script and provenance: scripts/lt2weir.py in the harper fork (tassiovirginio/harper,
branch portuguese-local-fixes).""")
LICEOF
  # the imported LanguageTool surface rules (rebuilt by the fork's lt2weir.py)
  RULES_SRC="${HARPER_PT_RULES:-$HOME/Desenvolvimento/harper-pt-rules.weirpack}"
  cp "$RULES_SRC" "$DEST/pt-rules.weirpack"

  # manifest with checksums (the npm-integrity pattern does not cover a fork build)
  python3 - "$DEST" <<'EOF'
import hashlib, json, os, sys
dest = sys.argv[1]
files = []
for name in sorted(os.listdir(dest)):
    p = os.path.join(dest, name)
    if not os.path.isfile(p) or name == "manifest.json":
        continue
    data = open(p, "rb").read()
    files.append({"file": name, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()})
json.dump({"package": "harper-pt (tassiovirginio/harper fork, portuguese-local-fixes)",
           "version": "1.0.0", "files": files},
          open(os.path.join(dest, "manifest.json"), "w"), indent=1)
print("manifest:", [f["file"] for f in files])
EOF
fi

# verify the built runtime really lints Portuguese (same loader the worker uses)
node "$HERE/scripts/test_harper_pt_wasm.mjs" "$DEST"
