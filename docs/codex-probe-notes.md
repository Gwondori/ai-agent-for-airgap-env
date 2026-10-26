# Codex 탐침·실험 기록

airlock-for-codex 저장소(2026-10-23 ~ 10-24, 이후 폐기)에서 공식 Codex 확장과 Codex CLI를 조사한 기록을 옮겨 둔다. 현재 설계와 규칙은 CLAUDE.md "Codex 지원"이 기준이며, 이 문서는 그 근거다.

- 당시 이름이 그대로 남아 있다: wrapper 로그 `<로컬 데이터>/airlock-codex/logs/wrapper.log`(현재 `airlock/logs/codex-wrapper.log`), 세션 메타데이터 `<shadow>.airlock.json`(현재 `<hash>.codex.json`), 원격 codex `~/.airlock-codex/<버전>/`(현재 계획 `~/.airlock/codex/<버전>/`).
- 확장 26.1007.21434, Codex CLI 0.162.0-alpha.17.2 기준이다. 오픈소스 codex는 2026-10-23 main을 읽었다.
- 실험 2(원격 창 기본)와 3(원격 + UI 실행)은 아직 하지 않았다. Windows에서 할 때 아래 "실험" 절차를 쓴다.

## airlock과 다른 점 (탐침 전 가설)

- 공식 확장이 번들 CLI 경로를 wrapper에 넘겨주지 않는다. wrapper가 설정 파일 또는 확장 폴더 탐색으로 찾는다.
- 공식 확장에 환경변수 설정이 없다. wrapper 설정은 실행 파일 옆 JSON으로 받는다.
- 세션 cwd가 프로세스 cwd가 아니라 JSON-RPC 요청 안에 실릴 가능성이 있다. 그렇다면 wrapper는 인자 보정이 아니라 stdio 중계 중 요청 수정이 필요하다.
- 내장 툴 차단은 `[features]` 토글뿐이라 허용 목록 방식이 없다. 모르는 새 로컬 툴은 막지 못한다.
- airlock-remote(원격 exec/ripgrep/ping)와 프록시 MCP 서버는 에이전트와 무관하므로 재사용한다. 방식(복사/서브모듈)은 미정.

## 탐침 기록

(실험 결과를 여기에 정리한다. 실험 목록은 README.md 참고)

### 정적 분석: 공식 확장 26.1007.21434 (darwin-arm64), 2026-10-23

`out/extension.js`를 읽고 세운 가설이다. 실험으로 확인한다.

- 실행 인자는 `-c features.code_mode_host=true app-server --analytics-default-enabled`이다.
- CLI를 셸 없이 `child_process.spawn`으로 실행하고 `cwd` 옵션을 주지 않는다. 프로세스 cwd는 확장 호스트의 것을 물려받으므로 세션 cwd는 JSON-RPC 요청으로 전달된다고 본다.
- 환경변수는 확장 호스트 환경에 `http.proxy`(HTTP(S)_PROXY), 번들 CLI 디렉터리를 덧붙인 PATH, `RUST_LOG=warn`, `CODEX_INTERNAL_ORIGINATOR_OVERRIDE`를 더한다. `CODEX_HOME`은 로그인 셸에서 읽어 넣는 경우가 있다.
- `cliExecutable` 경로는 `codex-lsp-mcp` MCP 서버의 command(`stdio-to-uds <소켓 경로>`)에도 들어간다. wrapper가 CLI의 자식으로 한 번 더 실행된다.
- 확장은 인증 상태 조회(`getAuthStatus`, `includeToken: true`)로 ChatGPT 토큰을 stdio로 받는다. 로그 마스킹이 필요한 이유다.
- 워크스페이스 루트는 폴더 `fsPath` 중 절대경로 형태인 것만 쓴다(`file`, `vscode-remote` 모두 대상). Windows에서는 원격 폴더 fsPath가 `\home\...` 형태라 걸러질 것으로 보인다. 남는 루트가 없고 원격 폴더가 있으면 workspace storage 아래 `virtual-workspaces/<해시>` 빈 디렉터리를 만들어 루트로 쓴다.
  - 따라서 실험 3·4는 macOS와 Windows 결과가 다를 수 있다. 판단은 Windows 결과로 한다.
- Windows에는 CLI를 WSL 안에서 실행하는 모드가 있다. 켜져 있으면 다른 경로로 실행되므로 실험 중에는 끈다.

### 스모크 테스트: macOS, 2026-10-23

- 설정 파일 없이 확장 폴더 탐색으로 `bin/macos-aarch64/codex`(codex-cli 0.162.0-alpha.17.2)를 찾았다.
- `--version`과 `app-server`의 `initialize` 왕복이 정상 중계되고 종료 코드가 전달된다.

### 실험 1: 로컬 창 (macOS, 2026-10-23, 확장 26.1007.21434 / CLI 0.162.0-alpha.17.2)

- wrapper 실행은 1회다: `-c features.code_mode_host=true app-server --analytics-default-enabled`. 프로세스 cwd는 `/`이다. `stdio-to-uds`(codex-lsp-mcp) 실행은 없었다.
- 세션 cwd는 JSON-RPC 요청으로 온다. 값은 연 폴더 경로다.
  - `thread/start`: `cwd`, `runtimeWorkspaceRoots`, `permissions: ":workspace"`, `approvalPolicy: "on-request"`, `config`(`features.*` 등 덮어쓰기)
  - `turn/start`: `cwd: null`, `environments: [{environmentId: "local", cwd, runtimeWorkspaceRoots}]`, `permissions`, `approvalPolicy`
  - `config/read`·`permissionProfile/list`의 `cwd`, `hooks/list`·`plugin/installed`의 `cwds`
- 명령은 CLI가 로컬에서 실행한다(`item/started` type=commandExecution, `/bin/zsh -lc 'ls -la'`, cwd는 워크스페이스). 승인 요청(CLI→확장 요청)은 없었다.
- 확장은 `fs/readFile`, `fs/getMetadata`로 CLI 쪽 파일 시스템을 조회한다(`~/.codex/...`, `~/.codex-workspaces/...`).
- 시작 시 `experimentalFeature/enablement/set`으로 기능 토글을 전역 설정한다. 제목 생성용 ephemeral thread(`permissions: ":read-only"`, `approvalPolicy: "never"`)가 따로 시작된다.
- 마스킹: `getAuthStatus` 응답의 `authToken`은 모두 가려졌고 JWT·`sk-` 노출은 없었다. `thread/list`의 `sortKey` 값도 가려진다(마지막 단어가 `key`인 허용된 오탐).

### 발견: 공식 원격 실행 환경 (exec-server)

- CLI에 `codex exec-server` 서브커맨드가 있다([EXPERIMENTAL]). `--listen ws://IP:PORT|stdio`, WebSocket 인증(capability-token, signed-bearer-token), `--remote <URL>`로 원격 환경 등록, `forward`로 기존 WebSocket exec-server 등록을 지원한다.
- 바이너리에 `exec-server/src/remote_file_system`, `relay` 모듈이 있다. 확장에는 실행 호스트 종류 `ssh`(`ssh_websocket_v0`), `wsl`, `remote-control`이 있다.
- `turn/start`의 `environments[].environmentId`가 실행 환경을 고른다. 원격 서버에서 exec-server를 실행하고 로컬 app-server가 그 환경을 쓰게 하면 명령·파일 작업을 공식 경로로 원격에 보낼 수 있을 가능성이 있다.

### exec-server 조사 (오픈소스 codex 2026-10-23 main + 루프백 실험, macOS)

등록 서비스 없이 로컬 app-server가 exec-server에 직접 붙을 수 있다. 원격 쪽 명령 실행과 파일 작업이 공식 경로로 처리된다.

- 연결 방법 3가지 (`codex-rs/exec-server/src/environment_toml.rs`, `environment_provider.rs`)
  - `$CODEX_HOME/environments.toml`: `default`, `include_local`(기본 true), `[[environments]]`에 `id`와 `url`(ws/wss) 또는 `program`+`args`(+`env`, `cwd`) 중 하나. `program`은 셸 없이 실행하고 그 stdio로 exec-server 프로토콜을 주고받는다. 처음 쓸 때 실행된다(`pending` → 연결).
  - 환경변수 `CODEX_EXEC_SERVER_URL=ws://...`: `remote` 환경을 만들고 `local`을 빼며 기본값을 `remote`로 한다.
  - app-server 요청 `environment/add {environmentId, execServerUrl, authBearerToken?}`: ws URL만 받는다(`program` 없음).
  - 토큰은 `wss://` 또는 루프백 대상일 때만 쓸 수 있다.
- 환경 선택 (`app-server-protocol/src/protocol/v2/thread.rs`, `turn.rs`)
  - `thread/start.environments` 생략 시 기본 환경, `turn/start.environments`는 이번 턴과 이후 턴을 덮어쓴다. 목록의 첫 항목이 주 환경이다.
  - 환경이 2개 이상 붙으면 셸·이미지 툴 스키마에 `environment_id` 인자가 생겨 모델이 다른 환경(예: `local`)을 고를 수 있다.
- 원격 환경으로 가는 작업: 명령 실행(`process/start`), `apply_patch`, `AGENTS.md` 읽기, `view_image`가 모두 환경의 파일 시스템(`get_filesystem()`, 원격이면 `RemoteFileSystem`)을 쓴다.
- 로컬에 남는 작업: 확장이 직접 보내는 app-server `fs/*` 요청은 `local` 환경을 쓴다. `local`이 없으면 "local filesystem is not configured" 오류가 난다. config.toml의 MCP 서버도 로컬에서 실행된다.
- 루프백 실험 결과
  - `CODEX_EXEC_SERVER_URL` 방식: 새 스레드는 `remote` 환경을 받았고, 모델 턴의 명령이 exec-server에서 실행됐다(exec-server 로그 `process/start`, 명령 환경변수가 exec-server 쪽 값). 확장처럼 `turn/start.environments=[local]`을 보내면 `unknown turn environment id 'local'` 오류가 난다.
  - `environments.toml` `program` 방식(`codex exec-server --listen stdio`): app-server가 exec-server를 자식으로 실행해 연결했다. `include_local = true`이면 `local`도 함께 살아 있어 `fs/*`가 동작한다. 이때 기본 스레드 환경은 `[airlock, local]` 두 개다.
- wrapper에 필요한 일: `thread/start`·`turn/start`의 `environments`를 원격 환경 하나로 고정하고 `cwd`를 원격 경로로 바꾼다. `local` 환경은 확장의 `fs/*`를 위해 남겨 둔다.
- 미확인: 원격 codex 버전이 로컬 번들 CLI와 다를 때의 호환성, Windows app-server → Linux exec-server 경로 처리, NGFW 장비에서의 Linux sandbox 동작.

### 원격 실험: CM3588 WSL2 (macOS → Ubuntu 24.04 x86_64, 2026-10-23)

- 접속: `cm3588-local`(SSH 키 인증, 바로 WSL2로 들어간다). 원격에 codex가 없었다.
- 원격 바이너리: Marketplace에서 같은 확장 버전(26.1007.21434)의 linux-x64 VSIX를 받아 `extension/bin/linux-x86_64/` 전체(codex, rg, bwrap 등 438MB)를 `~/.airlock-codex/26.1007.21434/`에 복사했다. 버전은 로컬 번들과 같은 0.162.0-alpha.17.2다.
- `codex exec-server --listen stdio`는 SSH stdio로 동작하고 stdin이 닫히면 종료한다. `--exit-on-stdin-close`는 원격 등록 모드 전용이라 함께 쓰면 인자 오류가 난다.
- B. `environments.toml`의 `program = "ssh"` (임시 CODEX_HOME, 모델 호출 없음): app-server가 ssh로 원격 exec-server를 실행해 연결했다. 원격에만 있는 경로를 cwd로 둔 `thread/start`(environments=[원격])가 받아들여졌다.
- C. `environment/add` + `ssh -L` 터널 (실제 CODEX_HOME, 모델 1턴): `local`을 유지한 채 원격 환경이 추가됐다. 명령(`uname`, `pwd`)이 원격에서 실행됐고, `apply_patch`가 원격 파일을 수정했고, 원격 `AGENTS.md` 규칙이 적용됐다. 원격 Linux sandbox(`permissions: ":workspace"`)에서도 명령이 정상 실행됐다.

### 실험 4: shadow 우선 폴더 (macOS → CM3588 WSL2, 2026-10-24)

- 워크스페이스: 1번 로컬 shadow(`file://.../airlock-codex/shadow/airlock-test`), 2번 원격 폴더(`vscode-remote://ssh-remote+cm3588-local/home/gwondori/airlock-test`), 창 설정 `remote.extensionKind: {"openai.chatgpt": ["ui"]}`와 `terminal.integrated.cwd`.
- `chatgpt.cliExecutable`은 application 범위라 원격 창에서도 로컬 사용자 설정이 적용됐다. airlock의 machine 범위 설정 소실 문제는 해당하지 않는다.
- 공식 확장이 UI 쪽에서 실행되어 wrapper로 CLI를 띄웠다. 프로세스 cwd는 `/`이다.
- 세션 cwd는 shadow다: `thread/start.cwd`, `config/read`·`permissionProfile/list`의 `cwd`, `hooks/list`의 `cwds`.
- `runtimeWorkspaceRoots`(`thread/start`, `turn/start.environments`)와 `plugin/installed.cwds`에는 `[shadow, 원격 경로]`가 함께 실린다(macOS). Windows에서는 원격 경로가 빠질 것으로 본다.
- `turn/start.environments`는 `[{environmentId: "local", cwd: shadow, runtimeWorkspaceRoots: [shadow, 원격 경로]}]`다. 명령(`rg --files`, `ls -la`)은 로컬 shadow에서 실행되어 "폴더가 비어 있다"고 답했다.
- 통합 터미널은 원격 경로에서 시작했다.
- 창을 다시 열거나 원격에 연결할 때마다 확장 호스트가 재시작되어 wrapper가 짧게 여러 번 실행됐다(2분간 7회). 남은 자식 프로세스는 없었다.
- wrapper가 바꿀 값: `thread/start`의 `cwd`·`runtimeWorkspaceRoots`와 `environments` 추가, `turn/start.environments`. airlock 세션은 요청의 cwd가 shadow인지로 판별한다.

### wrapper 바꿔치기 실사용 (macOS VS Code → CM3588 WSL2, 2026-10-24)

- 구성: 실험 4 워크스페이스, 수동 세션 메타데이터, 원격 `codex exec-server --listen ws://127.0.0.1:<port> --ws-auth capability-token --ws-token-file <파일>`을 `ssh -L` 터널로 연결, 메타데이터 `authBearerToken`에 같은 토큰.
  - 토큰 확인: 토큰을 넣은 `environment/add`는 접속되고, 토큰 없이는 HTTP 오류로 거절됐다.
- 결과: "이 폴더 파일 목록 보여줘" → 원격 `AGENTS.md`, `notes.md`를 나열하고 원격 `AGENTS.md` 규칙(`PINEAPPLE`)을 따랐다. "notes.md 끝에 한 줄 추가" → 원격 파일이 수정됐다. 명령은 원격 `/bin/bash`로 원격 경로에서 실행됐다.
- 로그: `environment/add` 전송·성공 → 응답은 확장에 넘기지 않음 → `thread/start` 바꿔치기.
- 확장은 `thread/start` 응답의 환경을 받아 이후 `turn/start`에 원격 환경 id와 원격 경로를 그대로 보낸다. 그래서 `turn/start` 바꿔치기는 실제로 일어나지 않았다(안전장치로 유지).
- 제목 생성 스레드는 작업 폴더가 이미 원격 경로로 와서 바꾸지 않았고 `local` 환경에서 돌았다. 툴을 쓰지 않으므로 문제없이 제목이 생성됐다.
- 이어가기 문제 (수정 전): 창을 다시 연 뒤 이전 대화를 열면 `thread/resume.cwd`가 원격 경로로 오고, 환경은 저장되지 않아 `local`로 돌아갔다. 모델이 원격 경로 명령에 실패한 뒤 `/tmp`에서 `pwd`, `ls -la /home`을 **로컬에서 실행**하고 이전 대화 내용으로 답했다.
- 이어가기 (세션 학습 추가 후): shadow가 담긴 `config/read`로 세션을 알아 둠 → `environment/add` → `thread/resume`·`turn/start`를 원격 환경으로 바꿈 → 명령이 원격 `/bin/bash`로 실행되고 원격 파일 전체를 읽었다. 로컬 실행 명령은 없었다.
- 관측: 모델이 Codex 메모리 파일(`~/.codex/memories/MEMORY.md`, 로컬)을 셸로 찾으려 했으나 명령이 원격에서 실행되어 찾지 못한다. 로컬 전용 파일을 셸로 읽는 기능은 airlock 창에서 동작하지 않는다.

### 채팅 파일 링크 (airlock 0.1.0 실사용, macOS → CM3588 WSL2, 2026-10-24, 확장 26.1021.22027)

- 증상: Codex 답변의 파일 링크를 눌러도 열리지 않았다. Codex 로그에 `Failed to handle absolute path normalized=/home/gwondori/works/cm3588nas-bsp/Makefile`.
- 모델은 시스템 프롬프트 규칙대로 `[app.py](/abs/path/app.py:12)` 형식(절대경로, 줄 위치는 대상 안)으로 쓴다. 공백이 있으면 `<...>`로 감싼다.
- 확장의 열기(`open({path, line, column, cwd})`): 절대경로는 `Uri.file(path)`만 시도한다. 상대경로는 `cwd` 기준, 워크스페이스 폴더마다(경로에 폴더 이름이 있으면 그 뒤만 붙여서도), 끝으로 `findFiles`로 찾는다.
- 화면의 링크 판별: 대상이 `/`(`//` 제외)나 Windows 드라이브·UNC로 시작할 때만 파일 링크다. 그 외는 URL로 해석해 실패하면 웹 링크로 처리한다. 실험: 대상을 `cm3588nas-bsp/Makefile`, `cm3588nas-bsp/../../../../etc/hosts`로 바꾸자 브라우저로 열렸다. 상대경로 해석은 마크다운 링크 클릭에서는 쓰이지 않는다.
- 원격 실행 환경(`hostId: durable`)의 파일은 화면이 환경에서 읽어 로컬 사본으로 여는 경로가 있으나, 로컬 app-server 스레드(`hostId: local`)에는 쓰이지 않는다.
- `item/completed`(agentMessage)는 스트리밍으로 모은 같은 id 항목을 통째로 교체한다. 그래서 완료된 글만 바꿔도 화면에 반영된다.
- 대응: wrapper가 원격 절대경로 링크마다 로컬 대리 파일을 만들고 링크 대상을 그 절대경로로 바꾼다. airlock이 대리 파일 첫 줄의 원격 경로로 원격 파일을 연다. 원격 프로젝트 밖 `~/.bashrc`가 원격 파일로 열렸다.
- 관측: airlock 창에서 확장이 스레드 작업 폴더(원격 경로)를 로컬에서 감시하려다 5초마다 `[git-init-watcher] ... ENOENT` 경고를 남긴다. 동작에는 영향이 없다.

### Windows 10 노트북 시도 (2026-10-24, VS Code 1.143.1, 확장 26.1021.22027, 집 네트워크)

- airlock 0.1.0(win32-x64) 설치는 로컬 창에서 됐다. `\\tsclient\...`(원격 데스크톱 드라이브)에서 바로 설치하면 VS Code가 UNC 호스트 접근을 막으므로 로컬로 복사해서 설치한다.
- Claude Code는 로컬 창과 airlock 창(→ CM3588) 모두 정상 실행됐다.
- Codex wrapper: 확장 폴더 탐색으로 `bin\windows-x86_64\codex.exe`(CLI 0.164.0-alpha.11.1)를 찾아 실행했고 `initialize`·`config/read`·`thread/list`가 정상으로 오갔다. Windows에서는 확장이 `-c features.windows_sandbox_service=true`를 인자에 더한다. 프로세스 cwd는 VS Code 설치 폴더다.
- Codex 화면이 로컬 창과 airlock 창 모두에서 뜨지 않았다: "Codex could not start its user interface", 로그 `renderer_ready_timeout receivedWebviewMessage=false`(30초 동안 webview 메시지 없음). CLI와 무관하게 webview 로드 단계에서 막힌 것이다. VS Code 1.140 이후 Windows에서 Claude·Codex 사이드바 webview가 안 뜨는 보고(microsoft/vscode #339079, #341534, 이전 버전으로 내리면 회복)와 증상이 같다. 이 노트북에서는 Claude 화면은 떴다.
- Codex 로그인이 되지 않은 상태였다(`401 Unauthorized`). 화면이 떠야 로그인할 수 있다.
- 남은 확인은 회사 Windows에서 한다: Codex 화면이 뜨는 환경에서 airlock 창 E2E, Windows 경로(shadow·대리 파일 `C:/...` 링크), NAC `airlock.storageRoot`.
  - 2026-10-26 회사 Windows 11(NAC, VS Code 1.142.0)에서 확인했다. airlock 창 E2E(새 대화, 다시 연 뒤 이어가기, 파일 수정, AGENTS.md), `c:/...` 대리 파일 링크 모두 동작했다. Windows 경로 처리 수정 내용은 CLAUDE.md "Codex 지원"에 있다. NAC는 기본 위치를 막지 않아 `airlock.storageRoot`가 필요 없었다.

## 실험 절차 (당시 README)

각 실험 전에 `wrapper.log`를 비우거나 옮겨 두면 읽기 쉽다. 패널을 연 직후와 새 대화를 시작한 뒤를 나눠 확인한다.

### 실험 1: 로컬 창 (기준)

로컬 폴더를 열고 Codex 패널에서 새 대화로 간단한 질문을 한다.

### 실험 2: 원격 창 기본 상태

`chatgpt.cliExecutable`이 원격 창에서 어떻게 해석되는지 본다. 이 상태에서 Codex는 원격 확장 호스트에서 실행되므로 Windows 경로를 받은 원격 쪽이 실패할 수 있다. 로컬 `wrapper.log`에 기록이 생기는지, Codex 출력 패널에 어떤 오류가 나는지 남긴다.

### 실험 3: 원격 폴더 + UI 실행

아래 워크스페이스 파일을 로컬에 만들어 연다. 원격 폴더 하나만 두고 Codex를 로컬(UI) 확장 호스트에서 실행시킨다.

```json
{
    "folders": [
        { "name": "<원격폴더명>", "uri": "vscode-remote://ssh-remote+<호스트>/<원격 절대경로>" }
    ],
    "remoteAuthority": "ssh-remote+<호스트>",
    "settings": {
        "remote.extensionKind": { "openai.chatgpt": ["ui"] }
    }
}
```

### 실험 4: shadow 우선 폴더

로컬 빈 폴더(shadow)를 첫 번째, 원격 폴더를 두 번째로 둔다. airlock for Claude Code에서 채택한 방식이다.

```json
{
    "folders": [
        { "name": "<원격폴더명> (Codex)", "uri": "file:///C:/Users/<사용자>/AppData/Local/Temp/Home/airlock-codex/shadow/<이름>" },
        { "name": "<원격폴더명>", "uri": "vscode-remote://ssh-remote+<호스트>/<원격 절대경로>" }
    ],
    "remoteAuthority": "ssh-remote+<호스트>",
    "settings": {
        "remote.extensionKind": { "openai.chatgpt": ["ui"] },
        "terminal.integrated.cwd": "<원격 절대경로>"
    }
}
```

`remote.extensionKind`는 사용자 설정에 넣지 않는다. 넣으면 모든 원격 창에서 Codex가 로컬로 옮겨진다.

### 확인할 것

| 질문 | 볼 곳 |
|---|---|
| wrapper가 어떤 인자로 몇 번 실행되는가 (app-server 외에 `stdio-to-uds` 등 서브커맨드가 있는가) | `==== invocation ====` 블록 |
| 프로세스 cwd는 무엇인가 (실험 3에서 spawn 자체가 실패하는가) | `cwd =`, Codex 출력 패널 |
| 스레드·대화 시작 요청에 cwd가 실려 오는가, 어떤 값인가 (원격 경로/shadow 경로/`virtual-workspaces` 경로) | `ext->cli` 줄의 `params.cwd` 등 |
| 확장이 sandbox·approval·config를 요청으로 덮어쓰는가 | `ext->cli`의 시작·설정 관련 요청 |
| 워크스페이스 두 번째 폴더가 요청에 나타나는가 (`--add-dir`에 해당하는 것) | `ext->cli` 전체 |
| CLI가 shell·apply_patch를 로컬에서 실행하려 하는가 | `cli->ext`의 실행·승인 알림 |
| MCP 서버 목록과 상태가 어떻게 오가는가 | `ext->cli`, `cli->ext` |
