#!/usr/bin/env bash
# Run a command with variables from the repository .env file loaded.
# Exported environment variables take precedence over .env values.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
source "$SCRIPT_DIR/lib/common.sh"
# shellcheck source=lib/env.sh
source "$SCRIPT_DIR/lib/env.sh"

forge_load_env "$FORGE_ROOT"

if [[ $# -eq 0 ]]; then
  echo "usage: scripts/with-env.sh <command> [args...]" >&2
  exit 2
fi

exec "$@"
