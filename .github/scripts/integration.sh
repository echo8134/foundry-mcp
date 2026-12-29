#!/usr/bin/env bash
set -euo pipefail

: "${FOUNDRY_MAIN:?Set the path to Foundry 14 main.mjs}"
: "${FOUNDRY_SEED:?Set the path to the offline test data directory}"
export FOUNDRY_WORLD=mcp-test
export FOUNDRY_URL=http://localhost:31099
export FOUNDRY_USER=Gamemaster
export FOUNDRY_PASSWORD="${FOUNDRY_PASSWORD:-}"
unset FOUNDRY_MCP_MODULE_DIR
if curl -sS --max-time 2 "$FOUNDRY_URL/api/status" >/dev/null 2>&1; then
  echo "The test port is already in use" >&2
  exit 1
fi

data=$(mktemp -d)
cleanup() {
  if [[ -n ${server:-} ]]; then
    kill "$server" 2>/dev/null || true
    wait "$server" || true
  fi
  rm -rf -- "$data"
}
trap cleanup EXIT
mkdir -p "$data"/{Config,Data/{worlds,systems,modules}}
cp "$FOUNDRY_SEED/Config/license.json" "$data/Config/"
cp -RL "$FOUNDRY_SEED/Data/worlds/mcp-test" "$data/Data/worlds/"
cp -RL "$FOUNDRY_SEED/Data/systems/dnd5e" "$data/Data/systems/"
python3 .github/scripts/package.py "$data/build"
unzip -q "$data/build/module.zip" -d "$data/Data/modules/foundry-mcp"

node "$FOUNDRY_MAIN" --dataPath="$data" --world="$FOUNDRY_WORLD" --port=31099 --noupnp >"$data/server.log" 2>&1 &
server=$!
for attempt in {1..90}; do
  if ! kill -0 "$server" 2>/dev/null; then
    echo "Foundry exited before the test world was ready" >&2
    exit 1
  fi
  if curl -fs --max-time 2 "$FOUNDRY_URL/api/status" | jq -e '.active and .world == "mcp-test"' >/dev/null; then
    npm run e2e
    exit 0
  fi
  sleep 1
done
echo "Foundry did not start the mcp-test world" >&2
exit 1
