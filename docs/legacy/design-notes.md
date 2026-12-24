> **This is the development record of the old approach (Airlock).** It is the project guidance (CLAUDE.md) as of 2026-12-19, copied over unchanged. Code paths refer to the last commit of the old approach, `8c9de2f`. The observations about VS Code and the official extensions remain useful for the new approach.

# Airlock for AI Agent

A VS Code extension that, when an air-gapped (no internet) remote host is opened with VS Code Remote-SSH, **runs Claude Code on the local machine, which has internet access**, and proxies only file and command work to the remote host.

It is a reimplementation from the ground up of [justimyhxu/claude-code-local-for-vscode](https://github.com/justimyhxu/claude-code-local-for-vscode). The original applies 21 anchor-based patches to the minified `extension.js` of the official extension, so it breaks on every Claude Code update, it bundles the CLI binary at a pinned version, and its Local Mode was macOS ARM64 only.

## Transition in Progress: Remote CLI Approach (`remote-cli` branch)

Decided on 2026-12-19. The rest of the design description in this document is based on the pre-transition approach (local CLI + shadow + proxy MCP server/exec-server).

- The official extensions (Claude Code, Codex) and their CLIs **run on the remote host**, and the remote host's internet access goes out through the local extension, only to allowed domains. Conversation history and login information stay on the remote host. The user confirmed that this is permitted by company security policy.
- The pre-transition approach is discarded. An existing user's local conversation history is moved to the remote host: ask the user → move → verify (read it back from the remote host and compare bytes) → delete the local original. Codex history is moved the same way.
- New name: extension identifier `ai-agent-for-airgap-env`, display name "AI Agent for Airgap Env". It will be published to the VS Code Marketplace, so the publisher must be changed to the registered ID (`local` cannot be used). Because the ID changes, VS Code installs it as a new extension, and the storage of the old extension (`local.airlock`) is read directly as files when moving. When an extension is uninstalled, VS Code deletes its storage, so the uninstall is done after the move is finished.
- The Gitea repository was renamed to `ai-agent-for-airgap-env` (the old address redirects to the new one).
- Gate test (2026-12-19, remote WSL2 Ubuntu 24.04, network isolated with `unshare -rn` without sudo, SSH reverse forwarding from a remote Unix socket to a local CONNECT proxy):
  - The CLI 2.1.352 (linux-x64) bundled with the official extension runs on the remote host. In the isolated state it cannot connect anywhere without a proxy (DNS failure).
  - `HTTPS_PROXY` alone (as an environment variable, or as `env` in `CLAUDE_CONFIG_DIR/settings.json`) is enough to reach api.anthropic.com (about 250 ms per request). The CLI sends the Basic auth information in the proxy URL. It was not sent for `git` (github.com), which the CLI runs.
  - Domains connected to on the first run: api.anthropic.com, downloads.claude.ai, github.com (git).
  - Still to confirm: remote login, continuing a moved conversation (old `mcp__airlock__*` tool calls remain in it), Codex. Whether the official CLI runs on the company's Ubuntu 14.04 (glibc 2.19) is unconfirmed.
- Claude conversation history migration rules (`airlock/src/claude-code/migration/`):
  - Conversation history folder name: each non-alphanumeric UTF-16 character of the working folder path is replaced with `-`, one by one. If it exceeds 200 characters, it is the first 200 characters + `-` + a Java string hash (accumulated multiply by 31, 32-bit, absolute value, base 36) (confirmed by running CLI 2.1.352).
  - Folder layout: `<session id>.jsonl` (one conversation), `<session id>/subagents/*.jsonl|*.meta.json`, `<session id>/subagents/model-calls/calls.jsonl.record`, `<session id>/tool-results/`, `memory/`.
  - cwd appears as `"cwd":"<path>"` (no spaces, JSON string encoding) at the top level and in nested objects. Only this token is replaced, byte by byte. On a real history (118 MB, 49,141 lines), 27,923 occurrences were replaced in 92 ms and no other bytes changed.
  - `~/.claude/history.jsonl` (input history) had no airlock conversations (inputs sent from the extension do not seem to be recorded).

## Goals

- Works without restrictions on Windows / macOS / Linux local machines
- Official Claude Code updates (new models, new features) are reflected immediately
- The UI is completely identical to the official Claude Code extension

## Core Design Principles

**The official extension (`anthropic.claude-code`) is not modified by a single byte.** Our code depends only on the public interfaces below.

- VS Code public API, the settings `remote.extensionKind` and `terminal.integrated.cwd` (written to the workspace settings of the window that airlock manages)
- The public settings of the official extension, `claudeCode.claudeProcessWrapper` and `claudeCode.environmentVariables`
- Public flags of the Claude Code CLI (`--mcp-config`, `--disallowedTools`, `--append-system-prompt`, `--add-dir`, etc.)
- The MCP standard

The function/variable names in the minified code (`vC`, `e8`, `eH1`, etc.) are only for analysis reference, and **are never depended on.** They change with every version.

## How It Works

1. When a remote single-folder window is opened, airlock asks or attaches right away according to the auto-attach setting (`airlock.autoAttach`) (it is also possible with the `Airlock: Attach` command). On attach, the `airlock` extension generates, locally, a `.code-workspace` file containing the local shadow folder (first), the remote folder, and window-only settings (`"remote.extensionKind": {"anthropic.claude-code": ["ui"]}`, `terminal.integrated.cwd`), and opens it in the current window with `vscode.openFolder`. Only in that window does the official extension run on the local (UI) side, running the CLI with the shadow as cwd and the remote folder as `--add-dir`.
2. `airlock-wrapper` is set as `claudeCode.claudeProcessWrapper`. The official extension runs the wrapper instead of the CLI.
3. The wrapper adjusts the arguments and runs the real CLI only when the invocation is a session run and the airlock session metadata (`<hash>.json`) is next to the cwd (shadow). The metadata decides what to adjust, and the wrapper applies it as is. Other sessions and subcommands are passed through unchanged.
   - Remove `--add-dir` for the remote folder
   - `--tools=<allowlist>`: allow only built-in tools that do not access the local file system or processes (airlock `BUILTIN_TOOL_ALLOWLIST`). Built-in tools not on the list are off by default, even newly added ones. MCP tools are not affected.
   - `--disallowedTools`: double-block the known local tools (airlock `LOCAL_TOOLS`: Bash, PowerShell, Read, Write, Edit, NotebookEdit, Glob, Grep, LSP, Monitor, EnterWorktree, ExitWorktree, DesignSync. As of CLI 2.1.301)
   - The remote project location and the guidance "do file work only through proxy tools" are delivered not by flags but by the `CLAUDE.md` that airlock generates in the shadow. The official extension (SDK) sends the system prompt in the stream-json `initialize` message, so the `--append-system-prompt` flag does not apply (confirmed).
   - `--mcp-config=<shadows/<hash>.mcp.json>`: the proxy MCP server that the airlock extension runs locally. It is passed as a file path so that the connection token does not remain in arguments or logs. Before running the CLI, it waits up to 20 seconds for the server to accept connections.
4. The proxy MCP tools (`mcp__airlock__*`) perform remote work in the following ways.
   - File read/write: airlock (UI) accesses `vscode-remote://` URIs directly with `vscode.workspace.fs` (uses the Remote file system provider, no remote extension needed)
   - Command execution: calls the `airlock-remote.exec` command of the `airlock-remote` extension (extensionKind: workspace) with `vscode.commands.executeCommand` (uses `child_process` of the node built into the remote VS Code Server). The request/response contract is in `airlock-common/src/claude-code/exec/model.ts`
   - Search (`Glob`, `Grep`): the `airlock-remote.ripgrep` command runs the rg included in the remote VS Code Server as an argument array, without a shell. The built-in Grep of the official CLI is also ripgrep, so the behavior is the same. The rg location is looked for in this order: `<appRoot>/node_modules/@vscode/ripgrep-universal/bin/<platform>-<arch>/rg` (confirmed on the VS Code 1.142 server), the older layout `@vscode/ripgrep/bin/rg`, and each of their `node_modules.asar.unpacked`
   - Direct SSH (keeping a session with `ssh2` etc. Windows OpenSSH does not support ControlMaster; planned)

## Layout (Monorepo)

| Directory | Role | Language |
|---|---|---|
| `airlock-claude-code-wrapper/` | The executable set as `claudeProcessWrapper`. Argument parsing/injection, cwd switching, CLI execution | Rust |
| `airlock-codex-wrapper/` | The executable set as `chatgpt.cliExecutable` of the official Codex extension. Relays stdio JSON-RPC and converts airlock session requests to the remote exec-server environment (see "Codex Support") | Rust |
| `airlock/` | Local (UI) extension. Wrapper setting management, proxy MCP server, shadow directory management | TypeScript (prototype) |
| `airlock-remote/` | Remote (workspace) extension. Remote command execution | TypeScript (prototype) |
| `airlock-common/` | Code shared by the two extensions (logger, exec contract). Referenced as TS source and bundled into each extension | TypeScript |
| `scripts/` | Extension build (`build-extension.mjs`), remote install of airlock-remote (`deploy-remote.sh`), integrated packaging of airlock.vsix (`bundle-airlock.mjs`: puts in the wrapper executables and airlock-remote.vsix), extension icon conversion (`render-icons.mjs`: `media/icon.svg` → `icon.png`), bulk version change (`set-version.mjs`), Windows distribution bundle (`package-windows.ps1` direct build on Windows / `package-windows.sh` cross build) | Node / sh / PowerShell |
| `docs/` | Installation guide (`install-windows.md`) | Markdown |

- The TS packages are tied together with root npm workspaces (`package.json`). Development tools (TypeScript, esbuild, vitest, vsce, types) live only at the root, and each package has only runtime dependencies. `tsconfig` extends the root `tsconfig.base.json`.
- `airlock-common` is imported by subpath (`airlock-common/logger`, the shared contract `airlock-common/remote`, the Claude Code-specific contract `airlock-common/claude-code/exec`). Of the pure modules tested with vitest, only `remote` and `claude-code/exec`, which do not depend on vscode, are imported.
- Folder naming rule: code specific to one agent goes in a folder whose name shows the agent. Extension sources go under `src/claude-code/` and `src/codex/`, and shared domains (`shadow`, `setup`) go directly under `src/`. The wrappers at the root are `airlock-claude-code-wrapper/` (the executable name stays `airlock-wrapper` to match existing user settings) and `airlock-codex-wrapper/`.

## Analysis of the Official Extension (v2.1.289, win32-x64)

- The `claudeProcessWrapper` setting exists and its scope is `machine`. It is read from the local user settings even in a remote window.
  - **However, only when the window is opened.** If the user `settings.json` is saved again after the remote window is opened (including a change through the settings UI), this value disappears from the window settings (VS Code 1.142.0, confirmed with Windows 11 → Remote-SSH. `wrapper=<none>` in the airlock self-check). The official extension re-reads the settings every time it starts a session, so later new conversations or resumes run with the bundled CLI without the wrapper.
  - Reproduction: changing any user setting through the settings UI (e.g. Font Size 14 → 15) makes it disappear immediately. It did not disappear when `settings.json` was edited from outside. The stored value is unchanged, so no `affectsConfiguration('claudeCode.claudeProcessWrapper')` event arrives.
  - By VS Code's design, machine-scope settings in a remote window follow the remote settings, so the local value being visible when the window opens may be the exception. If this behavior changes, the wrapper will always be missing. Therefore it is made to work even without the wrapper.
  - Countermeasure: block local tools with `permissions.deny` in the shadow `.claude/settings.json` (confirmed that they drop out of the tool list even in permission mode auto), and connect the airlock MCP server with the shadow `.mcp.json` (project MCP settings) and `enabledMcpjsonServers`. When the wrapper is present, a server of the same name in `--mcp-config` takes precedence and they are merged into one (confirmed). The only thing lost without the wrapper is the `--tools` allowlist (blocking of unknown new built-in tools), and the self-check reports new built-in tools.
  - On every settings change, airlock re-checks whether the wrapper is visible, and if it disappeared, it advises reloading the window (confirmed).
  - Confirmed in a real window: in a conversation that the official extension started directly with the bundled `claude.exe` after the wrapper setting disappeared, the airlock MCP server was connected through the shadow `.mcp.json`, and a remote command ran through `mcp__airlock__Bash`.
  - The official extension starts a session process in advance when the panel is opened and uses it for the next new conversation. The first new conversation right after a setting change uses the process started earlier, so when experimenting, open a new conversation twice.
- With the wrapper set, it is executed as `command = wrapper`, `args = [bundled CLI path, ...real arguments]`.
  - **If the bundled CLI cannot be found, only the arguments arrive, without the CLI path.** The wrapper treats `argv[1]` as the CLI path only if it is an existing `claude`/`claude.exe` file, and otherwise looks it up on PATH.
- Not only the main session but **all subcommands go through the wrapper**, such as `auth status --json`, `auth logout`, `design-login --json`, and worktree cleanup calls. Anything that is not a session (`--input-format`/`--output-format stream-json`) must be passed through transparently.
- Changes in official extension behavior when the wrapper is set:
  - The default permission mode is fixed to `"default"` (`auto` was also observed in v2.1.301)
  - Telemetry/update checks are disabled ("a process wrapper is configured")
  - `onProcessSpawned` (process tracking) is not used → the extension can terminate only the wrapper, so **the wrapper is responsible for the lifetime of the child CLI** (Unix: `exec`, Windows: Job Object `KILL_ON_JOB_CLOSE`)
  - The `CLAUDE_CONFIG_DIR` handling path changes
- The session cwd is decided in `spawnClaude()` as `options.cwd || this.cwd`. `this.cwd` is injected by the constructor, so where it is computed is unconfirmed.
- The auth probe uses a function that "falls back to the home directory if the path does not exist or `realpathSync` fails". In the v2.1.301 remote window probe, both the main session and `auth status` failed without any fallback (see "Probe Log: Remote Window").
- `additionalDirectories` is computed from the `fsPath` of the workspace folders. For a remote one, a nonexistent path (e.g. `\home\user\proj`) can be passed as `--add-dir`.

### Probe Log: Local Window (v2.1.301, macOS arm64)

- The bundled CLI path (`<extension directory>/resources/native-binary/claude`) arrives as `argv[1]`.
- The session cwd is the first folder of the workspace. The other folders each arrive as `--add-dir=<fsPath>` (a single token joined with `=`). There is no `--add-dir` in a single-folder window.
  - The form can change between versions, so the wrapper handles both `--add-dir=<path>` and `--add-dir <path>`.
- Session arguments are a mix of separated and `=`-joined forms. A local window session has no `--mcp-config`.
  ```
  --output-format stream-json --verbose --input-format stream-json --thinking=disabled
  --permission-prompt-tool=stdio --setting-sources=user,project,local --permission-mode=default
  --include-partial-messages [--add-dir=<path> ...] --debug --debug-to-stderr --enable-auth-status
  --no-chrome --replay-user-messages
  ```
- `auth status --json` is called separately from the session, per window.

### Probe Log: Remote Window (v2.1.301, macOS arm64 → Remote-SSH → CM3588 WSL2)

- In a remote window newly opened after setting `remote.extensionKind`, the official extension is activated in the local (UI) extension host. A remote window that was already open before the setting keeps running in the remote extension host until reloaded.
- The session cwd is the `fsPath` of the first workspace folder, and the remote path is used as is (e.g. `/home/gwondori/works/cm3588nas-bsp`). The home directory is used only when there is no workspace folder.
- This path does not exist locally, so Node `spawn` fails with `spawn <wrapper> ENOENT`. **The wrapper process does not start at all.** `auth status --json` also fails with the same cwd.
  - The extension classifies this as a folder problem and shows the error "Claude Code could not be started because there is no folder at <path>".
  - The same wrapper spawned with an existing cwd runs normally. The space in the wrapper path (`Application Support`) is not the cause.
- There is no public setting of the official extension that specifies the session cwd.
- Conclusion: the approach of switching cwd in the wrapper does not work. The cwd must exist locally before the extension spawns.
- Workaround experiments (reproducing the final state with a `.code-workspace` file):
  - **Path mirroring**: if it is opened as the remote `/tmp/airlock/<name>` (symbolic link) and the same path is created locally, the wrapper runs. The second folder arrives as `--add-dir=/tmp/airlock/<name>`.
    - On Windows, the `fsPath` becomes `\tmp\...` and is resolved to the current drive root (`C:\tmp\...`). A folder must be created at the drive root, so it cannot be used in the NAC environment. It is used only for probing.
  - **Shadow-first folders**: with the first folder as a local `file://` shadow and the second as the real remote folder, the cwd becomes the shadow and the session and `auth status` run normally.
    - The remote project path is passed to the wrapper as `--add-dir=/home/gwondori/works/cm3588nas-bsp`.
    - The shadow location can be chosen freely, so there are no OS/NAC restrictions. **The current leading candidate.**
  - Remote window sessions have no `--mcp-config` either.
- On macOS, the cwd the wrapper sees is the real path. The extension passes `/tmp/...`, but `current_dir()` returns `/private/tmp/...`. The `--add-dir` value is the string the extension passed, unchanged.
- On Unix, the wrapper becomes the CLI process through `exec` (confirmed that the wrapper pid and the CLI pid are the same).
- Other
  - When the panel is opened, a session is spawned even if no message is sent.
  - The `vscode://anthropic.claude-code/open` URI is handled in the last focused window. It runs `claude-vscode.primaryEditor.open`, so it opens in the editor area regardless of `claudeCode.preferredLocation`, and does not change the setting value.
  - `--permission-mode` and the thinking-related arguments (`--thinking=disabled` / `--max-thinking-tokens=31999`) vary with the UI state. The wrapper does not depend on these values apart from session detection.

### Airlock Prototype Verification (VS Code 1.141.1, official extension v2.1.301, macOS arm64 → CM3588 WSL2)

- **Current approach**: airlock generates `<storageRoot>/workspaces/<hash>/<remote folder name>.code-workspace` (shadow folder, remote folder, window-only settings) and opens it in the current window with `vscode.openFolder(uri, { forceReuseWindow: true })`. One reload completes the switch. Detach reopens the remote folder with `vscode.openFolder` to return to a single-folder window. It leaves a saved workspace, so no save confirmation dialog appears (confirmed).
- **Discarded first approach**: add the shadow to the running window with `updateWorkspaceFolders(0, 0, shadow)`, write the workspace settings, and then reload. It had these problems.
  - A `file:` scheme folder added through the API in a remote window is silently ignored even though `accepted=true` is returned (a `vscode-userdata:` scheme is added). It is reflected first in an unconfirmed state in the extension-side `workspaceFolders`, which caused a problem where only the settings were written on the strength of that.
  - A single-folder window turns into an untitled workspace, so a save confirmation dialog appears when switching to another folder.
  - The work had to continue across an extension host restart, so a `globalState` pending record was needed.
  - When a single folder was turned into a multi-root workspace, only the settings recognized locally among the remote folder's `.vscode/settings.json` were moved to the workspace file (observed: of 3, only `search.followSymlinks` moved).
- `remote.extensionKind` is a window-scope setting, so it can be specified in the workspace settings. Only in that window is the official extension moved to the UI extension host. **There is no need to put `remote.extensionKind` in the user settings.**
- In this window, the official extension runs the session and `auth status` with the shadow as cwd and the remote folder as `--add-dir`.
- `context.globalStorageUri` is given with the `vscode-userdata:` scheme. It is converted to the `file:` scheme when written into the workspace file.
- In a UI extension, `vscode.extensions.getExtension()` does not return an extension running in the remote extension host. The execution location of the official extension is confirmed only when it is UI.

### Proxy MCP Verification (MCP SDK 1.32.1)

- `--mcp-config` also applies to SDK sessions (unlike `--append-system-prompt`). The CLI tries to connect to the HTTP MCP server and connects normally after the debug log "version negotiation probe failed ... reconnecting pinned legacy".
- The airlock server: `127.0.0.1` at a random port, an `Authorization: Bearer <token>` check (401 on mismatch), MCP streamable HTTP stateless mode (a server and transport are created per request). The port and token are stored per shadow in `globalState`, so the contents of `.mcp.json` persist even when the window is reopened. `.mcp.json` is rewritten only when its contents differ.
- The `Read` tool: remote relative paths, remote absolute paths, and shadow subpaths (converted to the remote root) were all confirmed. Directories and nonexistent files are returned as tool errors. In a real conversation, Claude read the remote `CLAUDE.md` with `mcp__airlock__Read`.
- The `Bash` tool (via airlock-remote): starts at the remote root (`$SHELL -c`, `/bin/sh` if absent), keeps `cd` within a call, returns stderr and the exit code, and process group termination on timeout was confirmed. Without airlock-remote, it returns a "not available" tool error.
  - In a real conversation, Claude ran `git log` and `ls -la docs` with `mcp__airlock__Bash` and relayed the results accurately.
  - Latency: right after the window is opened, the first call waits several seconds because the remote extension host is activating other extensions (observed: 0.6 s execution, 9 s total). Once stable, about 90 ms total (observed: `git log` 47 ms execution / 88 ms total).
- Race condition: when the window is reopened, the session of a restored conversation starts 2.5 to 6 seconds before airlock activation (`onStartupFinished`). This was solved by having the wrapper wait until a TCP connection to the loopback server in `.mcp.json` succeeds before running the CLI (observed: normal connection after waiting 5.9 seconds).

### Chat File Link and Diff Analysis (official extension v2.1.301 code analysis, not confirmed in a real window)

- Link click: the webview sends only path-form hrefs as `open_file` (those with a scheme, such as `vscode-remote://` and `file://`, are handled as ordinary links). The extension resolves the relative path by switching to workspace folder [0] as cwd, checks it with `fs.existsSync`, and always opens it with `Uri.file(path)`.
  - Remote folders are compared by `fsPath` (`\home\...`), so they do not match. If there is no absolute path, it strips the first two segments, appends the rest to cwd, and tries again.
  - If there is no relative path, it searches up to the remote folder with `findFiles`, but turns the result into an `asRelativePath` string and makes it a local path again. **A remote file cannot be opened by any path.** The line position (`:L10`, `#heading`) is applied to the opened document.
  - @-mention chips open through the same path. No `claudeCode.*` setting affects path resolution.
- diff: the diff in the permission dialog is shown only when the tool name is the built-in `Edit`/`Write` (using a local `Uri.file` and `readFileSync`). MCP tools get only the ordinary confirmation dialog.
- Tool cards: the renderer is chosen by tool name. An MCP tool shows a `<server> [<tool>]` title and a single fixed input field (`query`, `path`, `url`, etc.) as plain text only. `file_path` is not shown.
- Usable means: local files that actually exist under the cwd (shadow) can be opened.
- Confirmed in a real window: when there was no placeholder file, clicking `[README.md](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f/README.md#L25-L51)`, which Claude wrote, made `findFiles` pick an unrelated `buildroot/.../Python-3.11.5/.../README.md` and produced the warning "Couldn't open that file".
- Countermeasure (implemented and confirmed): placeholder files for links. See `src/claude-code/link/` in "Airlock Extension Structure". In a real window, all 8 links opened at the corresponding line of the remote file.
  - Files not handled by tools: the Stop HTTP hook sends the links in the last response to airlock, and a placeholder file is created in advance for each file that exists on the remote host (confirmed: 11 files, including a Makefile that was never read). Links to absolute paths outside the remote project are not opened.
- Diff before approval (implemented and confirmed): a PreToolUse HTTP hook opens a diff editor (remote file on the left, proposed content on the right) just before an airlock Edit/Write. Even in permission mode `auto`, a confirmation dialog appears for MCP tools (observed). `acceptEdits` auto-approves only the built-in edit tools. So it is skipped only for `bypassPermissions` and `dontAsk`.
- HTTP hook verification (CLI 2.1.301, 2.1.303): `type: "http"` hooks in the shadow project settings are called in SDK sessions. Header values are passed through unchanged (environment variable substitution applies only to `allowedEnvVars`, and variables that look like credentials are not substituted). Only loopback addresses are allowed. The request body contains `permission_mode`, `tool_name`, `tool_input` (PreToolUse), and `last_assistant_message` (Stop).

### Auto-Attach Verification

- Decision order: a window reopened by the immediately preceding detach is skipped once → global `never` → per-folder "always no" → global `always` or per-folder "always" → otherwise a notification (Attach / Always for This Folder / Not Now / Never for This Folder).
- Target: a window that has a `remoteName`, has no workspace file, and has a single remote (`vscode-remote`) folder. It is independent of how the window was opened and of the SSH alias.
- Confirmed: the window reopened after detach got `decision=none` (skipped); reopening the window gave a `decision=ask` notification → Attach → session file written → switched to the airlock workspace → official extension UI run, MCP server started.
- Auto-attach is run without waiting, so that activation does not stay unfinished while waiting for a notification response.

## Shadow Directory Strategy

- The remote path does not exist locally, so the CLI is run with a local shadow directory as cwd.
- The cwd switch is done not by the wrapper but by the workspace folders. If the shadow is placed as the first folder in the workspace file generated by airlock, the official extension spawns with the shadow as cwd, and the remote folder arrives as `--add-dir` (see "Airlock Prototype Verification").
- Location: `shadows/<hash>/` under the storage root (default `context.globalStorageUri`), and the workspace file at `workspaces/<hash>/<remote folder name>.code-workspace`. `<hash>` is the first 16 characters of the SHA-256 of remote authority + remote path. Hardcoding paths is prohibited.
- For environments where writable paths are restricted, such as NAC, a storage root setting `airlock.storageRoot` (machine scope) is provided (unverified). On the company's Windows 11 (NAC), the default location was not blocked, so there was no need to specify it (2026-10-26, see "Development Notes" below).
- The CLI system prompt shows the shadow path as the working directory, so the proxy tools accept remote absolute paths / relative paths / shadow paths and normalize them all to remote POSIX paths. This is done by parsing with `path.win32`/`path.posix`, not by string substitution, handling Windows case insensitivity and drive letters.
- The shadow's `.claude/settings.json`: project settings that airlock writes on attach and when the window is opened. It puts `LOCAL_TOOLS` in `permissions.deny`, `airlock` in `enabledMcpjsonServers`, and the airlock HTTP hooks in `hooks`. Sessions that did not go through the wrapper are also protected by these settings.
- The shadow's `.mcp.json`: a project MCP setting with the same content as the `--mcp-config` file (airlock server address and MCP token). It makes sessions that started without the wrapper also use the remote tools. The MCP token is inside the shadow, but the local file tools are blocked.
- The shadow's `CLAUDE.md`: a guidance document that airlock regenerates on every attach (remote host and project path, local tools blocked, use the Airlock MCP tools, do not tell the user to open it locally, do not offer to run it locally). The last item was added because Claude once answered "I can run it on local Windows too" (in fact impossible because the local tools are blocked). The official extension passes `--setting-sources=user,project,local`, so the CLI reads it as project instructions of the cwd (shadow).
  - The CLI detects and applies changes to the cwd's `CLAUDE.md` even while running (observed: a conversation started before it was generated became aware of the remote path after generation). Running attach again also applies it to a conversation in progress.
  - When synchronizing the remote `CLAUDE.md` and `.claude/`, appending them below this guidance is under consideration.
- Session metadata: airlock writes it on attach to `shadows/<hash>.json` (next to the shadow directory), and the wrapper finds it by the cwd name. It is not placed inside the shadow, so it is not visible to the explorer or the CLI.
  - Fields: `version`, `shadowPath` (the wrapper compares it with cwd by canonicalize), `remoteAuthority`, `remotePath`, `dropAddDirs`, `disallowedTools`, `builtinTools` (optional, the `--tools` allowlist), `mcpConfigPath`, `appendSystemPrompt` (optional. It does not apply to SDK sessions, so airlock does not write it)
  - `dropAddDirs` is computed by airlock from the `fsPath` of the remote folder URI. It is computed in the same UI extension host as the official extension, so it matches the `--add-dir` value as a string (including the Windows `\home\...` form).
  - The TS `SessionMetadata` (`airlock/src/shadow/model.ts`) and the Rust `SessionMetadata` (`airlock-claude-code-wrapper/src/shadow/model.rs`) are the same contract. When a field changes, change both and `version` together.
- MCP config: `shadows/<hash>.mcp.json`. It is in the standard MCP config format (`mcpServers.airlock` = `type: http`, `url`, `headers.Authorization`).
- `globalState` (airlock extension, shared between windows): `airlock.endpoint.<hash>` (proxy port and token), `airlock.folderChoice.<hash>` (per-folder auto-attach choice `always`/`never`), `airlock.skipAutoAttach.<hash>` (skip once right after detach).

## airlock-wrapper Rules

- **Never write to stdout/stderr.** It is the stream-json communication channel between the official extension and the CLI. `println!`/`eprintln!`/`dbg!` are prohibited.
- Logging uses the `log` crate + a `fern` file backend (`src/core/logger.rs`).
  - Default location: `dirs::data_local_dir()/airlock/logs/wrapper.log` (macOS: `~/Library/Application Support/airlock/logs/`)
  - The directory is overridden with `AIRLOCK_LOG_DIR` and the level is set with `AIRLOCK_LOG_LEVEL` (can be passed through `claudeCode.environmentVariables`)
  - A logger initialization failure is ignored and CLI execution continues.
- When recording environment variables, the values of names that contain TOKEN/KEY/SECRET/PASSWORD/AUTH are masked.
- On Windows, when the wrapper has no console (when the official extension ran it without a window), the CLI child process is run with `CREATE_NO_WINDOW` so that no new console window appears. When run directly from a terminal, the console is handed down. The standard I/O handles are inherited in either case.
- When an airlock session is adjusted, a session marker file `shadows/<hash>.session.json` (`cliPath`, `finalArgs`, `pid`, `startedAt`) is left just before execution, by replacing it via a temporary file. The airlock self-check uses it to find the CLI path of the real session. A write failure only leaves a warning.
- The CLI to run is decided in this order: `AIRLOCK_CLI_PATH` (when it is an existing file) → the bundled CLI in `argv[1]` → `claude` on PATH. This is so that a user who used a separately installed CLI through `claudeProcessWrapper` keeps the same CLI after switching to airlock-wrapper.
- On Windows, the wrapper must be an `.exe`. Node (after the CVE-2024-27980 patch) rejects spawning `.cmd`/`.bat` without `shell: true` with EINVAL.
- Module structure: `core/` (logger), `launch/` (`model` → `service` (pure functions) → `adapter` (OS process)), `shadow/` (session metadata `model` → argument adjustment `service` → file reading / MCP readiness check `adapter`), `probe/` (call recording).
  - Following Rust convention, module directories use lowercase (`model`/`service`/`adapter`).
  - The local module `core` collides in name with the built-in `core` crate, so internal references are explicit as `crate::core::`.
- If reading the metadata fails or the MCP server is not ready within the time limit, it only logs a warning and runs. Session execution is never blocked in any case.
- Session handling order: read metadata → wait for the MCP server to be ready → re-read metadata → adjust arguments. airlock keeps the order "update session file → start server", so if the server is up, the metadata is current.
- Flags to append are placed at the end of the arguments in the form `--flag=value`. Even after a variadic flag such as `--add-dir`, they are not absorbed as its values.

## Airlock Extension Structure

- `src/extension.ts`: the entry point. It only decides command registration and order. It passes the agent list (`AGENTS`) to the shared attach; if it is an airlock workspace window, per-agent window preparation (Claude Code: the proxy MCP server and self-check in `claude-code/controller.ts`), otherwise auto-attach.
- `src/shadow/` (shared): the shadow workspace domain. `model` (types) → `service` (pure functions: shadow name and hash, workspace file contents, auto-attach decision) → `adapter` (settings, files, window switching) → `controller` (attach/detach commands, auto-attach, workspace file writing). It does not know agents directly; with the `AgentSession` (official extension ID, session file writing function) passed by the caller, it writes per-agent session files and keeps those extensions as local-run in the workspace settings.
- `src/claude-code/session/`: the Claude Code session file domain. `CLAUDE.md`, `.claude/settings.json`, and `.mcp.json` inside the shadow; wrapper metadata and MCP config next to the shadow; proxy connection info (`globalState`). It passes `claudeCodeSession` to the shared attach.
- `src/claude-code/mcp/`: the proxy MCP domain. `model` → `service` (pure functions: path normalization, Read/Bash/Glob/Grep output formats, Edit application, read-file records, rg arguments, MCP config, token comparison) → `adapter` (remote files via `vscode.workspace.fs`, airlock-remote calls, free port) → `controller` (HTTP server, tool registration).
  - Tools: `Read`, `Write`, `Edit`, `Glob`, `Grep`, `Bash`. The names and parameters are the same as the built-in tools of the official CLI.
  - `Write` (existing file) and `Edit`, like the built-in tools, write only when the modification time has not changed since the file was read with `Read`. The records are shared per proxy server (window).
  - `Edit` compares strings as they are (no regex, no `$` substitution). If the file is CRLF and `old_string` is LF, it converts to CRLF and searches again. The BOM is preserved.
  - When airlock-remote cannot be called, the installation method (`Install from VSIX...` → `Show Local`, `Reload Window`) is put in the tool error.
- `src/setup/` (shared): the installation and initial setup domain. `model` → `service` (pure functions: wrapper location, the official-extension CLI setting decision `decideWrapperSetting` (takes the per-agent executable name), version comparison) → `adapter` (wrapper placement, remote check and VSIX install) → `controller` (`deployBundledWrapper`, `ensureRemoteExtension`).
- `src/claude-code/setup/`: the Claude Code installation domain. Reading and writing and deciding `claudeCode.claudeProcessWrapper` and `claudeCode.environmentVariables` (`ensureClaudeCodeSetup`).
  - airlock.vsix contains `bin/airlock-wrapper(.exe)` and `resources/airlock-remote.vsix` and `airlock-remote.json` (version) (`scripts/bundle-airlock.mjs`, per-platform packages).
  - Local window: copies the wrapper to `<local data>/airlock/bin/` (Windows `%LOCALAPPDATA%\airlock\bin`, the same rule as the wrapper's `dirs::data_local_dir()`. If `airlock.storageRoot` exists, `<storageRoot>/bin`) (skipped if the contents are the same; if it is running, moved to `.old` and then replaced), and sets `claudeCode.claudeProcessWrapper` to that path. If the existing value is `claude(.exe)`, it is moved to `AIRLOCK_CLI_PATH`; if it is another airlock wrapper, it is replaced; if it is any other wrapper, the user is asked. `AIRLOCK_LOG_DIR` is added as `<storageRoot>/logs` only when `airlock.storageRoot` exists (otherwise the wrapper default `<local data>/airlock/logs`). User settings are written only in the local window (writing a machine-scope setting in a remote window can go to the remote settings and hide the wrapper). Confirmed: on a test instance, an existing manually set wrapper path and the previous location (extension storage) were changed to the new fixed path, and the existing environment variables were kept.
  - Remote window (including airlock windows): it does not change the location or settings, and only replaces the airlock wrapper that the official extension settings (`claudeCode.claudeProcessWrapper`, `chatgpt.cliExecutable`) point to (absolute path, exactly the same file name) with the one contained in the extension (`refreshDeployedWrappers`). The aim is that after updating airlock, just opening an airlock window runs the new wrapper. The reason it does not recompute the location: `airlock.storageRoot` is machine scope, so in a remote window it can differ from the local value. If it changed and the current window is an airlock window, it advises reopening (combined with the workspace migration notice into one). Confirmed: after planting a debug build and reopening an airlock window, it was replaced with the new build and the notice appeared.
  - The first installation needs a local window. If it is used only in remote windows, the official extension settings are not set (noted in the README).
  - **The wrapper is not placed in the extension storage (`globalStorage`).** VS Code deletes the extension storage when it uninstalls an extension (confirmed). If it were placed there, after uninstalling airlock `claudeProcessWrapper` would point to a missing file and Claude Code would not start in any window. A wrapper in the local data location remains after airlock is uninstalled and passes sessions through unchanged (confirmed: `auth status` normal after uninstall). If that location is not writable, it is placed in the extension storage and specifying `airlock.storageRoot` is advised.
  - airlock window: it checks the version with `airlock-remote.ping` (3 tries, in case the remote extension host starts late), and if it is missing or old, installs it on the remote host with `workbench.extensions.command.installFromVSIX` (the same command as `Install from VSIX...`). Confirmed: install 0.5 s, a new install is activated without reloading.
    - Duplicate install cleanup: if an airlock-remote with a different ID (e.g. `gwondori.airlock-remote`, left over from the publisher experiment) is also on the remote host, whichever registered the shared command (`airlock-remote.*`) first responds. In fact the old 0.0.4 responded and "does not support Codex yet" occurred (confirmed on Windows). So airlock-remote reports its own version, the list of other-ID extensions with the same name (`airlock-remote`), and the shared commands it could not register through a per-extension-ID command `<ID>.inventory` (e.g. `local.airlock-remote.inventory`). airlock calls this command first (or `ping` if absent), removes the other-ID extensions with `workbench.extensions.uninstallExtension`, and advises reloading. The extension ID is read from `resources/airlock-remote.json` (`version`, `id`) of airlock.vsix. Confirmed: in a normal state, the latest was determined within 0.4 s via the inventory path. After installing a fake `test.airlock-remote` 0.0.4 with only the publisher changed, using the remote server CLI, and reopening the window, it was removed within 3 seconds (dropped from `extensions.json` and marked in `.obsolete`) and the reload notice appeared. After the reload, `local.airlock-remote` 0.1.1 was determined to be the latest.
  - Passing a VSIX URI to `workbench.extensions.installExtension` gave no response in a remote window. It is not used.
  - VS Code processes extension installs one after another. If the automatic update of another extension does not finish on an air-gapped remote host, the install waits behind it and finishes late (observed). After 120 seconds, it advises waiting. The valid values of `extensions.autoUpdate` are `true`/`false`/`onlyEnabledExtensions`/`onlySelectedExtensions`, and `"off"` is ignored.
- `src/claude-code/hook/`: the CLI hook domain. `model` → `service` (pure functions: hook settings, link extraction, preview decision) → `controller` (`HookHandler`: edit preview, pre-creating link placeholder files).
  - The hooks are written to the shadow `.claude/settings.json` together with `permissions.deny`. They are received at the `/hook/*` paths of the proxy server. The hook token (`ServerEndpoint.hookToken`) is separate from the MCP token and can call only the hook paths, so it is left as is in the shadow settings. The hook address contains the port, so if the server starts on a different port, the settings are rewritten.
  - airlock responds right away with empty JSON. It carries no decision, so the permission confirmation flow does not change.
  - The setting `airlock.editPreview` (`whenAsked` default, `always`, `never`) and `airlock.linkPlaceholders`.
- `src/link/` (shared): opening placeholder files for chat file links. `model` (`RemoteFileTarget`) → `adapter` (closing tabs, selection range, opening remote files) → `controller` (`PlaceholderRedirect`).
  - When a placeholder file becomes the active editor, after 250 ms it reads the selection range, opens the remote file at the same position, and closes the placeholder tab. The same applies when opened from the explorer. Which file is a placeholder and which remote file it stands for is decided by a per-agent resolver function (`PlaceholderResolver`).
- `src/claude-code/link/`: the Claude Code chat file link domain. `model` → `service` (pure functions: placeholder file path and content, extracting files from search results) → `adapter` (placeholder file writing, settings) → `controller` (`LinkPlaceholders`: placeholder file writing, identifying remote files by shadow-relative path).
  - For each file inside the remote project that the proxy tools (Read/Write/Edit/Glob/Grep) handled, a placeholder file is placed at the same relative path in the shadow. The first line is a guidance sentence and the rest are blank lines (the real line count if known, at least 10,000 lines), so the official extension can select the line position of a link.
  - `CLAUDE.md`, `.claude/`, and `.mcp.json` at the shadow root are not created. `CLAUDE.md`, `CLAUDE.local.md`, and `AGENTS.md`, which the CLI reads as instructions, are left as empty files (line positions are not preserved).
  - The guidance in the shadow `CLAUDE.md` makes links be written as paths relative to the remote root. It is turned off with the setting `airlock.linkPlaceholders` (on by default).
- `src/codex/link/`: the Codex chat file link domain. `service` (pure functions: placeholder file directory name, first-line interpretation) → `controller` (`startCodexLinks`). The placeholder files are created by airlock-codex-wrapper, and when a file inside `<hash>.codex-links/` next to the shadow is opened, airlock opens the remote path on its first line. It is started when an airlock window is opened (`prepareCodexWindow`).
- `src/claude-code/selfcheck/`: the self-check domain. `model` → `service` (pure functions: init interpretation, policy comparison, check key) → `adapter` (reading official extension settings and the session marker file, running the check process) → `controller` (running the check and notifying).
  - When an airlock window is opened, it checks if any of these changed: the official extension version, the path, size, and modification time of the real CLI (`cliPath` in the session marker file, otherwise the bundled CLI), the wrapper path and state, and the airlock version. It can be run directly with `Airlock: Run Self-Check`.
  - (1) It runs the wrapper in the shadow like the official extension and checks that local tools are not exposed, the allowlist is applied, and the airlock MCP connection and tools exist; and (2) it runs the real CLI without restrictions and reports new built-in tools that are on neither the allow nor the block list.
  - It uses the offline init check. The API address is a loopback address whose free port was obtained and then closed, and `--print --no-session-persistence` leaves no conversation history (confirmed on CLI 2.1.303: only an empty `memory` directory is created, no session file). SessionStart hooks in the user settings are run.
  - If the check process cannot be run, it checks again next time.
- Tests: only pure functions (`service`) are tested with vitest, placed next to the file (`*.test.ts`). Modules that depend on vscode are not imported in tests.
- UI text is currently English. Multilingual (`vscode.l10n`) support will be applied later.

## Current Status

- `airlock-wrapper`: records call information (argv, cwd, related environment variables), and adjusts arguments according to the metadata only for airlock shadow sessions. Other calls are passed through as is.
- 36 unit tests pass; stdout/stdin pass-through and exit code propagation were confirmed on Linux. After attaching in a remote window, in a session it was confirmed that the remote `--add-dir` is removed, `--disallowedTools` and `--mcp-config` are added, the wait for the MCP server to be ready works, the CLI starts normally, and blocked tools (including subagents) are not used in a real conversation.
- The compilation of the Job Object and console handling code was confirmed with a Windows x64 (`x86_64-pc-windows-gnu`) cross build.
- Direct build on Windows 11 (`x86_64-pc-windows-msvc`, C runtime statically linked) and execution confirmed (official extension v2.1.292 bundled CLI, npm CLI 2.1.303). The executable depends only on Windows system DLLs (no `VCRUNTIME140.dll`).
  - Unit tests pass on Windows (at the time, 36 Rust and 42 TS; before the Codex support merge)
  - Run from the shadow cwd like the official extension with Node `spawn(windowsHide: true)`: the Windows-form `--add-dir=\home\user\proj` was removed, `--tools`, `--disallowedTools`, and `--mcp-config` were added, only the allowlist remained among built-in tools in the offline init (`Task`, `WebFetch`, `WebSearch`), and the session marker file was written
  - Even when the metadata `shadowPath` is an 8.3 short name (`WINS_G~1`) and the cwd is the long name, they match through canonicalize
  - When the wrapper was force-terminated, `claude.exe` (and `conhost.exe`) terminated together through the Job Object. In a `windowsHide` run, the wrapper gets a hidden console, so the child inherits that console
  - The `auth status --json` subcommand passed through (stdout, exit code), and when `AIRLOCK_CLI_PATH` was specified, that CLI ran
  - A running wrapper exe can be renamed. When placing, airlock moves the existing file to `.old` and then replaces it (replacement during a running session confirmed)
  - Real-use confirmation (VS Code 1.142.0, official extension v2.1.301, Remote-SSH 0.128.0, Windows 11 → Ubuntu 14.04 kernel 4.4): auto-attach → workspace switch → official extension UI run → MCP server started → in a real conversation, `pwd`/`uname -a`/`ls` ran through `mcp__airlock__Bash` (remote execution 70 ms). The wrapper removed `--add-dir=\home\...` and ran with the npm CLI from `AIRLOCK_CLI_PATH`
  - The `Install from VSIX...` dialog in a remote window shows the remote file system. Pick the local vsix with the `Show Local` button. Without airlock-remote, the Bash tool returns the error `command 'airlock-remote.exec' not found`
  - Isolated test: starting a separate instance with `code --user-data-dir <dir> --extensions-dir <dir>` allows testing independently of the `claudeProcessWrapper` of the session in development. When launching from a Claude Code session shell, also remove `VSCODE_*` and `ELECTRON_RUN_AS_NODE` along with `CLAUDE*` and `MCP_*` (if they remain, `code` runs as Node). `CLAUDE_CONFIG_DIR` is kept to share the login
    - On the company PC, portable VS Code 1.142.0 (`%LOCALAPPDATA%\Temp\Home\VSCode-test\1.142.0`, data `...\Temp\Home\airlock-test\{data,extensions}`) is used. Launching with the installed `code` clashed with the default instance's update and failed with "Code is currently being updated". Put `"update.mode": "none"` in the test instance's user settings.
    - If launched from a Claude Code session running with the airlock wrapper, `AIRLOCK_CLI_PATH` and `AIRLOCK_LOG_DIR` (main VS Code values) are also passed along. The Claude session of the test instance overrides them with its own `claudeCode.environmentVariables`, but they remain in other processes, so remove `AIRLOCK_*` too.
    - Do not launch from Git Bash; launch from PowerShell. If `HOME=/c/Users/...` of Git Bash is passed on, Codex takes `CODEX_HOME` as that POSIX path and "The extension could not start its user interface" occurs. Also remove `HOME`, `SHELL`, `MSYSTEM`, etc.
    - The same message occurred even when `CODEX_HOME` was right. The Codex log had `renderer_ready_timeout receivedWebviewMessage=false` (the screen sent no message for 30 seconds) and the CLI was normal. It was right after reloading the window twice in a row, and it recovered after VS Code was fully closed and started again. It is regarded as a VS Code Windows webview problem (the same symptom as the "Windows 10 laptop attempt" record) and unrelated to airlock.
    - If `--extensions-dir` is changed, the Codex wrapper cannot find `codex.exe` in the default extension location. airlock solves this by writing the parent directory of the Codex extension into the wrapper setting `extensionsDirs` (see the logs and settings item in "Codex Support").
- `airlock-codex-wrapper`: relays the stdio JSON-RPC between the official Codex extension and the CLI, converts the working folder and environment of airlock session requests to a single remote exec-server, and creates placeholder files for chat file links. 88 unit tests pass. See "Codex Support" for details.
- Distribution bundle: `scripts/package-windows.ps1` on Windows, `scripts/package-windows.sh` on macOS/Linux → `release/win32-x64/` (`airlock.vsix` (containing the wrapper and airlock-remote), a spare `airlock-remote.vsix`, `INSTALL.md`) and a zip (the same name as the Windows bundle of `scripts/package-all.sh`). The minimum VS Code version of both extensions is 1.94, the same as the official extensions.
- The `airlock` extension prototype: logger, the `Airlock: Attach Shadow Folder` / `Airlock: Detach Shadow Folder` commands, auto-attach, the proxy MCP server (`Read`, `Write`, `Edit`, `Glob`, `Grep`, `Bash`), self-check, and session file update when a window is opened. 121 unit tests pass. In a remote single-folder window, attach (open the workspace after creating the session files) → the official extension runs locally with the shadow cwd, and detach → returning to a single-folder window and remote execution were confirmed. Attaching in an already attached window only rewrites the session files. It was confirmed that the shadow `CLAUDE.md` guidance is reflected in real conversations.
- The `airlock-remote` prototype: the `airlock-remote.exec` command (request validation, `$SHELL -c` execution, output size limit, process group termination on timeout), the `airlock-remote.ripgrep` command (runs the bundled rg without a shell), the `airlock-remote.ping` command (version check), and the `local.airlock-remote.inventory` command (per-extension-ID state and duplicate install check). 23 unit tests pass. It was installed as a VSIX on the CM3588 VS Code Server and its operation was confirmed.

## Codex Support (In Progress)

On 2026-10-24 the `codex` branch was merged into `main` (home macOS → CM3588 WSL2 E2E passed). On 2026-10-26, on the company's Windows 11 → Ubuntu 14.04 (kernel 4.4), remote command execution in a Codex conversation, conversation list retention and resuming after reopening the window, and chat file links were confirmed. In the same window of the same build (airlock 0.1.1), Claude Code's remote Bash/Read, argument adjustment, and pre-creation of link placeholder files also kept working.

The official Codex extension (`openai.chatgpt`) is also run locally in the same window. Probe and experiment records are in [docs/codex-probe-notes.md](codex-probe-notes.md) (moved from the airlock-for-codex repository, which was retired on 2026-10-24). Decision of 2026-10-24: no separate extension is made; a single airlock/airlock-remote in this repository supports Claude and Codex together.

- Connection point: `chatgpt.cliExecutable` (application scope, so the local user settings apply even in a remote window). The official extension runs the CLI with `-c features.code_mode_host=true app-server --analytics-default-enabled` and communicates over stdio JSON-RPC (app-server v2). The session working folder comes in the request (`thread/start.cwd` etc.), not as the process cwd.
- Remote execution: the Codex CLI's `exec-server` (experimental feature). Run `codex exec-server --listen ws://127.0.0.1:0 --ws-auth capability-token ...` on the remote host and register the remote environment with `environment/add` in the local app-server, and commands, `apply_patch`, and `AGENTS.md` reading are handled on the remote host. What corresponds to the proxy MCP server on the Claude side is handled by Codex as an official feature.
- Shadow sharing: it uses the same shadow-first workspace as Claude. The workspace setting `remote.extensionKind` holds both official extensions. The Codex session metadata is `<hash>.codex.json` next to the shadow.
- Wrapper: if the working folder of a request is the shadow (or the remote path of that session), it replaces `cwd` and `environments` of `thread/start`, `thread/resume`, `thread/fork`, and `turn/start` with a single remote environment, and sends `environment/add` before that. If the environment goes out of line, Codex runs commands locally (observed), so it is fixed to a single remote environment.
  - Windows local: the CLI resolves the outer `cwd` and `runtimeWorkspaceRoots` as local absolute paths. `runtimeWorkspaceRoots` containing a POSIX remote path is rejected with `Invalid request: AbsolutePathBuf deserialized without a base path` ("Could not start this chat"), and the outer `cwd` is changed to a current-drive path (`C:\home\...`). So if the remote path is not an absolute path locally (`Path::is_absolute`), the shadow path is put into these two fields and the remote path only in `environments[].cwd`. On macOS and Linux, the remote path is put in as before.
  - Confirmed (Windows codex.exe 0.164.0-alpha.11.1, direct app-server test and a real window): commands run in the remote `cwd`, files made with `apply_patch` appear on the remote host, and the remote `AGENTS.md` is loaded as `# AGENTS.md instructions for <remote path>`. `AGENTS.md` and execution-environment MCP discovery based on the outer `cwd` use the shadow path, so a `is invalid on 'linux'` log remains, but it does not affect the conversation. MCP servers configured in the remote project's `.codex/` may not be found on Windows (unconfirmed).
  - Resumed conversations: after the window is reopened, the official extension sends `thread/resume` (with only `cwd`), and the following `turn/start` carries only `runtimeWorkspaceRoots: [shadow]`, with `cwd: null` and no `environments` (observed). Codex re-decides the working folder of the remote environment from the `cwd` of `thread/resume`, so on Windows the shadow path became the remote working folder and commands were rejected with `sandbox cwd URI ... is invalid`. So the wrapper puts the remote environment (`environments[].cwd` = remote path) into every `turn/start` of an airlock session. The session is identified in this order: `cwd` → first environment `cwd` → first work root → the thread id of a previously altered request.
  - When `environments` was put into `thread/resume`, commands ran in the Windows local Git Bash (`C:\tmp`) (observed). It is not put in.
- Chat file links: the Codex screen treats only links whose target is an absolute path (`/`, `C:\`) as file links, and opens relative paths as web links in the browser. The official extension opens absolute paths only with `Uri.file` (confirmed, extension 26.1021.22027). So a remote absolute path link written by the model (`[a.c](https://git.gwondori.org/Public/ai-agent-for-airgap-env/src/commit/8c9de2f//home/u/proj/a.c:12)`) does not open as it is.
  - After the wrapper has learned the session, for each remote absolute path link in the `agentMessage` and `plan` text going from CLI to extension (`item/completed`, `turn/completed`, and the response carrying past conversations), it creates a local placeholder file `<hash>.codex-links/<FNV-1a hash of the remote path>/<file name>` and rewrites the link target to that path (`<...:12>`, line position kept, `/` separators). Streaming fragments are not rewritten (`item/completed` replaces the item of the same id as a whole, confirmed).
  - The first line of the placeholder file is `Airlock placeholder for the remote file <remote path>`, and the rest are blank lines for the number of lines of the link. airlock reads this line and opens it as the remote file. Files outside the remote project are also opened as remote files (confirmed: `/home/<user>/.bashrc`). Files that also exist at the same path locally (`/etc/hosts`) also go through the placeholder file, so the remote file is opened.
  - The approach of rewriting to a relative path starting with the remote folder name was dropped for the reason above.
  - Windows confirmation (2026-10-26): the link target changed to the form `<c:/Users/.../shadows/<hash>.codex-links/<hash>/AGENTS.md:6>`, and the Codex screen opened it as a file link. airlock opened the corresponding line (lines 1, 6, 7, 8) of the remote file and `~/.bashrc` outside the project.
  - Copying an answer gives the placeholder file path as the link target (same on macOS).
- Log: `<local data>/airlock/logs/codex-wrapper.log`. The config file is `airlock-codex-wrapper.json` next to the executable (`cliPath`, `logDir`, `logLevel`, `extensionsDirs`).
  - `extensionsDirs`: the list of extension directories in which to look for the `codex` executable. It is searched before `VSCODE_EXTENSIONS` and `~/.vscode/extensions`. airlock puts the parent directory of the real Codex extension (reflecting `--extensions-dir`) at the front for each window (up to 4). It is written only when `chatgpt.cliExecutable` is airlock-codex-wrapper.
- Remote codex: from the remote-platform VSIX of the same version as the official extension, it extracts `extension/bin/<binDir>/` and uploads it to the remote `~/.airlock/codex/<extension version>/<binDir>/` (about 440 MB, once per version. During probing `~/.airlock-codex/` was used).
  - Remote platform mapping (`TARGETS` in `airlock-remote/src/codex/service.ts`): `linux-x64` → `linux-x86_64`, `linux-arm64` → `linux-aarch64`, `darwin-arm64` → `macos-aarch64`, `darwin-x64` → `macos-x86_64`. macOS was added on 2026-10-27 because "unsupported remote platform darwin-arm64" appeared in a Windows → macOS remote window (airlock and airlock-remote 0.1.2). The darwin-x64 directory name was confirmed while downloading the Marketplace VSIX (26.1021.22027). Real macOS remote operation is unconfirmed.
  - Checking the command line of the remote process uses Linux `/proc` and `ps` elsewhere, and extraction uses `tar`, so the same code is meant to work on macOS too.
- Progress plan
  1. ~~Move the Codex wrapper to this repository~~ (log location and metadata name changed to the unified rules)
  2. ~~`airlock-common`: the Codex remote command contract~~ (`airlock-common/codex`: `airlock-remote.codexStatus`, `codexInstall`, `codexStart`, `RemotePing.codexProtocolVersion`)
  3. ~~`airlock-remote`: codex extraction, exec-server start and stop (token auth, `127.0.0.1`), port forwarding with `vscode.env.asExternalUri`~~ (`airlock-remote/src/codex/`, version 0.1.0)
     - The exec-server is started with `--listen ws://127.0.0.1:0` and the port is taken from the first stdout line (`ws://127.0.0.1:<port>`). The token is passed to `--ws-token-sha256` as a hash only, so it does not remain in the process arguments. Codex also accepts `localhost` in the port-forwarded address as loopback (`connect_options.rs`).
     - Only one is started per extension host, and requests for the same extension version get the same connection info back. It is run in a new process group so that sub-shells are also ended on termination.
     - If the extension host terminates abnormally, the exec-server remains, so `~/.airlock/codex/run/<extension host pid>.pid` is left, and at the next start, only those that have no owner and whose command line is an exec-server are terminated.
     - Installation extracts with `tar -xzf` into a temporary location in the same directory, checks the executable, and renames it into place. The archive and the temporary location are always deleted.
     - Adapter-only test on CM3588 WSL2: extracting 165 MB took 5 seconds, and termination of an abandoned exec-server (left in its own process group) at the next cleanup and deletion of the pid file were confirmed.
  4. ~~`airlock`: Codex wrapper placement and the `chatgpt.cliExecutable` setting, remote codex upload, Codex session metadata writing, workspace settings handling both official extensions, existing storage migration (below)~~
     - 4a separate the Claude part from the shared `shadow` and `setup` (`AgentSession`), 4b add Codex to the workspace, in-preparation metadata, migration of existing workspaces, 4c `airlock/src/codex/setup/` (only when the Codex extension is installed; direct codex CLI specification moved to the wrapper setting `cliPath`), 4d `airlock/src/codex/controller.ts` and `codex/remote/` (download the remote-platform VSIX from the Marketplace, pack only `extension/bin/<binDir>/` as tar.gz and upload; the archive is cached in `<storage>/codex/<extension version>/`)
     - If the local PC cannot reach the Marketplace, place the VSIX directly at the cache location that the error message tells (`<storage>/codex/<version>/linux-x64.vsix`).
  5. ~~Codex wrapper: wait until the exec-server address in the metadata opens~~
     - Even if `execServerUrl` is empty (being prepared), it is recognized as an airlock session. If it were dropped, it would become a normal session and Codex would run commands locally.
     - When a session request arrives, it re-reads the metadata until the address is filled in and a TCP connection succeeds, waiting up to 15 seconds. While waiting, all extension -> CLI requests stall, so it is kept short. It does not wait again for an address it has given up on until the metadata changes.
     - If it is never ready, it sends only the altered requests without registering the remote environment. The CLI raises an unknown environment error, so nothing runs locally (if it takes long, as on the first install of remote Codex, the conversation in the meantime is an error).
  6. Packaging (including the 2 wrappers) and home (macOS → CM3588) E2E ~~done~~ (Claude and Codex conversations, automatic remote Codex preparation, chat file links, existing workspace migration and Claude conversation list retention, remote window wrapper replacement); on Windows (company Windows 11 → Ubuntu 14.04), automatic remote Codex preparation and remote commands and file edits were confirmed
  7. Documentation cleanup
- Extension ID: keep `local.airlock` (decided 2026-10-24). Only the display name changes. The storage location, `globalState` (per-folder choices, proxy connection info), and the `airlock.*` settings carry over as is.
- **Do not change the shadow path rule.** Claude Code stores conversation history per working folder path (`~/.claude/projects/<path with - substituted>/`), and the working folder of an airlock window is the shadow (`<storage>/shadows/<hash>`) (confirmed: `...-globalStorage-local-airlock-shadows-<hash>`). If the extension ID, storage location, or hash rule changes, the existing conversation list is not visible. The migration work fixes only the settings and display name in the workspace file, and does not change paths.
  - When an extension is uninstalled, VS Code deletes the storage (shadow), but the conversation files remain in `~/.claude`. When it is installed again, the shadow is created at the same path and the conversation list becomes visible again.
- Existing storage migration (for users upgrading from the Claude-only version): runs idempotently on every activation.
  - `<storage>/workspaces/*/*.code-workspace`: if `remote.extensionKind` lacks `openai.chatgpt: ["ui"]`, it is added. Other settings and folders are left as they are. If the shadow folder display name is `"<name> (Claude)"`, it is changed to `"<name> (Airlock)"`.
  - If the current window is an airlock window, the Codex setting was just added, and the official Codex extension is installed, it advises that the window must be reopened for Codex to run locally.
  - If `chatgpt.cliExecutable` points to an `airlock-codex-wrapper` at another location (manual placement for probing), it is changed to the new location.
  - Preventing local execution: when an airlock window is opened, the Codex session metadata is written before remote preparation. Without the metadata, the wrapper does not recognize the airlock session, and Codex runs commands locally in the shadow.

### Data Storage Locations

Conversation history and airlock state are all local (on the PC where the official extensions run). On the remote host, only the programs and logs that airlock installs and runs remain, besides the project files. The Windows wrapper and logs (`%LOCALAPPDATA%\airlock`) and the airlock storage (`%APPDATA%\Code\User\globalStorage\local.airlock`) were confirmed on the company PC (2026-10-26). The other Windows paths are values expected from the VS Code and CLI default locations. On a PC where `CLAUDE_CONFIG_DIR` is specified, Claude conversation history is under `projects/` below it (confirmed on the company PC).

| Item (local) | macOS | Windows (expected) |
|---|---|---|
| Claude conversation history | `~/.claude/projects/<label>/*.jsonl` | `%USERPROFILE%\.claude\projects\<label>\*.jsonl` |
| label = the shadow path with non-alphanumeric characters replaced by `-` | `-Users-<user>-Library-Application-Support-Code-User-globalStorage-local-airlock-shadows-<hash>` (confirmed) | `C--Users-<user>-AppData-Roaming-Code-User-globalStorage-local-airlock-shadows-<hash>` |
| Codex conversation history (by date, the working folder is recorded per conversation: remote path on macOS and Linux, shadow path on Windows) | `~/.codex/sessions/<year>/<month>/<day>/rollout-*.jsonl`, `~/.codex/*.sqlite` (confirmed) | `%USERPROFILE%\.codex\sessions\...` |
| airlock storage: shadows, workspace files, Claude and Codex session metadata (including connection tokens), Codex link placeholder files (`shadows/<hash>.codex-links/`) | `~/Library/Application Support/Code/User/globalStorage/local.airlock/` | `%APPDATA%\Code\User\globalStorage\local.airlock\` |
| airlock internal state (`globalState`: per-folder choices, proxy connection info) | `~/Library/Application Support/Code/User/globalStorage/state.vscdb` | `%APPDATA%\Code\User\globalStorage\state.vscdb` |
| 2 wrappers, wrapper logs | `~/Library/Application Support/airlock/{bin,logs}/` | `%LOCALAPPDATA%\airlock\{bin,logs}\` |
| VS Code user settings (`claudeCode.claudeProcessWrapper`, `chatgpt.cliExecutable`) | `~/Library/Application Support/Code/User/settings.json` | `%APPDATA%\Code\User\settings.json` |

- If `airlock.storageRoot` is specified (company NAC example: `%LOCALAPPDATA%\Temp\Home\airlock`), the storage and the wrappers and logs go under it, and the Claude conversation label is also based on that path (`C--Users-<user>-AppData-Local-Temp-Home-airlock-shadows-<hash>`). **If it is changed after being set once, the existing Claude conversation list is not visible.**

| Item (remote, Linux) | Path | Content |
|---|---|---|
| Remote extension | `~/.vscode-server/extensions/local.airlock-remote-<version>/` | airlock-remote |
| Remote extension log | `~/.vscode-server/data/logs/<date>/.../local.airlock-remote/` | The commands that were run (first 200 characters) are recorded |
| Codex program | `~/.airlock/codex/<extension version>/linux-<arch>/` | about 440 MB, once per version |
| Codex execution helper temporary files | `~/.codex/tmp/arg0/` | Created by the exec-server (confirmed) |
| Conversation history | None | |

- Observation: `~/.claude` and `~/.claude.json` on CM3588 changed during the experiment period. It is believed that in the Codex experiment window (workspace settings that run only Codex locally), the official Claude extension ran on the remote side. The merged airlock workspace runs both official extensions locally, so this does not apply.

## Update Risks

Because the official extension is not modified and the bundled CLI path is used as is, extension and CLI updates are reflected immediately without version pinning. However, the dependencies below can change with an update. After an official extension update, re-check these items.

| Dependency | Kind | Result when it changes |
|---|---|---|
| `claudeCode.claudeProcessWrapper` setting | Public setting | airlock does not work at all. No alternative connection point |
| Machine-scope user settings being kept in a remote window | Observed behavior (currently broken) | When user settings are changed through the settings UI, the wrapper setting disappears and the official extension runs the bundled CLI directly. The shadow deny rules and `.mcp.json` keep the local tool blocking and the remote tools, and only the `--tools` allowlist is lost. Reloading the window brings it back |
| Shadow project MCP config (`.mcp.json`, `enabledMcpjsonServers`) | Documented behavior | Remote tools are missing in sessions without the wrapper |
| Session cwd = `fsPath` of the first workspace folder | Observed behavior | The wrapper cannot find the metadata and runs without adjustment → runs in the shadow with local tools enabled (dangerous) |
| Session detection (`--input-format`/`--output-format stream-json`) | Observed behavior | Runs without adjustment → same danger as above |
| `--mcp-config` not being overridden by the SDK `initialize` | Observed behavior | Remote tools disappear. Local tools remain blocked, so it is reported as "remote access unavailable" |
| `--tools` not being overridden by the SDK (the official extension does not use the SDK `tools` option, so the SDK does not pass `--tools`) | Observed behavior | The allowlist is ignored → only the `LOCAL_TOOLS` double block remains. New local tools are not blocked (dangerous) |
| The built-in tool allowlist `BUILTIN_TOOL_ALLOWLIST` | Per-version list | New built-in tools are off by default (safe). Useful new tools must be added to the list to be usable. Names that do not exist are ignored by the CLI (confirmed) |
| `--add-dir=<fsPath>` form | Observed behavior | The remote path is passed as is (harmless, only a CLI debug warning occurs) |
| HTTP hooks (PreToolUse, Stop) in the shadow project settings | Documented behavior | The diff before approval and the response link placeholder files disappear. Tool blocking and MCP are kept |
| Loading `CLAUDE.md` of the cwd (`project` included in `--setting-sources`) | Documented behavior | The remote location guidance disappears. Tool blocking and MCP are kept |
| Codex link handling (only absolute paths are file links, opened with `Uri.file` and line position selected, `item/completed` replaces the item) | Observed behavior | File links in Codex chat do not open or lose their line position. Remote execution is not affected |

## Next Steps

0. Strengthen resilience to updates (priority)
   - Switch from a blocklist to an allowlist: done. The `--tools` allowlist + the `--disallowedTools` double block. With the offline init check, it was confirmed that only the allowlist remains among built-in tools and the airlock MCP tools are kept.
     - Confirmed items: nonexistent tool names are ignored, `Agent` is an alias of `Task`, MCP tools are kept even with `--tools ""`, and the official extension does not pass the SDK `tools` option
     - `--restricted` is not used. It removes code execution tools but ignores all user, project, and local settings files, breaking the same experience as the official extension.
   - Policy update propagation: done. When a window is opened, airlock updates the session files (metadata, `CLAUDE.md`) to the current policy and then starts the proxy server, and the wrapper re-reads the metadata after the server is ready. After an airlock update, the new policy applies without re-attaching, even to restored conversations (confirmed).
   - Real-use confirmation on Windows: done (Windows 11 VS Code → Remote-SSH → Ubuntu 14.04, see "Current Status"). It was also confirmed that no console window is shown at session start and that the integrated terminal starts at the remote project path. It worked at the default location on the company NAC PC, so `airlock.storageRoot` was not needed (behavior when specified is unverified).
   - Update detection and self-check: done (see `src/claude-code/selfcheck/` in "Airlock Extension Structure"). Passing in a real window (about 25 seconds) and the warning in the state where the wrapper setting had disappeared were confirmed. When airlock detects a change in the official extension version, it uses the offline init check (see "Development Notes" below) to (1) report new tools among current built-in tools that are on neither the allow nor the block list, and (2) run the wrapper in the shadow to check that no local tools remain and the airlock MCP tools exist, warning on failure.
   - Post-update check script: organize the direct call tests (MCP Read/Bash, `final_args` in the wrapper log) into `scripts/`.

1. ~~Confirm real calls with probes~~ done (see "Probe Log")
   - In a remote window, send only simple messages. There are no proxy tools, so file operations apply to the local file system.
2. Verify the shadow-first folder approach: attach/detach flow confirmed (see "Airlock Prototype Verification")
   - Confirmed side effects and countermeasures
     - Terminal: the integrated terminal of a remote window runs on the remote host, but its default cwd is the first folder (the local shadow path), so it fails with "Starting directory (cwd) ... does not exist". Specifying the workspace setting `terminal.integrated.cwd` as the remote project path solves it (confirmed). It is also written to the airlock workspace file.
     - Explorer: the shadow folder is shown as a root folder. Root folders are not subject to `files.exclude`, so a public way to hide it has not been found yet. The folder name (`name`) is made clear, and using it as a read-only synchronization location for the remote `CLAUDE.md` and `.claude/` is under consideration.
     - Window-scope settings of the remote folder: in multi-root, only resource-scope settings among the folder settings (`.vscode/settings.json`) apply. If window-scope settings of the remote folder are needed, copying them to the workspace file is under consideration.
   - Currently attach supports only remote single-folder windows. How to support windows with a user-saved `.code-workspace` is undecided.
   - Still to confirm: effects on search, SCM (git), tasks, and debug configurations (Windows operation confirmed; behavior when `airlock.storageRoot` is specified is unverified)
3. Implement session argument injection in the wrapper: done (session metadata + shadow `CLAUDE.md` approach)
   - Still to confirm: behavior when specifying `--disallowedTools` repeatedly in case the CLI already received it, and `CLAUDE.md` loading when a new conversation starts (reflection in a conversation in progress is confirmed)
4. Proxy MCP server
   - 4a confirm `--mcp-config` applies, 4b airlock built-in HTTP server + `Read`: done (see "Proxy MCP Verification")
   - 4c `airlock-remote` extension + `Bash`: done (confirmed by both direct calls and real conversations)
   - Add `Write`, `Edit`, `Glob`, `Grep`: done. The tool names and parameters are the same as the built-in tools of the official CLI. In a real conversation (Windows 11 → Ubuntu 14.04, permission mode auto), remote file creation, editing, search, and deletion were confirmed in the order Write → Read → Edit → Glob → Grep → Bash (`rm`).
     - Observed: on a 20 GB repository (about 110,000 files), Glob 0.6 seconds, Grep 46 seconds on the first run with an empty OS cache and 0.3 seconds after. The rg time limit is 120 seconds.
   - Auto-attach: done (see "Auto-Attach Verification"). Remaining: real UI confirmation of "Always/Never for This Folder" (the decision logic was confirmed by unit tests), a command to reset per-folder choices, multilingual support for notification text
   - Review: bring forward the airlock activation timing (`*` etc.) to cut the MCP wait time (about 6 seconds) of restored conversations
5. Wrapper setting management: done (airlock.vsix integration, automatic local setup, automatic remote install. See `src/setup/` in "Airlock Extension Structure"). Remaining: direct SSH mode
6. Remaining verification: whether a workspace extension can be installed on an air-gapped remote host (`remote.downloadExtensionsLocally` or VSIX install in the remote context), behavior of opening file links/diffs inside chat, tool name display difference (`mcp__...` vs `Read`)

## Development Notes

- If you develop while using Claude Code with the official extension, **it runs itself through the wrapper under development.** Do not point `claudeProcessWrapper` directly at `target/release`; copy a verified build to the distribution directory and specify that. (This also avoids the problem of `cargo build` failing on Windows because of the lock on the running exe.) During argument injection work, working with the terminal CLI is also an option.
- Distribution directory: `dirs::data_local_dir()/airlock/bin/` (same root as the logs)
  - macOS: `~/Library/Application Support/airlock/bin/`, Linux: `~/.local/share/airlock/bin/`, Windows: `%LOCALAPPDATA%\airlock\bin\`
  - On the company Windows (NAC) too, placing, replacing, and running at the default location `%LOCALAPPDATA%\airlock\bin\` was possible (confirmed 2026-10-26).
- Distribution procedure (macOS/Linux, run from the repository root):
  ```sh
  cargo test --manifest-path airlock-claude-code-wrapper/Cargo.toml
  cargo build --release --manifest-path airlock-claude-code-wrapper/Cargo.toml
  BIN_DIR="$HOME/Library/Application Support/airlock/bin"   # Linux: $HOME/.local/share/airlock/bin
  mkdir -p "$BIN_DIR"
  cp -p airlock-claude-code-wrapper/target/release/airlock-wrapper "$BIN_DIR/airlock-wrapper.new"
  mv -f "$BIN_DIR/airlock-wrapper.new" "$BIN_DIR/airlock-wrapper"
  ```
  - Instead of overwriting the target file directly, copy to a temporary file in the same directory and replace with `mv`. This prevents a new session or `auth status` call from running an incomplete file mid-copy.
  - `-p` keeps the execute permission and the modification time.
  - It is not reflected in sessions already running. After the replacement, open a new chat and check that the session starts normally and that new records appear in `wrapper.log`.
  - On Windows, the wrapper process is kept for the duration of a session, so the exe cannot be overwritten. It can be renamed, so airlock moves the existing file to `.old` when placing. Installing a new `airlock.vsix` and opening a local window replaces it (confirmed).
- Test settings (VS Code user `settings.json`). `~` is not expanded in JSON, so use an absolute path. `remote.extensionKind` is managed by airlock as per-window workspace settings, so it is not put in the user settings. If it is put in the user settings, the official extension fails to start with a "no folder" error in every remote window that airlock did not handle.
  ```json
  {
      "claudeCode.claudeProcessWrapper": "<absolute path of the distribution directory>/airlock-wrapper"
  }
  ```
- TS package build/test (run from the repository root): `npm install` and then `npm run typecheck && npm test && npm run build` (for all workspaces)
- Extension icon: the source is `media/icon.svg` of each package, and `npm run icons` makes a 256px `media/icon.png`, which is committed together (VS Code extension icons accept only PNG, minimum 128px). The SVG is excluded from the package with `.vscodeignore`.
  - The motif is an airlock hatch (double sliding door), and airlock-remote is a variant with a server badge. Claude/Anthropic brand colors (orange family) and logos are not used.
- The vsix to install on a test instance is also the one in `release/` made with `scripts/package-windows.ps1`. If made separately, release stays outdated.
- Direct build on Windows: `.cargo/config.toml` at the repository root specifies `+crt-static` for the MSVC target. cargo looks for the config upward from the run location, so it must be run inside the repository for it to apply. The distribution bundle is `scripts/package-windows.ps1`.
- There is no `wmic` on Windows 11. Use PowerShell `Get-CimInstance Win32_Process` to check processes.
- Version bump: `npm run set-version -- <version>` from the repository root. It changes the `package.json` of the 2 extensions, the `Cargo.toml` and `Cargo.lock` of the 2 wrappers, and 8 places in the root `package-lock.json` at once. Running it without an argument shows only the current version. If the version cannot be found in exactly one place in a file, it writes nothing and stops. `resources/airlock-remote.json` in `airlock.vsix` is made from the manifest at packaging time, and `airlock-common` is not packaged, so they are not targets. After the change, `npm run build` and the distribution bundle script must be run again for it to be reflected in the distribution.
- Distribution bundles for all local OSes: `scripts/package-all.sh` (run on macOS arm64). It makes darwin-arm64 (default build), linux-x64 (`cargo zigbuild`, musl static linking), and win32-x64 (mingw cross build, depends only on default Windows DLLs) as `release/<target>/` and `release/airlock-<target>.zip`. It bundles win32-x64 last, so after running it `airlock/airlock.vsix` is the Windows one. When installing locally, use `release/<target>/airlock.vsix`.
  - Prerequisites: `rustup target add x86_64-pc-windows-gnu x86_64-unknown-linux-musl`, mingw-w64, zig, `cargo install cargo-zigbuild --locked` (on macOS 27, Homebrew did not know the OS version and `brew install cargo-zigbuild` failed). The remote part (airlock-remote) is TS only and platform independent.
- Windows cross-build distribution bundle: `scripts/package-windows.sh`. The prerequisites are `rustup target add x86_64-pc-windows-gnu` and mingw-w64 (`x86_64-w64-mingw32-gcc`, Homebrew `mingw-w64`). The output `release/` is not pushed to git.
- Remote install of airlock-remote: `scripts/deploy-remote.sh <ssh host>` (build → VSIX packaging → install with the remote VS Code Server CLI). A remote window that is already open must be reloaded for it to take effect.
  - The EDH remote development path (`--extensionDevelopmentPath=vscode-remote://<authority>/...`) applies only to the specified authority and is not loaded in a window opened with another SSH alias. Installing on the remote VS Code Server loads it regardless of alias, so the install method is used.
- Running the Extension Development Host: `code --extensionDevelopmentPath=<airlock absolute path> --remote <authority>` (use together with the environment variable removal below)
  - An Extension Development Host started from the CLI ignores folder arguments (`--folder-uri`, the path in `--remote <authority> <path>`). Only `--remote` applies and an empty remote window opens, so open the remote folder after the window appears.
  - If an Extension Development Host is already open, it reloads that window instead of opening a new one, and the newly passed arguments (including the development path) are ignored. To change the arguments, close the window and start it again.
  - The log is in the output panel "Airlock for AI Agent". The files are under `windowN/exthost/local.airlock/` in the VS Code log directory.
- The publisher is part of the extension ID (`local.airlock`, `local.airlock-remote`). If it is changed, VS Code treats it as a different extension, the storage location (`globalStorage/<publisher>.airlock`) and `globalState` start anew, and the old and new extensions collide on the same command IDs. So `local` is kept (it was changed to `gwondori` on 2026-10-20 and then reverted). Changing it also requires a migration procedure that cleans up the old ID.
  - Since TypeScript 6, automatic inclusion of `@types` is off, so specify `node` explicitly in `types` of `tsconfig.json`.
- Company Windows (NAC) measurements (2026-10-26): writing to `%LOCALAPPDATA%\airlock\{bin,logs}` and `%APPDATA%\Code\User\globalStorage\local.airlock` and running executables were not blocked, and both Claude and Codex worked without `airlock.storageRoot`. Only in environments where these paths are blocked, specify `airlock.storageRoot` (and `AIRLOCK_LOG_DIR` if necessary) under `%LOCALAPPDATA%\Temp\Home`.
- On macOS, if the license is not agreed to after an Xcode update, `cargo build` fails at the link step with `cc` exit 69. The user must agree directly with `sudo xcodebuild -license`.
- Offline init check: run the CLI with `--input-format stream-json --output-format stream-json --verbose` and put in one user message line, but specify `ANTHROPIC_BASE_URL=http://127.0.0.1:9` (a closed port), and the real tool list (`tools`) and MCP server state (`mcp_servers`) can be seen in the first `system/init` message without any API request leaving the machine. Without a message, init does not appear. Because of API retries, the process is cut off with `timeout`.
  - Running the wrapper in the shadow directory as `airlock-wrapper <bundled CLI> --input-format stream-json --output-format stream-json --verbose` lets you see the real path including the metadata adjustment.
  - SessionStart hooks in the user settings are run, so do not overuse it except for probing purposes.
- If a window is opened with the `code` CLI from a shell inside a Claude Code session, that shell's environment variables (`CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`, etc.) are passed to the new window's extension host and contaminate the probe results. Run it with the `CLAUDE*` and `MCP_*` variables removed.
  ```sh
  env $(env | grep -oE '^(CLAUDE[A-Z_]*|MCP_[A-Z_]*)=' | tr -d '=' | sed 's/^/-u /') code --new-window <workspace>
  ```

## Coding Style

- Rust: types PascalCase, functions/variables snake_case, constants SCREAMING_SNAKE
- JS/TS: types PascalCase, functions/variables camelCase, constants SCREAMING_SNAKE
- Indent: 4 spaces (including JSON)
- Blocks: function/type definitions K&R. Rust inner blocks (`if`/`match`/`for`/`while`) BSD (opening brace on the next line), JS/TS K&R
- Function parameters on a single line
- No hardcoding. Use OS/shared library APIs (e.g. `dirs`, `which`, `globalStorageUri`)
- Direct use of `print`/`console.log` for debugging is prohibited. `log` for Rust, `LogOutputChannel` for VS Code extensions
- Comments in a plain, formal tone
- Tests: for Rust, `#[cfg(test)] mod tests` inside the file; for TS, colocated next to the file or `__tests__/`
- If code outside the scope of the work needs to be modified, ask first.

## Commits

- Claude may decide to commit and push (permitted by the user on 2026-10-19). Split commits by unit of work and push to `main` of `origin` (`https://git.gwondori.org/Public/ai-agent-for-airgap-env.git`).
- Commit messages are summarized in Korean as before.
