# AI Agent for Airgap Env

A VS Code extension that **lets you use the official Claude Code and Codex extensions as they are on the remote host** when you open an air-gapped (no internet) remote server with VS Code Remote-SSH. The internet connections the remote host needs go out through the extension on the local machine, and only to the domains you allow.

- The official extensions and CLIs are not modified. The UI, features, and updates are exactly those of the official extensions.
- Conversation history and login information stay on the remote server. You can continue the same conversations from any local machine you connect from.
- The local machine can be Windows, macOS, or Linux.

> **Status: transition in progress (`remote-cli` branch).** What has been built so far: cleanup of the old Airlock (local and remote) and moving Claude Code conversation history. The internet relay does not exist yet, so this cannot be used on an air-gapped remote host. What you can use now is the predecessor Airlock 0.1.x on the `main` branch.

## What changed from Airlock

The predecessor of this repository is Airlock (airlock-for-claude-code → airlock-for-ai-agent). Airlock ran Claude Code and Codex **on the local machine** and handed only file and command work over to the remote host. As a result, conversation history stayed on the local machine, and many mechanisms were needed: blocking local tools, a proxy tool, a wrapper, and so on. On 2026-12-19 we abandoned that approach and switched to running the official extensions on the remote host and routing only the internet through the local machine.

The description of the old approach and the experiment records are in [docs/legacy/](docs/legacy/).

### For Airlock users

- The new extension (`AI Agent for Airgap Env`) has a different extension ID, so it is installed as a separate extension.
- When the new extension runs for the first time, the setup page opens and shows the remaining tasks in order. To reopen it after closing it, run `Airgap Agent: Open Setup` from the Command Palette.
  1. Remove the old Airlock: if the old extension is still installed, it keeps resetting the official extensions' settings, so the new extension does nothing else until it is removed.
  2. Clean up settings: official-extension settings that point to the old wrapper are cleared without asking, and only the result is reported.
  3. Reload the window.
  4. Move conversation history: the Claude Code conversation history on the local machine is moved, with your confirmation for each remote server. After the content is read back from the remote host and compared, the local original is deleted. Moving Codex conversation history is being implemented.
  5. Clean up the old Airlock on the remote server (remote windows only): the old remote extension (`airlock-remote`) and the old Codex files (`~/.airlock/codex`) are deleted with your confirmation. Codex servers left behind by the old Airlock are also stopped. If another local machine is still using the old Airlock with the same remote account, nothing is deleted.
- If tasks remain, the setup page opens again every time VS Code starts, and the remaining tasks are shown in the status bar. If there is something that can only be done in that window (conversations to move to that remote folder, cleanup of that remote server), the page also opens in that window.

## Layout

| Directory | Role |
|---|---|
| [airgap-agent/](airgap-agent/) | The extension that runs on the local machine. Old Airlock cleanup, remote extension installation, conversation history move, internet relay (planned) |
| [airgap-agent-remote/](airgap-agent-remote/) | The extension that runs on the remote server. The local extension delegates remote work to it |
| [airgap-agent-common/](airgap-agent-common/) | Code shared by both extensions (logger, remote command contract) |
| [scripts/](scripts/) | Build, packaging, remote development install, icons, version changes |

The remote extension is included in the local extension package, and when a remote window opens, the local extension installs it on the remote server. The remote server does not need to reach the internet.

## Build

Node.js 22.12 or later is required (a requirement of vitest and vsce). Run from the repository root.

```sh
npm install
npm run typecheck && npm test && npm run build
npm run package    # release/ai-agent-for-airgap-env-<version>.vsix
```

Install the built vsix with `Extensions: Install from VSIX...` in VS Code. Development rules and notes are in [CLAUDE.md](CLAUDE.md).

## License

[MIT](LICENSE)

Claude and Claude Code are trademarks of Anthropic, and Codex is a trademark of OpenAI. This project is an unofficial extension and is not affiliated with Anthropic or OpenAI.
