#!/usr/bin/env bash
# Verify that CI starts from a clean checkout without generated build artifacts.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT"

if [[ -n "$(git status --porcelain=v1 --untracked-files=all)" ]]; then
  echo "clean checkout required: git worktree is not clean" >&2
  git status --short >&2
  exit 1
fi

while IFS= read -r -d '' path; do
  echo "clean checkout required: generated artifact exists: $path" >&2
  exit 1
done < <(find packages -mindepth 2 -maxdepth 2 -type d \
  \( -name dist -o -name coverage -o -name release \) -print0)
if [[ -d dist-packages ]]; then
  echo "clean checkout required: generated artifact exists: dist-packages" >&2
  exit 1
fi

echo "clean checkout verified: no generated package artifacts"
