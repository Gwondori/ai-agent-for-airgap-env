> **옛 방식(Airlock) 개발 기록이다.** 2026-12-19까지의 프로젝트 지침(CLAUDE.md)을 그대로 옮겼다. 코드 경로는 옛 방식의 마지막 커밋 `8c9de2f` 기준이다. VS Code·공식 확장의 동작 관찰은 새 방식에서도 참고한다.

# Airlock for AI Agent

폐쇄망(인터넷 불가) 원격 서버를 VS Code Remote-SSH로 열었을 때, **인터넷이 되는 로컬에서 Claude Code를 실행**하고 파일/명령 작업만 원격으로 프록시하는 VS Code 확장.

[justimyhxu/claude-code-local-for-vscode](https://github.com/justimyhxu/claude-code-local-for-vscode)를 밑바탕부터 재구현한다. 원본은 공식 확장의 minified `extension.js`에 앵커 기반 패치 21개를 적용하는 구조라 Claude Code 업데이트마다 깨지고, CLI 바이너리를 버전 고정으로 번들하며, Local Mode가 macOS ARM64 전용이었다.

## 전환 진행 중: 원격 CLI 방식 (`remote-cli` 브랜치)

2026-12-19 결정. 이 문서의 나머지 설계 설명은 전환 전 방식(로컬 CLI + shadow + 프록시 MCP/exec-server) 기준이다.

- 공식 확장(Claude Code, Codex)과 CLI를 **원격에서 실행**하고, 원격의 인터넷은 로컬 확장을 거쳐 허용한 도메인으로만 내보낸다. 대화 기록과 로그인 정보는 원격에 남는다. 회사 보안 정책상 허용됨을 사용자가 확인했다.
- 전환 전 방식은 버린다. 기존 사용자의 로컬 대화 기록은 원격으로 옮긴다: 사용자에게 묻기 → 이전 → 검증(원격에서 다시 읽어 바이트 비교) → 로컬 원본 삭제. Codex 기록도 같은 방식으로 옮긴다.
- 새 이름: 확장 식별자 `ai-agent-for-airgap-env`, 표시 이름 "AI Agent for Airgap Env". VS Code Marketplace 게시 예정이라 publisher는 등록한 ID로 바꿔야 한다(`local`은 쓸 수 없음). ID가 바뀌므로 VS Code는 새 확장으로 설치하고, 옛 확장(`local.airlock`)의 저장소는 이전할 때 파일로 직접 읽는다. 옛 확장을 제거하면 VS Code가 그 저장소를 지우므로 제거는 이전이 끝난 뒤에 한다.
- Gitea 저장소 이름을 `ai-agent-for-airgap-env`로 바꿨다(옛 주소는 새 주소로 넘어감).
- 관문 시험 (2026-12-19, 원격 WSL2 Ubuntu 24.04, sudo 없이 `unshare -rn`으로 네트워크 격리, SSH 역방향 포워딩으로 원격 Unix 소켓 → 로컬 CONNECT 프록시):
  - 공식 확장 번들 CLI 2.1.352(linux-x64)가 원격에서 실행된다. 격리 상태에서 프록시 없이는 아무 데도 접속하지 못한다(DNS 실패).
  - `HTTPS_PROXY`(환경변수, 또는 `CLAUDE_CONFIG_DIR/settings.json`의 `env`)만으로 api.anthropic.com에 도달한다(요청당 약 250ms). 프록시 URL의 Basic 인증 정보는 CLI가 보낸다. CLI가 실행하는 `git`(github.com)은 보내지 않았다.
  - 처음 실행 때 접속한 도메인: api.anthropic.com, downloads.claude.ai, github.com(git).
  - 남은 확인: 원격 로그인, 옮긴 대화 이어 가기(옛 `mcp__airlock__*` 툴 호출이 남아 있음), Codex. 회사 Ubuntu 14.04(glibc 2.19)에서 공식 CLI 실행 여부는 미확인.
- Claude 대화 기록 이전 규칙 (`airlock/src/claude-code/migration/`):
  - 대화 기록 폴더 이름: 작업 폴더 경로의 영숫자가 아닌 UTF-16 글자를 하나씩 `-`로 바꾼다. 200자를 넘으면 앞 200자 + `-` + Java 문자열 해시(31 곱 누적, 32비트, 절댓값, 36진수)다 (CLI 2.1.352에서 실행해 확인).
  - 폴더 구성: `<세션 id>.jsonl`(대화 하나), `<세션 id>/subagents/*.jsonl|*.meta.json`, `<세션 id>/subagents/model-calls/calls.jsonl.record`, `<세션 id>/tool-results/`, `memory/`.
  - cwd는 `"cwd":"<경로>"`(공백 없음, JSON 문자열 인코딩) 형태로 최상위와 중첩 객체에 들어 있다. 바이트 단위로 이 토큰만 바꾼다. 실제 기록(118MB, 49,141줄)에서 27,923개를 92ms에 바꿨고 다른 바이트는 그대로였다.
  - `~/.claude/history.jsonl`(입력 기록)에는 airlock 대화가 없었다(확장에서 보낸 입력은 남지 않는 것으로 보임).

## 목표

- Windows / macOS / Linux 로컬 모두 제약 없이 동작
- 공식 Claude Code 업데이트(새 모델, 새 기능)가 즉시 반영
- UI는 공식 Claude Code 확장과 완전히 동일

## 핵심 설계 원칙

**공식 확장(`anthropic.claude-code`)은 한 바이트도 수정하지 않는다.** 우리 코드가 의존하는 것은 아래 공개 인터페이스뿐이다.

- VS Code 공개 API, 설정 `remote.extensionKind`·`terminal.integrated.cwd` (airlock이 관리하는 창의 워크스페이스 설정에 기록)
- 공식 확장의 공개 설정 `claudeCode.claudeProcessWrapper`, `claudeCode.environmentVariables`
- Claude Code CLI 공개 플래그 (`--mcp-config`, `--disallowedTools`, `--append-system-prompt`, `--add-dir` 등)
- MCP 표준

minified 코드의 함수/변수 이름(`vC`, `e8`, `eH1` 등)은 분석 참고용일 뿐이며 **절대 의존하지 않는다.** 버전마다 바뀐다.

## 동작 구조

1. 원격 단일 폴더 창이 열리면 airlock이 자동 attach 설정(`airlock.autoAttach`)에 따라 묻거나 바로 attach한다 (`Airlock: Attach` 명령으로도 가능). attach하면 `airlock` 확장이 로컬 shadow 폴더(첫 번째), 원격 폴더, 창 전용 설정(`"remote.extensionKind": {"anthropic.claude-code": ["ui"]}`, `terminal.integrated.cwd`)을 담은 `.code-workspace` 파일을 로컬에 생성하고 `vscode.openFolder`로 현재 창에서 연다. 그 창에서만 공식 확장이 로컬(UI) 쪽에서 실행되며, shadow를 cwd로, 원격 폴더를 `--add-dir`로 CLI를 실행한다.
2. `claudeCode.claudeProcessWrapper`에 `airlock-wrapper`를 지정한다. 공식 확장은 CLI 대신 wrapper를 실행한다.
3. wrapper는 세션 실행이고 cwd(shadow) 옆에 airlock 세션 메타데이터(`<hash>.json`)가 있을 때만 인자를 보정하고 실제 CLI를 실행한다. 보정 내용은 메타데이터가 정하고 wrapper는 그대로 적용한다. 그 외 세션과 서브커맨드는 그대로 통과시킨다.
   - 원격 폴더의 `--add-dir` 제거
   - `--tools=<허용 목록>`: 로컬 파일시스템·프로세스에 접근하지 않는 내장 툴만 허용 (airlock `BUILTIN_TOOL_ALLOWLIST`). 목록에 없는 내장 툴은 새로 추가된 것이라도 기본으로 꺼진다. MCP 툴은 영향받지 않는다.
   - `--disallowedTools`: 알려진 로컬 툴 이중 차단 (airlock `LOCAL_TOOLS`: Bash, PowerShell, Read, Write, Edit, NotebookEdit, Glob, Grep, LSP, Monitor, EnterWorktree, ExitWorktree, DesignSync. CLI 2.1.301 기준)
   - 원격 프로젝트 위치와 "파일 작업은 프록시 툴로만" 안내는 플래그가 아니라 airlock이 shadow에 생성하는 `CLAUDE.md`로 전달한다. 공식 확장(SDK)은 시스템 프롬프트를 stream-json `initialize` 메시지로 보내므로 `--append-system-prompt` 플래그는 적용되지 않는다 (확인 완료).
   - `--mcp-config=<shadows/<hash>.mcp.json>`: airlock 확장이 로컬에 띄운 프록시 MCP 서버. 접속 토큰이 인자와 로그에 남지 않도록 파일 경로로 넘긴다. CLI 실행 전에 서버가 접속을 받을 때까지 최대 20초 기다린다.
4. 프록시 MCP 툴(`mcp__airlock__*`)은 원격 작업을 다음 방법으로 수행한다.
   - 파일 읽기/쓰기: airlock(UI)이 `vscode.workspace.fs`로 `vscode-remote://` URI에 직접 접근 (Remote 파일시스템 프로바이더 사용, 원격 확장 불필요)
   - 명령 실행: `airlock-remote` 확장(extensionKind: workspace)의 `airlock-remote.exec` 명령을 `vscode.commands.executeCommand`로 호출 (원격 VS Code Server 내장 node의 `child_process` 사용). 요청/응답 계약은 `airlock-common/src/claude-code/exec/model.ts`
   - 검색(`Glob`, `Grep`): `airlock-remote.ripgrep` 명령이 원격 VS Code Server에 포함된 rg를 셸 없이 인자 배열로 실행한다. 공식 CLI 내장 Grep도 ripgrep이라 동작이 같다. rg 위치는 `<appRoot>/node_modules/@vscode/ripgrep-universal/bin/<platform>-<arch>/rg`(VS Code 1.142 서버에서 확인), 이전 형식 `@vscode/ripgrep/bin/rg`, 각각의 `node_modules.asar.unpacked` 순으로 찾는다
   - SSH 직결 (`ssh2` 등으로 세션 유지. Windows OpenSSH는 ControlMaster 미지원, 구현 예정)

## 구성 (모노레포)

| 디렉터리 | 역할 | 언어 |
|---|---|---|
| `airlock-claude-code-wrapper/` | `claudeProcessWrapper`로 지정되는 실행 파일. 인자 해석/주입, cwd 전환, CLI 실행 | Rust |
| `airlock-codex-wrapper/` | Codex 공식 확장의 `chatgpt.cliExecutable`로 지정되는 실행 파일. stdio JSON-RPC 중계, airlock 세션 요청을 원격 exec-server 환경으로 바꿈 ("Codex 지원" 참고) | Rust |
| `airlock/` | 로컬(UI) 확장. wrapper 설정 관리, 프록시 MCP 서버, shadow 디렉터리 관리 | TypeScript (시제품) |
| `airlock-remote/` | 원격(workspace) 확장. 원격 명령 실행 | TypeScript (시제품) |
| `airlock-common/` | 두 확장이 공유하는 코드(로거, exec 계약). TS 소스로 참조되어 각 확장에 번들된다 | TypeScript |
| `scripts/` | 확장 빌드(`build-extension.mjs`), airlock-remote 원격 설치(`deploy-remote.sh`), airlock.vsix 통합 패키징(`bundle-airlock.mjs`: wrapper 실행 파일과 airlock-remote.vsix를 넣음), 확장 아이콘 변환(`render-icons.mjs`: `media/icon.svg` → `icon.png`), 버전 일괄 변경(`set-version.mjs`), Windows 배포 묶음(`package-windows.ps1` Windows 직접 빌드 / `package-windows.sh` 크로스 빌드) | Node / sh / PowerShell |
| `docs/` | 설치 안내(`install-windows.md`) | Markdown |

- TS 패키지는 루트 npm workspaces(`package.json`)로 묶는다. 개발 도구(TypeScript, esbuild, vitest, vsce, 타입)는 루트에만 두고 각 패키지는 런타임 의존성만 가진다. `tsconfig`는 루트 `tsconfig.base.json`을 확장한다.
- `airlock-common`은 하위 경로로 가져온다(`airlock-common/logger`, 공용 계약 `airlock-common/remote`, Claude Code 전용 계약 `airlock-common/claude-code/exec`). vitest로 테스트하는 순수 모듈은 vscode에 의존하지 않는 `remote`, `claude-code/exec`만 가져온다.
- 폴더 이름 규칙: 한 에이전트 전용 코드는 이름에 에이전트가 드러나는 폴더에 둔다. 확장 소스는 `src/claude-code/`, `src/codex/` 아래에 두고 공용 도메인(`shadow`, `setup`)은 `src/` 바로 아래에 둔다. 루트의 wrapper는 `airlock-claude-code-wrapper/`(실행 파일 이름은 기존 사용자 설정과 맞추기 위해 `airlock-wrapper` 유지), `airlock-codex-wrapper/`다.

## 공식 확장 분석 결과 (v2.1.289, win32-x64 기준)

- `claudeProcessWrapper` 설정은 존재하며 scope는 `machine`이다. 원격 창에서도 로컬 사용자 설정에서 읽힌다.
  - **단, 창이 열릴 때만이다.** 원격 창이 열린 뒤 사용자 `settings.json`이 다시 저장되면(설정 UI 변경 포함) 이 값이 창 설정에서 사라진다 (VS Code 1.142.0, Windows 11 → Remote-SSH 확인. airlock 자가 점검에서 `wrapper=<none>`). 공식 확장은 세션을 시작할 때마다 설정을 다시 읽으므로, 그 뒤의 새 대화나 이어가기는 wrapper 없이 번들 CLI로 실행된다.
  - 재현: 설정 UI로 아무 사용자 설정이나 바꾸면(예: Font Size 14 → 15) 바로 사라진다. 외부에서 `settings.json` 파일을 고치면 사라지지 않았다. 저장된 값은 그대로라 `affectsConfiguration('claudeCode.claudeProcessWrapper')` 이벤트가 오지 않는다.
  - VS Code 설계상 원격 창의 machine 범위 설정은 원격 설정을 따르므로, 창이 열릴 때 로컬 값이 보이는 쪽이 예외일 수 있다. 이 동작이 바뀌면 wrapper는 항상 빠진다. 그래서 wrapper가 없어도 동작하게 한다.
  - 대응: shadow `.claude/settings.json`의 `permissions.deny`로 로컬 툴을 막고(권한 모드 auto에서도 툴 목록에서 빠짐 확인), shadow `.mcp.json`(프로젝트 MCP 설정)과 `enabledMcpjsonServers`로 airlock MCP를 연결한다. wrapper가 있으면 `--mcp-config`의 같은 이름 서버가 우선하고 하나로 합쳐진다 (확인). wrapper 없이 잃는 것은 `--tools` 허용 목록(모르는 새 내장 툴 차단)뿐이며, 자가 점검이 새 내장 툴을 알린다.
  - airlock은 모든 설정 변경 때 wrapper가 보이는지 다시 확인해, 사라지면 창 다시 로드를 안내한다 (확인).
  - 실제 창 확인: wrapper 설정이 사라진 뒤 공식 확장이 번들 `claude.exe`로 직접 시작한 대화에서 shadow `.mcp.json`으로 airlock MCP가 연결되고 `mcp__airlock__Bash`로 원격 명령이 실행됐다.
  - 공식 확장은 패널을 열 때 세션 프로세스를 미리 띄워 다음 새 대화에 쓴다. 설정이 바뀐 직후 첫 새 대화는 이전에 띄운 프로세스를 쓰므로, 실험할 때는 새 대화를 두 번 연다.
- wrapper 설정 시 `command = wrapper`, `args = [번들 CLI 경로, ...실제 인자]`로 실행된다.
  - **번들 CLI를 못 찾으면 CLI 경로 없이 인자만 넘어온다.** wrapper는 `argv[1]`이 실제 존재하는 `claude`/`claude.exe` 파일일 때만 CLI 경로로 취급하고, 아니면 PATH에서 찾는다.
- 메인 세션뿐 아니라 `auth status --json`, `auth logout`, `design-login --json`, worktree 정리 호출 등 **모든 서브커맨드가 wrapper를 거친다.** 세션(`--input-format`/`--output-format stream-json`)이 아니면 투명하게 통과시켜야 한다.
- wrapper 설정 시 공식 확장 동작 변화:
  - 기본 permission mode가 `"default"`로 고정 (v2.1.301에서는 `auto`도 관측됨)
  - 텔레메트리/업데이트 체크 비활성화 ("a process wrapper is configured")
  - `onProcessSpawned`(프로세스 추적) 미사용 → 확장이 wrapper만 종료할 수 있으므로 **wrapper가 자식 CLI 수명을 책임진다** (Unix: `exec`, Windows: Job Object `KILL_ON_JOB_CLOSE`)
  - `CLAUDE_CONFIG_DIR` 처리 경로가 달라짐
- 세션 cwd는 `spawnClaude()`에서 `options.cwd || this.cwd`로 정해진다. `this.cwd`는 생성자 주입이라 계산 위치는 미확인.
- auth probe 쪽은 "경로가 없거나 `realpathSync` 실패 시 홈 디렉터리로 fallback"하는 함수를 사용한다. v2.1.301 원격 창 탐침에서는 메인 세션과 `auth status` 모두 fallback 없이 실패했다 ("탐침 기록: 원격 창" 참고).
- `additionalDirectories`는 워크스페이스 폴더의 `fsPath`로 계산된다. 원격이면 존재하지 않는 경로(예: `\home\user\proj`)가 `--add-dir`로 넘어올 수 있다.

### 탐침 기록: 로컬 창 기준 (v2.1.301, macOS arm64)

- 번들 CLI 경로(`<확장 디렉터리>/resources/native-binary/claude`)가 `argv[1]`로 넘어온다.
- 세션 cwd는 워크스페이스의 첫 번째 폴더다. 나머지 폴더는 각각 `--add-dir=<fsPath>` 형태(`=`로 결합된 단일 토큰)로 넘어온다. 단일 폴더 창에서는 `--add-dir`가 없다.
  - 형태는 버전마다 바뀔 수 있으므로 wrapper는 `--add-dir=<path>`와 `--add-dir <path>`를 모두 처리한다.
- 세션 인자는 분리형과 `=` 결합형이 섞여 있다. 로컬 창 세션에는 `--mcp-config`가 없다.
  ```
  --output-format stream-json --verbose --input-format stream-json --thinking=disabled
  --permission-prompt-tool=stdio --setting-sources=user,project,local --permission-mode=default
  --include-partial-messages [--add-dir=<path> ...] --debug --debug-to-stderr --enable-auth-status
  --no-chrome --replay-user-messages
  ```
- `auth status --json`은 세션과 별도로 창마다 호출된다.

### 탐침 기록: 원격 창 (v2.1.301, macOS arm64 → Remote-SSH → CM3588 WSL2)

- `remote.extensionKind` 설정 후 새로 연 원격 창에서는 공식 확장이 로컬(UI) 확장 호스트에서 활성화된다. 설정 전에 열려 있던 원격 창은 리로드 전까지 원격 확장 호스트에서 계속 실행된다.
- 세션 cwd는 첫 번째 워크스페이스 폴더의 `fsPath`이며, 원격 경로가 그대로 쓰인다 (예: `/home/gwondori/works/cm3588nas-bsp`). 홈 디렉터리는 워크스페이스 폴더가 없을 때만 사용된다.
- 이 경로가 로컬에 없으므로 Node `spawn`이 `spawn <wrapper> ENOENT`로 실패한다. **wrapper 프로세스가 아예 시작되지 않는다.** `auth status --json`도 같은 cwd로 실패한다.
  - 확장은 이를 폴더 문제로 분류해 "Claude Code could not be started because there is no folder at <path>" 오류를 표시한다.
  - 같은 wrapper를 존재하는 cwd로 spawn하면 정상 실행된다. wrapper 경로의 공백(`Application Support`)은 원인이 아니다.
- 공식 확장 설정 중 세션 cwd를 지정하는 공개 설정은 없다.
- 결론: wrapper가 cwd를 shadow로 전환하는 방식은 동작하지 않는다. 확장이 spawn하기 전에 cwd가 로컬에 존재해야 한다.
- 우회 실험 (`.code-workspace` 파일로 최종 상태를 재현):
  - **경로 미러링**: 원격 `/tmp/airlock/<name>`(심볼릭 링크)으로 열고 로컬에 같은 경로를 만들면 wrapper가 실행된다. 두 번째 폴더는 `--add-dir=/tmp/airlock/<name>`으로 넘어온다.
    - Windows에서는 `fsPath`가 `\tmp\...`가 되어 현재 드라이브 루트(`C:\tmp\...`)로 해석된다. 드라이브 루트에 폴더를 만들어야 하므로 NAC 환경에서는 쓸 수 없다. 탐침 용도로만 사용한다.
  - **shadow 우선 폴더**: 첫 번째 폴더를 로컬 `file://` shadow, 두 번째를 실제 원격 폴더로 두면 cwd가 shadow가 되어 세션과 `auth status`가 정상 실행된다.
    - 원격 프로젝트 경로가 `--add-dir=/home/gwondori/works/cm3588nas-bsp`로 wrapper에 전달된다.
    - shadow 위치를 자유롭게 정할 수 있어 OS/NAC 제약이 없다. **현재 유력안.**
  - 원격 창 세션에도 `--mcp-config`는 없다.
- macOS에서 wrapper가 보는 cwd는 실제 경로다. 확장은 `/tmp/...`를 넘기지만 `current_dir()`은 `/private/tmp/...`를 반환한다. `--add-dir` 값은 확장이 넘긴 문자열 그대로다.
- Unix에서 wrapper는 `exec`로 CLI 프로세스가 된다 (wrapper pid와 CLI pid 동일 확인).
- 기타
  - 패널을 열면 메시지를 보내지 않아도 세션이 spawn된다.
  - `vscode://anthropic.claude-code/open` URI는 마지막으로 포커스된 창에서 처리된다. `claude-vscode.primaryEditor.open`을 실행하므로 `claudeCode.preferredLocation`과 무관하게 편집기 영역에 열리며, 설정값은 바꾸지 않는다.
  - `--permission-mode`와 thinking 관련 인자(`--thinking=disabled` / `--max-thinking-tokens=31999`)는 UI 상태에 따라 달라진다. wrapper는 세션 판별 외에 이 값들에 의존하지 않는다.

### airlock 시제품 검증 (VS Code 1.141.1, 공식 확장 v2.1.301, macOS arm64 → CM3588 WSL2)

- **현재 방식**: airlock이 `<storageRoot>/workspaces/<hash>/<원격폴더명>.code-workspace`(shadow 폴더, 원격 폴더, 창 전용 설정)를 생성하고 `vscode.openFolder(uri, { forceReuseWindow: true })`로 현재 창에서 연다. 리로드 1회로 전환된다. detach는 원격 폴더를 `vscode.openFolder`로 다시 열어 단일 폴더 창으로 되돌린다. 저장된 워크스페이스에서 떠나므로 저장 확인 창이 뜨지 않는다 (확인 완료).
- **폐기한 1차 방식**: 실행 중인 창에 `updateWorkspaceFolders(0, 0, shadow)`로 shadow를 추가하고 워크스페이스 설정을 기록한 뒤 리로드. 다음 문제가 있었다.
  - 원격 창에서 API로 추가하는 `file:` 스킴 폴더는 `accepted=true`를 반환하고도 조용히 무시된다 (`vscode-userdata:` 스킴은 추가됨). 확장 쪽 `workspaceFolders`에는 미확정 상태로 먼저 반영되어, 이를 믿고 설정만 기록되는 문제가 생겼다.
  - 단일 폴더 창이 untitled 워크스페이스로 바뀌어, 다른 폴더로 전환할 때 저장 확인 창이 뜬다.
  - 확장 호스트 재시작을 넘어 작업을 이어야 해서 `globalState` 대기 정보가 필요했다.
  - 단일 폴더를 멀티 루트로 바꿀 때 원격 폴더 `.vscode/settings.json` 중 로컬에서 인식하는 설정만 워크스페이스 파일로 옮겨졌다 (관측: 3개 중 `search.followSymlinks`만 이동).
- `remote.extensionKind`는 창(window) 범위 설정이라 워크스페이스 설정으로 지정할 수 있다. 그 창에서만 공식 확장이 UI 확장 호스트로 옮겨진다. **사용자 설정에 `remote.extensionKind`를 둘 필요가 없다.**
- 이 창에서 공식 확장은 shadow를 cwd로, 원격 폴더를 `--add-dir`로 세션과 `auth status`를 실행한다.
- `context.globalStorageUri`는 `vscode-userdata:` 스킴으로 주어진다. 워크스페이스 파일에는 `file:` 스킴으로 변환해 기록한다.
- UI 확장에서 `vscode.extensions.getExtension()`은 원격 확장 호스트에서 실행 중인 확장을 반환하지 않는다. 공식 확장의 실행 위치는 UI일 때만 확인된다.

### 프록시 MCP 검증 (MCP SDK 1.32.1)

- `--mcp-config`는 SDK 세션에서도 적용된다 (`--append-system-prompt`와 다름). CLI는 HTTP MCP 서버에 접속을 시도하며 "version negotiation probe failed ... reconnecting pinned legacy" 디버그 로그 후 정상 접속한다.
- airlock 서버: `127.0.0.1` 임의 포트, `Authorization: Bearer <token>` 검사(불일치 시 401), MCP streamable HTTP stateless 모드(요청마다 서버·트랜스포트 생성). 포트와 토큰은 shadow별로 `globalState`에 저장해 창을 다시 열어도 `.mcp.json` 내용이 유지된다. `.mcp.json`은 내용이 다를 때만 다시 기록한다.
- `Read` 툴: 원격 상대경로, 원격 절대경로, shadow 하위 경로(원격 루트로 변환) 모두 확인. 디렉터리·없는 파일은 툴 오류로 반환. 실제 대화에서 Claude가 `mcp__airlock__Read`로 원격 `CLAUDE.md`를 읽었다.
- `Bash` 툴(airlock-remote 경유): 원격 루트에서 시작(`$SHELL -c`, 없으면 `/bin/sh`), 호출 안의 `cd` 유지, stderr·종료 코드 반환, 시간 제한 시 프로세스 그룹 종료를 확인. airlock-remote가 없으면 "not available" 툴 오류를 반환한다.
  - 실제 대화에서 Claude가 `mcp__airlock__Bash`로 `git log`, `ls -la docs`를 실행하고 결과를 정확히 전달했다.
  - 지연: 창을 연 직후에는 원격 확장 호스트가 다른 확장을 활성화하느라 첫 호출이 수 초 대기한다(관측: 실행 0.6초, 전체 9초). 안정된 뒤에는 전체 약 90ms(관측: `git log` 실행 47ms / 전체 88ms).
- 경쟁 상태: 창을 다시 열 때 복원된 대화의 세션은 airlock 활성화(`onStartupFinished`)보다 2.5~6초 먼저 시작된다. wrapper가 `.mcp.json`의 루프백 서버에 TCP 접속이 될 때까지 기다린 뒤 CLI를 실행하도록 해 해결했다 (관측: 5.9초 대기 후 정상 접속).

### 채팅 파일 링크·diff 분석 (공식 확장 v2.1.301 코드 분석, 실제 창 미확인)

- 링크 클릭: webview가 경로 형태의 href만 `open_file`로 보낸다(스킴이 있는 `vscode-remote://`, `file://` 등은 일반 링크로 처리). 확장은 워크스페이스 폴더 [0]을 cwd로 바꿔 상대경로를 해석하고 `fs.existsSync`로 확인한 뒤 항상 `Uri.file(path)`로 연다.
  - 원격 폴더는 `fsPath`(`\home\...`)로 비교하므로 일치하지 않는다. 절대경로가 없으면 앞 두 구간을 떼고 cwd에 붙여 다시 시도한다.
  - 상대경로가 없으면 `findFiles`로 원격 폴더까지 찾지만 결과를 `asRelativePath` 문자열로 바꿔 다시 로컬 경로로 만든다. **원격 파일은 어떤 경로로도 열리지 않는다.** 줄 위치(`:L10`, `#heading`)는 열린 문서에 적용된다.
  - @-멘션 칩도 같은 경로로 연다. 경로 해석에 영향을 주는 `claudeCode.*` 설정은 없다.
- diff: 권한 확인 창의 diff는 내장 `Edit`/`Write` 툴 이름일 때만 표시한다(로컬 `Uri.file`, `readFileSync` 사용). MCP 툴은 일반 확인 창만 나온다.
- 툴 카드: 툴 이름으로 렌더러를 고른다. MCP 툴은 `<서버> [<툴>]` 제목과 정해진 입력 필드(`query`, `path`, `url` 등) 하나를 글자로만 보여준다. `file_path`는 표시하지 않는다.
- 쓸 수 있는 수단: cwd(shadow) 아래에 실제로 있는 로컬 파일은 열린다.
- 실제 창 확인: 대리 파일이 없을 때 Claude가 쓴 `[README.md](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/README.md#L25-L51)`를 누르면 `findFiles`가 엉뚱한 `buildroot/.../Python-3.11.5/.../README.md`를 골라 "Couldn't open that file" 경고가 났다.
- 대응(구현·확인 완료): 링크용 대리 파일. "airlock 확장 구조"의 `src/claude-code/link/` 참고. 실제 창에서 링크 8개가 모두 원격 파일의 해당 줄로 열렸다.
  - 툴로 다루지 않은 파일: Stop HTTP 훅이 마지막 응답의 링크를 airlock에 보내고, 원격에 있는 파일마다 대리 파일을 미리 만든다 (확인: 읽지 않은 Makefile 등 11개). 원격 프로젝트 밖 절대경로 링크는 열리지 않는다.
- 승인 전 diff(구현·확인 완료): PreToolUse HTTP 훅으로 airlock Edit/Write 직전에 diff 편집기(왼쪽 원격 파일, 오른쪽 제안 내용)를 연다. 권한 모드 `auto`에서도 MCP 툴은 확인 창이 뜬다(관측). `acceptEdits`는 내장 편집 툴만 자동 승인한다. 그래서 `bypassPermissions`, `dontAsk`일 때만 건너뛴다.
- HTTP 훅 검증 (CLI 2.1.301·2.1.303): shadow 프로젝트 설정의 `type: "http"` 훅이 SDK 세션에서 호출된다. 헤더 값은 그대로 전달된다(환경변수 치환은 `allowedEnvVars`만, 자격 증명으로 보이는 변수는 치환 안 함). 루프백 주소만 허용된다. 요청 본문에 `permission_mode`, `tool_name`, `tool_input`(PreToolUse), `last_assistant_message`(Stop)가 있다.

### 자동 attach 검증

- 판단 순서: 직전 detach로 다시 연 창은 한 번 건너뜀 → 전역 `never` → 폴더별 "항상 아니요" → 전역 `always` 또는 폴더별 "항상" → 그 외 알림(Attach / Always for This Folder / Not Now / Never for This Folder).
- 대상: `remoteName`이 있고 워크스페이스 파일이 없으며 폴더가 원격(`vscode-remote`) 하나인 창. 창을 연 방법과 SSH 별칭에 무관하다.
- 확인: detach 후 다시 열린 창은 `decision=none`(건너뜀), 창을 다시 열면 `decision=ask` 알림 → Attach → 세션 파일 기록 → airlock 워크스페이스로 전환 → 공식 확장 UI 실행·MCP 서버 기동.
- 알림 응답을 기다리는 동안 활성화가 끝나지 않도록 자동 attach는 기다리지 않고 실행한다.

## Shadow 디렉터리 전략

- 원격 경로는 로컬에 없으므로 CLI는 로컬 shadow 디렉터리를 cwd로 실행한다.
- cwd 전환은 wrapper가 아니라 워크스페이스 폴더로 한다. airlock이 생성한 워크스페이스 파일에서 shadow를 첫 번째 폴더로 두면 공식 확장이 shadow를 cwd로 spawn하고, 원격 폴더는 `--add-dir`로 넘어온다 ("airlock 시제품 검증" 참고).
- 위치: 저장소 루트(기본 `context.globalStorageUri`) 하위 `shadows/<hash>/`, 워크스페이스 파일은 `workspaces/<hash>/<원격폴더명>.code-workspace`. `<hash>`는 remote authority + remote path의 SHA-256 앞 16자. 경로 하드코딩 금지.
- NAC 등으로 쓰기 가능 경로가 제한된 환경을 위해 저장소 루트 설정 `airlock.storageRoot`(machine 범위)를 제공한다 (미검증). 회사 Windows 11(NAC)에서는 기본 위치가 막히지 않아 지정할 필요가 없었다 (2026-10-26, 아래 "개발 시 주의" 참고).
- CLI 시스템 프롬프트에는 shadow 경로가 작업 디렉터리로 표시되므로, 프록시 툴은 원격 절대경로 / 상대경로 / shadow 경로를 모두 받아 원격 POSIX 경로로 정규화한다. 문자열 치환이 아니라 `path.win32`/`path.posix`로 파싱하며, Windows 대소문자 무시와 드라이브 문자를 처리한다.
- shadow의 `.claude/settings.json`: airlock이 attach 때와 창이 열릴 때 기록하는 프로젝트 설정. `permissions.deny`에 `LOCAL_TOOLS`, `enabledMcpjsonServers`에 `airlock`, `hooks`에 airlock HTTP 훅을 둔다. wrapper를 거치지 않은 세션도 이 설정으로 보호된다.
- shadow의 `.mcp.json`: `--mcp-config` 파일과 같은 내용(airlock 서버 주소와 MCP 토큰)의 프로젝트 MCP 설정. wrapper 없이 시작된 세션도 원격 툴을 쓰게 한다. MCP 토큰이 shadow 안에 있지만 로컬 파일 툴은 막혀 있다.
- shadow의 `CLAUDE.md`: airlock이 attach 때마다 다시 생성하는 안내 문서(원격 호스트·프로젝트 경로, 로컬 툴 차단, Airlock MCP 툴 사용, 로컬에서 열라고 안내하지 말 것, 로컬에서 실행해 주겠다고 제안하지 말 것). 마지막 항목은 Claude가 "로컬 Windows에서도 실행해 줄 수 있다"고 답한 일(실제로는 로컬 툴이 막혀 불가)이 있어 넣었다. 공식 확장이 `--setting-sources=user,project,local`을 넘기므로 CLI가 cwd(shadow)의 프로젝트 지침으로 읽는다.
  - CLI는 실행 중에도 cwd의 `CLAUDE.md` 변경을 감지해 반영한다 (관측: 생성 전에 시작된 대화가 생성 후 원격 경로를 인지). attach를 다시 실행하면 진행 중인 대화에도 반영된다.
  - 원격 `CLAUDE.md`, `.claude/`를 동기화할 때는 이 안내 아래에 이어 붙이는 방식을 검토한다.
- 세션 메타데이터: airlock이 attach 시 `shadows/<hash>.json`(shadow 디렉터리 옆)에 기록하고 wrapper가 cwd 이름으로 찾는다. shadow 안에 두지 않으므로 탐색기와 CLI에 보이지 않는다.
  - 필드: `version`, `shadowPath`(wrapper가 canonicalize로 cwd와 비교), `remoteAuthority`, `remotePath`, `dropAddDirs`, `disallowedTools`, `builtinTools`(선택, `--tools` 허용 목록), `mcpConfigPath`, `appendSystemPrompt`(선택. SDK 세션에는 적용되지 않으므로 airlock은 기록하지 않는다)
  - `dropAddDirs`는 airlock이 원격 폴더 URI의 `fsPath`로 계산한다. 공식 확장과 같은 UI 확장 호스트에서 계산하므로 `--add-dir` 값과 문자열이 일치한다 (Windows의 `\home\...` 형태 포함).
  - TS `SessionMetadata`(`airlock/src/shadow/model.ts`)와 Rust `SessionMetadata`(`airlock-claude-code-wrapper/src/shadow/model.rs`)는 같은 계약이다. 필드를 바꾸면 양쪽과 `version`을 함께 바꾼다.
- MCP 설정: `shadows/<hash>.mcp.json`. 표준 MCP 설정 형식(`mcpServers.airlock` = `type: http`, `url`, `headers.Authorization`)이다.
- `globalState`(airlock 확장, 창 사이 공유): `airlock.endpoint.<hash>`(프록시 포트·토큰), `airlock.folderChoice.<hash>`(자동 attach 폴더별 선택 `always`/`never`), `airlock.skipAutoAttach.<hash>`(detach 직후 한 번 건너뛰기).

## airlock-wrapper 규칙

- **stdout/stderr에 절대 쓰지 않는다.** 공식 확장과 CLI 간 stream-json 통신 채널이다. `println!`/`eprintln!`/`dbg!` 금지.
- 로깅은 `log` crate + `fern` 파일 backend (`src/core/logger.rs`).
  - 기본 위치: `dirs::data_local_dir()/airlock/logs/wrapper.log` (macOS: `~/Library/Application Support/airlock/logs/`)
  - `AIRLOCK_LOG_DIR`로 디렉터리 override, `AIRLOCK_LOG_LEVEL`로 레벨 지정 (`claudeCode.environmentVariables`로 전달 가능)
  - 로거 초기화 실패는 무시하고 CLI 실행은 계속한다.
- 환경변수 기록 시 TOKEN/KEY/SECRET/PASSWORD/AUTH가 포함된 이름의 값은 마스킹한다.
- Windows에서 CLI 자식 프로세스는 wrapper에 콘솔이 없을 때(공식 확장이 창 없이 실행한 경우) `CREATE_NO_WINDOW`로 실행해 새 콘솔 창이 뜨지 않게 한다. 터미널에서 직접 실행한 경우에는 콘솔을 물려준다. 표준 입출력 핸들은 어느 경우에도 상속된다.
- airlock 세션을 보정하면 실행 직전에 세션 표시 파일 `shadows/<hash>.session.json`(`cliPath`, `finalArgs`, `pid`, `startedAt`)을 임시 파일 교체 방식으로 남긴다. airlock 자가 점검이 실제 세션의 CLI 경로를 알아내는 데 쓴다. 기록 실패는 경고만 남긴다.
- 실행할 CLI는 `AIRLOCK_CLI_PATH`(존재하는 파일일 때) → `argv[1]` 번들 CLI → PATH의 `claude` 순으로 정한다. `claudeProcessWrapper`로 별도 설치 CLI를 쓰던 사용자가 airlock-wrapper로 바꿔도 같은 CLI를 유지하기 위한 것이다.
- Windows에서 wrapper는 반드시 `.exe`여야 한다. Node(CVE-2024-27980 패치 이후)는 `shell: true` 없이 `.cmd`/`.bat`을 spawn하면 EINVAL로 거부한다.
- 모듈 구조: `core/`(logger), `launch/`(`model` → `service`(순수 함수) → `adapter`(OS 프로세스)), `shadow/`(세션 메타데이터 `model` → 인자 보정 `service` → 파일 읽기·MCP 준비 확인 `adapter`), `probe/`(호출 기록).
  - Rust 관례에 따라 모듈 디렉터리는 소문자(`model`/`service`/`adapter`)를 사용한다.
  - 로컬 모듈 `core`가 내장 `core` 크레이트와 이름이 겹치므로 내부 참조는 `crate::core::`로 명시한다.
- 메타데이터 읽기에 실패하거나 MCP 서버가 제한 시간 안에 준비되지 않으면 경고만 기록하고 실행한다. 세션 실행은 어떤 경우에도 막지 않는다.
- 세션 처리 순서: 메타데이터 읽기 → MCP 서버 준비 대기 → 메타데이터 다시 읽기 → 인자 보정. airlock이 "세션 파일 갱신 → 서버 시작" 순서를 지키므로 서버가 떠 있으면 메타데이터는 최신이다.
- 덧붙이는 플래그는 `--flag=value` 형태로 인자 끝에 둔다. `--add-dir` 같은 가변 인자 플래그 뒤에 와도 값으로 흡수되지 않는다.

## airlock 확장 구조

- `src/extension.ts`: 진입점. 명령 등록과 순서만 정한다. 에이전트 목록(`AGENTS`)을 공용 attach에 넘기고, airlock 워크스페이스 창이면 에이전트별 창 준비(Claude Code: `claude-code/controller.ts`의 프록시 MCP 서버·자가 점검), 그 외에는 자동 attach.
- `src/shadow/` (공용): shadow 워크스페이스 도메인. `model`(타입) → `service`(순수 함수: shadow 이름·해시, 워크스페이스 파일 내용, 자동 attach 판단) → `adapter`(설정·파일·창 전환) → `controller`(attach/detach 명령, 자동 attach, 워크스페이스 파일 기록). 에이전트를 직접 알지 않고, 호출하는 쪽이 넘긴 `AgentSession`(공식 확장 ID, 세션 파일 기록 함수)으로 에이전트별 세션 파일을 쓰고 워크스페이스 설정에서 그 확장들을 로컬 실행으로 둔다.
- `src/claude-code/session/`: Claude Code 세션 파일 도메인. shadow 안의 `CLAUDE.md`·`.claude/settings.json`·`.mcp.json`, shadow 옆의 wrapper 용 메타데이터·MCP 설정, 프록시 접속 정보(`globalState`). `claudeCodeSession`을 공용 attach에 넘긴다.
- `src/claude-code/mcp/`: 프록시 MCP 도메인. `model` → `service`(순수 함수: 경로 정규화, Read/Bash/Glob/Grep 출력 형식, Edit 적용, 읽은 파일 기록, rg 인자, MCP 설정, 토큰 비교) → `adapter`(원격 파일 `vscode.workspace.fs`, airlock-remote 호출, 빈 포트) → `controller`(HTTP 서버, 툴 등록).
  - 툴: `Read`, `Write`, `Edit`, `Glob`, `Grep`, `Bash`. 이름과 파라미터는 공식 CLI 내장 툴과 같다.
  - `Write`(기존 파일)와 `Edit`는 내장 툴처럼 `Read`로 읽은 뒤 수정 시각이 바뀌지 않았을 때만 기록한다. 기록은 프록시 서버(창) 단위로 공유된다.
  - `Edit`는 문자열을 그대로 비교한다(정규식·`$` 치환 없음). 파일이 CRLF이고 `old_string`이 LF면 CRLF로 바꿔 다시 찾는다. BOM은 보존한다.
  - airlock-remote를 호출하지 못하면 설치 방법(`Install from VSIX...` → `Show Local`, `Reload Window`)을 툴 오류에 담는다.
- `src/setup/` (공용): 설치·초기 설정 도메인. `model` → `service`(순수 함수: wrapper 위치, 공식 확장 CLI 설정 판단 `decideWrapperSetting`(에이전트별 실행 파일 이름을 받음), 버전 비교) → `adapter`(wrapper 배치, 원격 확인·VSIX 설치) → `controller`(`deployBundledWrapper`, `ensureRemoteExtension`).
- `src/claude-code/setup/`: Claude Code 설치 도메인. `claudeCode.claudeProcessWrapper`·`claudeCode.environmentVariables` 읽기·쓰기와 판단(`ensureClaudeCodeSetup`).
  - airlock.vsix에 `bin/airlock-wrapper(.exe)`와 `resources/airlock-remote.vsix`·`airlock-remote.json`(버전)이 들어 있다 (`scripts/bundle-airlock.mjs`, 플랫폼별 패키지).
  - 로컬 창: wrapper를 `<로컬 데이터>/airlock/bin/`(Windows `%LOCALAPPDATA%\airlock\bin`, wrapper의 `dirs::data_local_dir()`와 같은 규칙. `airlock.storageRoot`가 있으면 `<storageRoot>/bin`)에 복사(내용이 같으면 건너뜀, 실행 중이면 `.old`로 옮긴 뒤 교체)하고 `claudeCode.claudeProcessWrapper`를 그 경로로 지정한다. 기존 값이 `claude(.exe)`면 `AIRLOCK_CLI_PATH`로 옮기고, 다른 airlock wrapper면 바꾸고, 그 외 wrapper면 묻는다. `AIRLOCK_LOG_DIR`는 `airlock.storageRoot`가 있을 때만 `<storageRoot>/logs`로 추가한다(없으면 wrapper 기본 `<로컬 데이터>/airlock/logs`). 사용자 설정은 로컬 창에서만 쓴다(원격 창에서 machine 범위 설정을 쓰면 원격 설정으로 갈 수 있고 wrapper가 가려진다). 확인: 테스트 인스턴스에서 기존 수동 wrapper 경로와 이전 위치(확장 저장소)를 새 고정 경로로 바꾸고 기존 환경변수는 유지했다.
  - 원격 창(airlock 창 포함): 위치와 설정은 바꾸지 않고, 공식 확장 설정(`claudeCode.claudeProcessWrapper`, `chatgpt.cliExecutable`)이 가리키는 airlock wrapper(절대경로, 파일 이름이 정확히 같음)만 확장에 든 것으로 바꾼다(`refreshDeployedWrappers`). airlock을 업데이트한 뒤 airlock 창만 열어도 새 wrapper가 실행되게 하려는 것이다. 위치를 다시 계산하지 않는 이유: `airlock.storageRoot`는 machine 범위라 원격 창에서는 로컬 값과 다를 수 있다. 바꿨고 현재 창이 airlock 창이면 다시 열기를 안내한다(워크스페이스 이전 안내와 합쳐 한 번). 확인: 디버그 빌드를 심어 둔 뒤 airlock 창을 다시 열자 새 빌드로 바뀌고 안내가 떴다.
  - 처음 설치는 로컬 창이 필요하다. 원격 창에서만 쓰면 공식 확장 설정이 정해지지 않는다(README에 안내).
  - **wrapper를 확장 저장소(`globalStorage`)에 두지 않는다.** VS Code는 확장을 제거할 때 확장 저장소를 지운다(확인). 그 안에 두면 airlock 제거 후 `claudeProcessWrapper`가 없는 파일을 가리켜 모든 창에서 Claude Code가 시작되지 않는다. 로컬 데이터 위치의 wrapper는 airlock 제거 후에도 남아 세션을 그대로 통과시킨다(확인: 제거 후 `auth status` 정상). 그 위치에 쓸 수 없으면 확장 저장소에 두고 `airlock.storageRoot` 지정을 안내한다.
  - airlock 창: `airlock-remote.ping`으로 버전을 확인해(원격 확장 호스트가 늦게 뜨는 경우를 위해 3번) 없거나 오래되었으면 `workbench.extensions.command.installFromVSIX`(`Install from VSIX...`와 같은 명령)로 원격에 설치한다. 확인: 설치 0.5초, 새 설치는 다시 로드 없이 활성화.
    - 중복 설치 정리: 원격에 ID가 다른 airlock-remote(예: publisher 실험 때 남은 `gwondori.airlock-remote`)가 함께 있으면 공용 명령(`airlock-remote.*`)을 먼저 등록한 쪽이 응답한다. 실제로 오래된 0.0.4가 응답해 "does not support Codex yet"가 났다(Windows 확인). 그래서 airlock-remote는 확장 ID별 명령 `<ID>.inventory`(예: `local.airlock-remote.inventory`)로 자기 버전, 같은 이름(`airlock-remote`)의 다른 ID 확장 목록, 등록하지 못한 공용 명령을 알려 준다. airlock은 이 명령을 먼저 부르고(없으면 `ping`), 다른 ID 확장을 `workbench.extensions.uninstallExtension`으로 제거한 뒤 다시 로드를 안내한다. 확장 ID는 airlock.vsix의 `resources/airlock-remote.json`(`version`, `id`)에서 읽는다. 확인: 정상 상태에서 inventory 경로로 0.4초 안에 최신 판정. publisher만 바꾼 가짜 `test.airlock-remote` 0.0.4를 원격 서버 CLI로 설치한 뒤 창을 다시 열자 3초 안에 제거하고(`extensions.json`에서 빠지고 `.obsolete`에 표시) 다시 로드 안내를 띄웠다. 다시 로드 뒤 `local.airlock-remote` 0.1.1 최신 판정.
  - `workbench.extensions.installExtension`에 VSIX URI를 넘기면 원격 창에서 응답이 없었다. 쓰지 않는다.
  - VS Code는 확장 설치를 차례로 처리한다. 폐쇄망 원격에서 다른 확장 자동 업데이트가 끝나지 않으면 설치가 그 뒤에서 기다리고 늦게 끝난다(관측). 120초가 지나면 기다리라고 안내한다. `extensions.autoUpdate`의 올바른 값은 `true`/`false`/`onlyEnabledExtensions`/`onlySelectedExtensions`이며 `"off"`는 무시된다.
- `src/claude-code/hook/`: CLI 훅 도메인. `model` → `service`(순수 함수: 훅 설정, 링크 추출, 미리보기 판단) → `controller`(`HookHandler`: 편집 미리보기, 링크 대리 파일 미리 만들기).
  - 훅은 shadow `.claude/settings.json`에 `permissions.deny`와 함께 기록한다. 프록시 서버의 `/hook/*` 경로로 받는다. 훅 토큰(`ServerEndpoint.hookToken`)은 MCP 토큰과 별도이며 훅 경로만 호출할 수 있어 shadow 설정에 그대로 둔다. 훅 주소에 포트가 들어가므로 서버가 다른 포트로 시작하면 설정을 다시 기록한다.
  - airlock은 빈 JSON으로 바로 응답한다. 결정을 담지 않으므로 권한 확인 흐름은 바뀌지 않는다.
  - 설정 `airlock.editPreview`(`whenAsked` 기본, `always`, `never`)와 `airlock.linkPlaceholders`.
- `src/link/` (공용): 채팅 파일 링크 대리 파일 열기. `model`(`RemoteFileTarget`) → `adapter`(탭 닫기, 선택 영역, 원격 파일 열기) → `controller`(`PlaceholderRedirect`).
  - 대리 파일이 활성 편집기가 되면 250ms 뒤 선택 영역을 읽어 같은 위치로 원격 파일을 열고 대리 파일 탭을 닫는다. 탐색기에서 열어도 같다. 어떤 파일이 대리 파일이고 어느 원격 파일인지는 에이전트별 판별 함수(`PlaceholderResolver`)가 정한다.
- `src/claude-code/link/`: Claude Code 채팅 파일 링크 도메인. `model` → `service`(순수 함수: 대리 파일 경로·내용, 검색 결과에서 파일 추출) → `adapter`(대리 파일 기록, 설정) → `controller`(`LinkPlaceholders`: 대리 파일 기록, shadow 상대경로로 원격 파일 판별).
  - 프록시 툴(Read/Write/Edit/Glob/Grep)이 다룬 원격 프로젝트 안 파일마다 shadow 같은 상대경로에 대리 파일을 둔다. 첫 줄은 안내 문구, 나머지는 빈 줄(알면 실제 줄 수, 최소 1만 줄)이라 공식 확장이 링크의 줄 위치를 선택할 수 있다.
  - shadow 루트의 `CLAUDE.md`, `.claude/`, `.mcp.json`은 만들지 않는다. CLI가 지침으로 읽는 `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`는 빈 파일로 둔다(줄 위치는 유지되지 않음).
  - shadow `CLAUDE.md` 안내문으로 링크를 원격 루트 기준 상대경로로 쓰게 한다. 설정 `airlock.linkPlaceholders`(기본 켜짐)로 끈다.
- `src/codex/link/`: Codex 채팅 파일 링크 도메인. `service`(순수 함수: 대리 파일 디렉터리 이름, 첫 줄 해석) → `controller`(`startCodexLinks`). 대리 파일은 airlock-codex-wrapper가 만들고, airlock은 shadow 옆 `<hash>.codex-links/` 안의 파일이 열리면 첫 줄의 원격 경로로 연다. airlock 창이 열릴 때(`prepareCodexWindow`) 시작한다.
- `src/claude-code/selfcheck/`: 자가 점검 도메인. `model` → `service`(순수 함수: init 해석, 정책 비교, 점검 키) → `adapter`(공식 확장 설정·세션 표시 파일 읽기, 점검 프로세스 실행) → `controller`(점검 실행·알림).
  - airlock 창이 열릴 때 공식 확장 버전, 실제 CLI(세션 표시 파일의 `cliPath`, 없으면 번들 CLI)의 경로·크기·수정 시각, wrapper 경로·상태, airlock 버전 중 하나라도 바뀌었으면 점검한다. `Airlock: Run Self-Check`로 직접 실행할 수 있다.
  - (1) wrapper를 공식 확장처럼 shadow에서 실행해 로컬 툴 미노출, 허용 목록 적용, airlock MCP 연결과 툴 존재를 확인하고 (2) 실제 CLI를 제한 없이 실행해 허용·차단 어느 목록에도 없는 새 내장 툴을 알린다.
  - 오프라인 init 확인을 쓴다. API 주소는 빈 포트를 받아 닫은 루프백 주소이고, `--print --no-session-persistence`로 대화 기록을 남기지 않는다 (CLI 2.1.303에서 확인: 세션 파일 없이 빈 `memory` 디렉터리만 생김). 사용자 설정의 SessionStart 훅은 실행된다.
  - 점검 프로세스를 실행하지 못하면 다음에 다시 점검한다.
- 테스트는 순수 함수(`service`)만 vitest로 파일 옆에 둔다(`*.test.ts`). vscode에 의존하는 모듈은 테스트에서 가져오지 않는다.
- UI 문구는 현재 영어다. 다국어(`vscode.l10n`) 지원은 추후 적용한다.

## 현재 상태

- `airlock-wrapper`: 호출 정보(argv, cwd, 관련 환경변수)를 기록하고, airlock shadow 세션만 메타데이터에 따라 인자를 보정한다. 그 외 호출은 그대로 전달한다.
- 단위 테스트 36개 통과, Linux에서 stdout/stdin 통과와 종료 코드 전파 확인. 원격 창 attach 후 세션에서 원격 `--add-dir` 제거, `--disallowedTools`·`--mcp-config` 추가, MCP 서버 준비 대기, CLI 정상 기동, 실제 대화에서 차단 툴(서브에이전트 포함) 미사용을 확인했다.
- Windows x64(`x86_64-pc-windows-gnu`) 크로스 빌드로 Job Object·콘솔 처리 코드의 컴파일을 확인했다.
- Windows 11 직접 빌드(`x86_64-pc-windows-msvc`, C 런타임 정적 링크)와 실행 확인 (공식 확장 v2.1.292 번들 CLI, npm CLI 2.1.303). 실행 파일은 Windows 시스템 DLL에만 의존한다 (`VCRUNTIME140.dll` 없음).
  - 단위 테스트 Windows에서 통과 (당시 Rust 36개, TS 42개. Codex 지원 합치기 전 기준)
  - 공식 확장처럼 Node `spawn(windowsHide: true)`로 shadow cwd에서 실행: Windows 형태 `--add-dir=\home\user\proj` 제거, `--tools`·`--disallowedTools`·`--mcp-config` 추가, 오프라인 init에서 내장 툴이 허용 목록만 남음(`Task`, `WebFetch`, `WebSearch`), 세션 표시 파일 기록
  - 메타데이터 `shadowPath`가 8.3 짧은 이름(`WINS_G~1`)이고 cwd가 긴 이름이어도 canonicalize로 일치
  - wrapper 강제 종료 시 Job Object로 `claude.exe`(와 `conhost.exe`)가 함께 종료됨. `windowsHide` 실행에서 wrapper는 숨겨진 콘솔을 받으므로 자식은 그 콘솔을 물려받는다
  - `auth status --json` 서브커맨드 통과(stdout·종료 코드), `AIRLOCK_CLI_PATH` 지정 시 해당 CLI 실행
  - 실행 중인 wrapper exe는 이름 변경이 가능하다. airlock은 배치할 때 기존 파일을 `.old`로 옮긴 뒤 교체한다 (세션 실행 중 교체 확인)
  - 실사용 확인 (VS Code 1.142.0, 공식 확장 v2.1.301, Remote-SSH 0.128.0, Windows 11 → Ubuntu 14.04 커널 4.4): 자동 attach → 워크스페이스 전환 → 공식 확장 UI 실행 → MCP 서버 기동 → 실제 대화에서 `mcp__airlock__Bash`로 `pwd`/`uname -a`/`ls` 실행(원격 실행 70ms). wrapper는 `--add-dir=\home\...`를 제거했고, `AIRLOCK_CLI_PATH`의 npm CLI로 실행했다
  - 원격 창의 `Install from VSIX...` 대화상자는 원격 파일시스템을 보여준다. `Show Local` 버튼으로 로컬 vsix를 고른다. airlock-remote가 없으면 Bash 툴이 `command 'airlock-remote.exec' not found` 오류를 반환한다
  - 격리 테스트: `code --user-data-dir <dir> --extensions-dir <dir>`로 별도 인스턴스를 띄우면 개발 중인 세션의 `claudeProcessWrapper`와 무관하게 시험할 수 있다. Claude Code 세션 셸에서 띄울 때는 `CLAUDE*`, `MCP_*`와 함께 `VSCODE_*`, `ELECTRON_RUN_AS_NODE`도 제거한다 (남아 있으면 `code`가 Node로 실행된다). `CLAUDE_CONFIG_DIR`은 남겨 로그인을 공유한다
    - 회사 PC에서는 휴대용 VS Code 1.142.0(`%LOCALAPPDATA%\Temp\Home\VSCode-test\1.142.0`, 데이터 `...\Temp\Home\airlock-test\{data,extensions}`)을 쓴다. 설치형 `code`로 띄우면 기본 인스턴스의 업데이트와 엉켜 "Code is currently being updated"로 실패했다. 테스트 인스턴스 사용자 설정에 `"update.mode": "none"`을 둔다.
    - airlock wrapper로 실행 중인 Claude Code 세션에서 띄우면 `AIRLOCK_CLI_PATH`, `AIRLOCK_LOG_DIR`(메인 VS Code 값)도 넘어간다. 테스트 인스턴스의 Claude 세션은 자기 `claudeCode.environmentVariables`로 덮어쓰지만 나머지 프로세스에는 남으므로 `AIRLOCK_*`도 지운다.
    - Git Bash에서 띄우지 말고 PowerShell에서 띄운다. Git Bash의 `HOME=/c/Users/...`가 넘어가면 Codex가 `CODEX_HOME`을 그 POSIX 경로로 잡아 "The extension could not start its user interface"가 난다. `HOME`, `SHELL`, `MSYSTEM` 등도 지운다.
    - 같은 문구가 `CODEX_HOME`이 맞는데도 났다. Codex 로그에 `renderer_ready_timeout receivedWebviewMessage=false`가 남고(화면이 30초 동안 메시지를 보내지 않음) CLI는 정상이었다. 창 다시 로드를 연달아 두 번 한 직후였고, VS Code를 완전히 닫았다 다시 띄우자 회복됐다. VS Code Windows webview 문제("Windows 10 노트북 시도" 기록과 같은 증상)로 보며 airlock과는 무관하다.
    - `--extensions-dir`를 바꾸면 Codex wrapper가 기본 확장 위치에서 `codex.exe`를 찾지 못한다. airlock이 wrapper 설정 `extensionsDirs`에 Codex 확장의 상위 디렉터리를 기록해 해결한다("Codex 지원"의 로그·설정 항목 참고).
- `airlock-codex-wrapper`: 공식 Codex 확장과 CLI 사이의 stdio JSON-RPC를 중계하고, airlock 세션 요청의 작업 폴더·환경을 원격 exec-server 하나로 바꾸며, 채팅 파일 링크의 대리 파일을 만든다. 단위 테스트 88개 통과. 자세한 내용은 "Codex 지원" 참고.
- 배포 묶음: Windows에서 `scripts/package-windows.ps1`, macOS/Linux에서 `scripts/package-windows.sh` → `release/win32-x64/`(`airlock.vsix`(wrapper와 airlock-remote 포함), 예비용 `airlock-remote.vsix`, `INSTALL.md`)와 zip(`scripts/package-all.sh`의 Windows 묶음과 같은 이름). 두 확장의 최소 VS Code 버전은 공식 확장과 같은 1.94다.
- `airlock` 확장 시제품: 로거, `Airlock: Attach Shadow Folder` / `Airlock: Detach Shadow Folder` 명령, 자동 attach, 프록시 MCP 서버(`Read`, `Write`, `Edit`, `Glob`, `Grep`, `Bash`), 자가 점검, 창이 열릴 때 세션 파일 갱신. 단위 테스트 121개 통과. 원격 단일 폴더 창에서 attach(세션 파일 생성 후 워크스페이스 열기) → 공식 확장이 로컬에서 shadow cwd로 실행되고, detach → 단일 폴더 창과 원격 실행으로 돌아옴을 확인했다. 이미 attach된 창에서 attach하면 세션 파일만 다시 기록한다. shadow `CLAUDE.md` 안내가 실제 대화에 반영됨을 확인했다.
- `airlock-remote` 시제품: `airlock-remote.exec` 명령(요청 검증, `$SHELL -c` 실행, 출력 크기 제한, 시간 제한 시 프로세스 그룹 종료), `airlock-remote.ripgrep` 명령(번들 rg를 셸 없이 실행), `airlock-remote.ping` 명령(버전 확인), `local.airlock-remote.inventory` 명령(확장 ID별 상태와 중복 설치 확인). 단위 테스트 23개 통과. CM3588 VS Code Server에 VSIX로 설치해 동작을 확인했다.

## Codex 지원 (진행 중)

2026-10-24 `codex` 브랜치를 `main`에 합쳤다(집 macOS → CM3588 WSL2 E2E 통과). 2026-10-26 회사 Windows 11 → Ubuntu 14.04(커널 4.4)에서 Codex 대화로 원격 명령 실행, 창을 다시 연 뒤 대화 목록 유지와 이어가기, 채팅 파일 링크를 확인했다. 같은 빌드(airlock 0.1.1)의 같은 창에서 Claude Code도 원격 Bash·Read, 인자 보정, 링크 대리 파일 미리 만들기가 그대로 동작했다.

공식 Codex 확장(`openai.chatgpt`)도 같은 창에서 로컬로 실행한다. 탐침·실험 기록은 [docs/codex-probe-notes.md](codex-probe-notes.md)에 있다(airlock-for-codex 저장소에서 옮겼고, 그 저장소는 2026-10-24 폐기했다). 2026-10-24 결정: 별도 확장을 만들지 않고 이 저장소의 airlock·airlock-remote 하나로 Claude와 Codex를 함께 지원한다.

- 연결 지점: `chatgpt.cliExecutable`(application 범위라 원격 창에서도 로컬 사용자 설정이 적용됨). 공식 확장은 `-c features.code_mode_host=true app-server --analytics-default-enabled`로 CLI를 실행하고 stdio JSON-RPC(app-server v2)로 통신한다. 세션 작업 폴더는 프로세스 cwd가 아니라 요청(`thread/start.cwd` 등)으로 온다.
- 원격 실행: Codex CLI의 `exec-server`(실험 기능). 원격에서 `codex exec-server --listen ws://127.0.0.1:0 --ws-auth capability-token ...`을 실행하고, 로컬 app-server에 `environment/add`로 원격 환경을 등록하면 명령·`apply_patch`·`AGENTS.md` 읽기가 원격에서 처리된다. Claude 쪽 프록시 MCP에 해당하는 것을 Codex는 공식 기능으로 처리한다.
- shadow 공유: Claude와 같은 shadow 우선 워크스페이스를 쓴다. 워크스페이스 설정 `remote.extensionKind`에 두 공식 확장을 함께 둔다. Codex 세션 메타데이터는 shadow 옆 `<hash>.codex.json`이다.
- wrapper: 요청의 작업 폴더가 shadow(또는 그 세션의 원격 경로)이면 `thread/start`·`thread/resume`·`thread/fork`·`turn/start`의 `cwd`와 `environments`를 원격 환경 하나로 바꾸고, 그 전에 `environment/add`를 보낸다. 환경이 어긋나면 Codex가 로컬에서 명령을 실행하므로(관측) 원격 환경 하나로 고정한다.
  - Windows 로컬: CLI는 바깥 `cwd`와 `runtimeWorkspaceRoots`를 로컬 절대경로로 해석한다. POSIX 원격 경로가 든 `runtimeWorkspaceRoots`는 `Invalid request: AbsolutePathBuf deserialized without a base path`로 거부되고("Could not start this chat"), 바깥 `cwd`는 현재 드라이브 경로(`C:\home\...`)로 바뀐다. 그래서 원격 경로가 로컬에서 절대경로가 아니면(`Path::is_absolute`) 이 두 필드에 shadow 경로를 넣고 `environments[].cwd`에만 원격 경로를 넣는다. macOS·Linux는 예전처럼 원격 경로를 넣는다.
  - 확인 (Windows codex.exe 0.164.0-alpha.11.1, 직접 app-server 시험과 실제 창): 명령은 원격 `cwd`에서 실행되고, `apply_patch`로 만든 파일은 원격에 생기며, 원격 `AGENTS.md`는 `# AGENTS.md instructions for <원격 경로>`로 실린다. 바깥 `cwd` 기준 `AGENTS.md`·실행 환경 MCP 탐색은 shadow 경로라 `is invalid on 'linux'` 로그가 남지만 대화에는 영향이 없다. 원격 프로젝트 `.codex/` 설정의 MCP 서버는 Windows에서 찾지 못할 수 있다(미확인).
  - 이어가는 대화: 창을 다시 연 뒤 공식 확장은 `thread/resume`(`cwd`만 있음)을 보내고, 그 뒤 `turn/start`는 `cwd: null`, `environments` 없이 `runtimeWorkspaceRoots: [shadow]`만 싣는다(관측). Codex는 원격 환경의 작업 폴더를 `thread/resume`의 `cwd`로 다시 정하므로 Windows에서는 shadow 경로가 원격 작업 폴더가 되어 명령이 `sandbox cwd URI ... is invalid`로 거부됐다. 그래서 wrapper는 airlock 세션의 모든 `turn/start`에 원격 환경(`environments[].cwd` = 원격 경로)을 넣는다. 세션은 `cwd` → 첫 환경 `cwd` → 첫 작업 루트 → 앞서 바꾼 요청의 스레드 id 순으로 알아본다.
  - `thread/resume`에 `environments`를 넣으면 명령이 Windows 로컬 Git Bash(`C:\tmp`)에서 실행됐다(관측). 넣지 않는다.
- 채팅 파일 링크: Codex 화면은 대상이 절대경로(`/`, `C:\`)인 링크만 파일 링크로 보고 상대경로는 웹 링크로 브라우저에서 연다. 공식 확장은 절대경로를 `Uri.file`로만 연다(확인, 확장 26.1021.22027). 그래서 모델이 쓴 원격 절대경로 링크(`[a.c](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f//home/u/proj/a.c:12)`)는 그대로는 열리지 않는다.
  - wrapper가 세션을 알아 둔 뒤 CLI -> 확장의 `agentMessage`·`plan` 글(`item/completed`, `turn/completed`, 지난 대화를 담은 응답)에서 원격 절대경로 링크마다 로컬 대리 파일 `<hash>.codex-links/<원격 경로 FNV-1a 해시>/<파일 이름>`을 만들고, 링크 대상을 그 경로(`<...:12>`, 줄 위치 유지, `/` 구분)로 바꾼다. 스트리밍 조각은 바꾸지 않는다(`item/completed`가 같은 id 항목을 통째로 교체함, 확인).
  - 대리 파일 첫 줄은 `Airlock placeholder for the remote file <원격 경로>`, 나머지는 링크 줄 수만큼 빈 줄이다. airlock이 이 줄을 읽어 원격 파일로 바꿔 연다. 원격 프로젝트 밖 파일도 원격 파일로 열린다(확인: `/home/<사용자>/.bashrc`). 로컬에 같은 경로가 있는 파일(`/etc/hosts`)도 대리 파일을 거치므로 원격 파일이 열린다.
  - 원격 폴더 이름으로 시작하는 상대경로로 바꾸는 방식은 위 이유로 버렸다.
  - Windows 확인 (2026-10-26): 링크 대상이 `<c:/Users/.../shadows/<hash>.codex-links/<해시>/AGENTS.md:6>` 형태로 바뀌고, Codex 화면이 이를 파일 링크로 열었다. airlock이 원격 파일의 해당 줄(1·6·7·8행)과 프로젝트 밖 `~/.bashrc`를 열었다.
  - 답변을 복사하면 링크 대상은 대리 파일 경로로 나온다(macOS도 같음).
- 로그: `<로컬 데이터>/airlock/logs/codex-wrapper.log`. 설정 파일은 실행 파일 옆 `airlock-codex-wrapper.json`(`cliPath`, `logDir`, `logLevel`, `extensionsDirs`).
  - `extensionsDirs`: `codex` 실행 파일을 찾을 확장 디렉터리 목록. `VSCODE_EXTENSIONS`, `~/.vscode/extensions`보다 먼저 찾는다. airlock이 창마다 실제 Codex 확장의 상위 디렉터리(`--extensions-dir` 반영)를 맨 앞에 넣는다(최대 4개). `chatgpt.cliExecutable`이 airlock-codex-wrapper일 때만 기록한다.
- 원격 codex: 공식 확장과 같은 버전의 원격 플랫폼 VSIX에서 `extension/bin/<binDir>/`를 꺼내 원격 `~/.airlock/codex/<확장 버전>/<binDir>/`에 올린다(약 440MB, 버전마다 한 번. 탐침 때는 `~/.airlock-codex/`를 썼다).
  - 원격 플랫폼 대응(`airlock-remote/src/codex/service.ts`의 `TARGETS`): `linux-x64` → `linux-x86_64`, `linux-arm64` → `linux-aarch64`, `darwin-arm64` → `macos-aarch64`, `darwin-x64` → `macos-x86_64`. macOS는 2026-10-27 Windows → macOS 원격 창에서 "unsupported remote platform darwin-arm64"가 나서 추가했다(airlock·airlock-remote 0.1.2). darwin-x64 디렉터리 이름은 Marketplace VSIX(26.1021.22027)를 받으며 확인했다. macOS 원격 실동작은 미확인.
  - 원격 쪽 프로세스 명령행 확인은 Linux `/proc`, 그 외 `ps`를 쓰고, 압축 해제는 `tar`라 macOS에서도 같은 코드로 동작하도록 되어 있다.
- 진행 계획
  1. ~~Codex wrapper를 이 저장소로 이동~~ (로그 위치와 메타데이터 이름을 통합 규칙으로 변경)
  2. ~~`airlock-common`: Codex 원격 명령 계약~~ (`airlock-common/codex`: `airlock-remote.codexStatus`·`codexInstall`·`codexStart`, `RemotePing.codexProtocolVersion`)
  3. ~~`airlock-remote`: codex 압축 해제, exec-server 시작·종료(토큰 인증, `127.0.0.1`), `vscode.env.asExternalUri`로 포트 전달~~ (`airlock-remote/src/codex/`, 버전 0.1.0)
     - exec-server는 `--listen ws://127.0.0.1:0`으로 띄우고 stdout 첫 줄(`ws://127.0.0.1:<port>`)로 포트를 받는다. 토큰은 `--ws-token-sha256`에 해시만 넘겨 프로세스 인자에 남지 않게 한다. 포트 전달 주소의 `localhost`도 Codex가 루프백으로 받아들인다(`connect_options.rs`).
     - 확장 호스트마다 하나만 띄우고 같은 확장 버전 요청에는 같은 접속 정보를 돌려준다. 새 프로세스 그룹으로 실행해 종료할 때 하위 셸까지 끝낸다.
     - 확장 호스트가 비정상 종료되면 exec-server가 남으므로 `~/.airlock/codex/run/<확장 호스트 pid>.pid`를 남기고, 다음 시작 때 주인이 없고 명령행이 exec-server인 것만 종료한다.
     - 설치는 같은 디렉터리의 임시 위치에 `tar -xzf`로 풀고 실행 파일을 확인한 뒤 이름을 바꿔 넣는다. 압축 파일과 임시 위치는 항상 지운다.
     - CM3588 WSL2에서 adapter 단독 시험: 165MB 압축 해제 5초, 버려진 exec-server(자기 프로세스 그룹으로 남음)를 다음 정리에서 종료·pid 파일 삭제 확인.
  4. ~~`airlock`: Codex wrapper 배치와 `chatgpt.cliExecutable` 설정, 원격 codex 업로드, Codex 세션 메타데이터 기록, 두 공식 확장을 함께 다루는 워크스페이스 설정, 기존 저장소 이전(아래)~~
     - 4a 공용 `shadow`·`setup`에서 Claude 부분 분리(`AgentSession`), 4b 워크스페이스에 Codex 추가·준비 중 메타데이터·기존 워크스페이스 이전, 4c `airlock/src/codex/setup/`(Codex 확장이 설치돼 있을 때만, codex CLI 직접 지정은 wrapper 설정 `cliPath`로 옮김), 4d `airlock/src/codex/controller.ts`·`codex/remote/`(Marketplace에서 원격 플랫폼 VSIX를 받아 `extension/bin/<binDir>/`만 tar.gz로 묶어 업로드, 압축은 `<저장소>/codex/<확장 버전>/`에 캐시)
     - 로컬 PC가 Marketplace에 닿지 않으면 오류 문구가 알려 주는 캐시 위치(`<저장소>/codex/<버전>/linux-x64.vsix`)에 VSIX를 직접 두면 된다.
  5. ~~Codex wrapper: 메타데이터의 exec-server 주소가 열릴 때까지 대기~~
     - `execServerUrl`이 비어 있어도(준비 중) airlock 세션으로 인식한다. 버리면 일반 세션이 되어 Codex가 로컬에서 명령을 실행한다.
     - 세션 요청이 오면 주소가 채워지고 TCP 접속이 될 때까지 메타데이터를 다시 읽으며 최대 15초 기다린다. 기다리는 동안 확장 -> CLI 요청이 모두 멈추므로 짧게 둔다. 한 번 포기한 주소로는 메타데이터가 바뀔 때까지 다시 기다리지 않는다.
     - 끝내 준비되지 않으면 원격 환경을 등록하지 않고 바꾼 요청만 보낸다. CLI가 알 수 없는 환경 오류를 내므로 로컬에서 실행되지 않는다(원격 Codex 첫 설치처럼 오래 걸리면 그동안의 대화는 오류).
  6. 패키징(wrapper 2개 포함)과 집(macOS → CM3588) E2E ~~완료~~(Claude·Codex 대화, 원격 Codex 자동 준비, 채팅 파일 링크, 기존 워크스페이스 이전과 Claude 대화 목록 유지, 원격 창 wrapper 교체), Windows(회사 Windows 11 → Ubuntu 14.04)는 원격 Codex 자동 준비와 원격 명령·파일 수정까지 확인
  7. 문서 정리
- 확장 ID: `local.airlock`을 유지한다(2026-10-24 결정). 표시 이름만 바꾼다. 저장소 위치, `globalState`(폴더별 선택, 프록시 접속 정보), 설정 `airlock.*`은 그대로 이어진다.
- **shadow 경로 규칙을 바꾸지 않는다.** Claude Code는 대화 기록을 작업 폴더 경로별(`~/.claude/projects/<경로를 -로 바꾼 이름>/`)로 저장하고, airlock 창의 작업 폴더는 shadow(`<저장소>/shadows/<hash>`)다(확인: `...-globalStorage-local-airlock-shadows-<hash>`). 확장 ID·저장소 위치·해시 규칙이 바뀌면 기존 대화 목록이 보이지 않는다. 이전 작업은 워크스페이스 파일의 설정과 표시 이름만 고치고 경로는 바꾸지 않는다.
  - 확장을 제거하면 VS Code가 저장소(shadow)를 지우지만 대화 파일은 `~/.claude`에 남는다. 다시 설치하면 같은 경로로 shadow가 만들어져 대화 목록이 다시 보인다.
- 기존 저장소 이전 (Claude 전용 버전에서 업그레이드한 사용자): 활성화할 때마다 멱등으로 실행한다.
  - `<저장소>/workspaces/*/*.code-workspace`: `remote.extensionKind`에 `openai.chatgpt: ["ui"]`가 없으면 추가한다. 다른 설정과 폴더는 그대로 둔다. shadow 폴더 표시 이름이 `"<이름> (Claude)"`이면 `"<이름> (Airlock)"`으로 바꾼다.
  - 현재 창이 airlock 창이고 방금 Codex 설정이 추가됐으며 Codex 공식 확장이 설치돼 있으면, 창을 다시 열어야 Codex가 로컬에서 실행된다고 안내한다.
  - `chatgpt.cliExecutable`이 다른 위치의 `airlock-codex-wrapper`를 가리키면(탐침용 수동 배치) 새 위치로 바꾼다.
  - 로컬 실행 방지: airlock 창이 열리면 Codex 세션 메타데이터를 원격 준비보다 먼저 기록한다. 메타데이터가 없으면 wrapper가 airlock 세션을 알아보지 못해 Codex가 shadow에서 로컬로 명령을 실행하기 때문이다.

### 데이터 저장 위치

대화 기록과 airlock 상태는 모두 로컬(공식 확장이 실행되는 PC)에 있다. 원격에는 프로젝트 파일 외에 airlock이 설치·실행하는 프로그램과 로그만 남는다. Windows의 wrapper·로그(`%LOCALAPPDATA%\airlock`)와 airlock 저장소(`%APPDATA%\Code\User\globalStorage\local.airlock`)는 회사 PC에서 확인했다(2026-10-26). 나머지 Windows 경로는 VS Code·CLI 기본 위치로 예상한 값이다. `CLAUDE_CONFIG_DIR`을 지정한 PC에서는 Claude 대화 기록이 그 아래 `projects/`에 있다(회사 PC 확인).

| 항목 (로컬) | macOS | Windows (예상) |
|---|---|---|
| Claude 대화 기록 | `~/.claude/projects/<이름표>/*.jsonl` | `%USERPROFILE%\.claude\projects\<이름표>\*.jsonl` |
| 이름표 = shadow 경로의 영숫자 외 문자를 `-`로 | `-Users-<사용자>-Library-Application-Support-Code-User-globalStorage-local-airlock-shadows-<hash>` (확인) | `C--Users-<사용자>-AppData-Roaming-Code-User-globalStorage-local-airlock-shadows-<hash>` |
| Codex 대화 기록 (날짜별, 대화마다 작업 폴더 기록: macOS·Linux는 원격 경로, Windows는 shadow 경로) | `~/.codex/sessions/<년>/<월>/<일>/rollout-*.jsonl`, `~/.codex/*.sqlite` (확인) | `%USERPROFILE%\.codex\sessions\...` |
| airlock 저장소: shadow, 워크스페이스 파일, Claude·Codex 세션 메타데이터(접속 토큰 포함), Codex 링크 대리 파일(`shadows/<hash>.codex-links/`) | `~/Library/Application Support/Code/User/globalStorage/local.airlock/` | `%APPDATA%\Code\User\globalStorage\local.airlock\` |
| airlock 내부 상태(`globalState`: 폴더별 선택, 프록시 접속 정보) | `~/Library/Application Support/Code/User/globalStorage/state.vscdb` | `%APPDATA%\Code\User\globalStorage\state.vscdb` |
| wrapper 2개, wrapper 로그 | `~/Library/Application Support/airlock/{bin,logs}/` | `%LOCALAPPDATA%\airlock\{bin,logs}\` |
| VS Code 사용자 설정(`claudeCode.claudeProcessWrapper`, `chatgpt.cliExecutable`) | `~/Library/Application Support/Code/User/settings.json` | `%APPDATA%\Code\User\settings.json` |

- `airlock.storageRoot`를 지정하면(회사 NAC 예: `%LOCALAPPDATA%\Temp\Home\airlock`) 저장소와 wrapper·로그가 그 아래로 가고, Claude 대화 이름표도 그 경로 기준이 된다(`C--Users-<사용자>-AppData-Local-Temp-Home-airlock-shadows-<hash>`). **한 번 정한 뒤 바꾸면 기존 Claude 대화 목록이 보이지 않는다.**

| 항목 (원격, Linux) | 경로 | 내용 |
|---|---|---|
| 원격 확장 | `~/.vscode-server/extensions/local.airlock-remote-<버전>/` | airlock-remote |
| 원격 확장 로그 | `~/.vscode-server/data/logs/<날짜>/.../local.airlock-remote/` | 실행한 명령(앞 200자)이 남는다 |
| Codex 프로그램 | `~/.airlock/codex/<확장 버전>/linux-<arch>/` | 약 440MB, 버전마다 한 번 |
| Codex 실행 보조 임시 파일 | `~/.codex/tmp/arg0/` | exec-server가 만든다(확인) |
| 대화 기록 | 없음 | |

- 관측: CM3588의 `~/.claude`, `~/.claude.json`이 실험 기간에 바뀌었다. Codex 실험 창(워크스페이스 설정에 Codex만 로컬 실행으로 둠)에서 Claude 공식 확장이 원격 쪽에서 실행된 것으로 본다. 합친 airlock 워크스페이스는 두 공식 확장을 모두 로컬 실행으로 두므로 해당하지 않는다.

## 업데이트 위험 요소

공식 확장을 수정하지 않고 번들 CLI 경로를 그대로 쓰므로, 확장·CLI 업데이트는 버전 고정 없이 바로 반영된다. 다만 아래 의존은 업데이트로 바뀔 수 있다. 공식 확장 업데이트 후에는 이 항목들을 다시 확인한다.

| 의존 | 종류 | 바뀌었을 때의 결과 |
|---|---|---|
| `claudeCode.claudeProcessWrapper` 설정 | 공개 설정 | airlock 전체 동작 불가. 대체할 연결 지점 없음 |
| 원격 창에서 machine 범위 사용자 설정 유지 | 관측된 동작 (현재 깨짐) | 설정 UI로 사용자 설정을 바꾸면 wrapper 설정이 사라지고 공식 확장이 번들 CLI를 직접 실행한다. shadow 거부 규칙과 `.mcp.json`으로 로컬 툴 차단과 원격 툴은 유지되고, `--tools` 허용 목록만 빠진다. 창을 다시 로드하면 돌아온다 |
| shadow 프로젝트 MCP 설정(`.mcp.json`, `enabledMcpjsonServers`) | 문서화된 동작 | wrapper가 빠진 세션에서 원격 툴이 없다 |
| 세션 cwd = 첫 번째 워크스페이스 폴더 `fsPath` | 관측된 동작 | wrapper가 메타데이터를 찾지 못해 보정 없이 실행 → 로컬 툴이 켜진 채 shadow에서 실행 (위험) |
| 세션 판별(`--input-format`/`--output-format stream-json`) | 관측된 동작 | 보정 없이 실행 → 위와 같은 위험 |
| `--mcp-config`가 SDK `initialize`에 밀리지 않음 | 관측된 동작 | 원격 툴이 사라짐. 로컬 툴은 차단 상태이므로 "원격 접근 불가"로 안내됨 |
| `--tools`가 SDK에 밀리지 않음 (공식 확장이 SDK `tools` 옵션을 쓰지 않아 SDK가 `--tools`를 넘기지 않음) | 관측된 동작 | 허용 목록이 무시됨 → `LOCAL_TOOLS` 이중 차단만 남음. 새 로컬 툴은 차단되지 않음 (위험) |
| 내장 툴 허용 목록 `BUILTIN_TOOL_ALLOWLIST` | 버전별 목록 | 새 내장 툴은 기본으로 꺼짐 (안전). 쓸모 있는 새 툴은 목록에 추가해야 쓸 수 있음. 없는 이름은 CLI가 무시함 (확인) |
| `--add-dir=<fsPath>` 형식 | 관측된 동작 | 원격 경로가 그대로 넘어감 (무해, CLI 디버그 경고만 발생) |
| shadow 프로젝트 설정의 HTTP 훅(PreToolUse, Stop) | 문서화된 동작 | 승인 전 diff와 응답 링크 대리 파일이 사라짐. 툴 차단과 MCP는 유지 |
| cwd의 `CLAUDE.md` 로드 (`--setting-sources`에 `project` 포함) | 문서화된 동작 | 원격 위치 안내가 사라짐. 툴 차단과 MCP는 유지 |
| Codex 링크 처리(절대경로만 파일 링크, `Uri.file`로 열고 줄 위치 선택, `item/completed`가 항목 교체) | 관측된 동작 | Codex 채팅의 파일 링크가 열리지 않거나 줄 위치를 잃음. 원격 실행에는 영향 없음 |

## 다음 단계

0. 업데이트 내성 보강 (우선)
   - 차단 목록을 허용 목록으로 전환: 완료. `--tools` 허용 목록 + `--disallowedTools` 이중 차단. 오프라인 init 확인으로 내장 툴이 허용 목록만 남고 airlock MCP 툴은 유지됨을 확인했다.
     - 확인 사항: 없는 툴 이름은 무시됨, `Agent`는 `Task`의 별칭, MCP 툴은 `--tools ""`에서도 유지, 공식 확장은 SDK `tools` 옵션을 넘기지 않음
     - `--restricted`는 쓰지 않는다. 코드 실행 툴을 제거하지만 사용자·프로젝트·로컬 설정 파일을 모두 무시해 공식 확장과 같은 경험을 깨뜨린다.
   - 정책 갱신 전파: 완료. airlock은 창이 열릴 때 세션 파일(메타데이터, `CLAUDE.md`)을 현재 정책으로 갱신한 뒤 프록시 서버를 시작하고, wrapper는 서버 준비 후 메타데이터를 다시 읽는다. airlock 업데이트 후 재 attach 없이, 복원된 대화에도 새 정책이 적용된다 (확인).
   - Windows 실사용 확인: 완료 (Windows 11 VS Code → Remote-SSH → Ubuntu 14.04, "현재 상태" 참고). 세션 시작 시 콘솔 창 미표시, 통합 터미널이 원격 프로젝트 경로에서 시작함도 확인. 회사 NAC PC에서 기본 위치로 동작해 `airlock.storageRoot`는 필요하지 않았다(지정 시 동작은 미검증).
   - 업데이트 감지·자가 점검: 완료 ("airlock 확장 구조"의 `src/claude-code/selfcheck/` 참고). 실제 창에서 통과(약 25초)와, wrapper 설정이 사라진 상태의 경고를 확인했다. airlock이 공식 확장 버전 변화를 감지하면 오프라인 init 확인(아래 "개발 시 주의")으로 (1) 현재 내장 툴 중 허용·차단 어느 목록에도 없는 새 툴을 알리고 (2) shadow에서 wrapper를 실행해 로컬 툴이 남지 않았는지, airlock MCP 툴이 있는지 확인해 실패 시 경고한다.
   - 업데이트 후 점검 스크립트: 직접 호출 시험(MCP Read/Bash, wrapper 로그의 `final_args`)을 `scripts/`로 정리한다.

1. ~~탐침으로 실제 호출 확인~~ 완료 ("탐침 기록" 참고)
   - 원격 창에서는 간단한 메시지만 보낸다. 프록시 툴이 없어 파일 작업이 로컬 파일시스템에 적용된다.
2. shadow 우선 폴더 방식 검증: attach/detach 흐름 확인 완료 ("airlock 시제품 검증" 참고)
   - 확인된 부작용과 대응
     - 터미널: 원격 창의 통합 터미널은 원격에서 실행되는데, 기본 cwd가 첫 번째 폴더(로컬 shadow 경로)라서 "Starting directory (cwd) ... does not exist"로 실패한다. 워크스페이스 설정 `terminal.integrated.cwd`를 원격 프로젝트 경로로 지정하면 해결된다 (확인 완료). airlock 워크스페이스 파일에 함께 기록한다.
     - 탐색기: shadow 폴더가 루트 폴더로 표시된다. 루트 폴더는 `files.exclude` 대상이 아니어서 숨길 공개 방법을 아직 찾지 못했다. 폴더 이름(`name`)을 명확히 하고, 원격 `CLAUDE.md`·`.claude/` 읽기 전용 동기화 위치로 활용하는 방안을 검토한다.
     - 원격 폴더의 창 범위 설정: 멀티 루트에서는 폴더 설정(`.vscode/settings.json`) 중 리소스 범위 설정만 적용된다. 원격 폴더의 창 범위 설정이 필요하면 워크스페이스 파일로 복사하는 방안을 검토한다.
   - 현재 attach는 원격 단일 폴더 창만 지원한다. 사용자가 저장한 `.code-workspace` 창 지원 방식은 미정.
   - 남은 확인: 검색·SCM(git)·작업(tasks)·디버그 구성 영향 (Windows 동작은 확인, `airlock.storageRoot` 지정 시 동작은 미검증)
3. wrapper에 세션 인자 주입 구현: 완료 (세션 메타데이터 + shadow `CLAUDE.md` 방식)
   - 남은 확인: CLI가 `--disallowedTools`를 이미 받은 경우 반복 지정 동작, 새 대화 시작 시 `CLAUDE.md` 로드 (진행 중 대화 반영은 확인)
4. 프록시 MCP 서버
   - 4a `--mcp-config` 적용 확인, 4b airlock 내장 HTTP 서버 + `Read`: 완료 ("프록시 MCP 검증" 참고)
   - 4c `airlock-remote` 확장 + `Bash`: 완료 (직접 호출과 실제 대화 모두 확인)
   - `Write`, `Edit`, `Glob`, `Grep` 추가: 완료. 툴 이름과 파라미터는 공식 CLI 내장 툴과 같다. 실제 대화(Windows 11 → Ubuntu 14.04, 권한 모드 auto)에서 Write → Read → Edit → Glob → Grep → Bash(`rm`) 순서로 원격 파일 생성·수정·검색·삭제를 확인했다.
     - 관측: 20GB 저장소(파일 약 11만 개)에서 Glob 0.6초, Grep은 OS 캐시가 빈 첫 실행 46초, 이후 0.3초. rg 시간 제한은 120초.
   - 자동 attach: 완료 ("자동 attach 검증" 참고). 남은 것: "Always/Never for This Folder" 실제 UI 확인(판단 로직은 단위 테스트로 확인), 폴더별 선택 초기화 명령, 알림 문구 다국어 지원
   - 검토: airlock 활성화 시점을 앞당겨(`*` 등) 복원된 대화의 MCP 대기 시간(약 6초) 줄이기
5. wrapper 설정 관리: 완료 (airlock.vsix 통합, 로컬 자동 설정, 원격 자동 설치. "airlock 확장 구조"의 `src/setup/` 참고). 남은 것: SSH 직결 모드
6. 남은 검증: 폐쇄망 원격에 workspace 확장 설치 가능 여부(`remote.downloadExtensionsLocally` 또는 원격 컨텍스트 VSIX 설치), 채팅 내 파일 링크/diff 열기 동작, 툴 이름 표시 차이(`mcp__...` vs `Read`)

## 개발 시 주의

- 공식 확장으로 Claude Code를 쓰면서 개발하면 **개발 중인 wrapper를 통해 자기 자신이 실행된다.** `claudeProcessWrapper`는 `target/release`를 직접 가리키지 말고 검증된 빌드를 배포 디렉터리에 복사해 지정한다. (Windows에서 실행 중인 exe 잠금으로 `cargo build`가 실패하는 문제도 회피) 인자 주입 작업 중에는 터미널 CLI로 작업하는 것도 방법이다.
- 배포 디렉터리: `dirs::data_local_dir()/airlock/bin/` (로그와 같은 루트)
  - macOS: `~/Library/Application Support/airlock/bin/`, Linux: `~/.local/share/airlock/bin/`, Windows: `%LOCALAPPDATA%\airlock\bin\`
  - 회사 Windows(NAC)에서도 기본 위치 `%LOCALAPPDATA%\airlock\bin\`에 배치·교체·실행할 수 있었다 (2026-10-26 확인).
- 배포 절차 (macOS/Linux, 저장소 루트에서 실행):
  ```sh
  cargo test --manifest-path airlock-claude-code-wrapper/Cargo.toml
  cargo build --release --manifest-path airlock-claude-code-wrapper/Cargo.toml
  BIN_DIR="$HOME/Library/Application Support/airlock/bin"   # Linux: $HOME/.local/share/airlock/bin
  mkdir -p "$BIN_DIR"
  cp -p airlock-claude-code-wrapper/target/release/airlock-wrapper "$BIN_DIR/airlock-wrapper.new"
  mv -f "$BIN_DIR/airlock-wrapper.new" "$BIN_DIR/airlock-wrapper"
  ```
  - 대상 파일에 직접 덮어쓰지 않고 같은 디렉터리의 임시 파일에 복사한 뒤 `mv`로 교체한다. 새 세션이나 `auth status` 호출이 복사 도중의 불완전한 파일을 실행하는 것을 막는다.
  - `-p`로 실행 권한과 수정 시각을 유지한다.
  - 이미 실행 중인 세션에는 반영되지 않는다. 교체 후 새 채팅을 열어 세션이 정상 시작되는지, `wrapper.log`에 새 기록이 남는지 확인한다.
  - Windows는 세션 동안 wrapper 프로세스가 유지되어 exe를 덮어쓸 수 없다. 이름 변경은 가능하므로 airlock이 배치할 때 기존 파일을 `.old`로 옮긴다. 새 `airlock.vsix`를 설치하고 로컬 창을 열면 교체된다 (확인 완료).
- 테스트 설정 (VS Code 사용자 `settings.json`). JSON에서는 `~`가 확장되지 않으므로 절대경로를 쓴다. `remote.extensionKind`는 airlock이 창별 워크스페이스 설정으로 관리하므로 사용자 설정에 넣지 않는다. 사용자 설정에 넣으면 airlock이 처리하지 않은 모든 원격 창에서 공식 확장이 "no folder" 오류로 시작되지 않는다.
  ```json
  {
      "claudeCode.claudeProcessWrapper": "<배포 디렉터리 절대경로>/airlock-wrapper"
  }
  ```
- TS 패키지 빌드/테스트 (저장소 루트에서 실행): `npm install` 후 `npm run typecheck && npm test && npm run build` (모든 워크스페이스 대상)
- 확장 아이콘: 원본은 각 패키지의 `media/icon.svg`이고, `npm run icons`로 256px `media/icon.png`를 만들어 함께 커밋한다(VS Code 확장 아이콘은 PNG만 허용, 최소 128px). SVG는 `.vscodeignore`로 패키지에서 뺀다.
  - 모티프는 에어록 해치(이중 미닫이문)이며, airlock-remote는 서버 배지를 붙인 변형이다. Claude·Anthropic 브랜드 색(주황 계열)과 로고는 쓰지 않는다.
- 테스트 인스턴스에 설치할 vsix도 `scripts/package-windows.ps1`로 만든 `release/` 것을 쓴다. 따로 만들면 release가 오래된 채로 남는다.
- Windows 직접 빌드: 저장소 루트 `.cargo/config.toml`이 MSVC 타깃에 `+crt-static`을 지정한다. cargo는 실행 위치에서 상위로 설정을 찾으므로 저장소 안에서 실행해야 적용된다. 배포 묶음은 `scripts/package-windows.ps1`.
- Windows 11에는 `wmic`이 없다. 프로세스 확인은 PowerShell `Get-CimInstance Win32_Process`를 사용한다.
- 버전 올리기: 저장소 루트에서 `npm run set-version -- <버전>`. 확장 2개의 `package.json`, wrapper 2개의 `Cargo.toml`과 `Cargo.lock`, 루트 `package-lock.json` 8곳을 한 번에 바꾼다. 인자 없이 실행하면 현재 버전만 보여 준다. 한 파일에서 버전을 한 곳에서 찾지 못하면 아무것도 쓰지 않고 멈춘다. `airlock.vsix`의 `resources/airlock-remote.json`은 패키징할 때 manifest에서 만들어지고, `airlock-common`은 패키징되지 않아 대상이 아니다. 바꾼 뒤 `npm run build`와 배포 묶음 스크립트를 다시 실행해야 배포물에 반영된다.
- 로컬 OS 별 배포 묶음(전체): `scripts/package-all.sh` (macOS arm64에서 실행). darwin-arm64(기본 빌드), linux-x64(`cargo zigbuild`, musl 정적 링크), win32-x64(mingw 교차 빌드, Windows 기본 DLL만 의존)를 `release/<target>/`와 `release/airlock-<target>.zip`으로 만든다. 마지막에 win32-x64를 묶으므로 실행 뒤 `airlock/airlock.vsix`는 Windows용이다. 로컬에 설치할 때는 `release/<target>/airlock.vsix`를 쓴다.
  - 전제: `rustup target add x86_64-pc-windows-gnu x86_64-unknown-linux-musl`, mingw-w64, zig, `cargo install cargo-zigbuild --locked` (macOS 27에서는 Homebrew가 OS 버전을 몰라 `brew install cargo-zigbuild`가 실패했다). 원격(airlock-remote)은 TS뿐이라 플랫폼과 무관하다.
- Windows 크로스 빌드 배포 묶음: `scripts/package-windows.sh`. 전제는 `rustup target add x86_64-pc-windows-gnu`와 mingw-w64(`x86_64-w64-mingw32-gcc`, Homebrew `mingw-w64`). 결과물 `release/`는 git에 올리지 않는다.
- airlock-remote 원격 설치: `scripts/deploy-remote.sh <ssh 호스트>` (빌드 → VSIX 패키징 → 원격 VS Code Server CLI로 설치). 이미 열린 원격 창은 다시 로드해야 반영된다.
  - EDH의 원격 개발 경로(`--extensionDevelopmentPath=vscode-remote://<authority>/...`)는 지정한 authority에만 적용되어 다른 SSH 별칭으로 연 창에는 올라가지 않는다. 원격 VS Code Server에 설치하면 별칭과 무관하게 올라가므로 설치 방식을 쓴다.
- Extension Development Host 실행: `code --extensionDevelopmentPath=<airlock 절대경로> --remote <authority>` (아래 환경변수 제거와 함께 사용)
  - CLI로 띄운 Extension Development Host는 폴더 인자(`--folder-uri`, `--remote <authority> <경로>`의 경로)를 무시한다. `--remote`만 적용되어 빈 원격 창이 열리므로, 창이 뜬 뒤 원격 폴더를 연다.
  - 이미 열린 Extension Development Host가 있으면 새 창을 열지 않고 그 창을 리로드하며, 새로 넘긴 인자(개발 경로 포함)는 무시된다. 인자를 바꾸려면 창을 닫고 다시 띄운다.
  - 로그는 출력 패널 "Airlock for AI Agent"에 남는다. 파일은 VS Code 로그 디렉터리의 `windowN/exthost/local.airlock/` 아래에 있다.
- publisher는 확장 ID의 일부다(`local.airlock`, `local.airlock-remote`). 바꾸면 VS Code가 다른 확장으로 취급해 저장소 위치(`globalStorage/<publisher>.airlock`)와 `globalState`가 새로 시작되고, 예전 확장과 새 확장이 같은 명령 ID로 충돌한다. 그래서 `local`을 유지한다 (2026-10-20 `gwondori`로 바꿨다가 되돌림). 바꿀 때는 예전 ID를 정리하는 이전 절차가 함께 필요하다.
  - TypeScript 6 이후 `@types` 자동 포함이 꺼졌으므로 `tsconfig.json`의 `types`에 `node`를 명시한다.
- 회사 Windows(NAC) 실측 (2026-10-26): `%LOCALAPPDATA%\airlock\{bin,logs}`, `%APPDATA%\Code\User\globalStorage\local.airlock`에 쓰기와 실행 파일 실행이 막히지 않았고 `airlock.storageRoot` 없이 Claude·Codex 모두 동작했다. 이 경로들이 막히는 환경에서만 `airlock.storageRoot`(와 필요하면 `AIRLOCK_LOG_DIR`)를 `%LOCALAPPDATA%\Temp\Home` 아래로 지정한다.
- macOS에서 Xcode 업데이트 후 라이선스에 동의하지 않으면 `cargo build`가 링크 단계에서 `cc` exit 69로 실패한다. 사용자가 `sudo xcodebuild -license`로 직접 동의해야 한다.
- 오프라인 init 확인: CLI를 `--input-format stream-json --output-format stream-json --verbose`로 실행하고 사용자 메시지 한 줄을 넣되 `ANTHROPIC_BASE_URL=http://127.0.0.1:9`(닫힌 포트)로 지정하면, API 요청이 기기 밖으로 나가지 않은 채 첫 `system/init` 메시지에서 실제 툴 목록(`tools`)과 MCP 서버 상태(`mcp_servers`)를 볼 수 있다. 메시지를 넣지 않으면 init이 나오지 않는다. API 재시도 때문에 프로세스는 `timeout`으로 끊는다.
  - shadow 디렉터리에서 wrapper를 `airlock-wrapper <번들 CLI> --input-format stream-json --output-format stream-json --verbose`로 실행하면 메타데이터 보정까지 포함한 실제 경로를 확인할 수 있다.
  - 사용자 설정의 SessionStart 훅 등이 실행되므로 탐침 목적이 아니면 남발하지 않는다.
- Claude Code 세션 안의 셸에서 `code` CLI로 창을 열면 그 셸의 환경변수(`CLAUDECODE`, `CLAUDE_CODE_SESSION_ID` 등)가 새 창의 확장 호스트로 넘어가 탐침 결과가 오염된다. `CLAUDE*`, `MCP_*` 변수를 제거하고 실행한다.
  ```sh
  env $(env | grep -oE '^(CLAUDE[A-Z_]*|MCP_[A-Z_]*)=' | tr -d '=' | sed 's/^/-u /') code --new-window <workspace>
  ```

## 코딩 스타일

- Rust: 타입 PascalCase, 함수/변수 snake_case, 상수 SCREAMING_SNAKE
- JS/TS: 타입 PascalCase, 함수/변수 camelCase, 상수 SCREAMING_SNAKE
- 들여쓰기 space 4 (JSON 포함)
- 블록: 함수/타입 정의는 K&R. Rust 내부 블록(`if`/`match`/`for`/`while`)은 BSD(여는 중괄호 다음 줄), JS/TS는 K&R
- 함수 파라미터는 한 줄로 작성
- 하드코딩 금지. OS/공용 라이브러리 API 활용 (예: `dirs`, `which`, `globalStorageUri`)
- 디버그용 `print`/`console.log` 직접 사용 금지. Rust는 `log`, VS Code 확장은 `LogOutputChannel`
- 주석은 평범하고 딱딱한 말투
- 테스트: Rust는 파일 내 `#[cfg(test)] mod tests`, TS는 파일 옆 colocate 또는 `__tests__/`
- 작업 범위 밖 코드 수정이 필요하면 먼저 질문한다.

## 커밋

- 커밋과 푸시는 Claude가 판단해서 진행해도 된다 (2026-10-19 사용자 허용). 작업 단위로 나눠 커밋하고 `origin`(`https://git.gwondori.org/Public/ai-agent-for-airgap-env.git`)의 `main`에 푸시한다.
- 커밋 메시지는 기존처럼 한국어로 요약한다.