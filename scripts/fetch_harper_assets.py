#!/usr/bin/env python3
"""Fetch the pinned Harper.js browser runtime into static/harper/ (generated, outside Git)."""

import hashlib
import json
import os
import tarfile
import urllib.request
from io import BytesIO

VERSION = "3.2.0"
SHA512 = "4c3b2f1806afc351b4b43373024cc392fd90fd9d244525e00387097a97628aa27d0091f676bebc0f8d16ed6e6e2a2b246444bfbb79a37e021d3845d5642761b4"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEST = os.path.join(ROOT, "static", "harper", VERSION)
URL = f"https://registry.npmjs.org/harper.js/-/harper.js-{VERSION}.tgz"
FILES = {
    "package/dist/index.js": "index.js",
    "package/dist/BinaryModule-DMhzYB6c.js": "BinaryModule-DMhzYB6c.js",
    "package/dist/slimBinary.js": "slimBinary.js",
    "package/dist/harper_wasm_slim_bg.wasm": "harper_wasm_slim_bg.wasm",
    "package/LICENSE": "LICENSE.txt",
}

with urllib.request.urlopen(URL, timeout=60) as response:
    archive_bytes = response.read()
actual = hashlib.sha512(archive_bytes).hexdigest()
if actual != SHA512:
    raise SystemExit(f"Harper.js {VERSION} integrity check failed: {actual}")

os.makedirs(DEST, exist_ok=True)
manifest = {"package": "harper.js", "version": VERSION, "sha512": SHA512, "files": []}
with tarfile.open(fileobj=BytesIO(archive_bytes), mode="r:gz") as archive:
    for source, target in FILES.items():
        data = archive.extractfile(source).read()
        with open(os.path.join(DEST, target), "wb") as output:
            output.write(data)
        manifest["files"].append({"file": target, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()})

with open(os.path.join(DEST, "manifest.json"), "w", encoding="utf-8") as output:
    json.dump(manifest, output, indent=2)
    output.write("\n")
print(f"Harper.js {VERSION}: installed {len(FILES)} verified files in static/harper/")
