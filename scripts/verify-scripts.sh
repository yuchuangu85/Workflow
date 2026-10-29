#!/usr/bin/env bash
# Dependency-free static checks for repository shell scripts and CI workflows.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT"

node --test scripts/validate-docs.test.mjs
node --test scripts/validate-application-skill-acceptance.test.mjs
node scripts/validate-application-skill-acceptance.mjs

shell_scripts=()
while IFS= read -r script; do
  shell_scripts+=("$script")
done < <(find scripts -type f -name '*.sh' -print | sort)
if ((${#shell_scripts[@]} == 0)); then
  echo "no shell scripts found" >&2
  exit 1
fi

for script in "${shell_scripts[@]}"; do
  bash -n "$script"
  if grep -nE '\|\|[[:space:]]*true([[:space:]]|$)' "$script"; then
    echo "forbidden error suppression in $script" >&2
    exit 1
  fi
done

if grep -RInE '\|\|[[:space:]]*true([[:space:]]|$)' .github/workflows scripts; then
  echo "forbidden error suppression in CI/scripts" >&2
  exit 1
fi

if grep -n '/tmp/electron' scripts/run-app.sh; then
  echo "run-app.sh contains a fixed Electron archive path" >&2
  exit 1
fi
if grep -nE '^exec .*--no-sandbox' scripts/run-app.sh; then
  echo "run-app.sh unconditionally disables the Electron sandbox" >&2
  exit 1
fi

for script in "${shell_scripts[@]}"; do
  [[ -x "$script" ]] || { echo "script is not executable: $script" >&2; exit 1; }
done

echo "shell scripts and CI workflow error propagation verified"
