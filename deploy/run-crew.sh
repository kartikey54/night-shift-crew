#!/bin/sh
# Example wrapper for the supervisor templates. Supervisors start with an almost empty environment,
# so this loads the secrets from a private env file and then runs the crew. It never prints them.
set -eu

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="${NIGHTSHIFT_ENV_FILE:-$REPO_DIR/.env}"

if [ -f "$ENV_FILE" ]; then
  set -a
  . "$ENV_FILE"
  set +a
fi

mkdir -p "$REPO_DIR/runs"
cd "$REPO_DIR"
exec node src/cli.ts run --config "${NIGHTSHIFT_CONFIG:-nightshift.config.json}"
