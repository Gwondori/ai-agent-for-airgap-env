> **This is a record of the old approach (Airlock).** We abandoned this design on 2026-12-19 when we switched to the remote CLI approach. Code links point to `8c9de2f`, the last commit of the old approach. The current description is in the repository root [ReadMe.md](../../ReadMe.md).

# Airlock for AI Agent

> The repository name changed from airlock-for-claude-code → airlock-for-ai-agent → ai-agent-for-airgap-env. It supports both the official Claude Code extension (`anthropic.claude-code`) and the official Codex extension (`openai.chatgpt`), and real use of both was confirmed on Windows and macOS local machines. The detailed description below is written with Claude Code as the example. Codex uses the same shadow workspace and remote execution structure, and only the remote command execution goes through the Codex CLI's exec-server.

A VS Code extension that, when you open an air-gapped (no internet) remote server with VS Code Remote-SSH, **runs Claude Code and Codex on the local machine, which has internet access, and proxies only the file and command work to the remote host**.

It is a ground-up reimplementation of [justimyhxu/claude-code-local-for-vscode](https://github.com/justimyhxu/claude-code-local-for-vscode). The original applies anchor-based patches to the official extension's minified `extension.js`, so it breaks every time Claude Code updates, it bundles the CLI at a pinned version, and its Local Mode was macOS ARM64 only. Airlock removes all three of these problems.

- It works on Windows / macOS / Linux local machines.
- Updates to the official extensions and CLIs (new models, new features) are picked up as they are.
- The UI is the official Claude Code and Codex extensions themselves.

> Status: prototype. Real use of both Claude Code and Codex was confirmed in the Windows 11 / macOS (arm64) → Remote-SSH → Linux (Ubuntu 14.04, CM3588 WSL2) setup.

---

## Table of Contents

- [Core Design Principles](#core-design-principles)
- [Layout](#layout)
- [Overall Architecture](#overall-architecture)
- [How It Works](#how-it-works)
  - [1. Installation and Initial Setup](#1-installation-and-initial-setup)
  - [2. Attach: Switching the remote window to the airlock workspace](#2-attach-switching-the-remote-window-to-the-airlock-workspace)
  - [3. Session start: argument adjustment by the wrapper](#3-session-start-argument-adjustment-by-the-wrapper)
  - [4. Tool calls: the proxy MCP server](#4-tool-calls-the-proxy-mcp-server)
  - [5. Hooks: pre-approval diff and chat file links](#5-hooks-pre-approval-diff-and-chat-file-links)
  - [6. Three-layer defense against local tools](#6-three-layer-defense-against-local-tools)
  - [7. Self-check](#7-self-check)
- [File Placement](#file-placement)
- [Installation and Use](#installation-and-use)
- [Settings and Commands](#settings-and-commands)
- [Build and Development](#build-and-development)
- [Update Risks](#update-risks)
- [Troubleshooting](#troubleshooting)
- [License](#license)

---

## Core Design Principles

**The official extension (`anthropic.claude-code`) is not modified by a single byte.** Airlock depends only on the public interfaces below.

| Dependency | What is used |
|---|---|
| VS Code public API and settings | `remote.extensionKind`, `terminal.integrated.cwd` (written only to the workspace settings airlock creates), `vscode.workspace.fs`, `vscode.commands.executeCommand` |
| Public settings of the official extension | `claudeCode.claudeProcessWrapper`, `claudeCode.environmentVariables` |
| Public flags and settings of the Claude Code CLI | `--tools`, `--disallowedTools`, `--mcp-config`, project settings (`.claude/settings.json`, `.mcp.json`, `CLAUDE.md`), HTTP hooks |
| Standard | MCP (Streamable HTTP) |

Function and variable names in the minified code are only for analysis reference and are not depended on.

---

## Layout

A monorepo bundled with npm workspaces + Cargo.

| Directory | Runs on | Role | Language |
|---|---|---|---|
| [`airlock/`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/airlock) | Local (UI extension host) | The main extension. Installation and settings management, shadow workspace switching, the proxy MCP server, CLI hook handling, chat link handling, self-check | TypeScript |
| [`airlock-remote/`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/airlock-remote) | Remote (workspace extension host) | Runs remote shell commands and the ripgrep bundled with the remote VS Code Server | TypeScript |
| [`airlock-claude-code-wrapper/`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/airlock-claude-code-wrapper) | Local (separate process) | The executable specified as `claudeCode.claudeProcessWrapper`. Adjusts CLI arguments only for airlock sessions and passes everything else through | Rust |
| [`airlock-codex-wrapper/`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/airlock-codex-wrapper) | Local (separate process) | The executable specified as `chatgpt.cliExecutable` of the official Codex extension. Changes the working folder and execution environment of airlock sessions to the remote exec-server and handles chat file links | Rust |
| [`airlock-common/`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/airlock-common) | - | The logger shared by the two extensions and the airlock ↔ airlock-remote command contract. Bundled into each extension as TS source | TypeScript |
| [`scripts/`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/scripts) | - | Extension build, `airlock.vsix` integrated packaging, remote deployment, Windows deployment bundle, icon conversion, bulk version change | Node / sh / PowerShell |
| [`docs/`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/docs) | - | Installation guide ([`install-windows.md`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/docs/install-windows.md)) | Markdown |

The only file the user installs is `airlock.vsix`. It contains the platform-specific `airlock-wrapper` executable and `airlock-remote.vsix`, and airlock places everything else by itself.

### Internal layers

Each domain depends only in the direction `model → service → adapter → controller`. `service` is pure functions that do not depend on vscode or the OS, and unit tests are placed only there.

```
airlock/src/
  extension.ts         Entry point. Passes the agent list to attach; per window kind, prepares the window per agent or auto-attaches
  shadow/              (shared) shadow workspace (attach/detach, workspace file, auto-attach decision)
  setup/               (shared) wrapper placement, official extension CLI setting decision, automatic remote installation of airlock-remote
  claude-code/         Claude Code only
    controller.ts      airlock window preparation (proxy server, self-check)
    session/           CLAUDE.md, .claude/, .mcp.json in the shadow; session metadata for the wrapper
    setup/             claudeProcessWrapper and environmentVariables settings
    mcp/               proxy MCP server (Read/Write/Edit/Glob/Grep/Bash, path normalization)
    hook/              CLI HTTP hooks (PreToolUse edit preview, Stop link collection)
    link/              placeholder files for chat file links and remote file redirect
    selfcheck/         offline init check after update detection

airlock-remote/src/
  extension.ts         Registers the ping / exec / ripgrep commands
  claude-code/exec/    (Claude Code only) request validation (service), process execution and rg lookup (adapter)

airlock-common/src/
  core/logger.ts       Shared logger
  remote/model.ts      (shared) airlock-remote status check contract
  claude-code/exec/    (Claude Code only) command execution and ripgrep contract

airlock-claude-code-wrapper/src/      The executable is named airlock-wrapper
  main.rs              Interpret the invocation → (if an airlock session) adjust arguments → run the CLI
  launch/              argv interpretation (service), CLI resolution and execution / Job Object (adapter)
  shadow/              session metadata (model), argument adjustment (service), file and MCP waiting (adapter)
  probe/               invocation recording (sensitive environment variables masked)
  core/                logger (log + fern, file only)
```

---

## Overall Architecture

The official extension normally runs on the remote extension host, so the CLI also runs on the remote host. An air-gapped remote host cannot reach the API, so Airlock **moves the official extension to the local (UI) extension host** and instead provides, as MCP tools, a channel for accessing remote resources from the local machine.

```mermaid
flowchart LR
    subgraph LOCAL["Local machine (internet available)"]
        direction TB
        subgraph UIHOST["VS Code UI extension host"]
            CC["Official Claude Code extension<br/>(unmodified)"]
            AL["airlock extension"]
            MCP["Proxy MCP server<br/>127.0.0.1:port<br/>/mcp, /hook/*"]
            AL --- MCP
        end
        WR["airlock-wrapper<br/>(Rust)"]
        CLI["Claude Code CLI<br/>(bundled or AIRLOCK_CLI_PATH)"]
        SH[("shadow folder<br/>CLAUDE.md<br/>.claude/settings.json<br/>.mcp.json")]
        CC -- "spawn via claudeProcessWrapper<br/>cwd = shadow" --> WR
        WR -- "exec after adjusting arguments<br/>(Windows: Job Object)" --> CLI
        CLI -. "read project settings" .-> SH
        CLI -- "MCP / HTTP hooks<br/>Bearer token" --> MCP
    end

    API(["Anthropic API"])
    CLI -- "HTTPS" --> API

    subgraph REMOTE["Remote server (air-gapped)"]
        direction TB
        subgraph SERVER["VS Code Server"]
            FSP["Remote file system provider"]
            AR["airlock-remote extension<br/>(workspace extension host)"]
            RG["Bundled ripgrep"]
            SHELL["$SHELL -c"]
            AR --> RG
            AR --> SHELL
        end
        PROJ[("Remote project")]
        FSP --> PROJ
        RG --> PROJ
        SHELL --> PROJ
    end

    MCP -- "Read / Write / Edit<br/>vscode.workspace.fs<br/>(vscode-remote://)" --> FSP
    MCP -- "Bash / Glob / Grep<br/>executeCommand<br/>(airlock-remote.*)" --> AR
```

All channels to the remote host are **the one Remote-SSH connection** that is already open. Airlock never opens a separate port or SSH session, and the remote host does not need internet access either.

---

## How It Works

### 1. Installation and Initial Setup

When you install `airlock.vsix` in a local window, airlock sets up the following every time a local window opens (`setup/`).

1. It copies the wrapper contained in the extension to a **fixed location**. If the content is the same, it skips; if it is running, it moves the existing file to `.old` and then replaces it.
   - Windows `%LOCALAPPDATA%\airlock\bin\`, macOS `~/Library/Application Support/airlock/bin/`, Linux `~/.local/share/airlock/bin/` (`<storageRoot>/bin` if `airlock.storageRoot` is set)
   - It is not placed in the extension storage (`globalStorage`). VS Code deletes that folder when an extension is removed, so removing airlock would stop Claude Code from starting in every window. The wrapper at the fixed location remains after removal and passes sessions through unchanged.
2. It sets the user setting `claudeCode.claudeProcessWrapper` to that path.
   - If the existing value was `claude(.exe)`, it moves that path to `AIRLOCK_CLI_PATH` so the same CLI keeps being used.
   - If another wrapper is specified, it asks whether to change it.
3. In an airlock workspace window, it checks the version of `airlock-remote` on the remote host with `airlock-remote.ping`, and if it is missing or old, it installs the bundled VSIX on the remote host with the `Install from VSIX` command. Because it uploads a local file, this also works for an air-gapped remote host.

The wrapper passes through, unchanged, sessions of windows that airlock has not attached and all subcommands (`auth status`, etc.), so specifying it does not affect ordinary windows.

### 2. Attach: Switching the remote window to the airlock workspace

The official extension uses the **`fsPath` of the first workspace folder** as the session cwd. In a remote window this path does not exist locally, so `spawn ENOENT` occurs and even the wrapper does not start. So Airlock changes the cwd not in the wrapper but in the workspace configuration.

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant VS as VS Code window
    participant AL as airlock
    participant FS as Local storage
    participant CC as Official Claude Code extension

    U->>VS: Open a single remote folder with Remote-SSH
    VS->>AL: activate (onStartupFinished)
    AL->>AL: Auto-attach decision<br/>(skip once right after detach, never, always, ask)
    AL-->>U: Notification "Run Claude Code locally for this remote folder?"
    U->>AL: Attach / Always for This Folder
    AL->>FS: Create shadow folder<br/>CLAUDE.md, .claude/settings.json, .mcp.json
    AL->>FS: Session metadata hash.json, MCP config hash.mcp.json
    AL->>FS: hash/folder-name.code-workspace
    Note over FS: folders = [shadow(file://), remote folder(vscode-remote://)]<br/>settings = remote.extensionKind ui, terminal.integrated.cwd
    AL->>VS: vscode.openFolder(workspace, forceReuseWindow)
    VS->>VS: Reopen the same window as a workspace
    VS->>CC: Activate on the UI extension host (this window only)
    VS->>AL: activate (airlock workspace window)
    AL->>FS: Update session files to the current policy (only if changed)
    AL->>AL: Start the proxy MCP server
    AL->>AL: Check and install airlock-remote, self-check (background)
```

The generated workspace file is as follows.

```jsonc
{
    "folders": [
        { "name": "proj (Claude)", "uri": "file:///.../shadows/<hash>" },           // cwd of the official extension
        { "uri": "vscode-remote://ssh-remote+host/home/user/proj" }              // the actual remote project
    ],
    "remoteAuthority": "ssh-remote+host",
    "settings": {
        "remote.extensionKind": { "anthropic.claude-code": ["ui"] },          // run locally in this window only
        "terminal.integrated.cwd": "/home/user/proj"                         // the integrated terminal starts in the remote path
    }
}
```

- `<hash>` is the first 16 characters of the SHA-256 of remote authority + remote path. The same remote folder always uses the same shadow.
- `remote.extensionKind` is a window-scope setting, so it applies only to this workspace. It does not need to be, and must not be, in the user settings (a "no folder" error occurs in remote windows that airlock has not handled).
- **Detach** reopens the remote folder as a single-folder window. A one-time skip is recorded so that auto-attach does not immediately undo it in the reopened window.

### 3. Session start: argument adjustment by the wrapper

In an airlock workspace window, the official extension runs the wrapper, passing the shadow as the cwd and the remote folder as `--add-dir`. The wrapper **never writes to stdout/stderr** (they are the stream-json communication channel between the official extension and the CLI). Logs go to a file only.

```mermaid
flowchart TD
    START(["Official extension spawns the wrapper<br/>argv = [bundled CLI, ...args], cwd = shadow"]) --> PARSE["Interpret argv<br/>if argv[1] is an existing claude(.exe), treat it as the CLI path"]
    PARSE --> KIND{"--input-format / --output-format<br/>stream-json ?"}
    KIND -- "No (auth status, etc.)" --> PASS["Arguments unchanged"]
    KIND -- "Yes (chat session)" --> META{"hash.json next to cwd<br/>and shadowPath == cwd ?"}
    META -- "No (ordinary window)" --> PASS
    META -- "Yes" --> WAIT["Wait until the loopback server in hash.mcp.json<br/>accepts connections (up to 20 s)"]
    WAIT --> RELOAD["Reread the metadata<br/>(latest policy updated by airlock)"]
    RELOAD --> INJECT["Adjust arguments<br/>· remove the remote --add-dir<br/>· --tools=allowlist<br/>· --disallowedTools=local tools<br/>· --mcp-config=hash.mcp.json"]
    INJECT --> MARKER["Write hash.session.json<br/>(cliPath, finalArgs, pid)"]
    MARKER --> RESOLVE
    PASS --> RESOLVE["Resolve the CLI<br/>AIRLOCK_CLI_PATH → argv[1] → claude in PATH"]
    RESOLVE --> RUN{"OS"}
    RUN -- "Unix" --> EXEC["Become the CLI process via exec<br/>(same pid, signals unchanged)"]
    RUN -- "Windows" --> JOB["Spawn bound to a Job Object (KILL_ON_JOB_CLOSE)<br/>CREATE_NO_WINDOW if there is no console"]
```

- **MCP wait**: when a window is reopened, the restored conversation's session starts several seconds before airlock activates. The wrapper waits for the server to be ready to absorb this race. airlock keeps the order "update session files → start server", so if the server is up, the metadata is also up to date. Because of this, even if airlock is updated, the new policy applies without re-attaching.
- **Flags that are appended use the `--flag=value` form and are placed at the end.** Even after a variadic flag such as `--add-dir`, they are not absorbed as its values.
- Even if the metadata cannot be read or the server does not come up within the time limit, it only logs a warning and runs. The wrapper never blocks a session under any circumstances.
- The remote location notice is delivered through the shadow's `CLAUDE.md`, not `--append-system-prompt`. The official extension (SDK) sends the system prompt in the stream-json `initialize` message, so this flag does not take effect.

### 4. Tool calls: the proxy MCP server

For each window, airlock starts an MCP Streamable HTTP server (stateless) on a random port of `127.0.0.1`. If `Authorization: Bearer <token>` does not match, it returns 401. The port and token are stored per shadow in `globalState`, so the settings files do not change even when the window is reopened.

The tool names and parameters are the same as the official CLI's built-in tools, so Claude uses them without extra learning.

| MCP tool | Remote access path | Notes |
|---|---|---|
| `mcp__airlock__Read` | `vscode.workspace.fs` → `vscode-remote://` | `cat -n` format, offset/limit, up to 20MB |
| `mcp__airlock__Write` | `vscode.workspace.fs` | An existing file is overwritten only if its modification time is unchanged since `Read` |
| `mcp__airlock__Edit` | `vscode.workspace.fs` | Exact string replacement (no regex or `$` substitution), automatic CRLF handling, BOM preserved |
| `mcp__airlock__Glob` | `airlock-remote.ripgrep` | Runs the rg bundled with the remote VS Code Server without a shell, 100 most recently modified |
| `mcp__airlock__Grep` | `airlock-remote.ripgrep` | rg-based like the built-in Grep, `files_with_matches` / `content` / `count` |
| `mcp__airlock__Bash` | `airlock-remote.exec` | `$SHELL -c` (`/bin/sh` if absent), starts in the remote project root, kills the process group on timeout |

```mermaid
sequenceDiagram
    autonumber
    participant CLI as Claude CLI (local)
    participant MCP as airlock proxy MCP
    participant FSP as Remote FS provider
    participant AR as airlock-remote (remote)
    participant P as Remote project

    CLI->>MCP: POST /mcp tools/call Read {file_path}
    MCP->>MCP: Check the Bearer token
    MCP->>MCP: Normalize the path<br/>remote absolute / root-relative / under shadow → remote POSIX
    MCP->>FSP: workspace.fs.stat + readFile (vscode-remote://)
    FSP->>P: Read the file (Remote-SSH channel)
    P-->>FSP: Content
    FSP-->>MCP: bytes
    MCP->>MCP: Record the read time (for Write/Edit validation)<br/>Create the link placeholder file (async)
    MCP-->>CLI: Text with line numbers

    CLI->>MCP: tools/call Bash {command, timeout}
    MCP->>AR: executeCommand("airlock-remote.exec", ExecRequest)
    AR->>P: spawn $SHELL -c command (cwd = remote root, detached)
    P-->>AR: stdout / stderr / exit code
    AR-->>MCP: ExecResult (output limited to 1MB)
    MCP-->>CLI: Result text (limited to 30,000 characters)
```

- **Path normalization**: the shadow is shown as the working directory in the CLI's system prompt, so Claude may pass shadow paths. They are converted to remote POSIX paths by parsing with `path.win32`/`path.posix`, not by string substitution. Windows drive letters and case are also handled, and local absolute paths outside the shadow are rejected.
- The airlock ↔ airlock-remote request/response contract is in [`airlock-common/src/claude-code/exec/model.ts`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/airlock-common/src/claude-code/exec/model.ts). If `EXEC_PROTOCOL_VERSION` changes, deploy the two extensions together.
- If airlock-remote is missing, it returns a tool error that contains the installation method.

### 5. Hooks: pre-approval diff and chat file links

The official extension does not show a diff in the permission prompt for MCP tools, and it always opens file links in chat as local paths (`Uri.file`). Airlock supplements this with an **HTTP hook** registered in the shadow project settings and **placeholder files**. The hooks work from the project settings of the cwd (shadow), independent of the wrapper.

```mermaid
sequenceDiagram
    autonumber
    participant CLI as Claude CLI
    participant MCP as airlock server (/hook/*)
    participant HK as HookHandler
    participant LP as LinkPlaceholders
    participant ED as Editor

    rect rgba(127,127,127,0.08)
    Note over CLI,ED: PreToolUse: before approval of mcp__airlock__Edit / Write
    CLI->>MCP: POST /hook/pre-tool-use (hookToken)
    MCP-->>CLI: {} immediate response (no decision, permission flow unchanged)
    MCP->>HK: tool_name, tool_input, permission_mode
    HK->>HK: Read the remote file and compute the result of applying the Edit
    HK->>ED: vscode.diff(remote file, proposed content)
    Note over ED: Approve after viewing the "file (proposed by Claude)" diff
    end

    rect rgba(127,127,127,0.08)
    Note over CLI,ED: Stop: when the response ends
    CLI->>MCP: POST /hook/stop {last_assistant_message}
    MCP-->>CLI: {}
    MCP->>HK: Response body
    HK->>HK: Extract markdown links → only files that exist on the remote host
    HK->>LP: Request placeholder file creation
    LP->>LP: Write the placeholder file at the same relative path in the shadow
    end

    rect rgba(127,127,127,0.08)
    Note over CLI,ED: The user clicks a chat link
    ED->>LP: The placeholder file becomes the active editor
    LP->>LP: Wait 250ms (the official extension selects the line position)
    LP->>ED: Open the remote file with the same selection
    LP->>ED: Close the placeholder file tab
    end
```

- The first line of a placeholder file is a notice, and the rest are blank lines (the actual line count if known, otherwise 10,000 lines). This is so the official extension can select the line position of the link. Files the proxy tools handled are created at tool call time, and files not handled by tools are created beforehand by the Stop hook.
- They are not created for `CLAUDE.md`, `.claude/`, and `.mcp.json` at the shadow root, and `CLAUDE.md`, `CLAUDE.local.md`, and `AGENTS.md`, which the CLI reads as instructions, are left as empty files.
- The edit preview is not shown in the `bypassPermissions` and `dontAsk` modes (`airlock.editPreview`).
- The hook token is separate from the MCP token and can call only `/hook/*`.

### 6. Three-layer defense against local tools

A CLI that runs with the shadow as cwd must not write to the local file system or run a local shell. The layers are stacked so that if an update breaks one layer, the others still block.

```mermaid
flowchart LR
    subgraph W["Sessions that went through the wrapper"]
        T1["① --tools=allowlist<br/>BUILTIN_TOOL_ALLOWLIST<br/>Built-in tools not on the list<br/>are off, even new ones"]
        T2["② --disallowedTools<br/>LOCAL_TOOLS"]
    end
    subgraph S["All sessions (even without the wrapper)"]
        T3["③ shadow .claude/settings.json<br/>permissions.deny = LOCAL_TOOLS"]
        M["shadow .mcp.json +<br/>enabledMcpjsonServers<br/>→ airlock MCP connection"]
    end
    T1 --> T2 --> T3
```

| Layer | Means | Session started without the wrapper |
|---|---|---|
| ① | `--tools` allowlist (only tools with no local access, such as `Task`, `WebFetch`, `WebSearch`, `TodoWrite`) | Not applied |
| ② | `--disallowedTools` (`Bash`, `PowerShell`, `Read`, `Write`, `Edit`, `NotebookEdit`, `Glob`, `Grep`, `LSP`, `Monitor`, `EnterWorktree`, `ExitWorktree`, `DesignSync`) | Not applied |
| ③ | shadow project settings `permissions.deny` (removed from the tool list even in permission mode auto) | **Applied** |
| MCP | A server of the same name in `--mcp-config` and the shadow `.mcp.json` (the CLI merges them into one) | **Applied** (`.mcp.json`) |

There are real cases where the wrapper drops out. If you change user settings in the settings UI after a remote window is opened, VS Code drops `claudeProcessWrapper`, a machine-scope setting, from the window settings. Even then, ③ and `.mcp.json` keep local tool blocking and the remote tools, and the only thing lost is ① (blocking unknown new built-in tools). airlock checks that the wrapper is visible on every settings change and, if it disappears, advises reloading the window.

### 7. Self-check

When an airlock window opens, it runs a check if any of the official extension version, the path, size, and modification time of the actual CLI (`cliPath` in the session marker file), the wrapper state, or the airlock version has changed (it can also be run directly with `Airlock: Run Self-Check`).

```mermaid
flowchart TD
    A(["Version, CLI, or wrapper change detected"]) --> P["Take a free port and use the closed loopback address<br/>as ANTHROPIC_BASE_URL<br/>(API requests do not leave the machine)"]
    P --> C1["Check 1: run the wrapper in the shadow<br/>--print --no-session-persistence"]
    P --> C2["Check 2: run the actual CLI without the wrapper"]
    C1 --> R1{"tools, mcp_servers of<br/>the first system/init"}
    C2 --> R2{"tools of<br/>the first system/init"}
    R1 --> O1["Local tools not exposed?<br/>Allowlist applied?<br/>airlock MCP connected, tools present?"]
    R2 --> O2["Are local tools blocked by the deny rules?<br/>Are there new built-in tools on<br/>neither the allow nor the block list?"]
    O1 --> N["Notify if there are problems or new tools<br/>otherwise self-check passed"]
    O2 --> N
```

No conversation history is kept. However, the SessionStart hooks in user settings do run.

---

## File Placement

```
<local data>/airlock/                      Windows %LOCALAPPDATA%, macOS ~/Library/Application Support, Linux ~/.local/share
  bin/airlock-wrapper(.exe)                fixed location claudeProcessWrapper points to (remains after airlock is removed)
  logs/wrapper.log                         wrapper log (changeable with AIRLOCK_LOG_DIR)

<storageRoot>/                             default: VS Code globalStorage/local.airlock, or airlock.storageRoot
  shadows/
    <hash>/                                shadow folder = CLI cwd, shown in the explorer as "<folder name> (Claude)"
      CLAUDE.md                            remote location and tool usage notice (regenerated at every attach)
      .claude/settings.json                permissions.deny, enabledMcpjsonServers, hooks
      .mcp.json                            airlock MCP server address and token (for sessions without the wrapper)
      <remote relative path>...            placeholder files for chat links
    <hash>.json                            session metadata (written by airlock → read by the wrapper)
    <hash>.mcp.json                        MCP config passed with --mcp-config
    <hash>.session.json                    session marker (written by the wrapper → read by the self-check)
  workspaces/<hash>/<folder name>.code-workspace  airlock workspace file
```

The metadata and MCP config files are placed **next to** the shadow so that they are invisible to the explorer and the CLI. The session metadata contract is shared by the TS [`airlock/src/shadow/model.ts`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/airlock/src/shadow/model.ts) and the Rust [`airlock-claude-code-wrapper/src/shadow/model.rs`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/airlock-claude-code-wrapper/src/shadow/model.rs), and when a field changes, change both sides and `version` together.

`globalState` holds, per shadow, `airlock.endpoint.<hash>` (port, MCP token, hook token), `airlock.folderChoice.<hash>` (per-folder choice for auto-attach), and `airlock.skipAutoAttach.<hash>` (skip once right after detach).

---

## Installation and Use

### Prerequisites

- VS Code 1.94 or later, Remote-SSH
- The official Claude Code extension (`anthropic.claude-code`) is installed **locally** and logged in
- To use Codex as well, the official Codex extension (`openai.chatgpt`) is installed **locally** and logged in. The first time you use it, airlock uploads the Codex program (about 440MB) to the remote host (once per extension version)
- `remote.extensionKind` is not in the user settings (airlock manages it per window)
- The original project's extension (`justimyhxu.claude-code-local`) is disabled
- The remote host is POSIX (Linux)

### Installation

1. In a local window, `Extensions: Install from VSIX...` → `airlock.vsix`
2. When the notification `Airlock: Claude Code now runs through the Airlock wrapper...` appears, the local setup is done
3. Open the remote folder with Remote-SSH. Press `Attach` (or `Always for This Folder`) in the notification, or run `Airlock: Attach Shadow Folder`
4. The window reopens as `<folder name> (Workspace) [SSH: <host>]`. If a shadow folder trust prompt appears, trust it
5. airlock-remote is installed on the remote host automatically. Check the `Completed installing extension.` notification
6. Check in the Claude panel

```
Run pwd; uname -a; ls on the remote host and tell me the result
```

For detailed Windows steps, manual installation, and NAC environment setup, see [`docs/install-windows.md`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/docs/install-windows.md).

### When write paths are restricted, such as by NAC

```json
{
    "airlock.storageRoot": "C:\\Users\\<user>\\AppData\\Local\\Temp\\Home\\airlock\\storage"
}
```

When specified, the wrapper (`<storageRoot>\bin`), logs (`<storageRoot>\logs`, `AIRLOCK_LOG_DIR` is set automatically), and the shadow and workspace files are all placed under it.

### Reverting

- Current window only: `Airlock: Detach Shadow Folder`
- Everything: remove the airlock extension. The wrapper remains and passes sessions through unchanged, so Claude Code keeps working. To remove all traces, delete the `claudeCode.claudeProcessWrapper` setting and the `<local data>/airlock` folder

---

## Settings and Commands

### Settings

| Setting | Default | Scope | Description |
|---|---|---|---|
| `airlock.autoAttach` | `ask` | application | `ask`: ask when a single remote folder window opens (can remember per folder) / `always` / `never` |
| `airlock.storageRoot` | `""` | machine | Root for shadow, workspace, wrapper, and logs. If empty, uses the extension globalStorage and the OS local data location |
| `airlock.editPreview` | `whenAsked` | application | Diff before Edit/Write approval. `whenAsked` (except modes that skip approval) / `always` / `never` |
| `airlock.linkPlaceholders` | `true` | application | Create placeholder files in the shadow so that chat file links open as remote files |

### Wrapper environment variables (passed through `claudeCode.environmentVariables`)

| Variable | Description |
|---|---|
| `AIRLOCK_CLI_PATH` | Path of the CLI to run. Priority: this value (if it is an existing file) → the official extension's bundled CLI → `claude` in PATH |
| `AIRLOCK_LOG_DIR` | wrapper log directory |
| `AIRLOCK_LOG_LEVEL` | wrapper log level |

Among the environment variables written to the log, values whose names contain `TOKEN`/`KEY`/`SECRET`/`PASSWORD`/`AUTH` are masked.

### Commands

| Command | Description |
|---|---|
| `Airlock: Attach Shadow Folder` | Switch a single remote folder window to the airlock workspace. If the window is already attached, only rewrites the session files |
| `Airlock: Detach Shadow Folder` | Return to the original single remote folder window |
| `Airlock: Run Self-Check` | Run the self-check immediately (airlock windows only) |

`airlock-remote.exec` / `ripgrep` / `ping` are for airlock's internal use, so they are not shown in the Command Palette.

---

## Build and Development

### Requirements

- Node.js, npm
- Rust (stable). For a direct build on Windows, the MSVC toolchain; for a cross build to Windows from macOS/Linux, `x86_64-pc-windows-gnu` + mingw-w64

### Build and test

```sh
# TypeScript (all workspaces)
npm install
npm run typecheck && npm test && npm run build

# Rust wrapper
cargo test  --manifest-path airlock-claude-code-wrapper/Cargo.toml
cargo build --release --manifest-path airlock-claude-code-wrapper/Cargo.toml

# airlock.vsix (includes the wrapper for the current OS + airlock-remote.vsix, one package per platform)
node scripts/bundle-airlock.mjs [--wrapper <wrapper path>] [--target <e.g. win32-x64>]
```

### Deployment bundle

| Script | Purpose |
|---|---|
| `scripts/package-windows.ps1` | Direct build on Windows (`x86_64-pc-windows-msvc`, C runtime statically linked so `VCRUNTIME140.dll` is not needed) |
| `scripts/package-windows.sh` | Cross build for Windows x64 from macOS/Linux |
| `scripts/deploy-remote.sh <ssh host>` | Build airlock-remote and install it directly with the remote VS Code Server CLI |
| `scripts/render-icons.mjs` (`npm run icons`) | `media/icon.svg` → 256px `icon.png` |
| `scripts/set-version.mjs` (`npm run set-version -- <version>`) | Change the version of the extensions, wrapper, and lock files at once (run without arguments to show the current version) |

The output is `release/win32-x64/` (`airlock.vsix`, a spare `airlock-remote.vsix`, `INSTALL.md`) and a zip.

### Development notes

- If you develop while using Claude Code through the official extension, **the wrapper under development runs itself.** Do not point `claudeProcessWrapper` directly at `target/release`; copy a verified build to the deployment directory as a temporary file and replace it with `mv`.
- For isolated tests, start a separate instance with `code --user-data-dir <dir> --extensions-dir <dir>`. When starting from a Claude Code session shell, remove `CLAUDE*`, `MCP_*`, `VSCODE_*`, and `ELECTRON_RUN_AS_NODE`.
- The publisher (`local`) is part of the extension ID. Changing it restarts the storage location and `globalState` from scratch and causes command ID conflicts, so keep it.
- Logs: for airlock, the output panel `Airlock for AI Agent`; for airlock-remote, the output panel `Airlock Remote` in the remote window; for the wrapper, `wrapper.log`.
- The analysis records of the official extension, probe results, and the rationale for design decisions are summarized in [`CLAUDE.md`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/CLAUDE.md).

---

## Update Risks

It does not modify the official extension and uses the bundled CLI path as it is, so updates are picked up immediately without version pinning. However, the dependencies below can change with updates, and the self-check detects most of them.

| Dependency | Kind | If it changes |
|---|---|---|
| `claudeCode.claudeProcessWrapper` setting | Public setting | Cannot work. There is no replacement connection point |
| Session cwd = the first workspace folder | Observed behavior | The metadata is not found and it runs without adjustment (only the ③ deny rules remain) |
| Session detection (`stream-json` flags) | Observed behavior | Runs without adjustment (only the ③ deny rules remain) |
| `--tools` / `--mcp-config` are not overridden by SDK `initialize` | Observed behavior | The allowlist is ignored or the remote tools are lost |
| Loading of shadow project settings, MCP config, HTTP hooks, and `CLAUDE.md` | Documented behavior | Only the corresponding feature is lost, the other defense layers remain |
| Built-in tool allowlist | Per-version list | New built-in tools are off by default (safe). Useful tools must be added to the list |

For the full table, see ["Update Risks" in `CLAUDE.md`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/CLAUDE.md#%EC%97%85%EB%8D%B0%EC%9D%B4%ED%8A%B8-%EC%9C%84%ED%97%98-%EC%9A%94%EC%86%8C).

---

## Troubleshooting

| Symptom | What to check |
|---|---|
| "Claude Code could not be started because there is no folder at ..." | Whether `remote.extensionKind` remains in the user settings |
| Claude does not start | The `claudeProcessWrapper` path, NAC/antivirus blocking, whether `wrapper.log` is being written anew |
| "airlock-remote is not available on the remote host" | Whether it is installed on the remote host, whether the window was reloaded after installation |
| airlock-remote installation takes a long time | VS Code processes extension installations one at a time. If another extension's auto-update is blocked on an air-gapped remote host, it waits behind that |
| `Glob`/`Grep` says "ripgrep was not found" | The remote VS Code Server version, the `rg=` value in the `Airlock Remote` output |
| The first `Grep` is slow | The first search in a large repository can take tens of seconds because of the disk cache (limit 120 seconds) |
| "claudeProcessWrapper is no longer visible" warning | VS Code remote window behavior after a settings UI change. `Reload Window` in the warning |
| File link "Couldn't open that file" | It is outside the remote project or an absolute path link. Have it rewritten as a root-relative path |

It is normal if `airlock session ... final_args` in `wrapper.log` contains `--tools=`, `--disallowedTools=`, and `--mcp-config=` and `airlock mcp ready=true` is logged. More detailed per-symptom guidance is in [`docs/install-windows.md`](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/docs/install-windows.md#%EB%AC%B8%EC%A0%9C%EA%B0%80-%EC%83%9D%EA%B8%B0%EB%A9%B4).

---

## License

[MIT](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/LICENSE)

Claude and Claude Code are trademarks of Anthropic, and this project is an unofficial extension not affiliated with Anthropic.
