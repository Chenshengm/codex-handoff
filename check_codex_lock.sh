#!/usr/bin/env bash
# Retain the original entry point without evaluating shell input.
set -eu
exec "${CODEX_HANDOFF_PYTHON:-python3}" -I "$(dirname "$(readlink -f "$0")")/handoff.py" "$@"
