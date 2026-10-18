# Airlock for Claude Code - Windows 설치 (시제품)

Windows의 VS Code에서 Remote-SSH로 폐쇄망 원격 서버를 열었을 때, Claude Code를 Windows(로컬)에서 실행하고 파일·명령 작업만 원격에서 수행하도록 설정한다.

## 구성 파일

| 파일 | 설치 위치 | 역할 |
|---|---|---|
| `airlock-wrapper.exe` | Windows 로컬 폴더 | 공식 Claude Code 확장이 CLI 대신 실행하는 wrapper |
| `airlock.vsix` | Windows 로컬 VS Code | shadow 워크스페이스 전환, 프록시 MCP 서버 |
| `airlock-remote.vsix` | 원격 VS Code Server | 원격 명령 실행 |

## 전제 조건

- VS Code 1.94 이상
- 공식 Claude Code 확장(`anthropic.claude-code`)이 Windows에 설치되어 있고 로그인되어 있다.
- Remote-SSH로 원격 폴더를 열 수 있다.
- 사용자 설정에 `remote.extensionKind`가 없다. 있으면 제거한다 (airlock이 창별로 관리한다).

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

## 확인할 항목

- 로컬 창의 Claude가 그대로 동작하는가
- attach 후 Claude가 `mcp__airlock__Bash` / `mcp__airlock__Read`로 원격 결과를 가져오는가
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
| airlock MCP 연결 실패 | 출력 패널 `Airlock for Claude Code`에 `mcp server listening`이 있는지 |
| 검은 콘솔 창이 뜸 | `wrapper.log`와 함께 보고한다 |
