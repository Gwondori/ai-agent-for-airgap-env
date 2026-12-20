# AI Agent for Airgap Env

폐쇄망(인터넷 불가) 원격 서버를 VS Code Remote-SSH로 열었을 때, **공식 Claude Code·Codex 확장을 원격에서 그대로 쓰게 해 주는** VS Code 확장이다. 원격에서 필요한 인터넷 연결은 로컬 PC의 확장을 거쳐, 허용한 도메인으로만 나간다.

- 공식 확장과 CLI는 수정하지 않는다. 화면과 기능, 업데이트가 공식 확장 그대로다.
- 대화 기록과 로그인 정보는 원격 서버에 남는다. 어느 PC에서 접속해도 같은 대화를 이어 갈 수 있다.
- 로컬 PC는 Windows, macOS, Linux 모두 대상이다.

> **상태: 전환 작업 중(`remote-cli` 브랜치).** 옛 Airlock 정리(로컬·원격)와 Claude Code 대화 기록 이전까지 만들었다. 인터넷 중계가 아직 없어 폐쇄망 원격에서는 쓸 수 없다. 지금 쓸 수 있는 것은 `main` 브랜치의 전신 Airlock 0.1.x다.

## Airlock에서 바뀐 점

이 저장소의 전신은 Airlock(airlock-for-claude-code → airlock-for-ai-agent)이다. Airlock은 Claude Code·Codex를 **로컬 PC에서** 실행하고 파일·명령 작업만 원격으로 넘기는 방식이었다. 그래서 대화 기록이 로컬 PC에 남았고, 로컬 툴 차단·프록시 툴·wrapper 같은 장치가 많이 필요했다. 2026-12-19 이 방식을 버리고, 공식 확장을 원격에서 실행하고 인터넷만 로컬을 거치게 하는 방식으로 바꿨다.

옛 방식의 설명과 실험 기록은 [docs/legacy/](docs/legacy/)에 있다.

### Airlock 사용자

- 새 확장(`AI Agent for Airgap Env`)은 확장 ID가 달라 별개 확장으로 설치된다.
- 새 확장이 처음 실행되면 설정 페이지가 열려 남은 일을 차례로 보여 준다. 닫았다가 다시 열려면 명령 팔레트에서 `Airgap Agent: Open Setup`을 실행한다.
  1. 옛 Airlock 제거: 옛 확장이 남아 있으면 공식 확장 설정을 계속 되돌리므로, 제거할 때까지 새 확장은 다른 일을 하지 않는다.
  2. 설정 정리: 옛 wrapper를 가리키는 공식 확장 설정은 묻지 않고 지우고 결과만 알린다.
  3. 창 다시 로드.
  4. 대화 기록 이전: 로컬 PC에 있던 Claude Code 대화 기록을 원격 서버마다 확인을 받고 옮긴다. 원격에서 다시 읽어 내용을 비교한 다음 로컬 원본을 지운다. Codex 대화 기록 이전은 구현 중이다.
  5. 원격 서버의 옛 Airlock 정리(원격 창에서만): 옛 원격 확장(`airlock-remote`)과 옛 Codex 파일(`~/.airlock/codex`)을 확인을 받고 지운다. 옛 Airlock이 남겨 둔 Codex 서버도 멈춘다. 다른 PC가 같은 원격 계정에서 아직 옛 Airlock을 쓰고 있으면 지우지 않는다.
- 할 일이 남아 있으면 VS Code를 시작할 때마다 설정 페이지가 다시 열리고, 상태 표시줄에 남은 일이 보인다. 그 창에서만 할 수 있는 일(그 원격 폴더로 옮길 대화, 그 원격 서버 정리)이 있으면 그 창에서도 열린다.

## 구성

| 디렉터리 | 역할 |
|---|---|
| [airgap-agent/](airgap-agent/) | 로컬 PC에서 실행되는 확장. 옛 Airlock 정리, 원격 확장 설치, 대화 기록 이전, 인터넷 중계(예정) |
| [airgap-agent-remote/](airgap-agent-remote/) | 원격 서버에서 실행되는 확장. 로컬 확장이 원격 작업을 맡긴다 |
| [airgap-agent-common/](airgap-agent-common/) | 두 확장이 같이 쓰는 코드(로거, 원격 명령 계약) |
| [scripts/](scripts/) | 빌드, 패키징, 원격 개발 설치, 아이콘, 버전 변경 |

원격 확장은 로컬 확장 패키지 안에 들어 있고, 원격 창이 열리면 로컬 확장이 원격 서버에 설치한다. 원격 서버가 인터넷에 닿지 않아도 된다.

## 빌드

Node.js 22.12 이상이 필요하다(vitest, vsce 요구 사항). 저장소 루트에서 실행한다.

```sh
npm install
npm run typecheck && npm test && npm run build
npm run package    # release/ai-agent-for-airgap-env-<버전>.vsix
```

만든 vsix는 VS Code의 `Extensions: Install from VSIX...`로 설치한다. 개발 규칙과 주의 사항은 [CLAUDE.md](CLAUDE.md)에 있다.

## 라이선스

[MIT](LICENSE)

Claude, Claude Code는 Anthropic의 상표이고 Codex는 OpenAI의 상표다. 이 프로젝트는 Anthropic, OpenAI와 관련이 없는 비공식 확장이다.
