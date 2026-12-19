#!/bin/sh
# 원격 확장(airgap-agent-remote)을 빌드·패키징하여 원격 VS Code Server 에 설치한다. 개발용이다.
#
# 사용법: scripts/deploy-remote.sh <ssh 호스트>
# - 원격 서버는 로컬 VS Code 와 같은 커밋의 것을 사용한다 (~/.vscode-server/cli/servers/Stable-<commit>).
# - 로컬 VS Code CLI 경로는 CODE_CLI 환경변수로 바꿀 수 있다.
# - 이미 열린 원격 창에는 창을 다시 로드해야 반영된다.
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
