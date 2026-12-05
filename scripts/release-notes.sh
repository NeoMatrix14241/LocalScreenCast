#!/usr/bin/env bash
# Prints release notes for a version: its section from CHANGELOG.md, plus a short install note.
set -euo pipefail
VERSION="${1:?usage: release-notes.sh <version>}"

section=$(awk -v v="$VERSION" '
  $0 ~ "^## \\[" v "\\]" { on = 1; next }
  on && /^## \[/ { exit }
  on { print }
' CHANGELOG.md 2>/dev/null || true)

if [ -n "$(echo "$section" | tr -d '[:space:]')" ]; then
  printf '%s\n' "$section"
else
  echo "Release v$VERSION. See the commit history for changes."
fi

cat <<'NOTES'

---
**Run it**
- Windows: download the `.exe`, run it, click *Allow* on private networks when Windows Firewall asks, then open the URL it prints.
- Linux: `chmod +x` the binary and run it.
- From source: `npm install && npm start` (Node 18+).

Only the PC running the server needs TCP 3000 reachable. Broadcaster and viewer PCs need nothing.
Verify the checksums with `SHA256SUMS.txt`.
NOTES
