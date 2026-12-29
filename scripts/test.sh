#!/bin/bash
# Synthetic fixtures only. The build never starts a bridge, enrolls or links a device.
set -euo pipefail
cd "$(dirname "$0")/.."
bash -n scripts/bridge
python3 -IBS scripts/test_manage.py
python3 -B -m unittest discover -s tests
(cd relay && npm test)
if [[ "$(uname -s)" != Darwin ]]; then
    echo 'Run on macOS for Swift and signing checks.'
    exit 0
fi
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
compile() {
    /usr/bin/xcrun --sdk macosx swiftc -swift-version 5 -module-cache-path "$scratch/cache" "$@"
}
compile -parse-as-library -D TESTING bridge/Transport.swift tests/TransportTests.swift -o "$scratch/TransportTests"
"$scratch/TransportTests"
compile -parse-as-library bridge/Transport.swift -o "$scratch/Transport"
compile scripts/Link.swift -o "$scratch/Link"
for binary in "$scratch/Transport" "$scratch/Link"; do
    /usr/bin/codesign --sign - --force --timestamp=none "$binary"
    /usr/bin/codesign --verify --strict "$binary"
done
echo "Verified temporary Mac helpers."
