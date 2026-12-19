> **옛 방식(Airlock) 기록이다.** 2026-12-19 원격 CLI 방식으로 전환하면서 이 설계는 버렸다. 코드 링크는 옛 방식의 마지막 커밋 `8c9de2f`를 가리킨다. 현재 설명은 저장소 루트 [ReadMe.md](../../ReadMe.md)에 있다.

# Airlock for AI Agent

> 저장소 이름이 airlock-for-claude-code → airlock-for-ai-agent → ai-agent-for-airgap-env로 바뀌었다. 공식 Claude Code 확장(`anthropic.claude-code`)과 공식 Codex 확장(`openai.chatgpt`)을 함께 지원하며, 둘 다 Windows·macOS 로컬에서 실사용을 확인했다. 아래 상세 설명은 Claude Code를 예로 들어 쓰여 있다. Codex도 같은 shadow 워크스페이스와 원격 실행 구조를 쓰고, 원격 명령 실행만 Codex CLI의 exec-server를 거친다.

폐쇄망(인터넷 불가) 원격 서버를 VS Code Remote-SSH로 열었을 때, **Claude Code와 Codex는 인터넷이 되는 로컬 PC에서 실행하고 파일·명령 작업만 원격으로 프록시**하는 VS Code 확장이다.

[justimyhxu/claude-code-local-for-vscode](https://github.com/justimyhxu/claude-code-local-for-vscode)를 밑바탕부터 재구현했다. 원본은 공식 확장의 minified `extension.js`에 앵커 기반 패치를 적용하는 구조라 Claude Code가 업데이트될 때마다 깨지고, CLI를 버전 고정으로 번들하며, Local Mode가 macOS ARM64 전용이었다. Airlock은 이 세 가지를 모두 없앤다.

- Windows / macOS / Linux 로컬 모두 동작한다.
- 공식 확장·CLI 업데이트(새 모델, 새 기능)가 그대로 반영된다.
- UI는 공식 Claude Code·Codex 확장 그 자체다.

> 상태: 시제품. Windows 11 / macOS(arm64) → Remote-SSH → Linux(Ubuntu 14.04, CM3588 WSL2) 구성에서 Claude Code와 Codex 모두 실사용 확인.

---

## 목차

- [핵심 설계 원칙](#핵심-설계-원칙)
- [구성](#구성)
- [전체 구조](#전체-구조)
- [동작 방식](#동작-방식)
  - [1. 설치와 초기 설정](#1-설치와-초기-설정)
  - [2. Attach: 원격 창을 airlock 워크스페이스로 전환](#2-attach-원격-창을-airlock-워크스페이스로-전환)
  - [3. 세션 시작: wrapper의 인자 보정](#3-세션-시작-wrapper의-인자-보정)
  - [4. 툴 호출: 프록시 MCP 서버](#4-툴-호출-프록시-mcp-서버)
  - [5. 훅: 승인 전 diff와 채팅 파일 링크](#5-훅-승인-전-diff와-채팅-파일-링크)
  - [6. 로컬 툴 차단의 3중 방어](#6-로컬-툴-차단의-3중-방어)
  - [7. 자가 점검](#7-자가-점검)
- [파일 배치](#파일-배치)
- [설치와 사용](#설치와-사용)
- [설정과 명령](#설정과-명령)
- [빌드와 개발](#빌드와-개발)
- [업데이트 위험 요소](#업데이트-위험-요소)
- [문제 해결](#문제-해결)
- [라이선스](#라이선스)

---

## 핵심 설계 원칙

**공식 확장(`anthropic.claude-code`)은 한 바이트도 수정하지 않는다.** Airlock이 의존하는 것은 아래 공개 인터페이스뿐이다.

| 의존 대상 | 사용하는 것 |
|---|---|
| VS Code 공개 API·설정 | `remote.extensionKind`, `terminal.integrated.cwd`(airlock이 만든 워크스페이스 설정에만 기록), `vscode.workspace.fs`, `vscode.commands.executeCommand` |
| 공식 확장의 공개 설정 | `claudeCode.claudeProcessWrapper`, `claudeCode.environmentVariables` |
| Claude Code CLI 공개 플래그·설정 | `--tools`, `--disallowedTools`, `--mcp-config`, 프로젝트 설정(`.claude/settings.json`, `.mcp.json`, `CLAUDE.md`), HTTP 훅 |
| 표준 | MCP(Streamable HTTP) |

minified 코드의 함수·변수 이름은 분석 참고용일 뿐이며 의존하지 않는다.

---

## 구성

npm workspaces + Cargo로 묶인 모노레포다.

| 디렉터리 | 실행 위치 | 역할 | 언어 |
|---|---|---|---|
| [`airlock/`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/airlock) | 로컬 (UI 확장 호스트) | 메인 확장. 설치·설정 관리, shadow 워크스페이스 전환, 프록시 MCP 서버, CLI 훅 처리, 채팅 링크 처리, 자가 점검 | TypeScript |
| [`airlock-remote/`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/airlock-remote) | 원격 (workspace 확장 호스트) | 원격 셸 명령 실행, 원격 VS Code Server에 포함된 ripgrep 실행 | TypeScript |
| [`airlock-claude-code-wrapper/`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/airlock-claude-code-wrapper) | 로컬 (별도 프로세스) | `claudeCode.claudeProcessWrapper`로 지정되는 실행 파일. airlock 세션만 CLI 인자를 보정하고 나머지는 그대로 통과 | Rust |
| [`airlock-codex-wrapper/`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/airlock-codex-wrapper) | 로컬 (별도 프로세스) | Codex 공식 확장의 `chatgpt.cliExecutable`로 지정되는 실행 파일. airlock 세션의 작업 폴더·실행 환경을 원격 exec-server로 바꾸고 채팅 파일 링크를 처리 | Rust |
| [`airlock-common/`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/airlock-common) | - | 두 확장이 공유하는 로거와 airlock ↔ airlock-remote 명령 계약. TS 소스로 각 확장에 번들된다 | TypeScript |
| [`scripts/`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/scripts) | - | 확장 빌드, `airlock.vsix` 통합 패키징, 원격 배포, Windows 배포 묶음, 아이콘 변환, 버전 일괄 변경 | Node / sh / PowerShell |
| [`docs/`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/docs) | - | 설치 안내 ([`install-windows.md`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/docs/install-windows.md)) | Markdown |

사용자가 설치하는 파일은 `airlock.vsix` 하나다. 그 안에 플랫폼별 `airlock-wrapper` 실행 파일과 `airlock-remote.vsix`가 들어 있고, 나머지는 airlock이 알아서 배치한다.

### 내부 레이어

각 도메인은 `model → service → adapter → controller` 방향으로만 의존한다. `service`는 vscode·OS에 의존하지 않는 순수 함수로, 단위 테스트는 여기에만 둔다.

```
airlock/src/
  extension.ts         진입점. 에이전트 목록을 넘겨 attach, 창 종류에 따라 에이전트별 창 준비 또는 자동 attach
  shadow/              (공용) shadow 워크스페이스 (attach/detach, 워크스페이스 파일, 자동 attach 판단)
  setup/               (공용) wrapper 배치, 공식 확장 CLI 설정 판단, airlock-remote 원격 자동 설치
  claude-code/         Claude Code 전용
    controller.ts      airlock 창 준비 (프록시 서버, 자가 점검)
    session/           shadow 의 CLAUDE.md·.claude/·.mcp.json, wrapper 용 세션 메타데이터
    setup/             claudeProcessWrapper·environmentVariables 설정
    mcp/               프록시 MCP 서버 (Read/Write/Edit/Glob/Grep/Bash, 경로 정규화)
    hook/              CLI HTTP 훅 (PreToolUse 편집 미리보기, Stop 링크 수집)
    link/              채팅 파일 링크용 대리 파일과 원격 파일 리다이렉트
    selfcheck/         업데이트 감지 후 오프라인 init 점검

airlock-remote/src/
  extension.ts         ping / exec / ripgrep 명령 등록
  claude-code/exec/    (Claude Code 전용) 요청 검증(service), 프로세스 실행·rg 탐색(adapter)

airlock-common/src/
  core/logger.ts       공용 로거
  remote/model.ts      (공용) airlock-remote 상태 확인 계약
  claude-code/exec/    (Claude Code 전용) 명령 실행·ripgrep 계약

airlock-claude-code-wrapper/src/      실행 파일 이름은 airlock-wrapper
  main.rs              호출 해석 → (airlock 세션이면) 인자 보정 → CLI 실행
  launch/              argv 해석(service), CLI 결정·실행 / Job Object(adapter)
  shadow/              세션 메타데이터(model), 인자 보정(service), 파일·MCP 대기(adapter)
  probe/               호출 정보 기록 (민감 환경변수 마스킹)
  core/                logger (log + fern, 파일 전용)
```

---

## 전체 구조

공식 확장은 원래 원격 확장 호스트에서 돌아 CLI도 원격에서 실행된다. 폐쇄망 원격에서는 API에 닿지 못하므로, Airlock은 **공식 확장을 로컬(UI) 확장 호스트로 옮기고**, 그 대신 로컬에서 원격 자원에 접근하는 통로를 MCP 툴로 제공한다.

```mermaid
flowchart LR
    subgraph LOCAL["로컬 PC (인터넷 가능)"]
        direction TB
        subgraph UIHOST["VS Code UI 확장 호스트"]
            CC["공식 Claude Code 확장<br/>(무수정)"]
            AL["airlock 확장"]
            MCP["프록시 MCP 서버<br/>127.0.0.1:port<br/>/mcp, /hook/*"]
            AL --- MCP
        end
        WR["airlock-wrapper<br/>(Rust)"]
        CLI["Claude Code CLI<br/>(번들 또는 AIRLOCK_CLI_PATH)"]
        SH[("shadow 폴더<br/>CLAUDE.md<br/>.claude/settings.json<br/>.mcp.json")]
        CC -- "claudeProcessWrapper 로 spawn<br/>cwd = shadow" --> WR
        WR -- "인자 보정 후 exec<br/>(Windows: Job Object)" --> CLI
        CLI -. "프로젝트 설정 읽기" .-> SH
        CLI -- "MCP / HTTP 훅<br/>Bearer 토큰" --> MCP
    end

    API(["Anthropic API"])
    CLI -- "HTTPS" --> API

    subgraph REMOTE["원격 서버 (폐쇄망)"]
        direction TB
        subgraph SERVER["VS Code Server"]
            FSP["Remote 파일시스템 프로바이더"]
            AR["airlock-remote 확장<br/>(workspace 확장 호스트)"]
            RG["번들 ripgrep"]
            SHELL["$SHELL -c"]
            AR --> RG
            AR --> SHELL
        end
        PROJ[("원격 프로젝트")]
        FSP --> PROJ
        RG --> PROJ
        SHELL --> PROJ
    end

    MCP -- "Read / Write / Edit<br/>vscode.workspace.fs<br/>(vscode-remote://)" --> FSP
    MCP -- "Bash / Glob / Grep<br/>executeCommand<br/>(airlock-remote.*)" --> AR
```

원격으로 가는 통로는 모두 이미 열려 있는 **Remote-SSH 연결 하나**다. Airlock이 별도 포트나 SSH 세션을 여는 일은 없고, 원격에 인터넷이 필요하지도 않다.

---

## 동작 방식

### 1. 설치와 초기 설정

`airlock.vsix`를 로컬 창에 설치하면 airlock이 로컬 창이 열릴 때마다 다음을 맞춘다 (`setup/`).

1. 확장에 든 wrapper를 **고정 위치**에 복사한다. 내용이 같으면 건너뛰고, 실행 중이면 기존 파일을 `.old`로 옮긴 뒤 교체한다.
   - Windows `%LOCALAPPDATA%\airlock\bin\`, macOS `~/Library/Application Support/airlock/bin/`, Linux `~/.local/share/airlock/bin/` (`airlock.storageRoot` 지정 시 `<storageRoot>/bin`)
   - 확장 저장소(`globalStorage`)에 두지 않는다. VS Code는 확장 제거 시 그 폴더를 지우므로, airlock을 제거하면 모든 창에서 Claude Code가 시작되지 않게 된다. 고정 위치의 wrapper는 제거 후에도 남아 세션을 그대로 통과시킨다.
2. 사용자 설정 `claudeCode.claudeProcessWrapper`를 그 경로로 지정한다.
   - 기존 값이 `claude(.exe)`였으면 그 경로를 `AIRLOCK_CLI_PATH`로 옮겨 같은 CLI를 계속 쓴다.
   - 다른 wrapper가 지정되어 있으면 바꿀지 묻는다.
3. airlock 워크스페이스 창에서는 원격의 `airlock-remote` 버전을 `airlock-remote.ping`으로 확인하고, 없거나 오래되었으면 번들된 VSIX를 `Install from VSIX` 명령으로 원격에 설치한다. 로컬 파일을 올리는 방식이라 폐쇄망 원격에서도 된다.

wrapper는 airlock이 attach하지 않은 창의 세션과 모든 서브커맨드(`auth status` 등)를 그대로 통과시키므로, 지정해 두어도 일반 창에는 영향이 없다.

### 2. Attach: 원격 창을 airlock 워크스페이스로 전환

공식 확장은 세션 cwd로 **첫 번째 워크스페이스 폴더의 `fsPath`**를 쓴다. 원격 창에서는 이 경로가 로컬에 없어 `spawn ENOENT`로 wrapper조차 시작되지 않는다. 그래서 Airlock은 cwd를 wrapper가 아니라 워크스페이스 구성으로 바꾼다.

```mermaid
sequenceDiagram
    autonumber
    actor U as 사용자
    participant VS as VS Code 창
    participant AL as airlock
    participant FS as 로컬 저장소
    participant CC as 공식 Claude Code 확장

    U->>VS: Remote-SSH로 원격 단일 폴더 열기
    VS->>AL: activate (onStartupFinished)
    AL->>AL: 자동 attach 판단<br/>(detach 직후 1회 건너뜀, never, always, ask)
    AL-->>U: 알림 "Run Claude Code locally for this remote folder?"
    U->>AL: Attach / Always for This Folder
    AL->>FS: shadow 폴더 생성<br/>CLAUDE.md, .claude/settings.json, .mcp.json
    AL->>FS: 세션 메타데이터 hash.json, MCP 설정 hash.mcp.json
    AL->>FS: hash/폴더명.code-workspace
    Note over FS: folders = [shadow(file://), 원격 폴더(vscode-remote://)]<br/>settings = remote.extensionKind ui, terminal.integrated.cwd
    AL->>VS: vscode.openFolder(workspace, forceReuseWindow)
    VS->>VS: 같은 창을 워크스페이스로 다시 열기
    VS->>CC: UI 확장 호스트에서 활성화 (이 창에서만)
    VS->>AL: activate (airlock 워크스페이스 창)
    AL->>FS: 세션 파일을 현재 정책으로 갱신 (바뀐 경우만)
    AL->>AL: 프록시 MCP 서버 시작
    AL->>AL: airlock-remote 확인·설치, 자가 점검 (백그라운드)
```

생성되는 워크스페이스 파일은 다음과 같다.

```jsonc
{
    "folders": [
        { "name": "proj (Claude)", "uri": "file:///.../shadows/<hash>" },           // 공식 확장의 cwd
        { "uri": "vscode-remote://ssh-remote+host/home/user/proj" }              // 실제 원격 프로젝트
    ],
    "remoteAuthority": "ssh-remote+host",
    "settings": {
        "remote.extensionKind": { "anthropic.claude-code": ["ui"] },          // 이 창에서만 로컬 실행
        "terminal.integrated.cwd": "/home/user/proj"                         // 통합 터미널은 원격 경로에서 시작
    }
}
```

- `<hash>`는 remote authority + remote path의 SHA-256 앞 16자다. 같은 원격 폴더는 항상 같은 shadow를 쓴다.
- `remote.extensionKind`는 창 범위 설정이라 이 워크스페이스에만 적용된다. 사용자 설정에 둘 필요가 없고, 두면 안 된다 (airlock이 처리하지 않은 원격 창에서 "no folder" 오류가 난다).
- **Detach**는 원격 폴더를 단일 폴더 창으로 다시 연다. 다시 열린 창에서 자동 attach가 곧바로 되돌리지 않도록 한 번 건너뛰기를 기록한다.

### 3. 세션 시작: wrapper의 인자 보정

airlock 워크스페이스 창에서 공식 확장은 shadow를 cwd로, 원격 폴더를 `--add-dir`로 넘겨 wrapper를 실행한다. wrapper는 **stdout/stderr에 절대 쓰지 않는다** (공식 확장과 CLI의 stream-json 통신 채널이다). 로그는 파일로만 남긴다.

```mermaid
flowchart TD
    START(["공식 확장이 wrapper spawn<br/>argv = [번들 CLI, ...인자], cwd = shadow"]) --> PARSE["argv 해석<br/>argv[1]이 실존하는 claude(.exe)면 CLI 경로로 취급"]
    PARSE --> KIND{"--input-format / --output-format<br/>stream-json ?"}
    KIND -- "아니오 (auth status 등)" --> PASS["인자 그대로"]
    KIND -- "예 (채팅 세션)" --> META{"cwd 옆에<br/>hash.json 이 있고<br/>shadowPath == cwd ?"}
    META -- "아니오 (일반 창)" --> PASS
    META -- "예" --> WAIT["hash.mcp.json 의 루프백 서버가<br/>접속을 받을 때까지 대기 (최대 20초)"]
    WAIT --> RELOAD["메타데이터 다시 읽기<br/>(airlock 이 갱신한 최신 정책)"]
    RELOAD --> INJECT["인자 보정<br/>· 원격 --add-dir 제거<br/>· --tools=허용 목록<br/>· --disallowedTools=로컬 툴<br/>· --mcp-config=hash.mcp.json"]
    INJECT --> MARKER["hash.session.json 기록<br/>(cliPath, finalArgs, pid)"]
    MARKER --> RESOLVE
    PASS --> RESOLVE["CLI 결정<br/>AIRLOCK_CLI_PATH → argv[1] → PATH 의 claude"]
    RESOLVE --> RUN{"OS"}
    RUN -- "Unix" --> EXEC["exec 로 CLI 프로세스가 됨<br/>(pid 동일, 시그널 그대로)"]
    RUN -- "Windows" --> JOB["Job Object(KILL_ON_JOB_CLOSE)에 묶어 spawn<br/>콘솔 없으면 CREATE_NO_WINDOW"]
```

- **MCP 대기**: 창을 다시 열면 복원된 대화의 세션이 airlock 활성화보다 수 초 먼저 시작된다. wrapper가 서버 준비를 기다려 이 경쟁을 흡수한다. airlock은 "세션 파일 갱신 → 서버 시작" 순서를 지키므로, 서버가 떠 있으면 메타데이터도 최신이다. 덕분에 airlock을 업데이트해도 재 attach 없이 새 정책이 적용된다.
- **덧붙이는 플래그는 `--flag=value` 형태로 끝에 둔다.** `--add-dir` 같은 가변 인자 플래그 뒤에 와도 값으로 흡수되지 않는다.
- 메타데이터를 읽지 못하거나 서버가 제한 시간 안에 뜨지 않아도 경고만 남기고 실행한다. wrapper는 어떤 경우에도 세션을 막지 않는다.
- 원격 위치 안내는 `--append-system-prompt`가 아니라 shadow의 `CLAUDE.md`로 전달한다. 공식 확장(SDK)은 시스템 프롬프트를 stream-json `initialize` 메시지로 보내므로 이 플래그가 적용되지 않는다.

### 4. 툴 호출: 프록시 MCP 서버

airlock은 창마다 `127.0.0.1`의 임의 포트에 MCP Streamable HTTP 서버(stateless)를 띄운다. `Authorization: Bearer <token>`이 맞지 않으면 401을 반환한다. 포트와 토큰은 shadow별로 `globalState`에 저장해 창을 다시 열어도 설정 파일이 바뀌지 않는다.

툴 이름과 파라미터는 공식 CLI 내장 툴과 같아서 Claude가 별도 학습 없이 쓴다.

| MCP 툴 | 원격 접근 경로 | 비고 |
|---|---|---|
| `mcp__airlock__Read` | `vscode.workspace.fs` → `vscode-remote://` | `cat -n` 형식, offset/limit, 최대 20MB |
| `mcp__airlock__Write` | `vscode.workspace.fs` | 기존 파일은 `Read` 후 수정 시각이 그대로일 때만 덮어씀 |
| `mcp__airlock__Edit` | `vscode.workspace.fs` | 정확한 문자열 치환(정규식·`$` 치환 없음), CRLF 자동 대응, BOM 보존 |
| `mcp__airlock__Glob` | `airlock-remote.ripgrep` | 원격 VS Code Server 번들 rg를 셸 없이 실행, 최근 수정 순 100개 |
| `mcp__airlock__Grep` | `airlock-remote.ripgrep` | 내장 Grep과 같은 rg 기반, `files_with_matches` / `content` / `count` |
| `mcp__airlock__Bash` | `airlock-remote.exec` | `$SHELL -c`(없으면 `/bin/sh`), 원격 프로젝트 루트에서 시작, 시간 제한 시 프로세스 그룹 종료 |

```mermaid
sequenceDiagram
    autonumber
    participant CLI as Claude CLI (로컬)
    participant MCP as airlock 프록시 MCP
    participant FSP as Remote FS 프로바이더
    participant AR as airlock-remote (원격)
    participant P as 원격 프로젝트

    CLI->>MCP: POST /mcp tools/call Read {file_path}
    MCP->>MCP: Bearer 토큰 확인
    MCP->>MCP: 경로 정규화<br/>원격 절대 / 루트 상대 / shadow 하위 → 원격 POSIX
    MCP->>FSP: workspace.fs.stat + readFile (vscode-remote://)
    FSP->>P: 파일 읽기 (Remote-SSH 채널)
    P-->>FSP: 내용
    FSP-->>MCP: bytes
    MCP->>MCP: 읽은 시각 기록 (Write/Edit 검증용)<br/>링크 대리 파일 생성 (비동기)
    MCP-->>CLI: 줄 번호가 붙은 텍스트

    CLI->>MCP: tools/call Bash {command, timeout}
    MCP->>AR: executeCommand("airlock-remote.exec", ExecRequest)
    AR->>P: spawn $SHELL -c command (cwd = 원격 루트, detached)
    P-->>AR: stdout / stderr / 종료 코드
    AR-->>MCP: ExecResult (출력 1MB 제한)
    MCP-->>CLI: 결과 텍스트 (30,000자 제한)
```

- **경로 정규화**: CLI의 시스템 프롬프트에는 shadow가 작업 디렉터리로 표시되므로 Claude가 shadow 경로를 넘길 수 있다. 문자열 치환이 아니라 `path.win32`/`path.posix`로 파싱해 원격 POSIX 경로로 바꾼다. Windows 드라이브 문자·대소문자도 처리하고, shadow 밖의 로컬 절대경로는 거부한다.
- airlock ↔ airlock-remote 요청·응답 계약은 [`airlock-common/src/claude-code/exec/model.ts`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/airlock-common/src/claude-code/exec/model.ts)에 있다. `EXEC_PROTOCOL_VERSION`이 바뀌면 두 확장을 함께 배포한다.
- airlock-remote가 없으면 툴 오류에 설치 방법을 담아 돌려준다.

### 5. 훅: 승인 전 diff와 채팅 파일 링크

공식 확장은 MCP 툴의 권한 확인 창에 diff를 보여주지 않고, 채팅의 파일 링크를 항상 로컬 경로(`Uri.file`)로 연다. Airlock은 shadow 프로젝트 설정에 등록한 **HTTP 훅**과 **대리 파일**로 이를 보완한다. 훅은 wrapper와 무관하게 cwd(shadow)의 프로젝트 설정으로 동작한다.

```mermaid
sequenceDiagram
    autonumber
    participant CLI as Claude CLI
    participant MCP as airlock 서버 (/hook/*)
    participant HK as HookHandler
    participant LP as LinkPlaceholders
    participant ED as 편집기

    rect rgba(127,127,127,0.08)
    Note over CLI,ED: PreToolUse: mcp__airlock__Edit / Write 승인 전
    CLI->>MCP: POST /hook/pre-tool-use (hookToken)
    MCP-->>CLI: {} 즉시 응답 (결정 없음, 권한 흐름 그대로)
    MCP->>HK: tool_name, tool_input, permission_mode
    HK->>HK: 원격 파일 읽고 Edit 적용 결과 계산
    HK->>ED: vscode.diff(원격 파일, 제안 내용)
    Note over ED: "파일 (proposed by Claude)" diff 를 보고 승인
    end

    rect rgba(127,127,127,0.08)
    Note over CLI,ED: Stop: 응답이 끝났을 때
    CLI->>MCP: POST /hook/stop {last_assistant_message}
    MCP-->>CLI: {}
    MCP->>HK: 응답 본문
    HK->>HK: 마크다운 링크 추출 → 원격에 실재하는 파일만
    HK->>LP: 대리 파일 생성 요청
    LP->>LP: shadow/같은 상대경로에 대리 파일 기록
    end

    rect rgba(127,127,127,0.08)
    Note over CLI,ED: 사용자가 채팅 링크 클릭
    ED->>LP: 대리 파일이 활성 편집기가 됨
    LP->>LP: 250ms 대기 (공식 확장이 줄 위치 선택)
    LP->>ED: 같은 선택 영역으로 원격 파일 열기
    LP->>ED: 대리 파일 탭 닫기
    end
```

- 대리 파일은 첫 줄이 안내 문구, 나머지가 빈 줄이다 (줄 수를 알면 실제 줄 수, 모르면 1만 줄). 공식 확장이 링크의 줄 위치를 선택할 수 있게 하기 위해서다. 프록시 툴이 다룬 파일은 툴 호출 시점에, 툴로 다루지 않은 파일은 Stop 훅으로 미리 만든다.
- shadow 루트의 `CLAUDE.md`, `.claude/`, `.mcp.json`에는 만들지 않고, CLI가 지침으로 읽는 `CLAUDE.md`·`CLAUDE.local.md`·`AGENTS.md`는 빈 파일로 둔다.
- 편집 미리보기는 `bypassPermissions`, `dontAsk` 모드에서는 띄우지 않는다 (`airlock.editPreview`).
- 훅 토큰은 MCP 토큰과 분리되어 있고 `/hook/*`만 호출할 수 있다.

### 6. 로컬 툴 차단의 3중 방어

shadow를 cwd로 실행하는 CLI가 로컬 파일시스템에 쓰거나 로컬 셸을 실행하면 안 된다. 업데이트로 한 층이 무너져도 나머지가 막도록 겹쳐 둔다.

```mermaid
flowchart LR
    subgraph W["wrapper 를 거친 세션"]
        T1["① --tools=허용 목록<br/>BUILTIN_TOOL_ALLOWLIST<br/>목록에 없는 내장 툴은<br/>새 툴이라도 꺼짐"]
        T2["② --disallowedTools<br/>LOCAL_TOOLS"]
    end
    subgraph S["모든 세션 (wrapper 없어도)"]
        T3["③ shadow .claude/settings.json<br/>permissions.deny = LOCAL_TOOLS"]
        M["shadow .mcp.json +<br/>enabledMcpjsonServers<br/>→ airlock MCP 연결"]
    end
    T1 --> T2 --> T3
```

| 층 | 수단 | wrapper 없이 시작된 세션 |
|---|---|---|
| ① | `--tools` 허용 목록 (`Task`, `WebFetch`, `WebSearch`, `TodoWrite` 등 로컬 접근이 없는 툴만) | 적용 안 됨 |
| ② | `--disallowedTools` (`Bash`, `PowerShell`, `Read`, `Write`, `Edit`, `NotebookEdit`, `Glob`, `Grep`, `LSP`, `Monitor`, `EnterWorktree`, `ExitWorktree`, `DesignSync`) | 적용 안 됨 |
| ③ | shadow 프로젝트 설정 `permissions.deny` (권한 모드 auto에서도 툴 목록에서 빠짐) | **적용됨** |
| MCP | `--mcp-config`와 shadow `.mcp.json`의 같은 이름 서버 (CLI가 하나로 합침) | **적용됨** (`.mcp.json`) |

wrapper가 빠지는 경우가 실제로 있다. 원격 창이 열린 뒤 설정 UI로 사용자 설정을 바꾸면 VS Code가 machine 범위 설정인 `claudeProcessWrapper`를 창 설정에서 떨어뜨린다. 이때도 ③과 `.mcp.json`으로 로컬 툴 차단과 원격 툴은 유지되고, 잃는 것은 ①(모르는 새 내장 툴 차단)뿐이다. airlock은 설정 변경 때마다 wrapper가 보이는지 확인해 사라지면 창 다시 로드를 안내한다.

### 7. 자가 점검

airlock 창이 열릴 때 공식 확장 버전, 실제 CLI(세션 표시 파일의 `cliPath`)의 경로·크기·수정 시각, wrapper 상태, airlock 버전 중 하나라도 바뀌었으면 점검한다 (`Airlock: Run Self-Check`로 직접 실행 가능).

```mermaid
flowchart TD
    A(["버전·CLI·wrapper 변경 감지"]) --> P["빈 포트를 받아 닫은 루프백 주소를<br/>ANTHROPIC_BASE_URL 로 지정<br/>(API 요청이 기기 밖으로 나가지 않음)"]
    P --> C1["점검 1: wrapper 를 shadow 에서 실행<br/>--print --no-session-persistence"]
    P --> C2["점검 2: 실제 CLI 를 wrapper 없이 실행"]
    C1 --> R1{"첫 system/init 의<br/>tools, mcp_servers"}
    C2 --> R2{"첫 system/init 의<br/>tools"}
    R1 --> O1["로컬 툴 미노출?<br/>허용 목록 적용?<br/>airlock MCP 연결·툴 존재?"]
    R2 --> O2["거부 규칙으로 로컬 툴이 막히는가?<br/>허용·차단 어느 목록에도 없는<br/>새 내장 툴이 있는가?"]
    O1 --> N["문제·새 툴이 있으면 알림<br/>없으면 self-check passed"]
    O2 --> N
```

대화 기록은 남지 않는다. 다만 사용자 설정의 SessionStart 훅은 실행된다.

---

## 파일 배치

```
<로컬 데이터>/airlock/                      Windows %LOCALAPPDATA%, macOS ~/Library/Application Support, Linux ~/.local/share
  bin/airlock-wrapper(.exe)                claudeProcessWrapper 가 가리키는 고정 위치 (airlock 제거 후에도 남음)
  logs/wrapper.log                         wrapper 로그 (AIRLOCK_LOG_DIR 로 변경 가능)

<storageRoot>/                             기본: VS Code globalStorage/local.airlock, 또는 airlock.storageRoot
  shadows/
    <hash>/                                shadow 폴더 = CLI cwd, 탐색기에 "<폴더명> (Claude)" 로 표시
      CLAUDE.md                            원격 위치·툴 사용 안내 (attach 때마다 다시 생성)
      .claude/settings.json                permissions.deny, enabledMcpjsonServers, hooks
      .mcp.json                            airlock MCP 서버 주소·토큰 (wrapper 없는 세션용)
      <원격 상대경로>...                    채팅 링크용 대리 파일
    <hash>.json                            세션 메타데이터 (airlock 기록 → wrapper 읽음)
    <hash>.mcp.json                        --mcp-config 로 넘기는 MCP 설정
    <hash>.session.json                    세션 표시 (wrapper 기록 → 자가 점검이 읽음)
  workspaces/<hash>/<폴더명>.code-workspace  airlock 워크스페이스 파일
```

메타데이터·MCP 설정 파일을 shadow **옆**에 두는 것은 탐색기와 CLI에 보이지 않게 하기 위해서다. 세션 메타데이터 계약은 TS [`airlock/src/shadow/model.ts`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/airlock/src/shadow/model.ts)와 Rust [`airlock-claude-code-wrapper/src/shadow/model.rs`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/airlock-claude-code-wrapper/src/shadow/model.rs)가 공유하며, 필드를 바꾸면 양쪽과 `version`을 함께 바꾼다.

`globalState`에는 shadow별 `airlock.endpoint.<hash>`(포트·MCP 토큰·훅 토큰), `airlock.folderChoice.<hash>`(자동 attach 폴더별 선택), `airlock.skipAutoAttach.<hash>`(detach 직후 1회 건너뛰기)를 둔다.

---

## 설치와 사용

### 전제 조건

- VS Code 1.94 이상, Remote-SSH
- 공식 Claude Code 확장(`anthropic.claude-code`)이 **로컬**에 설치되어 있고 로그인되어 있다
- Codex도 쓰려면 공식 Codex 확장(`openai.chatgpt`)이 **로컬**에 설치되어 있고 로그인되어 있다. 처음 쓸 때 airlock이 원격에 Codex 프로그램(약 440MB)을 올린다 (확장 버전마다 한 번)
- 사용자 설정에 `remote.extensionKind`가 없다 (airlock이 창별로 관리한다)
- 원본 프로젝트 확장(`justimyhxu.claude-code-local`)은 비활성화한다
- 원격은 POSIX(Linux)

### 설치

1. 로컬 창에서 `Extensions: Install from VSIX...` → `airlock.vsix`
2. 알림 `Airlock: Claude Code now runs through the Airlock wrapper...`가 뜨면 로컬 설정 완료
3. Remote-SSH로 원격 폴더를 연다. 알림에서 `Attach`(또는 `Always for This Folder`)를 누르거나 `Airlock: Attach Shadow Folder`를 실행한다
4. 창이 `<폴더명> (작업 영역) [SSH: <호스트>]`로 다시 열린다. shadow 폴더 신뢰 확인이 뜨면 신뢰한다
5. airlock-remote는 원격에 자동 설치된다. `Completed installing extension.` 알림을 확인한다
6. Claude 패널에서 확인한다

```
원격에서 pwd; uname -a; ls 를 실행해서 결과를 알려줘
```

Windows 상세 절차, 수동 설치, NAC 환경 설정은 [`docs/install-windows.md`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/docs/install-windows.md)를 참고한다.

### NAC 등으로 쓰기 경로가 제한된 경우

```json
{
    "airlock.storageRoot": "C:\\Users\\<사용자>\\AppData\\Local\\Temp\\Home\\airlock\\storage"
}
```

지정하면 wrapper(`<storageRoot>\bin`), 로그(`<storageRoot>\logs`, `AIRLOCK_LOG_DIR` 자동 지정), shadow·워크스페이스 파일이 모두 그 아래에 놓인다.

### 되돌리기

- 현재 창만: `Airlock: Detach Shadow Folder`
- 전체: airlock 확장 제거. wrapper는 남아 세션을 그대로 통과시키므로 Claude Code는 계속 동작한다. 흔적까지 지우려면 `claudeCode.claudeProcessWrapper` 설정과 `<로컬 데이터>/airlock` 폴더를 지운다

---

## 설정과 명령

### 설정

| 설정 | 기본값 | 범위 | 설명 |
|---|---|---|---|
| `airlock.autoAttach` | `ask` | application | `ask`: 원격 단일 폴더 창이 열리면 묻기(폴더별 기억 가능) / `always` / `never` |
| `airlock.storageRoot` | `""` | machine | shadow·워크스페이스·wrapper·로그 루트. 비우면 확장 globalStorage와 OS 로컬 데이터 위치 사용 |
| `airlock.editPreview` | `whenAsked` | application | Edit/Write 승인 전 diff. `whenAsked`(승인을 건너뛰는 모드 제외) / `always` / `never` |
| `airlock.linkPlaceholders` | `true` | application | 채팅 파일 링크가 원격 파일로 열리도록 shadow에 대리 파일 생성 |

### wrapper 환경변수 (`claudeCode.environmentVariables`로 전달)

| 변수 | 설명 |
|---|---|
| `AIRLOCK_CLI_PATH` | 실행할 CLI 경로. 우선순위: 이 값(실존 파일일 때) → 공식 확장의 번들 CLI → PATH의 `claude` |
| `AIRLOCK_LOG_DIR` | wrapper 로그 디렉터리 |
| `AIRLOCK_LOG_LEVEL` | wrapper 로그 레벨 |

로그에 남기는 환경변수 중 이름에 `TOKEN`/`KEY`/`SECRET`/`PASSWORD`/`AUTH`가 들어간 값은 마스킹한다.

### 명령

| 명령 | 설명 |
|---|---|
| `Airlock: Attach Shadow Folder` | 원격 단일 폴더 창을 airlock 워크스페이스로 전환. 이미 attach된 창이면 세션 파일만 다시 기록 |
| `Airlock: Detach Shadow Folder` | 원래의 원격 단일 폴더 창으로 되돌림 |
| `Airlock: Run Self-Check` | 자가 점검을 즉시 실행 (airlock 창에서만) |

`airlock-remote.exec` / `ripgrep` / `ping`은 airlock 내부용이라 명령 팔레트에 표시되지 않는다.

---

## 빌드와 개발

### 요구 사항

- Node.js, npm
- Rust (stable). Windows 직접 빌드는 MSVC 툴체인, macOS/Linux에서 Windows용 크로스 빌드는 `x86_64-pc-windows-gnu` + mingw-w64

### 빌드·테스트

```sh
# TypeScript (모든 워크스페이스)
npm install
npm run typecheck && npm test && npm run build

# Rust wrapper
cargo test  --manifest-path airlock-claude-code-wrapper/Cargo.toml
cargo build --release --manifest-path airlock-claude-code-wrapper/Cargo.toml

# airlock.vsix (현재 OS용 wrapper + airlock-remote.vsix 포함, 플랫폼별 패키지)
node scripts/bundle-airlock.mjs [--wrapper <wrapper 경로>] [--target <예: win32-x64>]
```

### 배포 묶음

| 스크립트 | 용도 |
|---|---|
| `scripts/package-windows.ps1` | Windows에서 직접 빌드 (`x86_64-pc-windows-msvc`, C 런타임 정적 링크로 `VCRUNTIME140.dll` 불필요) |
| `scripts/package-windows.sh` | macOS/Linux에서 Windows x64 크로스 빌드 |
| `scripts/deploy-remote.sh <ssh 호스트>` | airlock-remote를 빌드해 원격 VS Code Server CLI로 직접 설치 |
| `scripts/render-icons.mjs` (`npm run icons`) | `media/icon.svg` → 256px `icon.png` |
| `scripts/set-version.mjs` (`npm run set-version -- <버전>`) | 확장·wrapper·lock 파일의 버전을 한 번에 변경 (인자 없이 실행하면 현재 버전 표시) |

결과물은 `release/win32-x64/`(`airlock.vsix`, 예비용 `airlock-remote.vsix`, `INSTALL.md`)와 zip이다.

### 개발 시 주의

- 공식 확장으로 Claude Code를 쓰면서 개발하면 **개발 중인 wrapper가 자기 자신을 실행한다.** `claudeProcessWrapper`는 `target/release`를 직접 가리키지 말고, 검증된 빌드를 배포 디렉터리에 임시 파일로 복사한 뒤 `mv`로 교체한다.
- 격리 테스트는 `code --user-data-dir <dir> --extensions-dir <dir>`로 별도 인스턴스를 띄운다. Claude Code 세션 셸에서 띄울 때는 `CLAUDE*`, `MCP_*`, `VSCODE_*`, `ELECTRON_RUN_AS_NODE`를 제거한다.
- publisher(`local`)는 확장 ID의 일부다. 바꾸면 저장소 위치와 `globalState`가 새로 시작되고 명령 ID가 충돌하므로 유지한다.
- 로그: airlock은 출력 패널 `Airlock for AI Agent`, airlock-remote는 원격 창 출력 패널 `Airlock Remote`, wrapper는 `wrapper.log`.
- 공식 확장 분석 기록, 탐침 결과, 설계 결정의 근거는 [`CLAUDE.md`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/CLAUDE.md)에 정리되어 있다.

---

## 업데이트 위험 요소

공식 확장을 수정하지 않고 번들 CLI 경로를 그대로 쓰므로 업데이트는 버전 고정 없이 바로 반영된다. 다만 아래 의존은 업데이트로 바뀔 수 있고, 자가 점검이 대부분을 감지한다.

| 의존 | 종류 | 바뀌었을 때 |
|---|---|---|
| `claudeCode.claudeProcessWrapper` 설정 | 공개 설정 | 동작 불가. 대체할 연결 지점 없음 |
| 세션 cwd = 첫 번째 워크스페이스 폴더 | 관측된 동작 | 메타데이터를 찾지 못해 보정 없이 실행 (③ 거부 규칙만 남음) |
| 세션 판별 (`stream-json` 플래그) | 관측된 동작 | 보정 없이 실행 (③ 거부 규칙만 남음) |
| `--tools` / `--mcp-config`가 SDK `initialize`에 밀리지 않음 | 관측된 동작 | 허용 목록 무시 또는 원격 툴 소실 |
| shadow 프로젝트 설정·MCP 설정·HTTP 훅·`CLAUDE.md` 로드 | 문서화된 동작 | 해당 기능만 소실, 나머지 방어층은 유지 |
| 내장 툴 허용 목록 | 버전별 목록 | 새 내장 툴은 기본으로 꺼짐 (안전). 쓸모 있는 툴은 목록에 추가해야 함 |

전체 표는 [`CLAUDE.md`의 "업데이트 위험 요소"](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/CLAUDE.md#업데이트-위험-요소)를 참고한다.

---

## 문제 해결

| 증상 | 확인할 것 |
|---|---|
| "Claude Code could not be started because there is no folder at ..." | 사용자 설정에 `remote.extensionKind`가 남아 있는지 |
| Claude가 시작되지 않음 | `claudeProcessWrapper` 경로, NAC/백신 차단, `wrapper.log`가 새로 기록되는지 |
| "airlock-remote is not available on the remote host" | 원격 설치 여부, 설치 후 창 다시 로드 여부 |
| airlock-remote 설치가 오래 걸림 | VS Code는 확장 설치를 차례로 처리한다. 폐쇄망 원격에서 다른 확장 자동 업데이트가 막혀 있으면 그 뒤에서 기다린다 |
| `Glob`/`Grep`이 "ripgrep was not found" | 원격 VS Code Server 버전, `Airlock Remote` 출력의 `rg=` 값 |
| 첫 `Grep`이 느림 | 큰 저장소의 첫 검색은 디스크 캐시 때문에 수십 초 걸릴 수 있다 (제한 120초) |
| "claudeProcessWrapper is no longer visible" 경고 | 설정 UI 변경 후의 VS Code 원격 창 동작. 경고의 `Reload Window` |
| 파일 링크가 "Couldn't open that file" | 원격 프로젝트 밖이거나 절대경로 링크. 루트 기준 상대경로로 다시 쓰게 한다 |

`wrapper.log`의 `airlock session ... final_args`에 `--tools=`, `--disallowedTools=`, `--mcp-config=`가 있고 `airlock mcp ready=true`가 남으면 정상이다. 더 자세한 증상별 안내는 [`docs/install-windows.md`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/docs/install-windows.md#문제가-생기면)에 있다.

---

## 라이선스

[MIT](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/LICENSE)

Claude, Claude Code는 Anthropic의 상표이며, 이 프로젝트는 Anthropic과 관련이 없는 비공식 확장이다.