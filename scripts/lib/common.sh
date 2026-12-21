#!/usr/bin/env bash
# Shared helpers for Forge repository scripts. Source this file; do not run it.

# Fail fast instead of hanging on an unreachable database host.
export PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-5}"

FORGE_SCRIPTS_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
FORGE_ROOT="$(cd -- "$FORGE_SCRIPTS_DIR/.." && pwd)"

forge_info() { printf '[forge] %s\n' "$*"; }
forge_warn() { printf '[forge] warning: %s\n' "$*" >&2; }
forge_error() { printf '[forge] error: %s\n' "$*" >&2; }
forge_die() { forge_error "$*"; exit 1; }

forge_require_command() {
  local command_name="$1"
  local hint="${2:-}"
  if ! command -v "$command_name" >/dev/null 2>&1; then
    if [[ -n "$hint" ]]; then
      forge_die "required command '$command_name' was not found — $hint"
    else
      forge_die "required command '$command_name' was not found"
    fi
  fi
}

forge_node_major() {
  node -p 'Number(process.versions.node.split(".")[0])'
}

forge_require_node() {
  forge_require_command node "install Node.js 22 or newer: https://nodejs.org/"
  local major
  major="$(forge_node_major)"
  if [[ "$major" -lt 22 ]]; then
    forge_die "Node.js 22 or newer is required (found $(node --version))"
  fi
}

forge_require_pnpm() {
  forge_require_command pnpm "enable Corepack with 'corepack enable' or install pnpm 12.21.0"
}

# Resolve FORGE_STORAGE_ROOT for scripts: absolute values stay absolute,
# `apps/*` and `packages/*` are repository-rooted (matching the app), and plain
# relative values resolve under apps/web (the app's default working directory).
forge_resolve_storage_root() {
  local raw="${FORGE_STORAGE_ROOT:-apps/web/data}"
  case "$raw" in
    /*) printf '%s\n' "$raw" ;;
    apps/*|packages/*) printf '%s\n' "$FORGE_ROOT/$raw" ;;
    *) printf '%s\n' "$FORGE_ROOT/apps/web/$raw" ;;
  esac
}
