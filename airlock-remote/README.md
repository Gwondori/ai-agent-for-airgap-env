# Airlock Remote

The remote-host half of **Airlock for AI Agent**.

Airlock for AI Agent runs the official Claude Code and Codex extensions on your local PC while you work on an air-gapped remote host. This extension runs on the remote host and does the remote work for them.

You do not need to install or configure it yourself. The local Airlock extension installs and updates it on each remote host when you open an Airlock window.

## What it does

- **Claude Code**: runs commands and file searches on the remote host for Airlock's remote tools.
- **Codex**: installs the Codex program that matches your local Codex extension under `~/.airlock/codex/`. It then starts Codex's remote execution server, which listens only on `127.0.0.1` and requires a token. VS Code forwards it to the local PC. Leftover servers from windows that closed unexpectedly are stopped the next time.

Its commands are internal and are called only by the local Airlock extension.

## Manual installation

If Airlock could not install this extension automatically, do it yourself:

1. In the remote window, open the Extensions view.
2. Choose `...` > **Install from VSIX...** > **Show Local**.
3. Select `airlock-remote.vsix`. It is shipped next to `airlock.vsix` in the release archive.

## Logs and files

- Logs: the **Airlock Remote** output channel. It records the first 200 characters of each command it runs.
- Files: the Codex program under `~/.airlock/codex/`, about 440 MB per Codex version. Codex itself also creates `~/.codex/tmp/`.

## License

MIT
