# AI Agent for Airgap Env

폐쇄망 원격 서버를 VS Code Remote-SSH로 열었을 때, **공식 Claude Code·Codex 확장과 CLI를 원격에서 그대로 실행**하고, 원격에서 필요한 인터넷 연결은 로컬 확장을 거쳐 허용한 도메인으로만 내보내는 VS Code 확장.

전신은 Airlock(`local.airlock`)이다. Airlock은 공식 확장과 CLI를 로컬에서 실행하고 파일·명령 작업만 원격으로 프록시했다(shadow 워크스페이스, wrapper, 프록시 MCP, Codex exec-server). 2026-12-19 이 방식을 버리고 원격 CLI 방식으로 전환했다. 옛 설계와 실험 기록은 [docs/legacy/](docs/legacy/)에 있다(코드는 커밋 `8c9de2f`).

## 상태

- 전환 작업은 `remote-cli` 브랜치에서 한다. `main`은 아직 Airlock 0.1.x다.
- 지금 있는 것: 새 이름의 확장 뼈대, 옛 Airlock 강제 확인과 설정 정리, 원격 확장 자동 설치, 처음 실행 마법사, Claude·Codex 대화 기록 이전, 원격 호스트의 옛 Airlock 흔적 정리. 마법사는 사용자가 실제 창에서 눌러 확인했다(2026-12-20). Codex 이전은 격리 인스턴스에서 자동으로 확인했다(2026-12-20).
- 0.1.6(2026-12-21): 원격 창에서만 동작, 옮기기 전 Claude 보관 기간 경고, 로컬 백업 옵션. 아직 클릭 시험 전이다.
- 0.1.7(2026-12-22): 인터넷 중계(폐쇄망 감지, 켜기·끄기, 원격 서버 다시 시작). 사용자가 격리 인스턴스에서 켜기 → 끄기 → 창 다시 로드 → 다시 켜기를 눌러 확인했다.
- 0.1.8(2026-12-23): 중계 터널 규약 2(로그인 시간 초과 수정), 기본 중계 목록을 확장에 두고 사용자 추가 설정(`airgapAgent.relay.additionalDomains`), 닿지 못한 도메인 묶음 알림과 마법사 목록. 중계를 거쳐 Claude·Codex 로그인과 대화를 사용자가 확인했다.
- 0.1.9(2026-12-24): 마법사에 원격 Claude Code·Codex 설치 단계(확장별 [Install]·[Don't Use]). 폐쇄망을 흉내 낸 원격에서 설치·업데이트와 마법사의 설치, [Don't Use], 자동 띄우기를 사용자가 눌러 확인했다.
- 0.1.10(2026-12-24): 확장을 지울 때 이 확장이 쓴 Remote-SSH 프록시 설정을 지우는 제거 훅(`vscode:uninstall`). 격리 인스턴스에서 지우기 → 다시 시작(설정 정리) → 다시 설치 → [Turn On](재시작 없이)을 사용자가 눌러 확인했다.
- 남은 일은 "다음 단계" 참고.
- 주석과 문서는 지금은 한국어로 쓴다. Marketplace에 올리기 전에 한꺼번에 영어로 바꾼다(사용자 결정, 2026-12-20).

## 결정 사항 (2026-12-19)

- 공식 확장과 CLI는 원격 확장 호스트에서 실행한다. **공식 확장과 CLI는 한 바이트도 수정하지 않는다.** UI와 업데이트는 공식 확장 그대로다.
- 대화 기록과 로그인 정보는 원격에 둔다. 회사 보안 정책상 허용됨을 사용자가 확인했다.
- 원격의 인터넷은 로컬 확장을 거쳐 허용한 도메인으로만 내보낸다.
- 기존 사용자의 로컬 대화 기록은 원격으로 옮긴다: 사용자에게 묻기 → 이전 → 검증(원격에서 다시 읽어 바이트 비교) → 로컬 원본 삭제. 두 곳에 남기지 않는다. Codex 기록도 같은 방식으로 옮긴다.
- 옛 Airlock 확장이 설치돼 있으면 새 확장은 다른 일을 하지 않고 제거를 요구한다(강제).
- 처음 실행할 때 할 일(옛 확장 제거, 대화 이전)은 눈에 띄는 마법사로 보여 준다(사용자 요청). "처음"은 새 확장이 실행될 때를 말한다.
- 허락 구분(사용자 승인)
  - 묻지 않고 하고 알리는 일: 옛 세션 목록 복사, 옛 wrapper 설정과 `AIRLOCK_*` 정리, 원격 확장 설치·업데이트·중복 정리.
  - 물어야 하는 일: 옛 Airlock 제거, 창 다시 로드, 대화 이전(한 번 동의하면 이전 → 검증 → 로컬 삭제까지 한다), 원격 인터넷 중계, 공식 확장 원격 설치, 원격의 옛 흔적 정리, 로컬 wrapper 파일 삭제.
- 원격의 옛 흔적(`airlock-remote` 확장, `~/.airlock/codex`)도 지운다(2026-12-20 사용자 요청). 마법사의 원격 정리 단계에서 확인을 받고 한다.

## 결정 사항 (2026-12-21)

- 확장은 원격 창에서만 동작한다. 로컬 창에서는 `airgapAgent.openSetup`만 등록하고, 누르면 원격 창에서 쓰라고 안내한다. 옛 Airlock 확인, 설정 정리, 마법사, 대화 이전 모두 원격 창에서만 한다.
- **Claude 설정을 따른다.** 이 확장은 Claude 설정(`cleanupPeriodDays` 등)을 쓰지 않는다. Claude가 자기 설정대로 움직이게 두고, 우리는 옮기고 이어 주기만 한다(사용자: "Claude CLI Wrapping 형태", "claude 설정에 따라 움직였으면").
  - 옮길 대화 중 원격 CLI가 시작할 때 지울 만큼 오래된 것이 있으면 경고하고, 설정 파일을 열어 주기만 한다. 원래 수정 시각은 그대로 둔다.
- 로컬 백업은 옵션이고 기본은 끔. 켜면 로컬 사본을 지우기 전에 백업 폴더로 복사해 확인한다.
  - 설정 `airgapAgent.migration.backup.enabled`(기본 false), `airgapAgent.migration.backup.folder`(기본 ""). 둘 다 `application` 범위다(원격 창에서 machine 범위 사용자 설정이 이상하게 보이는 문제 때문). 폴더는 PC마다 다르므로 `ignoreSync`.
  - 폴더가 비었으면 처음 옮길 때 폴더 선택 창을 띄우고 설정에 저장한다. 고르지 않거나 쓸 수 없으면 옮기지 않는다. `~`는 홈으로 펼치고, 절대경로가 아니면 옮기지 않고 알린다.
  - 구성: `<폴더>/<호스트>/<원격 경로 구간...>/claude|codex/<원래 상대 경로>`. 이름은 맥·Windows 모두에서 쓸 수 있게 바꾼다(`safeNameSegment`).
- 로컬은 맥과 Windows를 모두 고려한다.
- 인터넷 중계(0.1.7에서 구현, "인터넷 중계" 절 참고)
  - Remote-SSH 호스트별 `remote.SSH.httpProxy`·`remote.SSH.httpsProxy`(객체형)를 확장이 쓰고, 사용자는 마법사에서 [Turn On]만 누른다. 호스트별로 켠다.
  - 터미널은 서버 환경으로 자동 포함된다. 목록 밖 도메인은 원격에서 직접 연결하고 도메인당 한 번 알린다.
  - 사용자 원칙: 쓰기 위해 이것저것 설정해야 하는 일은 없어야 한다. 특수한 환경이면 설정을 건드려 동작하게 한다.
  - 데이터는 포트 전달 터널(`asExternalUri`)로 보내고, 명령 채널은 준비할 때만 쓴다(아래 관문 시험 0b).

## 결정 사항 (2026-12-22)

- 인터넷 중계는 묻지 않고 켜지 않는다. 켜려면 원격 서버와 SSH 세션을 다시 시작해야 해서 터미널·빌드·같은 호스트의 다른 창이 끊기고, 폐쇄망에 통로를 여는 보안 결정이며, 인터넷이 되는 원격에는 필요 없기 때문이다. 모든 호스트(`*`)에 미리 넣는 기본값도 쓰지 않는다.
- 대신 원격이 인터넷에 직접 닿지 않으면(폐쇄망) 마법사의 중계 단계를 꼭 할 일로 두고 켤 때까지 실행마다 띄운다. 켤 때 확인 창은 한 번만 띄운다("Turn On and Restart"). 인터넷이 되거나 이미 다른 프록시를 쓰는 호스트는 선택으로 조용히 둔다. 사용자가 [Don't Use Relay]를 누르거나 끈 호스트는 다시 권하지 않는다(사용자 승인).

## 이름

| 항목 | 값 |
|---|---|
| 표시 이름 | "AI Agent for Airgap Env" (원격: "AI Agent for Airgap Env (Remote)") |
| 확장 ID | `local.ai-agent-for-airgap-env`, `local.ai-agent-for-airgap-env-remote` |
| 명령 접두사 | `airgapAgent.*`, `airgapAgentRemote.*` (명령 팔레트 분류 "Airgap Agent") |
| 저장소 | Gitea `Public/ai-agent-for-airgap-env` (옛 이름 `airlock-for-ai-agent`, `airlock-for-claude-code` 주소는 넘어감) |

- VS Code Marketplace에 올릴 예정이다. publisher는 Marketplace에 등록한 ID로 바꿔야 한다(`local`은 쓸 수 없음). 아직 정하지 않았다.
- 확장 ID가 옛 Airlock과 다르므로 VS Code는 새 확장으로 설치한다. 옛 확장의 저장소는 새 확장이 파일로 직접 읽는다.

## 구성 (모노레포)

| 디렉터리 | 역할 |
|---|---|
| `airgap-agent/` | 로컬(UI) 확장. 옛 Airlock 확인·정리, 원격 확장 설치, 공식 확장 원격 설치, 처음 실행 마법사, 대화 기록 이전, 인터넷 중계(PC 쪽 연결 묶음과 설정) |
| `airgap-agent-remote/` | 원격(workspace) 확장. 버전 확인(`ping`), 설치 상태 확인(`inventory`, 원격 공식 확장 포함), Claude 대화 기록 위치와 보관 기간(`claudeLocation`), 수정 시각 지정(`claudeSetModifiedTimes`), Codex 홈·CLI 위치(`codexLocation`)와 색인(`codexIndex`), 옛 Airlock 흔적 조사·정리(`legacyRemoteData`, `cleanLegacyRemoteData`), 인터넷 중계 프록시와 원격 서버 다시 시작(`relay*`) |
| `airgap-agent-common/` | 두 확장이 공유하는 코드(로거 `airgap-agent-common/logger`, 원격 명령 계약 `airgap-agent-common/remote`·`airgap-agent-common/claude-code`·`airgap-agent-common/codex`·`airgap-agent-common/legacy`, 공식 Codex CLI 위치 `airgap-agent-common/codex-cli`, app-server 클라이언트 `airgap-agent-common/codex-app-server`). TS 소스로 참조되어 각 확장에 번들된다 |
| `scripts/` | 빌드(`build-extension.mjs`), 패키징(`bundle.mjs`: 원격 확장 vsix를 로컬 확장의 `resources/`에 넣음), 원격 개발 설치(`deploy-remote.sh`), 아이콘(`render-icons.mjs`), 버전(`set-version.mjs`) |
| `docs/legacy/` | 옛 Airlock 문서와 실험 기록 |

- 루트 npm workspaces로 묶는다. 개발 도구(TypeScript, esbuild, vitest, vsce, 타입)는 루트에만 두고 각 패키지는 런타임 의존성만 가진다. `tsconfig`는 루트 `tsconfig.base.json`을 확장한다.
- 확장 소스 배치: 한 에이전트 전용 코드는 `src/claude-code/`, `src/codex/` 아래에 두고, 공용 도메인은 `src/` 바로 아래에 둔다(`legacy`, `setup`, `official`, `relay`, `wizard`). 여러 도메인이 같이 쓰는 함수는 `src/core/`에 둔다(`extensions`: 확장 제거, `files`: JSON 원자적 쓰기, `remote`: 원격 폴더 비교·호스트 이름표, `migration`: Claude·Codex 이전이 같이 쓰는 검증·잠금·끝난 기록·원격 파일 쓰기, `sync`: globalState 설정 동기화 키 모으기). 원격 확장의 `src/core/process`는 프로세스 표 읽기(Linux `/proc`, 그 밖은 `ps`, 상태·부모·그룹·인자)이고, 인터넷 중계의 서버 끄기와 옛 Airlock exec-server 찾기가 같이 쓴다.
- 도메인 안은 `model`(타입) → `service`(순수 함수) → `adapter`(VS Code·파일 I/O) → `controller`(흐름·UI) 순으로 의존한다.

## 관문 시험 (2026-12-19)

원격 CM3588 WSL2(Ubuntu 24.04, glibc 2.39, x86_64, sudo 없음). sudo 없이 `unshare -rn`으로 네트워크를 격리하고, SSH 역방향 포워딩(`-R`)으로 원격 Unix 소켓 → 로컬 CONNECT 프록시를 연결했다.

- 공식 확장 번들 CLI 2.1.352(linux-x64)가 원격에서 실행된다. 격리 상태에서 프록시 없이는 아무 데도 접속하지 못한다(DNS 실패).
- `HTTPS_PROXY`(환경변수, 또는 `CLAUDE_CONFIG_DIR/settings.json`의 `env`)만으로 api.anthropic.com에 도달한다(요청당 약 250ms). 프록시 URL의 Basic 인증 정보는 CLI가 보낸다. CLI가 실행하는 `git`(github.com)은 보내지 않았다.
- 처음 실행 때 접속한 도메인: api.anthropic.com, downloads.claude.ai, github.com(git).
- 남은 확인: 원격 로그인, 옮긴 대화 이어 가기(옛 `mcp__airlock__*` 툴 호출이 남아 있음), Codex 인터넷 연결. 회사 Ubuntu 14.04(glibc 2.19)에서 공식 CLI 실행 여부는 미확인.
- 시험 대상 호스트: `~/.ssh/config`의 `cm3588-local`(192.168.71.200)과 `cm3588-ext`(외부 주소)는 같은 WSL2다. `cm3588-local`은 2026-12-19에는 이 맥에서 "No route to host"였고 2026-12-20에는 접속됐다.

## 옛 Airlock 처리 (`airgap-agent/src/legacy/`)

- 원격 창이 시작할 때마다(`LegacyGuard.start`) 옛 확장(이름이 `airlock`이고 판별 명령 `airlock.attach`를 가진 확장)이 있는지 본다. 있으면 다른 기능은 시작하지 않고 마법사 ① 단계로 제거를 요구한다. 상태는 `status()`와 `onDidChange`로 마법사에 알린다. 실행 중에 설치·제거돼도(`extensions.onDidChange`) 다시 판단한다.
  - 제거한 확장은 창을 다시 열 때까지 `vscode.extensions.all`에 남는다. 그래서 이 창에서 제거한 ID를 따로 기억해 제거된 것으로 본다.
  - 강제하는 이유: 옛 확장은 로컬 창이 열릴 때마다 wrapper 설정을 되돌리고, 원격 창마다 자동 attach하며, `extensions.onDidChange` 때도 Codex 설정을 다시 쓴다(옛 코드 확인). 다른 창이나 프로필에 남은 옛 확장도 설정을 되돌릴 수 있다.
- 설정 정리(묻지 않고 하고 알린다, 0.1.6부터 원격 창에서만. 원격 창의 UI 확장이 machine 범위 설정을 제대로 지우는지는 아직 확인하지 않았다): 옛 wrapper를 가리키는 `claudeCode.claudeProcessWrapper`·`chatgpt.cliExecutable`을 지우고, `claudeCode.environmentVariables`에서 `AIRLOCK_CLI_PATH`·`AIRLOCK_LOG_DIR`·`AIRLOCK_LOG_LEVEL`을 뺀다. wrapper 판별은 파일 이름(`airlock-wrapper`, `airlock-codex-wrapper`, Windows는 `.exe`·대소문자 무시)으로 한다.
  - 사용자가 원래 쓰던 CLI 경로(`AIRLOCK_CLI_PATH`, Codex wrapper 설정 `airlock-codex-wrapper.json`의 `cliPath`)는 설정으로 되돌리지 않고 알리기만 한다. 이 설정들에 로컬 경로가 남으면 원격 창의 공식 확장이 시작되지 않는다(원격 공식 확장 로그에서 `spawn /Users/.../airlock-wrapper ENOENT` 확인).
  - 설정이 바뀔 때마다 다시 정리한다. 정리가 바꾼 설정이 다시 변경 이벤트를 부르므로 정리는 차례로 돌린다. 같은 값에서 실패한 설정은 다시 쓰지 않는다.
  - 이 창에서 지운 설정이 다시 옛 값을 가지면 다른 창·프로필에 옛 확장이 남았다고 본다(마법사 ①에 경고, 상태 표시줄 "Old Airlock elsewhere"). 실패해서 남은 설정은 "되돌아옴"으로 보지 않는다.
  - 정리한 내용은 globalState `airgapAgent.legacySettingsReport`에 남겨 창을 다시 연 뒤에도 마법사 ②에 보여 준다.
- 옛 세션 목록 보존: 옛 저장소의 세션 메타데이터(`shadows/<hash>.json`)를 새 확장 저장소의 `legacy-sessions.json`에 복사한다. 옛 확장을 제거하면 VS Code가 옛 저장소를 지우기 때문이다. 제거 전에, 그리고 시작할 때마다 합친다.
  - 옛 저장소 위치: `airlock.storageRoot`(남아 있으면) → `<globalStorage 상위>/local.airlock`(VS Code는 소문자 ID로 만든다).
  - 메타데이터가 없어져도 shadow 이름은 `sha256("<remoteAuthority>\n<remotePath>")` 16진수 앞 16자라 다시 계산할 수 있다(확인: `ssh-remote+cm3588-local` + `/home/gwondori/works/clearfog-bsp` → `dce23cdc646c2e1e`). 대화 기록 안에는 원격 호스트·경로가 남아 있지 않다(확인).
- 원격의 옛 흔적 정리(마법사의 원격 정리 단계, 원격 창에서만): 원격 확장이 준비되면 `inventory`의 옛 원격 확장 목록과 `legacyRemoteData`로 남은 것을 확인한다.
  - 옛 `airlock-remote`는 `activationEvents`가 비어 있어 자기 명령이 호출될 때만 켜진다. 그 명령은 옛 로컬 Airlock만 부르므로 남아도 충돌하지는 않는다.
  - `~/.airlock/codex`: `<확장 버전>/<플랫폼>/codex` 번들(cm3588에 3개 버전, 1.33GB)과 `run/<확장 호스트 pid>.pid`(내용은 exec-server pid).
  - 주인 확장 호스트가 끝나도 exec-server는 부모가 init(1)으로 바뀐 채 계속 돌았다(cm3588에서 4일 12시간, 2026-12-20 확인).
  - 정리 순서(`cleanLegacyRemoteData`)
    1. Linux는 `/proc`에서 실행 파일이 `~/.airlock/codex` 아래이고 인자에 `exec-server`가 있는 프로세스를 찾는다. 주인은 pid 파일 이름으로 보고, pid 파일이 없으면 부모 pid로 본다(1이면 주인 없음). 다른 OS는 pid 파일만 보고, 살아 있으면 사용 중으로 본다.
    2. 주인이 살아 있는 서버가 있으면 다른 창이나 PC가 쓰는 중이므로 아무것도 지우지 않는다.
    3. 주인 없는 서버는 SIGTERM, 3초 안에 끝나지 않으면 SIGKILL. 좀비(`Z`)는 끝난 것으로 본다.
    4. `~/.airlock/codex`를 지우고, `~/.airlock`은 비었을 때만 지운다. 지울 경로는 원격 홈으로 정하며 요청으로 받지 않는다.
    5. 여기까지 성공하면 로컬 확장이 `airlock-remote`를 제거한다(`workbench.extensions.uninstallExtension`). 제거한 확장은 창을 다시 열 때까지 원격 확장 목록에 남으므로 따로 기억한다.
  - 같은 원격 계정을 다른 PC가 옛 Airlock으로 쓰면 그 PC가 동작하지 않으므로 확인 창에서 알린다. 옛 Airlock이 다시 붙으면 다시 설치할 수 있다.
- 하지 않는 것(사용자 동의 필요, 미구현): 로컬 wrapper 파일 삭제(같은 PC의 다른 VS Code 설치가 같은 위치를 쓸 수 있음).

## 원격 확장 설치 (`airgap-agent/src/setup/`, `airgap-agent-remote/`)

- 원격 창이 열리면 묻지 않고 설치·업데이트한다. 로컬 확장 vsix 안의 `resources/remote.vsix`와 `resources/remote.json`(`version`, `id`, 패키징할 때 manifest에서 만듦)을 쓴다.
- 확인 순서: 확장 ID별 명령 `<ID>.inventory`(자기 버전, 같은 이름의 다른 ID 확장 목록, 옛 `airlock-remote` 목록, 원격 공식 확장 목록 `official`, 등록하지 못한 공용 명령) → 없으면 `airgapAgentRemote.ping`. 원격 확장 호스트가 늦게 뜰 수 있어 여러 번 시도한다.
- 같은 이름의 다른 ID 확장(중복 설치)은 제거하고 다시 로드를 안내한다. 공용 명령은 먼저 등록한 확장이 응답하므로 오래된 쪽이 응답하는 문제가 있었다(옛 Airlock에서 확인).
- 옛 `airlock-remote`는 로그만 남긴다.
- 원격 명령 계약 버전 `REMOTE_PROTOCOL_VERSION`은 8이다(2: 대화 기록 이전, 3: 옛 Airlock 흔적 조사·정리, 4: Codex 대화 기록 이전, 5: Claude 대화 보관 기간, 6: 인터넷 중계, 7: 중계 터널 규약 2, 8: 원격 공식 확장 목록). 원격 기능을 쓰기 전에 `waitForRemoteExtension`으로 원격 확장이 이 버전 이상이 될 때까지 최대 150초 기다린다.
- 실행 중인 원격 확장의 계약 버전이 낮으면 확장 버전이 같아도 다시 설치한다(버전을 올리지 않은 개발 빌드). 실행 중인 원격 확장은 창을 다시 열어야 바뀐다.

## 공식 확장 원격 설치 (`airgap-agent/src/official/`)

- 원격 확장의 `inventory`가 원격 확장 호스트의 공식 확장(`anthropic.claude-code`, `openai.chatgpt`, ID 대소문자 무시)과 버전을 알려 준다. 마법사는 원격 확장이 응답한 뒤에만 이 단계를 판단하고, 창이 포커스를 받거나 마법사를 열 때 다시 묻는다.
- [Install]: `workbench.extensions.installExtension`에 확장 ID와 `{ enable: true }`를 넘긴다. Extensions 보기의 설치와 같은 길이다.
  - VS Code가 원격 서버에서 Marketplace 설치를 먼저 해 보고, 닿지 않으면(Download·Gallery·Internal 등 오류) PC가 받아 VSIX로 원격에 올린다("VS Code·공식 확장 동작 기록"). 사용자 설정은 필요 없다.
  - 명령이 끝나면 1초마다 10번 `inventory`로 원격에 보이는지 확인한다. 보이지 않으면 Extensions 보기의 "Install in SSH: <호스트>"를 안내한다. 사용자가 진행 알림에서 취소하면 오류로 보지 않는다.
  - 업데이트는 VS Code에 맡긴다(자동 업데이트, [Update] 버튼). 업데이트도 같은 대비책을 탄다.
- 할 일 판단(사용자 요청: "Optional 단계라도 모든 단계가 중요한 이상 항상 Setup 창이 떠야", 2026-12-24)
  - 원격에 없는 공식 확장은 꼭 할 일이다. 마법사를 자동으로 띄우고 상태 표시줄에 "Install <이름>"을 띄운다.
  - [Don't Use]: 그 확장은 모든 호스트에서 다시 권하지 않는다. globalState `airgapAgent.official.notUsed`(소문자 ID 목록, 설정 동기화)에 남긴다. [Install]을 누르면 그 표시를 푼다.
  - 쓰지 않음으로 골랐어도, 옮길 대화 카드가 그 확장을 기다리면(Codex 이전에는 원격 Codex가 필요) 다시 할 일로 보고 [Don't Use]를 감춘다.
  - 옛 Airlock이 남아 막힌 동안은 기다림으로 둔다.
- `setKeysForSync`는 동기화 키 목록을 통째로 바꾼다. 그래서 도메인마다 부르지 않고 `src/core/sync`(`syncGlobalState`)에 모아 한 번에 등록한다(중계의 `airgapAgent.relay.*` 키와 같이).
- E2E(2026-12-24, 격리 인스턴스 → `cm3588-local`의 따로 설치한 서버). 원격 서버의 프록시를 모든 연결에 502를 주는 기록용 프록시로 바꿔 폐쇄망을 흉내 냈다(원격 서버가 시도한 곳: `marketplace.visualstudio.com`, `www.vscode-unpkg.net`, `main.vscode-cdn.net` 등).
  - Extensions 보기의 설치: Claude 약 30초, Codex 약 1분 43초. renderer 로그에 "Downloading the '...' extension locally and install"이 남았다.

    | 구간 | Claude(풀면 342MB) | Codex(풀면 1.3GB, 18,526개 파일) |
    |---|---|---|
    | 원격 서버 시도 실패 | 0.02초 | 기록 안 함 |
    | PC에서 받기·서명 확인 | 약 5초 | 약 8초 |
    | 원격으로 올리기 | 약 18초 | 약 47초 |
    | 원격에서 풀기 | 약 6초 | 약 46초 |

  - Install Specific Version(2.1.355) → [Update]: 29초. 업데이트 뒤 고정(pinned)이 풀렸다.
  - 마법사(사용자가 누름): 둘 다 없음 → 자동으로 뜸 → 둘 다 [Install] → 설치됨. Extensions 보기에서 둘을 지우고 다시 로드 → Claude [Install] → 다시 로드 → Codex만 없음 → 자동으로 뜸 → Codex [Don't Use] → 다시 로드 → 할 일이 없어 뜨지 않음.

## Claude 대화 기록 이전 규칙 (`airgap-agent/src/claude-code/migration/`)

- 대화 기록 폴더 이름: 작업 폴더 경로의 영숫자가 아닌 UTF-16 글자를 하나씩 `-`로 바꾼다. 200자를 넘으면 앞 200자 + `-` + Java 문자열 해시(31 곱 누적, 32비트, 절댓값, 36진수)다 (CLI 2.1.352에서 실행해 확인).
- 폴더 구성: `<세션 id>.jsonl`(대화 하나), `<세션 id>/subagents/*.jsonl|*.meta.json`, `<세션 id>/subagents/model-calls/calls.jsonl.record`, `<세션 id>/tool-results/`, `memory/`.
- cwd는 `"cwd":"<경로>"`(공백 없음, JSON 문자열 인코딩) 형태로 최상위와 중첩 객체에 들어 있다. 바이트 단위로 이 토큰만 바꾼다. 실제 기록(118MB, 49,141줄)에서 27,923개를 92ms에 바꿨고 다른 바이트는 그대로였다.
- 옛 로컬 위치: `<CLAUDE_CONFIG_DIR 또는 ~/.claude>/projects/<shadow 경로의 이름표>/`. 옮길 곳: 원격 `<CLAUDE_CONFIG_DIR 또는 ~/.claude>/projects/<원격 프로젝트 경로의 이름표>/`.
- `~/.claude/history.jsonl`(입력 기록)에는 airlock 대화가 없었다(확장에서 보낸 입력은 남지 않는 것으로 보임).
- 찾기(`ClaudeMigration.findLocal`): 로컬 설정 디렉터리(`claudeCode.environmentVariables`의 `CLAUDE_CONFIG_DIR` → 환경변수 → `~/.claude`)의 `projects/` 아래에서 이름이 `-shadows-<16hex>`로 끝나는 폴더. 옛 세션 목록(`legacy-sessions.json`)으로 원래 원격 폴더를 알아낸다. 목록에 없으면 그 원격 폴더를 연 창에서 shadow 이름을 다시 계산해 알아본다.
- 원격 위치는 원격 확장 명령 `airgapAgentRemote.claudeLocation`으로 받는다(원격 설정·환경변수의 `CLAUDE_CONFIG_DIR`, 작업 폴더 realpath). 원격 파일은 `vscode.workspace.fs`와 `vscode-remote://` URI로 쓰므로 그 원격을 연 창에서만 옮길 수 있다.
- 파일마다(`ClaudeMigration.move`): 계획 때 크기·수정 시각 기록 → 읽기 → cwd 바꾸기 → sha256.
  - 원격에 같은 이름이 있으면, 내용이 같으면 `present`, 다르면 `conflict`(로컬에 남긴다).
  - 없으면 `<이름>.airgap-upload`로 쓰고 덮어쓰기 없이 이름을 바꾼 뒤, 다시 읽어 해시를 비교한다.
- 수정 시각은 `vscode.workspace.fs`로 지정할 수 없어서 원격 확장 명령 `airgapAgentRemote.claudeSetModifiedTimes`로 되돌린다. 이 명령은 `<configDir>/projects/` 아래 파일만 바꾼다.
- 로컬 사본은 원격 확인(`moved`·`present`)이 끝나고, 로컬 파일이 계획 때와 같을 때만(`isUnchanged`) 지운다. 그사이 바뀐 파일은 `changed`로 남긴다. 빈 폴더도 정리한다.
- 같은 PC의 여러 창이 같은 폴더를 동시에 옮기지 않도록 `<globalStorage>/locks/<16자>.lock`을 `wx`로 만든다. 1시간이 지난 잠금은 버려진 것으로 본다. 실패가 없으면 `claude-migration.json`에 끝난 폴더를 기록한다.
- 검증·잠금·끝난 기록·원격 파일 쓰기는 Codex 이전과 같이 `airgap-agent/src/core/migration/`의 것을 쓴다.
- 보관 기간(`ClaudeLocation.retention`): 원격 CLI는 시작할 때 수정 시각이 `cleanupPeriodDays`(기본 30일, 0은 거절)보다 오래된 대화를 지운다(CLI 2.1.353 실행 파일 문구). 원격 확장이 설정 파일을 읽기만 해서 알려 준다.
  - 우선순위: managed(`managed-settings.d/*.json` 이름 역순 → `managed-settings.json`) > `<프로젝트>/.claude/settings.local.json` > `<프로젝트>/.claude/settings.json` > `<configDir>/settings.json` > 기본 30. 1 이상의 정수만 받는다.
  - managed 위치: Linux `/etc/claude-code`, macOS `/Library/Application Support/ClaudeCode`, Windows `C:\Program Files\ClaudeCode`. 서버에서 내려오는 관리 설정은 볼 수 없다.
  - 마법사는 옮기기 전에 오래된 대화 수(`expiredConversationCount`, 최상위 `.jsonl`)를 세어, 있으면 [Move Anyway]·[Open Claude Code Settings]를 묻는다. managed면 관리자만 바꿀 수 있다고 알리고 [Move Anyway]만 둔다. 설정 파일이 없으면 그 경로의 제목 없는 문서로 열어, 사용자가 저장하면 만들어진다. 읽지 못하면 막지 않는다.
- 백업(`MoveOptions.backupRoot`, `backupLocalFile`): 지우기 직전에 원본 바이트를 복사하고 다시 읽어 해시를 비교한 뒤 수정 시각을 맞춘다. 다른 볼륨이어도 되도록 이름 바꾸기 대신 복사한다. 같은 이름이 있으면 내용이 같을 때만 그대로 쓰고, 다르면 `a.1.jsonl`처럼 번호를 붙인다. 백업에 실패한 파일은 지우지 않고 `failed`로 둔다.
- E2E(2026-12-19, 격리 인스턴스 → `cm3588-ext`, 실제 기록의 사본): 52개 파일 145MB를 23초에 옮겼다. 따로 검증한 결과, 해시 52개가 일치했고 수정 시각이 유지됐다(2ms 이내). 임시 파일과 남은 로컬 파일은 없었고, cwd 34,416개가 바뀌었다.

## 처음 실행 마법사 (`airgap-agent/src/wizard/`)

- 웹뷰 패널 "Airgap Agent Setup"(원격 창에서만). 명령 `Airgap Agent: Open Setup`(`airgapAgent.openSetup`, 확장의 유일한 명령)이나 상태 표시줄 항목으로 다시 연다. CSP는 nonce로 허용하고, 데이터는 `textContent`로만 넣는다.
- 단계
  1. 옛 Airlock 제거(버튼): 제거하기 직전에 옛 세션 목록을 한 번 더 복사한다.
  2. 설정 정리(자동): 정리한 설정, 실패한 설정, 되돌리지 않은 CLI 경로를 보여 준다.
  3. 창 다시 로드(버튼): 옛 Airlock 워크스페이스 창(shadow `file` 폴더와 원격 폴더를 함께 연 창)이면 원격 폴더만 다시 연다.
  4. 공식 확장 설치(원격 창에서 원격 확장이 응답한 뒤): 원격 호스트에 Claude Code(`anthropic.claude-code`)·Codex(`openai.chatgpt`)가 있는지 줄마다 보여 주고 [Install]·[Don't Use]. 규칙은 "공식 확장 원격 설치" 절.
  5. 대화 이전: 원래 원격 폴더(shadow 이름)마다 카드 하나에 Claude Code와 Codex 줄(대화 수, 크기, 마지막 사용, 상태)을 함께 보여 주고, 버튼 하나로 둘 다 차례로 옮긴다(사용자 요청, 2026-12-20). 새 창은 띄우지 않고 한 창에서 끝낸다(사용자 요청, 2026-12-20). 버튼은 폴더에 따라 다르다.
     - 이 창의 원격 폴더(`moveHere`), 또는 이 창과 연결 이름이 같은 호스트의 다른 폴더(`moveOnThisHost`): [Move Now]. 원격 파일은 그 호스트에 연결된 창이면 어느 창에서든 쓸 수 있으므로 폴더를 열지 않고 옮긴다.
     - 같은 경로인데 호스트 이름만 다름(예: `cm3588-local`과 `cm3588-ext`): 확인을 받고 [Move to <호스트>].
     - 다른 호스트(`openAndMove`): [Open Here and Move]. 이 창에서 그 폴더를 열고(창의 폴더가 바뀐다) `pending-move.json`으로 이어서 옮긴다. 이 창에서 옮기는 중이면 이 버튼을 감춘다(창이 바뀌면 끊긴다). 열러 가는 동안은 모든 버튼을 감추고, 15초 뒤에도 창이 그대로면(저장 안 한 파일 등으로 취소) 되살린다.
     - 원격에 원래 폴더가 없으면(지웠거나 이름을 바꿈) "not found" 확인 창 → [Move Anyway]면 그 경로로 옮긴다. 폴더는 만들지 않는다. 대화 기록은 경로로 찾으므로 그 경로에 폴더가 다시 생기면 보인다. 취소하면 로컬에 남긴다. FileNotFound만 "없음"으로 보고, 연결 오류 등은 그대로 진행해 실제 오류가 드러나게 한다. 원격 확장은 realpath가 실패하면 받은 경로를 쓴다.
     - 옮기기 전 확인 순서(`prepareMove`): 원격 폴더 있음 → 원격 확장 준비(계약 5) → Claude 보관 기간 → 백업 폴더. 확인하는 동안 카드를 옮기는 중(0%)으로 두어 버튼을 감추고, 사용자가 취소하면 전 상태로 되돌린다. 확인에서 막히면(폴더 없음 취소 제외) 이유를 카드에 남긴다.
     - 한 줄이 실패해도 다른 줄은 옮긴다. 다시 누르면 남은 줄만 옮긴다. 옮기는 중에는 카드의 버튼을 감춘다.
  6. 원격 호스트의 옛 Airlock 정리(원격 창에서 남은 것이 있을 때만): 남은 확장, `~/.airlock/codex`와 크기, 멈출 서버 수를 보여 주고 [Clean Up] → 확인 창. 사용 중이면 경고만 한다.
  7. 인터넷 중계(Remote-SSH 창에서만): 상태와 [Turn On]·[Don't Use Relay]·[Turn Off]·[Restart Remote Server]·[Use Another Port]·[Edit Relay List]. 규칙은 "인터넷 중계" 절.
- 단계 번호는 보이는 단계에만 차례로 매긴다. 원격 정리처럼 조건이 맞을 때만 보이는 단계가 빠지면 뒤 단계 번호가 당겨진다. 아래 날짜 붙은 시험 기록의 번호는 그때 번호다.
- 자동으로 띄우기: VS Code 실행마다 한 번, 포커스를 가진 창에서, 할 일(옛 확장 제거, 원격에 없는 공식 확장, 남은 대화, 원격 정리, 폐쇄망 호스트의 중계)이 있을 때만 띄운다.
  - 그 창에서 창을 바꾸지 않고 할 수 있는 일([Move Now], [Move to <호스트>], 공식 확장 설치, 원격 정리)이 있으면 다른 창이 이미 띄웠어도 그 창에서 한 번 띄운다. 처음에는 실행마다 한 번만 띄웠는데, 로컬 창이 먼저 띄우면 원격 창에서 안 떠 사용자가 찾지 못했다.
  - 할 일은 나중에 생길 수 있다(원격 확인은 원격 확장이 준비된 뒤). 그래서 할 일이 있을 때만 그 창의 판단을 끝낸다.
  - 창마다 `<globalStorage>/windows/<창 ID>.alive`를 60초마다 갱신하고, 창이 닫히면 지운다. 3분 안에 갱신된 다른 창이 없으면 새 실행으로 본다.
  - `setup-shown`을 `wx`로 만든 창이 띄운다. 파일에는 만든 창의 ID를 적고, 새 실행에서 그 창이 살아 있지 않으면 지운다. 만든 시각으로 판단하던 때는 빠르게 다시 시작하면 마법사가 뜨지 않았다.
- 폴더를 바꿔 이어 옮기기: `pending-move.json`({id, folder, requestedAt}, 10분 동안 유효). 그 원격 폴더를 연 창이 시작되거나 포커스를 받으면 이어서 옮긴다.
- 미루면 다음 VS Code 실행 때 다시 뜬다. 상태 표시줄에는 남은 일(옛 Airlock 제거, 다시 로드, 옮길 대화 수, 설치할 공식 확장, 다른 창의 옛 Airlock)을 보여 준다.
- 격리 인스턴스에서 확인한 것
  - 2026-12-19: 자동 띄우기(첫 창은 띄우고, 같은 실행의 두 번째 창은 띄우지 않고, 다시 시작하면 다시 띄운다), 설정 정리와 "되돌아옴" 감지, `pending-move.json` 이어받기와 원격 이전.
  - 2026-12-20 사용자가 직접 누름: Remove → Reload → ②의 "Settings (JSON)에서 지우라"는 안내대로 직접 지운 뒤 다음 실행에서 Done → alpha [Open & Move](10개 파일) → beta [Open & Move](`cm3588-local`로 접속, 충돌 1개는 로컬에 남김) → gamma(출처 정보 없음)를 그 폴더 창에서 알아보고 [Move] → ⑤ [Clean Up](서버 1개 멈춤, 1.33GB 삭제, `airlock-remote` 제거).
  - 검증: 다시 만든 원본에서 계산한 기대값과 원격 파일의 해시·수정 시각이 모두 일치했다(충돌 파일 제외). 로컬에 남은 충돌 파일은 원본 그대로였다.
  - 2026-12-20 사용자가 직접 누름(Claude·Codex 카드, 한 창): 로컬 창에서 delta(`cm3588-ext`) [Open Here and Move] → 같은 창이 delta로 바뀌어 옮김 → epsilon(`cm3588-local`) [Open Here and Move] → 같은 창이 epsilon으로 바뀌어 옮김 → zeta(같은 호스트, 원격에 폴더 없음) [Move Now] → 확인 창 → [Move Anyway]로 옮김(폴더는 만들지 않음). 실패했던 alpha의 Codex도 다시 눌러 옮겼다(원격에 공식 Codex 확장을 깐 뒤, 창을 다시 열지 않고).
  - 검증: 해시·수정 시각·cwd·Codex 색인이 모두 맞았고, 로컬에는 옛 Airlock 대화가 아닌 것만 남았다.
  - 2026-12-20 사용자가 직접 누름(0.1.5, 로컬 Codex 목록 정리 포함): `cm3588-local:codex-eta` 창에서 theta(같은 호스트) [Move Now] → eta(출처 `cm3588-ext`) [Move to cm3588-local] → 확인 → 옮김. 이어서 옛 Airlock 워크스페이스 창(theta)에서 ③ [Reopen Remote Folder] → 같은 창이 원격 theta 폴더로 다시 열리고 마법사가 자동으로 뜸 → 새로 넣은 theta 대화 [Move Now].
  - 검증: 원격 해시·수정 시각·cwd·Codex 색인(이름 포함)이 기대값과 맞았다. 로컬 대화 파일, 로컬 `state_5.sqlite`의 행, `session_index.jsonl`의 이름 줄이 모두 지워졌고, 옛 Airlock 대화가 아닌 것은 그대로였다.
  - 아직 누르지 않은 것: ⑤ [Try Again], 저장 안 한 파일이 있을 때 [Open Here and Move] 취소.

## Codex 대화 기록 이전 규칙 (`airgap-agent/src/codex/migration/`, `airgap-agent-remote/src/codex/`)

- Codex는 CLI가 실행된 컴퓨터의 `CODEX_HOME`(기본 `~/.codex`)에 대화를 저장한다. 옛 Airlock은 공식 확장을 로컬로 끌어왔으므로 대화가 로컬에 있다. 원격 `~/.airlock/codex`의 exec-server는 명령만 실행했고 대화를 저장하지 않았다.
- 구성: `sessions/<년>/<월>/<일>/rollout-<시각>-<thread id>.jsonl[.zst]`, 보관한 대화는 `archived_sessions/rollout-*.jsonl[.zst]`(날짜 폴더 없음). 색인은 `state_5.sqlite`의 `threads` 표, 이름은 `session_index.jsonl`(`{"id","thread_name","updated_at"}`, 마지막 줄을 쓴다).
- 옛 Airlock 대화 판별(`readRolloutHeader`, 최대 500줄): 첫 `world_state` 줄의 `payload.state.environments.environments` 키가 `airlock-<16hex>`(shadow 이름)다. thread id는 첫 줄 `session_meta.payload.id`다. 로컬 환경만 있는 대화와 초기 개발판 대화(키 `airlock-cm3588-airlock-test` 등)는 옮기지 않는다.
- cwd: macOS·Linux의 옛 대화는 이미 원격 경로다. Windows의 옛 대화는 작업 폴더 값(`session_meta`, `turn_context`, `thread_settings_applied`)이 Windows shadow 경로(`C:\...\shadows\<key>`)이고, 환경 cwd는 원격 경로다. key가 든 줄의 JSON 문자열만 바이트 단위로 훑어, `...[\\/]shadows[\\/]<key>`로 시작하는 값을 원격 경로로 바꾼다. 드라이브 문자 대소문자, 8.3 짧은 이름, `\\?\` 접두사도 받고, 나머지 `\`는 `/`로 바꾼다.
- `.zst`: 바꿀 값이 없으면 원래 바이트를 그대로 올린다. 바꿨으면 압축을 푼 `.jsonl`로 올린다(Codex는 둘 다 읽는다). 압축은 `zlib`의 zstd로 푼다. zstd가 없는 Node(VS Code 1.94의 Node 20 등)에서는 `.zst` 대화를 찾지 않는다.
- 원격 위치(`airgapAgentRemote.codexLocation`): Codex 홈은 공식 확장과 같은 규칙으로 정한다.
  1. 확장 호스트 환경변수 `CODEX_HOME`.
  2. 원격이고 WSL이 아니며 셸이 csh·fish·pwsh 등이 아니면 로그인 셸 `$SHELL -l -i -c`(3초)로 `CODEX_HOME`과 HOME을 읽는다. `CODEX_HOME`이 없으면 셸 HOME 기준으로 정한다.
  3. `~/.codex`.
  - CLI는 원격 공식 Codex 확장(`openai.chatgpt`)의 `chatgpt.cliExecutable` → 번들 `bin/<os>-<arch>/codex` 순이다. 공식 확장이 없으면 Codex 이전은 "Codex is not installed on the remote host" 안내로 멈춘다. 같은 카드의 Claude 이전은 계속한다.
- 색인(`airgapAgentRemote.codexIndex`): rollout만 옮기면 Codex 목록에 나오지 않는다(`backfill_state`가 complete라 다시 훑지 않는다). 원격 확장이 공식 CLI를 `app-server`로 잠깐 실행해 아래를 한다.
  1. 파일 수정 시각을 원래 값으로 되돌린다. 목록의 updatedAt이 이 값이다.
  2. `thread/read`(includeTurns false)로 읽는다. 읽을 때 색인을 고친다. 이름이 있으면 `thread/name/set`을 보낸다.
  3. 사이드바와 같은 `thread/list`(`useStateDbOnly`, `includedThreadIds`, 보관·보관 안 함 둘 다, sourceKinds 전부, modelProviders `[]`)로 색인에 있는지 확인한다.
  - 같은 thread id가 다른 경로로 이미 있으면(`existingPath`) 이번에 올린 파일을 지우고 `conflict`로 로컬에 남긴다.
- 순서(`CodexMigration.move`): 잠금 → 원격 위치 → 대화마다 올리고 다시 읽어 비교(`present`·`conflict`는 압축을 푼 내용으로 판단) → 색인 → 로컬 파일이 계획 때와 같으면 로컬 Codex로 삭제 → 실패가 없으면 `codex-migration.json`에 기록.
- 색인용 app-server도 시작할 때 `auth.json`으로 토큰 갱신과 모델 목록 요청을 한다(인터넷). 갱신에 성공하면 `auth.json`을 고쳐 쓴다. 공식 확장이 창마다 띄우는 app-server와 같은 동작이다. 폐쇄망에서는 실패해도 색인에는 영향이 없다(2026-12-20, 4월 토큰으로 갱신 실패, `auth.json` 그대로).
- 로컬 사본 삭제(`deleteLocalCopies`): 파일만 지우면 로컬 `state_5.sqlite`에 대화가 남아 로컬 Codex 사이드바(`useStateDbOnly`)에 열리지 않는 대화로 계속 나온다(2026-12-20 확인). 그래서 로컬 공식 CLI를 app-server로 실행해 `thread/delete`로 지운다.
  - 로컬 CLI 찾는 순서(`findLocalCli`): `chatgpt.cliExecutable`(옛 wrapper 제외) → 이 창의 로컬 확장 호스트에서 실행 중인 `openai.chatgpt` → 확장 설치 폴더(`path.dirname(context.extensionPath)`)의 `openai.chatgpt-*` 중 `.obsolete`에 없는 가장 높은 버전. 원격 창에서는 공식 확장이 원격에서 실행되므로 세 번째로 찾는다. 실행할 수 있는 첫 번째를 쓴다.
  - 지우기 전에 `thread/read`로 Codex가 아는 경로를 받아, 지울 파일과 같은 파일인지 장치 번호·inode로 비교한다. Codex는 심볼릭 링크를 푼 경로를, 압축 대화는 `.zst`를 뺀 이름으로 알려 주기 때문이다. `thread/delete`는 Codex가 아는 경로의 파일을 지우므로, 다른 파일(같은 ID의 복사본)이면 쓰지 않고 파일만 지운다.
  - CLI가 없거나 시작하지 못하면 파일만 지운다(로그에 남긴다). `thread/delete`가 실패하거나 지운 뒤에도 파일이 남으면 직접 지운다.
  - app-server 탐침(2026-12-20, CLI 0.179, 깨끗한 홈): `thread/delete`는 보관 여부와 관계없이 파일, `threads` 행, `session_index.jsonl`의 이름 줄을 지운다. 파일이 이미 없으면 행만 지운다. 모르는 ID는 오류 -32600 "no rollout found for thread id". `thread/archive`는 내용을 바꾸지 않고 `archived_sessions`로 옮긴다. 앞서 본 "must be in archived sessions directory"는 Codex 홈을 통째로 복사해 DB의 절대경로가 어긋났기 때문이었다.
  - `backfill_state.last_watermark`에 지운 파일 경로가 남을 수 있지만 훑기 위치 표시일 뿐이다.
- Codex는 대화(rollout)를 기간으로 지우지 않는다. 기간 정리는 memories(stage-1 outputs)에만 있다. 그래서 보관 기간 경고는 Claude만 한다.
- 공식 확장의 사이드바·기록 목록은 `currentAccountOnly`를 쓰지 않는다. 일부 기능(`activeAppServerScreens` 등)만 쓰므로, 원격에서 다른 계정으로 로그인하면 그 기능에서 빠질 수 있다(로그인 시험 때 확인).
- E2E(2026-12-20, 격리 인스턴스 → `cm3588-local`, 원격 서버는 `remote.SSH.serverInstallPath`로 따로 설치, 원격 `~/.codex`는 백업 후 복원). 실제 대화의 사본을 시험 폴더 경로로 바꿔 썼다.
  - alpha(원격에 공식 Codex 확장 없음): Claude 1개는 옮겨지고, Codex는 안내 문구로 멈췄다.
  - beta(Windows 흉내, `.zst`): shadow 경로 85개를 바꿔 `.jsonl`로 올렸다. Windows 경로로 바꾸기 전 원본과 바이트까지 같았다.
  - gamma(옛 세션 정보 없음, 그 폴더 창에서 알아봄): Claude 1개와 Codex 2개(보관 1개)를 옮겼다. `.zst`는 해시가 같았다.
  - 원격 CLI의 사이드바 요청에 이름, cwd, updatedAt(=원래 수정 시각)이 맞게 나왔다. 보관 대화는 보관 목록에 나왔다. 수정 시각 5개가 모두 그대로였다. 옛 Airlock 대화가 아닌 것은 로컬에 남았다.
  - 로컬 목록 정리(0.1.5, 격리 인스턴스에 로컬 `openai.chatgpt`를 깔아 둠): 로그에 확장 설치 폴더에서 찾은 CLI와 "removed N moved Codex chat(s) from the local Codex history"가 남았고, 로컬 `threads`에는 옛 Airlock 대화가 아닌 1개만 남았다.

## 인터넷 중계 (`airgap-agent/src/relay/`, `airgap-agent-remote/src/relay/`, 계약 `airgap-agent-common/relay`)

- 구성: 원격 서버는 Remote-SSH 호스트별 프록시 설정으로 `http_proxy`·`https_proxy=http://127.0.0.1:<포트>`를 받고 시작한다. 원격 확장이 그 포트에서 HTTP 프록시(CONNECT, 일반 HTTP)를 연다. 허용 목록의 요청은 포트 전달 터널로 PC에 넘기고, 나머지는 원격에서 직접 연결한다.
- 허용 목록 = 확장 코드의 기본 목록(`BUILT_IN_RELAY_DOMAINS`) + 사용자 설정 `airgapAgent.relay.additionalDomains`(기본 빈 목록, `*.도메인`·`:포트` 가능). 기본 목록을 설정 기본값으로 두지 않는 이유: 사용자가 항목 하나를 더하면 VS Code가 기본값 전체를 사용자 설정으로 복사해 기본 목록 업데이트가 반영되지 않는다(사용자 요청: 설정에서 추가할 수 있게, 2026-12-23).
  - 기본 목록: `api.anthropic.com`, `claude.ai`, `platform.claude.com`, `console.anthropic.com`, `downloads.claude.ai`, `mcp-proxy.anthropic.com`(claude.ai 커넥터), `chatgpt.com`, `ab.chatgpt.com`, `auth.openai.com`, `api.openai.com`, `chat.openai.com`, `*.oaiusercontent.com`(Codex 기본 플러그인, 지역별 `sdmntpr<지역>` 이름).
  - 넣지 않는 것(사용자 승인): Claude CLI 사용 기록 전송 `http-intake.logs.us5.datadoghq.com`, 원격 VS Code Server 자체 통신(`default.exp-tas.com`, `exp.individual.githubcopilot.com`, `mobile.events.data.microsoft.com`, `github.com`). 없어도 동작한다.
- 닿지 못한 도메인: 목록 밖이라 원격에서 직접 연결했는데 실패하면 로컬이 이 창의 목록(최대 50)에 모으고, 처음 받은 뒤 5초 동안 더 모아 아직 알리지 않은 것만 알림 하나로 알린다([Show in Setup]·[Don't Show Again]). 알린 도메인은 globalState에 남겨 다시 알리지 않는다. 폐쇄망에서는 창을 열자마자 VS Code 자체 통신 등이 여럿 실패하므로 도메인마다 알리지 않는다. 마법사의 중계 단계는 중계하는 동안 그 목록과 도메인별 [Relay](사용자 설정에 더함), 접어 둔 "Relay list"(기본·사용자 목록)를 보여 준다.
- 터널: 원격 확장이 127.0.0.1의 임의 포트를 `asExternalUri`로 연다. PC는 그리로 연결 4개를 미리 열어 두고(토큰 확인) 요청마다 하나씩 쓴다. PC가 허용 목록을 다시 확인하고 목적지에 연결한다.
  - 규약 2(`RELAY_WIRE_VERSION`, 0.1.8): VS Code 터널은 PC 쪽 닫힘을 원격에 전하지 않는다("VS Code·공식 확장 동작 기록"). 그래서 원격이 `open`을 보내면 PC는 바로 `accepted`로 답하고, 원격은 3초 안에 답이 없거나 `bye`를 받으면 그 연결을 버리고 다른 연결로 다시 해 본다(최대 4번). 연결된 뒤 데이터는 틀(종류 1바이트 data·end·reset + 길이 4바이트)로 주고받는다. 터널 연결은 원격만 닫는다. PC는 놀던 연결을 10분마다 정리할 때 `bye`를 쓰고 원격이 닫기를 기다린다(10초 뒤 강제로 닫음).
  - 규약 1에서는 서버가 응답하고 먼저 닫으면(로그인 토큰 교환의 400 응답 등) 원격이 응답을 받지 못해 Claude 로그인이 30초 시간 초과됐고, PC가 정리한 대기 연결을 원격이 모르고 써서 `auth.openai.com`이 20초 시간 초과됐다.
- 포트: 사용자마다 다른 고정 포트(20000~29999에서 uid % 10000부터, 임시 포트 구간 제외)를 쓰고, 원격 확장 저장소의 `relay.json`(`port`, `off`)에 기록한다. 같은 서버의 창마다 확장 호스트가 있으므로 먼저 연 창이 받고(serving) 나머지는 기다린다(standby). 다른 프로그램이 쓰면 conflict → [Use Another Port]. Linux에서는 `/proc/net/tcp`로 연결한 쪽 uid를 확인해 다른 사용자를 막는다.
- 폐쇄망 감지: 꺼져 있으면 원격이 허용 목록에서 와일드카드가 아닌 도메인(최대 4개)에 직접 TCP 연결해 본다(3초, 결과는 60초 동안 다시 씀). 모두 실패(blocked)하면 마법사의 중계 단계를 꼭 할 일로 두고([Turn On]·[Don't Use Relay]) 상태 표시줄에 "Turn on relay"를 띄운다. 인터넷이 되거나(direct), 원격 서버가 이 중계가 아닌 프록시를 받았거나(proxy), 모르면 선택으로 둔다. 끄거나 [Don't Use Relay]를 누른 호스트는 `airgapAgent.relay.declined`(설정 동기화)에 남겨 다시 권하지 않는다.
- 켜기: 원격이 포트를 정한다. 원격 서버가 이미 그 포트로 시작했으면 바로 켠다. 아니면 확인 창을 한 번 띄우고, 동의하면 사용자 설정의 `remote.SSH.httpProxy`·`httpsProxy`(객체형, 호스트 키)에 쓴 뒤 원격 서버를 다시 시작한다. 취소하면 설정을 건드리지 않는다. 다시 시작하면 창이 다시 로드되며 마법사가 닫히므로, 다시 연결된 뒤 마법사를 다시 열어 결과를 보여 준다(`airgapAgent.relay.reopenSetup`, 10분).
- 끄기: 이 확장이 쓴 값만 지운다. 원격은 그 포트를 `relay.json`의 `off`로 남기고, 원격 서버를 다시 시작할 때까지(창만 다시 로드해도) 그 포트를 열어 모두 직접 연결한다. 열지 않으면 원격 프로그램이 닫힌 포트로 연결하다 실패한다. 그사이 다시 켜면 같은 포트를 써서 재시작 없이 켠다.
- 사용자가 Remote-SSH 프록시 설정을 다른 값으로 바꿨으면 overridden으로 보고 건드리지 않는다. 모든 호스트에 쓰던 문자열 값은 `*` 키로 옮겨 다른 호스트가 그대로 쓰게 한다.
- 켠 기록(globalState `airgapAgent.relay.hosts`)이 있어도 그 호스트의 프록시 설정이 http·https 모두 없으면 꺼진 것으로 본다. 확장을 지우면 제거 훅이 설정을 지우지만 VS Code는 globalState를 지우지 않으므로, 다시 설치했을 때 이렇게 보인다. 원격 서버가 이미 그 포트로 떠 있으면 [Turn On]은 확인 창과 재시작 없이 켠다.
- 제거 정리(`airgap-agent/src/uninstall.ts` → `dist/uninstall.js`, `src/relay/uninstall.ts`)
  - 확장을 지우면 이 확장이 쓴 `remote.SSH.httpProxy`·`httpsProxy` 값이 남아, 원격 서버가 다음에 시작할 때도 아무도 받지 않는 포트를 프록시로 받는다. 원격 확장이 남아 있으면 15초 뒤 직접 연결로 넘어가지만(`ATTACH_WAIT_MS`), 원격 확장까지 없으면 원격 프로그램의 인터넷 연결이 모두 실패한다.
  - 실행 중인 확장이 확장 설치 폴더의 `relay-cleanup.json`(`{entries:[{userDir, host, url}]}`)에 켠 호스트를 남긴다. 활성화될 때(로컬 창 포함)와 켠 기록이 바뀔 때 합치기만 한다. 제거 훅은 사용자 데이터 폴더 위치를 받지 못하므로 `globalStorageUri`의 두 단계 위(`<userData>/User`)를 적어 둔다.
  - 훅은 자기 폴더와 같은 ID의 다른 버전 폴더(`<id>-<숫자...>`, 원격 확장 `<id>-remote-*` 제외)의 기록을 합치고, 그 폴더의 `settings.json`과 `profiles/*/settings.json`에서 값이 정확히 같은 (호스트, URL) 항목만 지운다. 호스트가 남지 않으면 설정 자체를 지운다. 사용자가 바꾼 값, 다른 호스트, 주석·서식은 그대로 둔다(`jsonc-parser`의 `modify`). 파일은 제자리에 써서 심볼릭 링크를 지킨다. 읽지 못하거나 JSON이 깨진 파일은 건드리지 않는다.
  - 원격의 `relay.json`과 원격 확장은 지우지 않는다. 원격 확장은 PC 확장이 없으면 직접 연결로 동작한다.
  - E2E(2026-12-24, 격리 인스턴스 → `cm3588-local`, 사용자가 누름): 중계를 켠 상태에서 Extensions 보기로 제거 → 인스턴스 종료 → 다시 띄움. 공유 프로세스 로그에 "Running post uninstall script"와 "post-uninstall removed remote.SSH.httpProxy (cm3588-local), remote.SSH.httpsProxy (cm3588-local) from .../settings.json"이 남았고(0.18초), 설정 파일에서는 그 두 항목만 빠졌다. 확장 폴더 4개(0.1.7~0.1.10)와 globalStorage는 지워지고 globalState는 남았다. 원격 확장은 15초 뒤 직접 연결로 넘어갔다. vsix를 다시 설치하자 처음 판단이 이 상태를 켜짐으로 보고 원격에 붙은 문제가 있어 고쳤고, 고친 뒤에는 Off로 보이고 [Turn On]이 재시작 없이 켜졌다.
- 원격 서버 다시 시작(`airgapAgentRemote.relayRestartServer`, `planServerStop`): 확장 호스트의 부모가 `server-main.js`일 때만 한다. 서버, 같은 설치의 CLI(`command-shell`: 서버의 조상 CLI와 실행 파일이 같거나 `--cli-data-dir`가 서버 실행 파일을 품음), CLI를 띄운 SSH 세션의 프로세스 그룹을 SIGTERM으로 끈다(이 확장 호스트가 든 그룹은 마지막). pid·그룹 0과 1은 절대 끄지 않고(`kill(-1)`은 보낼 수 있는 모든 프로세스에 간다), 그룹이 0·1인 시스템 프로세스(WSL의 `/init` 등)는 설치 스크립트 셸로 보지 않는다. 로컬은 2초 뒤 창을 다시 로드하고, Remote-SSH가 새 설정으로 설치 스크립트를 다시 돌린다. 이유는 "VS Code·공식 확장 동작 기록"의 Remote-SSH 서버 다시 시작 항목.
- E2E(2026-12-22, 격리 인스턴스 → `cm3588-local`의 따로 설치한 서버, 사용자가 누름). cm3588은 인터넷이 되므로 허용 목록의 와일드카드가 아닌 항목을 `airgap-probe.invalid` 하나로 두어 폐쇄망을 흉내 냈다. 0.1.8부터는 기본 목록이 늘 들어가므로 이 방법으로는 흉내 낼 수 없다.
  - 창을 다시 로드하자 ⑥이 꼭 할 일로 자동 표시 → [Turn On] → 확인 창 한 번 → 약 5초 뒤 on. 원격 서버 환경에 `https_proxy=http://127.0.0.1:21000/`가 들어갔고, 옛 서버·CLI·SSH 세션은 꺼졌다.
  - 원격에서 `api.anthropic.com` CONNECT는 PC의 격리 인스턴스 확장 호스트가 연결했다(lsof). 목록 밖 `example.com`은 원격에서 직접 200, 이름이 없는 목록 밖 도메인은 502와 알림.
  - [Turn Off] → 창만 다시 로드(원격이 21000을 직접 연결로 다시 엶) → [Turn On]은 확인 창 없이 같은 포트로 켜졌다. 새 포트(21001)가 필요한 켜기는 다시 시작한 뒤 마법사가 다시 열렸다.
  - 실제 `~/.vscode-server`의 서버와 공유 agent host는 그대로였다.
- E2E(2026-12-23, 0.1.8, 같은 환경, 사용자가 누름)
  - 원격 재현(계정 없이): 격리한 `HOME`·`CLAUDE_CONFIG_DIR`로 `claude auth login --console`을 띄우고 가짜 코드로 콜백을 부르면, 직접 연결·원격 단순 프록시·SSH `-R`은 0.3~0.4초에 "HTTP 400", 규약 1 중계는 30초 시간 초과였다. 규약 2에서는 0.37초 "HTTP 400". curl `--http1.1 -H "Connection: close"`도 0.38초에 400(규약 1은 멈춤). 동시 12개 요청 모두 0.5초 안.
  - 실제 Claude Code 로그인(구독)과 대화, Codex 로그인(Sign in with ChatGPT)과 대화가 됐다. 원격 로그의 경로: 맥을 거침 `api.anthropic.com`·`platform.claude.com`·`chatgpt.com`·`auth.openai.com`·`ab.chatgpt.com`·`chat.openai.com`, 원격에서 직접 `mcp-proxy.anthropic.com`(이후 기본 목록에 넣음)·datadog·`sdmntpr*.oaiusercontent.com`(이후 기본 목록에 넣음)·VS Code 자체 통신.
  - 없는 도메인 3개로 실패를 만들자 알림 하나에 묶여 나왔고, [Show in Setup] → ⑥에 3개와 [Relay] → 누른 도메인이 "Added by you"로 옮겨 갔다.
  - 창을 다시 로드하지 않고 13분 뒤(대기 연결 정리 10분이 지난 뒤) 요청 6개를 차례로 보내자 모두 0.3~0.4초에 응답했다(죽은 연결을 써서 3초를 기다린 요청이 없었다).
- 남은 일: PC 쪽 상위 프록시(`http.proxy`·PAC) 따르기, 같은 원격 계정을 다른 PC가 중계 없이 쓸 때의 처리(먼저 다시 연결한 쪽 환경으로 서버가 뜬다).

## 인터넷 중계 관문 시험 (2026-12-21)

격리 인스턴스 → `cm3588-local`(`serverInstallPath`로 따로 설치한 서버). 원격에 기록용 프록시(`proxylog`, 18080)를 두고 시험했다.

- 0a, Remote-SSH 호스트별 프록시 설정: 원격 서버의 모든 프로세스에 들어갔다. 확장 호스트(`--useHostProxy=false`), Codex app-server, 확장이 띄운 Claude CLI, 터미널(`echo $https_proxy` → `http://127.0.0.1:18080/`) 모두.
  - CLI는 소문자 `https_proxy`(끝에 `/`)를 따랐다. CLI가 실행하는 git은 `git@github.com`(ssh)도 시도하며 이것은 프록시를 거치지 않는다.
  - 접속한 도메인
    - Claude: `api.anthropic.com`, `platform.claude.com`, `http-intake.logs.us5.datadoghq.com`
    - Codex: `chatgpt.com`, `auth.openai.com`, `ab.chatgpt.com`, `chat.openai.com`
    - VS Code: `default.exp-tas.com`, `exp.individual.githubcopilot.com`, `mobile.events.data.microsoft.com`
- 0b, 통로 비교(탐침 확장). 비교 기준인 SSH 자체 속도는 올리기 26.5MB/s, 받기 14.8MB/s다.

  | 항목 | 명령 채널 | 포트 전달 터널(`asExternalUri`) |
  |---|---|---|
  | 왕복 지연 p50 | 약 55ms(최소 9.5) | 8.7ms |
  | 로컬→원격(내려받기 방향) | 3.49MB/s, 8개 동시 15.85MB/s | 33.5MB/s |
  | 원격→로컬 | 0.62MB/s, 8개 동시 8.39MB/s | 18.9MB/s |
  | 새 연결 첫 응답 | — | p50 51.6ms, p90 94.5ms |
  | 터널 준비 | — | 134ms |

  - 명령 인자의 `Uint8Array`는 상대편에 `ArrayBuffer`로 도착한다(base64 불필요).
  - PORTS 탭: 별도 프로세스가 연 포트(18080)는 자동 전달됐고, 확장 호스트가 연 포트(Claude MCP)는 자동 전달되지 않았다. 다시 로드 전 탐침 터널 포트가 남아 VS Code가 복원하려다 "Failed to connect tunnel" 로그만 남겼다(알림 없음). VS Code는 새로 감지한 포트에 `GET /`을 보낸다.
  - 옛 Airlock도 회사 Windows 11 → Ubuntu 14.04에서 `asExternalUri`를 썼다([docs/legacy/design-notes.md](docs/legacy/design-notes.md)).

## VS Code·공식 확장 동작 기록 (방식과 무관하게 유효)

- 확장 ID는 `publisher.name`이다. 바뀌면 다른 확장으로 설치되고 저장소(`globalStorage/<소문자 ID>`)와 `globalState`도 새로 시작한다. manifest에 "충돌 확장"을 선언하는 항목은 없다.
- 확장을 제거하면 VS Code가 그 확장의 저장소를 지운다(확인).
- 설정 범위: `claudeCode.claudeProcessWrapper`·`claudeCode.environmentVariables`는 machine, `chatgpt.cliExecutable`은 application(모든 프로필과 원격 창에 로컬 값이 쓰임).
- 원격 창에서 machine 범위 사용자 설정은 창이 열릴 때만 로컬 값이 보이고, 설정 UI로 사용자 설정을 저장하면 사라졌다(VS Code 1.142.0). 자세한 내용은 [docs/legacy/design-notes.md](docs/legacy/design-notes.md).
- `remote.extensionKind`는 창(window) 범위라 워크스페이스 설정으로 지정할 수 있다.
- UI 확장에서 `vscode.extensions.getExtension()`은 원격 확장 호스트에서 실행 중인 확장을 반환하지 않는다. 원격 확장 상태는 원격 확장이 등록한 명령으로 묻는다.
- `context.globalStorageUri`는 `vscode-userdata:` 스킴으로 주어진다.
- 원격 VSIX 설치는 `workbench.extensions.command.installFromVSIX`(`Install from VSIX...`와 같은 명령)를 쓴다. 로컬 파일을 원격으로 올려 설치하므로 원격이 폐쇄망이어도 된다. `workbench.extensions.installExtension`에 VSIX URI를 넘기면 원격 창에서 응답이 없었다.
- VS Code는 확장 설치를 차례로 처리한다. 폐쇄망 원격에서 다른 확장 자동 업데이트가 끝나지 않으면 설치가 그 뒤에서 기다린다. `extensions.autoUpdate`가 `false`나 `"off"`면 자동 업데이트가 꺼진다(VS Code 1.151 `getAutoUpdateValue`가 `"off"`도 끔으로 본다. 앞서 "무시된다"고 적은 것은 틀렸다).
- 자동 업데이트 대상은 고정(pinned) 여부로 정한다. Marketplace 설치는 자동 업데이트가 꺼져 있으면 고정으로, VSIX 설치와 Install Specific Version은 고정으로 들어간다. [Update] 버튼은 고정을 푼다. 원격 서버의 설치는 기존 확장의 고정 값을 이어받는다.
- 원격 창의 Marketplace 설치(`RemoteExtensionManagementService`, VS Code 1.151): `remote.downloadExtensionsLocally`가 켜져 있으면 처음부터 PC가 받아 올린다. 꺼져 있으면 원격 서버가 먼저 설치하고, 오류가 Download·DownloadSignature·Gallery·Internal·Unknown이면 "Error while installing ... in the remote server"를 남기고 PC가 받아 VSIX로 올린다. 그래서 폐쇄망 원격에도 설정 없이 설치된다(2026-12-24 확인). VSIX 올리기는 VS Code 원격 연결로 약 3.5MB/s였다.
- `workbench.extensions.installExtension`에 확장 ID를 주면, PC에 깔렸지만 확장 종류 때문에 꺼진 workspace 확장은 원격에 설치하고, 아니면 알림 진행 표시와 함께 설치한다. `enable: true`면 꺼진 확장을 켠다. 사용자가 취소하면 이름과 메시지가 `Canceled`인 오류가 난다.
- 공식 Claude·Codex 확장은 `extensionKind`가 없고 `main`이 있어 workspace 확장으로 원격에 설치된다. Codex의 확장 묶음 `openai.codex-audio`는 PC에 설치된다.
- 공식 Claude 확장은 패널을 열 때 세션 프로세스를 미리 띄워 다음 새 대화에 쓴다. 설정을 바꾼 직후 실험할 때는 새 대화를 두 번 연다.
- `vscode://anthropic.claude-code/open` URI는 마지막으로 포커스된 창에서 처리된다.
- 그 창에 등록되지 않은 설정(선언한 확장이 없는 설정)은 `update`로 지우기(`undefined`)는 되지만, 값을 쓰면 "not a registered configuration"으로 실패했다(격리 인스턴스, Claude 확장 없음). 원격 창에서는 원격에 설치된 공식 확장이 선언하므로 쓸 수 있을 것으로 본다(미확인).
- 다른 프로세스(`code --uninstall-extension`)로 제거한 확장은 실행 중인 창의 `extensions.onDidChange`에 나타나지 않았다. 창을 다시 열어야 반영됐다.
- 반대로 원격 서버 CLI(`code-server --install-extension`)로 설치한 `openai.chatgpt`는 이미 열려 있던 원격 창의 확장 호스트가 다시 로드 없이 켰다(onStartupFinished, 2026-12-20).
- 공식 Codex 확장은 창마다 원격 app-server를 하나씩 띄운다(`codex -c features.code_mode_host=true ... app-server --analytics-default-enabled`). VS Code `http.proxy` 설정을 CLI의 `HTTP_PROXY`·`HTTPS_PROXY`로 넘긴다(확장 코드 확인).
- Remote-SSH 호스트별 `remote.SSH.httpProxy`·`remote.SSH.httpsProxy`는 원격 서버의 모든 프로세스(확장 호스트, 공식 확장이 띄운 CLI, 터미널)에 `http_proxy`·`https_proxy`로 들어간다(2026-12-21).
- Remote-SSH 0.128의 서버 설치 스크립트에는 원격 서버에 환경변수를 넣는 `server-env-setup`이 없다. 호스트별 서버 설치 위치 `remote.SSH.serverInstallPath`는 있다.
- Remote-SSH 0.128 서버 다시 시작(2026-12-22, 확장 코드와 cm3588 프로세스로 확인)
  - 기본값(`useExecServer`, `useLocalServer`)에서는 PC의 로컬 연결 서버가 `ssh -T -D <포트> ... <호스트> bash`를 띄우고, 원격 bash의 표준 입력으로 설치 스크립트를 보낸다. 원격 쪽은 bash(세션 그룹 리더) → 설치 스크립트 sh → CLI(`code-<commit> command-shell --cli-data-dir ... --parent-process-id <sh>`) → `bin/code-server` → `server-main.js` 순이다.
  - 서버 환경은 CLI에서, CLI 환경은 설치 스크립트에서 온다. 설치 스크립트는 원격 환경에 `http_proxy`가 이미 있으면 덮어쓰지 않는다.
  - 창을 다시 로드하면 살아 있는 로컬 연결 서버와 원격 서버를 그대로 다시 쓴다("short-circuiting install"). 서버만 끄면 살아 있는 CLI가 옛 환경으로 다시 띄운다. 서버를 띄운 세션이 끝나도 서버는 남고(부모가 init), 다음 세션의 CLI가 그 서버를 다시 쓴다.
  - `opensshremotes.cleanCurrentRemoteServer`는 창을 로컬 창으로 바꾸고, 그 밖의 서버 끄기(`/kill-remote`)는 그 사용자의 모든 `server-main.js`를 kill -9 하고 bin을 지운다. 이 확장은 쓰지 않는다.
  - 로컬 연결 서버 기록은 사용자 데이터 폴더별(`vscode-ssh-host-<호스트>-<commit>-...-es/data.json`)이라 격리 인스턴스와 기본 VS Code가 섞이지 않는다.
- VS Code 1.151의 원격 공유 agent host(`code-<commit> --cli-data-dir ~/.vscode-server/cli agent host`)는 `remote.SSH.serverInstallPath`와 관계없이 실제 `~/.vscode-server`에서 돈다. 그것이 띄운 서버에는 중계 프록시 환경이 없다(2026-12-22).
- 웹뷰 패널은 직렬화기를 등록하지 않으면 창을 다시 로드할 때 닫힌다.
- 확장 제거 훅 `vscode:uninstall`(VS Code 1.151 공유 프로세스 코드와 2026-12-24 시험으로 확인)
  - manifest `scripts["vscode:uninstall"]`은 `node <스크립트>` 꼴만 받는다. 스크립트 경로는 확장 설치 폴더 기준이다. `child_process.fork(script, ["--type=extension-post-uninstall"])`로 띄우고 5초가 지나면 끈다. 표준 출력은 info, 표준 오류는 error로 공유 프로세스 로그(`sharedprocess.log`)에 확장 ID·버전과 함께 남는다. `vscode` 모듈은 쓸 수 없다.
  - 제거한 뒤 바로 돌지 않는다. VS Code(GUI)가 다음에 시작할 때 공유 프로세스가 제거 표시(`.obsolete`)된 폴더를 지우기 직전에 돈다. 같은 ID의 표시된 폴더 중 가장 높은 버전의 것만 돌고, 그 ID가 설치 목록에 없을 때만 돈다(업데이트로 지운 옛 버전에서는 돌지 않는다). CLI(`code --uninstall-extension`)는 훅을 부르지 않으므로 다음 GUI 실행 때 돈다.
  - 훅이 끝나면 기본 프로필의 `globalStorage/<소문자 ID>`를 지운다. globalState(`state.vscdb`의 확장 ID 항목)는 지우지 않는다.
  - 훅은 사용자 데이터 폴더 위치를 받지 못한다. 로컬 확장 호스트의 `globalStorageUri`는 프로필과 관계없이 `<userData>/User/globalStorage/<id>`이고, 프로필 설정은 `<userData>/User/profiles/<id>/settings.json`이다.
  - Remote-SSH 0.128의 `remote.SSH.httpProxy`·`httpsProxy`는 범위가 없어(window) 프로필마다 따로 저장된다.
  - CLI(`code --install-extension`)로 같은 버전을 다시 넣으면, 열린 창이 다시 로드 없이 새 확장을 켰다(지운 뒤 다시 설치한 경우).
- 포트 전달 터널(`asExternalUri`)은 PC 쪽에서 닫은 것(FIN)을 원격에 전하지 않는다. 원격 쪽 닫힘은 PC에 전해진다(2026-12-23, 기록용 서버로 시험).

  | PC 쪽 동작 | 원격에 도착한 것 |
  |---|---|
  | 쓰기만 | 데이터 |
  | 쓰고 3초 뒤 닫기 | 데이터(닫힘은 안 옴) |
  | 1초 뒤 쓰면서 바로 닫기 | 데이터(닫힘은 안 옴) |
  | 연결 직후 쓰면서 닫기 | 아무것도 안 옴 |

  - 목적지 서버가 응답하고 먼저 닫는 경우 규약 1 중계에서는 응답 데이터도 원격에 닿지 않았다. 그래서 중계는 끝을 데이터 틀로 알리고 터널 연결은 원격만 닫는다.
- 공식 Claude 로그인(원격 창): CLI가 원격 `localhost:<포트>/callback`을 열고 VS Code가 그 포트를 PC로 자동 전달한다. 브라우저 승인 뒤 코드가 그 포트로 들어오고, CLI가 `https://platform.claude.com/v1/oauth/token`으로 바꾼다. 로그인 주소는 `https://platform.claude.com/oauth/authorize?T-<state>` 같은 짧은 꼴이고 열면 307로 전체 주소가 나온다.
- 공식 Codex 확장은 로그인 뒤 기본 플러그인(`visualize`, `plugin-management`)을 `sdmntpr<지역>.oaiusercontent.com`에서 받아 `~/.codex/plugins/cache/openai-curated-remote/`에 둔다(2026-12-23).
- `vscode.workspace.fs`로는 파일 수정 시각을 지정할 수 없다. 원격 파일은 그 원격에 연결된 창에서만 `vscode-remote://` URI로 읽고 쓸 수 있다.
- `vscode.env.remoteAuthority`는 제안 API라 쓸 수 없다. 원격 창인지는 `vscode.env.remoteName`(예: `ssh-remote`)으로 알고, authority는 원격 폴더 URI에서 얻는다.

## 다음 단계

1. 0.1.6 클릭 시험: 보관 기간 경고(오래된 대화가 있는 사본으로), 백업 켜기와 폴더 고르기, 원격 창에서 옛 wrapper 설정 정리, 로컬 창의 안내.
2. 인터넷 중계 남은 일("인터넷 중계" 절의 남은 일). 회사 PC는 `HTTPS_PROXY`·`http.proxy`를 쓰지 않는다(2026-12-24 사용자 확인). 그래서 상위 프록시 따르기는 필요해질 때 한다.
3. 옮긴 대화 이어 가기 시험(Claude·Codex, 계정이 필요해 사용자와 함께). 원격 로그인은 2026-12-23에 확인했다.
4. 회사 Windows PC의 실제 옛 Codex 대화로 경로 바꾸기와 로컬 목록 정리 확인(Windows에서 inode 비교가 되는지 포함).
5. 회사 Ubuntu 14.04(glibc 2.19)에서 공식 CLI 실행 여부.
6. Marketplace publisher ID, 주석·문서 영문화, README.

## 개발 시 주의

- 빌드·테스트 (저장소 루트): `npm install` 후 `npm run typecheck && npm test && npm run build`. 배포 묶음은 `npm run package` → `release/ai-agent-for-airgap-env-<버전>.vsix`(원격 확장 포함, 플랫폼 구분 없음).
- 원격 확장만 원격 VS Code Server에 설치: `scripts/deploy-remote.sh <ssh 호스트>`. 이미 열린 원격 창은 다시 로드해야 반영된다.
- 버전 올리기: `npm run set-version -- <버전>`. 확장 2개의 `package.json`과 루트 `package-lock.json` 2곳을 한 번에 바꾼다. 인자 없이 실행하면 현재 버전만 보여 준다.
- 확장 아이콘: 원본은 `media/icon.svg`, `npm run icons`로 256px `icon.png`를 만들어 함께 커밋한다. 모티프는 에어록 해치, 원격 확장은 서버 배지를 붙인 변형이다. Claude·Anthropic 브랜드 색과 로고는 쓰지 않는다.
- **공식 CLI를 시험으로 띄울 때는 설정 폴더를 격리한다.** 실제 HOME으로 띄우면 CLI가 시작할 때 `cleanupPeriodDays`(기본 30일)보다 오래 쓰지 않은 대화를 지운다. 2026-12-21 관문 시험에서 cm3588 원격의 실제 `~/.claude/projects/-home-gwondori-works-{cm3588nas,clearfog}-bsp` 대화가 모두 지워졌다(`.last-cleanup` 시각과 폴더 수정 시각이 패널을 연 때와 같음). `CLAUDE_CONFIG_DIR`이나 HOME을 따로 두거나, 시험 전에 `~/.claude` 전체를 백업한다. 설정 파일 몇 개만 백업하면 대화는 지켜지지 않는다.
- **개발 PC에 옛 Airlock이 설치돼 있다.** 이 저장소를 Claude Code로 개발하는 세션도 옛 wrapper로 실행될 수 있다. 새 확장을 개발 PC의 기본 VS Code에 설치하면 옛 확장 제거를 강제하고 wrapper 설정을 지우므로, 시험은 격리 인스턴스에서 한다.
- 격리 인스턴스: `code --user-data-dir <dir> --extensions-dir <dir>`. Claude Code 세션 셸에서 띄울 때는 `CLAUDE*`, `MCP_*`, `VSCODE_*`, `ELECTRON_RUN_AS_NODE`, `AIRLOCK_*`를 지운다(`VSCODE_*`, `ELECTRON_RUN_AS_NODE`가 남으면 `code`가 Node로 실행된다). 인스턴스 사용자 설정에 `"update.mode": "none"`을 둔다.
  ```sh
  env $(env | grep -oE '^(CLAUDE[A-Z_]*|MCP_[A-Z_]*|VSCODE_[A-Z_]*|ELECTRON_RUN_AS_NODE|AIRLOCK_[A-Z_]*)=' | tr -d '=' | sed 's/^/-u /') code --user-data-dir <dir> --extensions-dir <dir> --new-window
  ```
  - `--user-data-dir` 경로가 길면 Unix 소켓 경로 제한(103자)에 걸려 창이 바로 닫힌다("IPC handle ... longer than 103 chars"). `~/.cache/<이름>` 같은 짧은 심볼릭 링크를 쓴다.
  - macOS에서 Claude Code 셸로 띄운 `code`는 명령이 끝날 때 같이 정리된다. `open -n -a "Visual Studio Code" --env <변수>=<값> --args --user-data-dir <dir> --extensions-dir <dir> --new-window`로 띄운다. 끝낼 때는 다른 VS Code가 떠 있지 않은지 확인한 뒤 `osascript -e 'tell application "Visual Studio Code" to quit'`으로 정상 종료한다(강제 종료하면 창의 `.alive` 파일이 남는다).
  - 시험 중에 실제 `~/.claude`의 옛 대화가 잡히지 않게 하려면 `HOME`을 가짜 홈으로 바꿔 띄운다. 대화 기록 찾기는 `CLAUDE_CONFIG_DIR`을 지정해도 홈의 `~/.claude`를 항상 같이 찾기 때문이다.
    - `HOME`만 바꾸면 macOS가 로그인 키체인을 찾지 못한다. 가짜 홈에 `Library`와 `.ssh`를 실제 폴더로 이어 둔다. 사용자 설정에는 `"remote.SSH.configFile": "<실제 홈>/.ssh/config"`를 둔다.
    - `open -n -a "Visual Studio Code" --env HOME=<가짜 홈> --args --user-data-dir <dir> --extensions-dir <dir> --new-window [--folder-uri vscode-remote://ssh-remote+<호스트><경로>]`로 띄운다. 이미 떠 있는 인스턴스에 창을 더 열 때도 같은 명령을 쓴다(셸의 `code` CLI로 열면 셸 환경변수가 새 창에 넘어갈 수 있다).
    - 이렇게 다시 띄우면 이전 창들은 복원되지 않았다.
  - 떠 있는 인스턴스에 다시 묶은 vsix를 넣을 때는 `"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" --user-data-dir <dir> --extensions-dir <dir> --install-extension <vsix> --force`를 쓴다(버전이 같아도 바뀐다). 셸의 `code`가 함수·별칭이면 `env -u ... code`로 부를 수 없다. 열린 창은 다시 로드하거나 폴더를 다시 열어야 새 코드가 올라온다.
  - 원격 확장 로그는 원격의 `~/.vscode-server/data/logs/<시각>/exthost*/local.ai-agent-for-airgap-env-remote/`에 있다.
  - 원격에서 시험 프로세스를 끌 때 `ssh <호스트> 'pkill -f <경로>'`처럼 패턴을 명령에 넣으면 그 명령을 실행하는 원격 셸도 패턴에 걸려 같이 꺼진다(exit 255). pid로 끄거나 `grep "[p]attern"` 꼴로 찾는다.
  - 원격 서버도 따로 쓰려면 인스턴스 사용자 설정에 `"remote.SSH.serverInstallPath": {"<호스트>": "<원격 폴더>"}`를 둔다. 서버와 확장이 `<원격 폴더>/.vscode-server` 아래에 깔리고, 로그도 그 아래 `data/logs`에 있다. 원격 확장은 `<원격 폴더>/.vscode-server/cli/servers/Stable-<commit>/server/bin/code-server --extensions-dir <원격 폴더>/.vscode-server/extensions --install-extension <ID>`로 넣는다. 원격 `HOME`은 그대로라 `~/.claude`·`~/.codex`는 실제 것을 쓰므로, 시험 전에 백업하고 끝나면 되돌린다. 같은 머신의 다른 별칭(예: `cm3588-ext`)도 따로 지정한다. 빠뜨리면 그 별칭으로 연 창은 실제 `~/.vscode-server`를 쓴다.
  - 옛 Airlock이 있는 상태는 `name`이 `airlock`이고 명령 `airlock.attach`만 있는 빈 확장(vsce `--no-dependencies`로 패키징)으로 흉내 낸다. 실제 옛 Airlock을 격리 인스턴스에 설치하면 실제 `~/Library/Application Support/airlock/bin` wrapper를 덮어쓴다.
  - 회사 PC에서는 휴대용 VS Code(`%LOCALAPPDATA%\Temp\Home\VSCode-test\<버전>`)를 쓴다. 설치형 `code`로 띄우면 기본 인스턴스의 업데이트와 엉켜 "Code is currently being updated"로 실패했다.
  - Windows에서는 Git Bash가 아니라 PowerShell에서 띄운다. Git Bash의 `HOME=/c/Users/...`가 넘어가면 Codex가 `CODEX_HOME`을 POSIX 경로로 잡아 시작하지 못했다. `HOME`, `SHELL`, `MSYSTEM`도 지운다.
- Extension Development Host: `code --extensionDevelopmentPath=<airgap-agent 절대경로> --remote <authority>`. CLI로 띄운 개발 창은 폴더 인자를 무시하므로 창이 뜬 뒤 원격 폴더를 연다. 이미 열린 개발 창이 있으면 그 창을 리로드할 뿐 새 인자는 무시한다. 원격 개발 경로는 지정한 authority에만 적용되므로 원격 확장은 `deploy-remote.sh`로 설치한다.
- 로그는 출력 패널 "AI Agent for Airgap Env"에 남는다.
- 네트워크 격리 시험(sudo 없음): 원격에서 `unshare -rn`으로 네트워크 없는 셸을 만들고, `ssh -R <원격 소켓>:<로컬 주소>`로 원격 Unix 소켓을 로컬 프록시에 잇는다. 격리된 셸 안에서는 루프백 TCP를 소켓으로 넘기는 작은 node 중계가 필요하다.
- TypeScript 6 이후 `@types` 자동 포함이 꺼졌으므로 `tsconfig.json`의 `types`에 `node`를 명시한다.
- Windows 11에는 `wmic`이 없다. 프로세스 확인은 PowerShell `Get-CimInstance Win32_Process`를 쓴다.
- 회사 Windows(NAC)에서 `%LOCALAPPDATA%`, `%APPDATA%\Code\User\globalStorage` 아래 쓰기와 실행 파일 실행은 막히지 않았다(2026-10-26).
- macOS에서 Xcode 업데이트 후 라이선스에 동의하지 않으면 네이티브 빌드가 링크 단계에서 `cc` exit 69로 실패한다. 사용자가 `sudo xcodebuild -license`로 직접 동의해야 한다.

## 코딩 스타일

- JS/TS: 타입 PascalCase, 함수/변수 camelCase, 상수 SCREAMING_SNAKE
- 들여쓰기 space 4 (JSON 포함). 블록은 K&R
- 함수 파라미터는 한 줄로 작성
- 하드코딩 금지. OS/공용 라이브러리 API 활용 (예: `os.homedir`, `globalStorageUri`)
- 디버그용 `console.log` 직접 사용 금지. VS Code 확장은 `LogOutputChannel`(`airgap-agent-common/logger`)
- 주석은 평범하고 딱딱한 말투. UI 문구는 영어(다국어는 추후 `vscode.l10n`)
- 테스트: 순수 함수(`service`)만 vitest로 파일 옆에 둔다(`*.test.ts`). vscode에 의존하는 모듈은 테스트에서 가져오지 않는다.
- 작업 범위 밖 코드 수정이 필요하면 먼저 질문한다.

## 커밋

- 커밋과 푸시는 Claude가 판단해서 진행해도 된다 (2026-10-19 사용자 허용). 작업 단위로 나눠 커밋한다. 전환 작업은 `remote-cli` 브랜치에 푸시한다. 원격은 `origin`(`https://git.gwondori.org/Public/ai-agent-for-airgap-env.git`).
- 커밋 메시지는 한국어로 요약한다. force push와 히스토리 재작성은 승낙을 받는다.
