#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TSC="$ROOT_DIR/node_modules/.bin/tsc"

if [[ ! -x "$TSC" ]]; then
  echo "TypeScript compiler not found at $TSC; install workspace dependencies first." >&2
  exit 1
fi

"$TSC" -p "$ROOT_DIR/packages/evaluation/tsconfig.json"
exec node "$ROOT_DIR/packages/evaluation/dist/cli.js" "$@"
