#!/usr/bin/env bash
set -euo pipefail

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tsx_bin="$repo_dir/control-plane/node_modules/.bin/tsx"
if [[ ! -x "$tsx_bin" ]]; then
  echo "Install dependencies first: (cd control-plane && npm ci)" >&2
  exit 1
fi
exec "$tsx_bin" "$repo_dir/control-plane/cli/hecatos-cli.ts" "$@"
