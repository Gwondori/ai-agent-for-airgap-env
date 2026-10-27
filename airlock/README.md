# Airlock for AI Agent

Use the official **Claude Code** and **Codex** extensions on an air-gapped remote host.

When you open a remote folder with Remote-SSH, the coding agents normally run on the remote host and need internet access there. Airlock runs them on your local PC instead, where the internet is available. Files are still read and edited on the remote host, and commands still run there. Your project never has to leave the remote host.

The official extensions are not modified. You keep their UI, their updates and their new models.

> Status: pre-release. Claude Code is tested from macOS and Windows 11 local PCs, and Codex from macOS, with Linux remote hosts.

## How it works

| | Claude Code | Codex |
|---|---|---|
| Agent runs on | Local PC | Local PC |
| File and shell work runs on | Remote host, through Airlock's remote tools (`Read`, `Write`, `Edit`, `Glob`, `Grep`, `Bash`) | Remote host, through Codex's own remote execution server, which Airlock installs and starts on the remote host |
| Built-in local tools | Blocked | Not used. Commands, file edits and `AGENTS.md` all go to the remote host |
| File links in the chat | Open the remote file | Open the remote file |
| Conversation history | Stays on the local PC | Stays on the local PC |

Airlock reopens the remote window as an **Airlock workspace** with two folders:

- `<folder> (Airlock)`: an empty local folder that the agents use as their working folder. It is kept in VS Code's storage on your PC.
- `<folder>`: your remote folder, unchanged.

Windows that Airlock has not attached are not affected. The agents run there exactly as before.

## Requirements

- VS Code 1.94 or later with the Remote-SSH extension.
- The official Claude Code extension (`anthropic.claude-code`), the official Codex extension (`openai.chatgpt`), or both, installed on the local PC and signed in.
- A Linux or macOS remote host, x64 or arm64. macOS remote hosts are not tested yet.
- For Codex, the local PC must be able to reach the Visual Studio Marketplace the first time Airlock prepares a Codex version for the remote host. See [Limitations](#limitations) for offline PCs.

## Installation

Airlock is shipped as a platform-specific VSIX: Windows x64, macOS Apple silicon or Linux x64. Use the one for your **local** PC.

1. In a **local** VS Code window, open the Extensions view, choose `...` > **Install from VSIX...**, and select `airlock.vsix`.
2. Airlock copies its two small wrapper programs to your local data folder. It then points `claudeCode.claudeProcessWrapper` and `chatgpt.cliExecutable` at them. A setting is changed only if that agent's extension is installed. If the setting already points to a wrapper of your own, Airlock asks before replacing it.

If you installed Airlock from a remote window, open a local window once so that Airlock can finish this step.

The remote half, **Airlock Remote**, is bundled inside `airlock.vsix`. Airlock installs it on each remote host automatically.

## Getting started

1. Open a single remote folder with Remote-SSH.
2. When Airlock asks **Run Claude Code and Codex locally for this remote folder?**, choose one of these:
   - **Attach**: attach this time.
   - **Always for This Folder**: attach now and from now on.
   - **Not Now**: skip this time.
   - **Never for This Folder**: never ask for this folder again.
3. The window reopens as an Airlock workspace. Airlock then installs or updates Airlock Remote on the remote host. If VS Code asks you to reload, reload the window.
4. Codex only: the first time a Codex version is used with a remote host, a notification shows **Airlock: preparing Codex on the remote host**. It goes through downloading, packing, uploading and installing, which can take a few minutes. Later windows reuse the installed copy.
5. Start a conversation in Claude Code or Codex as usual.

To go back to a normal remote window, run **Airlock: Detach Shadow Folder**.

## Commands

| Command | Description |
|---|---|
| Airlock: Attach Shadow Folder | Attach the current single-folder remote window. In an Airlock window, it rewrites the session files instead. |
| Airlock: Detach Shadow Folder | Reopen the remote folder as a normal remote window. |
| Airlock: Run Self-Check | Check the Claude Code setup: local tools are blocked, remote tools are connected, and no built-in tool is unknown to Airlock. |

## Settings

| Setting | Default | Description |
|---|---|---|
| `airlock.autoAttach` | `ask` | What to do when a single-folder remote window opens: `ask`, `always` or `never`. |
| `airlock.storageRoot` | (empty) | Folder for the local placeholder folders, workspace files and wrappers. Leave it empty to use the default locations. Set it if the default locations are not writable, for example because of endpoint security software. Choose it once. Changing it later hides earlier Claude Code conversations in Airlock windows. |
| `airlock.editPreview` | `whenAsked` | Show a diff before Claude Code's `Edit` or `Write` changes a remote file: `whenAsked` (unless Claude Code is set to skip all approvals), `always` or `never`. |
| `airlock.linkPlaceholders` | `true` | Create placeholder files so that file links in the Claude Code chat open the remote file. |

## Where data is stored

Everything except your project and the programs Airlock installs on the remote host stays on the local PC.

| What | Where |
|---|---|
| Placeholder folders, workspace files, session data | VS Code global storage of this extension (`local.airlock`), or `airlock.storageRoot` |
| Wrappers and their logs | macOS: `~/Library/Application Support/airlock/`. Windows: `%LOCALAPPDATA%\airlock\`. Linux: `~/.local/share/airlock/`. Or `airlock.storageRoot` |
| Claude Code and Codex conversations | Where the agents normally keep them on the local PC (`~/.claude`, `~/.codex`) |
| Remote host | The Airlock Remote extension, and the Codex program under `~/.airlock/codex/` (about 440 MB per Codex version) |

If you uninstall Airlock, the wrappers stay where they are and pass every session through unchanged. Your agents keep working.

## Limitations

- Only single-folder remote windows can be attached.
- Codex needs a Linux or macOS remote host, x64 or arm64.
- On a local PC that cannot reach the Marketplace, download the Codex VSIX for the remote platform yourself. Save it at the path shown in Airlock's error message, then reload the window.
- In Airlock windows, Codex runs every shell command on the remote host. Codex features that read local files through the shell, such as its memories, do not work there.
- Codex chat file links become clickable when a reply has finished.
- Claude Code built-in tools that Airlock does not know yet stay disabled. The self-check tells you when one appears.

## Troubleshooting

- **Logs**: see the **Airlock for AI Agent** output channel in the local window and the **Airlock Remote** output channel for the remote host. The wrappers write `wrapper.log` (Claude Code) and `codex-wrapper.log` (Codex) to the logs folder listed in [Where data is stored](#where-data-is-stored). These logs contain your prompts, so do not share them as is.
- **Claude Code**: run **Airlock: Run Self-Check**.
- **Airlock Remote was not installed automatically**: in the remote window, choose **Install from VSIX...** > **Show Local** and select `airlock-remote.vsix`. It is shipped next to `airlock.vsix` in the release archive.
- **Codex could not be prepared on the remote host**: the error message shows the reason. Codex in that window cannot run commands until the problem is fixed. After fixing it, reload the window.

## License

MIT
