#!/bin/bash
set -eu
cd "$(dirname "$0")"
base=$(mktemp -d /tmp/prefix.XXXXXXXX)
trap 'rm -rf -- "$base"' EXIT
mkdir "$base"/{data,vault,config,tmp}
node=$(command -v node)
cli=$(command -v claude || true)
timeout -k 3 90 env -i PATH="$(dirname "$node"):/usr/bin:/bin" HOME="$base" TMPDIR="$base/tmp" \
 CLAUDE_CONFIG_DIR="$base/config" CLAUDE_COMMAND="$cli" CLAUDE_CODE_OAUTH_TOKEN=synthetic-local-only \
 HTTP_PROXY=http://127.0.0.1:1 HTTPS_PROXY=http://127.0.0.1:1 NO_PROXY=127.0.0.1,localhost \
 ASSISTANT_DATA_DIR="$base/data" ASSISTANT_VAULT_DIR="$base/vault" ASSISTANT_TIMEZONE=UTC \
 "$node" --experimental-test-module-mocks capture.mjs "$@"
