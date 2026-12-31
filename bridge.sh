#!/usr/bin/env bash
# Optional Linux launcher. Use the same Codex binary as the original client.
set -eu
export CODEX_HANDOFF_CLI="${CODEX_HANDOFF_CLI:-$(command -v codex)}"
exec "${CODEX_HANDOFF_PYTHON:-python3}" -I "$(dirname "$(readlink -f "$0")")/codex_handoff/bridge.py" "$@"
