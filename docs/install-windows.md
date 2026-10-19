# Airlock for Claude Code - Windows 설치 (시제품)

Windows의 VS Code에서 Remote-SSH로 폐쇄망 원격 서버를 열었을 때, Claude Code를 Windows(로컬)에서 실행하고 파일·명령 작업만 원격에서 수행하도록 설정한다.

## 구성 파일

| 파일 | 설치 위치 | 역할 |
|---|---|---|
| `airlock-wrapper.exe` | Windows 로컬 폴더 | 공식 Claude Code 확장이 CLI 대신 실행하는 wrapper |
| `airlock.vsix` | Windows 로컬 VS Code | shadow 워크스페이스 전환, 프록시 MCP 서버 |
| `airlock-remote.vsix` | 원격 VS Code Server | 원격 명령 실행 |
| `install-windows.ps1` | (실행만) | wrapper 배치와 `airlock.vsix` 설치, 설정 예시 출력 |

## 배포 묶음 만들기 (Windows에서 직접)

Windows PC에 Rust MSVC 툴체인(Visual Studio Build Tools)과 Node.js가 있으면 저장소 루트에서 바로 만든다. C 런타임을 정적으로 링크하므로 결과물 exe는 Visual C++ 재배포 패키지가 없는 PC에서도 실행된다.

```powershell
powershell -ExecutionPolicy Bypass -File scripts\package-windows.ps1
```

결과: `release\windows-x64\`와 `release\airlock-windows-x64.zip`. 폐쇄망 PC에는 zip만 옮기면 된다. macOS/Linux에서 크로스 빌드하려면 `scripts/package-windows.sh`를 사용한다.

## 전제 조건

- VS Code 1.94 이상
- 공식 Claude Code 확장(`anthropic.claude-code`)이 Windows에 설치되어 있고 로그인되어 있다.
- Remote-SSH로 원격 폴더를 열 수 있다.
- 사용자 설정에 `remote.extensionKind`가 없다. 있으면 제거한다 (airlock이 창별로 관리한다).
- 원본 프로젝트 확장(`justimyhxu.claude-code-local`)이 설치되어 있으면 비활성화한다. 공식 확장과 함께 켜져 있을 때의 동작은 확인하지 않았다.

## 빠른 설치 (스크립트)

zip을 푼 폴더에서 실행한다. 1·3단계(wrapper 배치, airlock 설치)를 수행하고 2단계 설정 예시를 출력한다. VS Code 사용자 설정은 수정하지 않는다.

```powershell
powershell -ExecutionPolicy Bypass -File .\install-windows.ps1 `
    -BinDir "$env:LOCALAPPDATA\Temp\Home\airlock\bin" `
    -LogDir "$env:LOCALAPPDATA\Temp\Home\airlock\logs"
```

- `-BinDir`/`-LogDir`를 생략하면 `%LOCALAPPDATA%\airlock\bin`, `%LOCALAPPDATA%\airlock\logs`를 사용한다. NAC 환경에서는 위처럼 `Temp\Home` 아래를 지정한다.
- `-CliPath <claude.exe>`: 공식 확장에 번들된 CLI 대신 별도로 설치한 CLI를 쓸 때 지정한다 (아래 "CLI 선택" 참고).
- Claude Code 세션이 실행 중이어도 교체할 수 있다. 실행 중인 이전 파일은 `airlock-wrapper.exe.old`로 남고 다음 설치 때 지워진다. 이미 실행 중인 세션은 이전 wrapper로 계속 실행된다.
- `code` CLI가 PATH에 없으면 `airlock.vsix`는 직접 설치하라는 안내만 출력한다.

## CLI 선택

wrapper가 실행할 CLI는 다음 순서로 정한다.

1. 환경변수 `AIRLOCK_CLI_PATH` (`claudeCode.environmentVariables`로 지정). 파일이 없으면 경고를 남기고 다음 순위를 사용한다.
2. 공식 확장이 넘긴 번들 CLI (`<확장 폴더>\resources\native-binary\claude.exe`)
3. PATH의 `claude`

`claudeCode.claudeProcessWrapper`로 npm 등으로 설치한 `claude.exe`를 지정해 쓰고 있었다면, wrapper를 airlock-wrapper로 바꾼 뒤 그 경로를 `AIRLOCK_CLI_PATH`로 옮긴다. 그대로 두면 공식 확장에 번들된 CLI 버전으로 바뀐다.

## 1. wrapper 배치

1. 폴더를 만들고 `airlock-wrapper.exe`를 복사한다. NAC 환경에서는 쓰기가 허용된 `%LOCALAPPDATA%\Temp\Home` 아래를 사용한다.
   ```
   %LOCALAPPDATA%\Temp\Home\airlock\bin\airlock-wrapper.exe
   ```
2. PowerShell에서 실행이 차단되지 않는지 확인한다. PATH에 `claude`가 없으면 종료 코드 127이 정상이다.
   ```powershell
   $env:AIRLOCK_LOG_DIR = "$env:LOCALAPPDATA\Temp\Home\airlock\logs"
   & "$env:LOCALAPPDATA\Temp\Home\airlock\bin\airlock-wrapper.exe" --version; $LASTEXITCODE
   Get-Content "$env:AIRLOCK_LOG_DIR\wrapper.log" -Tail 5
   ```
   로그에 `==== invocation kind=Subcommand ====`가 남으면 실행 가능한 상태다.

## 2. VS Code 사용자 설정

명령 팔레트 → `Preferences: Open User Settings (JSON)`에 추가한다. `<사용자>`는 Windows 사용자 폴더 이름으로 바꾼다. JSON에서는 `\`를 `\\`로 쓴다.

```json
{
    "claudeCode.claudeProcessWrapper": "C:\\Users\\<사용자>\\AppData\\Local\\Temp\\Home\\airlock\\bin\\airlock-wrapper.exe",
    "claudeCode.environmentVariables": [
        { "name": "AIRLOCK_LOG_DIR", "value": "C:\\Users\\<사용자>\\AppData\\Local\\Temp\\Home\\airlock\\logs" }
    ]
}
```

별도 설치한 CLI를 쓰려면 `environmentVariables`에 `{ "name": "AIRLOCK_CLI_PATH", "value": "<claude.exe 절대경로>" }`를 추가한다.

설정 후 **로컬 폴더 창**에서 Claude 패널이 평소처럼 동작하는지 먼저 확인한다. wrapper는 airlock과 무관한 세션을 그대로 통과시킨다.

## 3. airlock 설치 (로컬)

로컬 창에서 명령 팔레트 → `Extensions: Install from VSIX...` → `airlock.vsix`.

NAC 때문에 `%APPDATA%\Code\User\globalStorage`에 쓸 수 없으면 사용자 설정에 저장소 위치를 추가한다.

```json
{
    "airlock.storageRoot": "C:\\Users\\<사용자>\\AppData\\Local\\Temp\\Home\\airlock\\storage"
}
```

## 4. airlock-remote 설치 (원격)

1. Remote-SSH로 원격 폴더를 연다.
2. 그 창에서 명령 팔레트 → `Extensions: Install from VSIX...` → `airlock-remote.vsix`. 로컬 파일을 원격 서버로 올려 설치하므로 폐쇄망이어도 된다.
   - 원격 창의 파일 대화상자는 원격 파일시스템을 보여준다. 입력 상자 오른쪽의 `Show Local` 버튼을 눌러 로컬 파일을 고른다.
   - 또는 Windows 탐색기에서 `airlock-remote.vsix`를 확장 보기로 끌어다 놓는다.
   - attach 후에 설치해도 된다. 설치 후 `Developer: Reload Window`를 실행한다.
3. 확장 보기의 `SSH: <호스트> - 설치됨`에 `Airlock Remote`가 보이면 완료다.

## 5. 연결 (attach)

1. 원격 폴더 창을 다시 연다 (`Developer: Reload Window`도 가능).
2. 알림 `Airlock: Run Claude Code locally for this remote folder?`에서 `Attach`를 누른다.
   - `Always for This Folder`: 이 폴더는 다음부터 묻지 않고 연결
   - `Never for This Folder`: 이 폴더는 다음부터 묻지 않음
   - 알림 없이 연결하려면 명령 팔레트 → `Airlock: Attach Shadow Folder`
3. 창이 `<폴더명> (작업 영역) [SSH: <호스트>]`로 다시 열린다. shadow 폴더 신뢰 확인이 뜨면 신뢰한다.
4. Claude 패널에서 확인한다.
   ```
   원격에서 pwd; uname -a; ls 를 실행해서 결과를 알려줘
   ```

## 사용하면서 알아둘 것

- Claude는 원격 파일을 `mcp__airlock__Read`, `Write`, `Edit`, `Glob`, `Grep`, `Bash`로 다룬다. 로컬 파일·셸 툴은 막혀 있다.
- `Edit`/`Write`를 승인하기 전에 diff 편집기(`<파일> (proposed by Claude)`)가 열린다. 왼쪽이 현재 원격 파일, 오른쪽이 바뀔 내용이다. 끄려면 설정 `airlock.editPreview`를 `never`로 둔다.
- 채팅의 파일 링크를 누르면 원격 파일의 해당 줄이 열린다. 이를 위해 탐색기의 `(Claude)` 폴더에 빈 대리 파일이 쌓인다. 대리 파일을 열어도 원격 파일로 바뀌어 열린다. 끄려면 설정 `airlock.linkPlaceholders`를 `false`로 둔다.
- 설정 UI에서 사용자 설정을 바꾸면 "claudeProcessWrapper is no longer visible" 경고가 뜰 수 있다 (VS Code 원격 창 동작). 그래도 원격 툴과 로컬 툴 차단은 유지된다. 경고의 `Reload Window`를 누르면 완전히 돌아온다.
- 공식 Claude Code 확장이나 CLI가 업데이트되면 창이 열릴 때 자가 점검이 자동으로 돈다. 직접 실행하려면 명령 팔레트 → `Airlock: Run Self-Check`.
- 탐색기 `(Claude)` 폴더의 `CLAUDE.md`, `.claude/`, `.mcp.json`은 airlock이 관리한다. 지우거나 고치지 않는다.

## 확인할 항목

- 로컬 창의 Claude가 그대로 동작하는가
- attach 후 Claude가 `mcp__airlock__*` 툴로 원격 결과를 가져오는가
- 출력 패널 `Airlock for Claude Code`에 `self-check passed`가 남는가
- Claude 세션 시작 시 검은 콘솔 창이 뜨지 않는가
- `wrapper.log`의 `airlock session ... final_args`에 `--tools=`, `--disallowedTools=`, `--mcp-config=`가 있고 `airlock mcp ready=true`가 남는가
- 통합 터미널이 원격 프로젝트 경로에서 열리는가

## 문제가 생기면

원래대로 되돌리기:

- 현재 창만: 명령 팔레트 → `Airlock: Detach Shadow Folder`
- 전체: 사용자 설정에서 `claudeCode.claudeProcessWrapper`를 제거한다.

로그 위치:

| 대상 | 위치 |
|---|---|
| wrapper | `AIRLOCK_LOG_DIR\wrapper.log` |
| airlock | 출력 패널 `Airlock for Claude Code` |
| airlock-remote | 원격 창 출력 패널 `Airlock Remote` |
| 공식 확장 | 출력 패널 `Claude VSCode` |

증상별 확인:

| 증상 | 확인할 것 |
|---|---|
| "Claude Code could not be started because there is no folder at ..." | 사용자 설정에 `remote.extensionKind`가 남아 있는지. 있으면 제거한다 |
| Claude가 시작되지 않음 | `claudeProcessWrapper` 경로 오타, NAC/백신 차단. `wrapper.log`가 새로 기록되는지 |
| "airlock-remote is not available on the remote host" | 원격에 airlock-remote가 설치되었는지, 원격 창을 다시 열었는지 |
| `Glob`/`Grep`이 "ripgrep was not found" 오류 | 원격 VS Code Server 버전과 airlock-remote 버전. 출력 패널 `Airlock Remote`의 `rg=` 값을 보고한다 |
| 첫 `Grep`이 오래 걸림 | 큰 저장소에서 처음 검색할 때는 디스크를 읽느라 수십 초 걸릴 수 있다 (제한 120초). 이후에는 빨라진다 |
| `Airlock self-check: ...` 경고 | 출력 패널 `Airlock for Claude Code`의 `self-check` 줄과 함께 보고한다. 공식 확장 업데이트로 airlock 정책이 적용되지 않는 경우다 |
| 파일 링크가 "Couldn't open that file" | 링크가 원격 프로젝트 밖이거나 절대경로인 경우다. 원격 프로젝트 기준 상대경로로 다시 써 달라고 한다 |
| airlock MCP 연결 실패 | 출력 패널 `Airlock for Claude Code`에 `mcp server listening`이 있는지 |
| 검은 콘솔 창이 뜸 | `wrapper.log`와 함께 보고한다 |
| CLI 버전이 예상과 다름 | `wrapper.log`의 `launching <경로>`. 별도 설치한 CLI를 쓰려면 `AIRLOCK_CLI_PATH`를 지정한다 |
| `AIRLOCK_CLI_PATH=... is not a file; ignored` 경고 | 경로 오타. JSON에서 `\`를 `\\`로 썼는지 확인한다 |
