#!/bin/sh
# Builds and packages the remote extension (`airgap-agent-remote`) and installs it on the remote VS Code Server. For development.
#
# Usage: `scripts/deploy-remote.sh <ssh host>`
# - The remote server must be the same commit as the local VS Code (`~/.vscode-server/cli/servers/Stable-<commit>`).
# - The local VS Code CLI path can be changed with the `CODE_CLI` environment variable.
# - Already open remote windows must be reloaded to pick up the change.
set -eu

HOST="${1:?usage: $0 <ssh-host>}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CODE_CLI="${CODE_CLI:-$(command -v code || echo '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code')}"
VSIX="$ROOT/airgap-agent-remote/ai-agent-for-airgap-env-remote.vsix"
REMOTE_VSIX="/tmp/ai-agent-for-airgap-env-remote-$$.vsix"

COMMIT="$("$CODE_CLI" --version | sed -n '2p')"
SERVER_CLI="~/.vscode-server/cli/servers/Stable-$COMMIT/server/bin/code-server"

(cd "$ROOT" && npm run package -w airgap-agent-remote)
scp -q "$VSIX" "$HOST:$REMOTE_VSIX"
ssh "$HOST" "$SERVER_CLI --install-extension '$REMOTE_VSIX' --force; rc=\$?; rm -f '$REMOTE_VSIX'; exit \$rc"
echo "remote extension installed on $HOST (server $COMMIT)"
