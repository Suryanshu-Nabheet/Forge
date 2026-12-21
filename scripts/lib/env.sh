#!/usr/bin/env bash
# Load a dotenv file into the environment without overriding variables that
# are already exported. Compatible with bash 3.2 (macOS default).
#
# Usage: forge_load_env [repo-root] [env-file]
#        forge_set_env_var <env-file> <key> <value>

forge_load_env() {
  local root="${1:-$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)}"
  local file="${2:-$root/.env}"
  [[ -f "$file" ]] || return 0

  local line key value
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"

    # Trim leading whitespace and skip blank/comment lines.
    line="${line#"${line%%[![:space:]]*}"}"
    [[ -z "$line" || "$line" == \#* ]] && continue

    # Support an optional `export KEY=VALUE` form.
    if [[ "$line" == export[[:space:]]* ]]; then
      line="${line#export}"
      line="${line#"${line%%[![:space:]]*}"}"
    fi
    [[ "$line" == *=* ]] || continue

    key="${line%%=*}"
    value="${line#*=}"
    key="${key%"${key##*[![:space:]]}"}"
    if [[ ! "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
      continue
    fi

    value="${value#"${value%%[![:space:]]*}"}"
    if [[ "$value" =~ ^\"(.*)\"$ ]]; then
      value="${BASH_REMATCH[1]}"
    elif [[ "$value" =~ ^\'(.*)\'$ ]]; then
      value="${BASH_REMATCH[1]}"
    else
      # Strip inline comments introduced by whitespace before `#` and trim
      # trailing whitespace from unquoted values.
      value="${value%%[[:space:]]#*}"
      value="${value%"${value##*[![:space:]]}"}"
    fi

    if [[ "$key" == "DATABASE_URL" ]]; then
      # Expand the $USER placeholder used by .env.example.
      value="${value//\$\{USER\}/${USER:-postgres}}"
      value="${value//\$USER/${USER:-postgres}}"
    fi

    # Existing environment variables always win.
    if [[ -z "${!key+x}" ]]; then
      export "$key=$value"
    fi
  done < "$file"
}

# Replace or append KEY=VALUE in an env file, preserving every other line.
forge_set_env_var() {
  local file="$1"
  local key="$2"
  local value="$3"
  node -e '
    const fs = require("node:fs");
    const [file, key, value] = process.argv.slice(1);
    const text = fs.readFileSync(file, "utf8").replace(/\n$/, "");
    const lines = text === "" ? [] : text.split("\n");
    const pattern = new RegExp(`^(?:export\\s+)?${key}=`);
    const next = [];
    let replaced = false;
    for (const line of lines) {
      if (pattern.test(line)) {
        if (!replaced) next.push(`${key}=${value}`);
        replaced = true;
      } else {
        next.push(line);
      }
    }
    if (!replaced) next.push(`${key}=${value}`);
    fs.writeFileSync(file, `${next.join("\n")}\n`);
  ' "$file" "$key" "$value"
}
