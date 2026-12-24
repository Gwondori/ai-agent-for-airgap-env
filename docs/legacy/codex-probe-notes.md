# Codex Probe and Experiment Notes

These are the notes from investigating the official Codex extension and the Codex CLI in the airlock-for-codex repository (2026-10-23 to 10-24, abandoned afterwards). The current design and rules are based on "Codex support" in CLAUDE.md; this document is the evidence for them.

- The names of that time are kept as they were: the wrapper log `<local data>/airlock-codex/logs/wrapper.log` (now `airlock/logs/codex-wrapper.log`), the session metadata `<shadow>.airlock.json` (now `<hash>.codex.json`), and the remote codex `~/.airlock-codex/<version>/` (now planned as `~/.airlock/codex/<version>/`).
- Based on extension 26.1007.21434 and Codex CLI 0.162.0-alpha.17.2. The open-source codex was read at main of 2026-10-23.
- Experiments 2 (remote window, default) and 3 (remote + UI execution) have not been done yet. Use the "Experiment procedure" section below when doing them on Windows.

## Differences from airlock (hypotheses before probing)

- The official extension does not pass the bundled CLI path to the wrapper. The wrapper finds it through a settings file or by searching the extension folder.
- The official extension has no environment variable setting. The wrapper settings are taken from a JSON file next to the executable.
- The session cwd may be carried in the JSON-RPC request rather than as the process cwd. If so, the wrapper needs to modify requests while relaying stdio, not just adjust arguments.
- Built-in tools can be blocked only with `[features]` toggles, so there is no allowlist approach. Unknown new local tools cannot be blocked.
- airlock-remote (remote exec/ripgrep/ping) and the proxy MCP server are independent of the agent, so they are reused. The method (copy or submodule) is undecided.

## Probe records

(Experiment results are summarized here. See README.md for the list of experiments.)

### Static analysis: official extension 26.1007.21434 (darwin-arm64), 2026-10-23

These are hypotheses built by reading `out/extension.js`. They are to be confirmed by experiments.

- The launch arguments are `-c features.code_mode_host=true app-server --analytics-default-enabled`.
- The CLI is run with `child_process.spawn` without a shell and without the `cwd` option. The process cwd is inherited from the extension host, so the session cwd is assumed to be passed in the JSON-RPC request.
- The environment variables are the extension host environment plus `http.proxy` (HTTP(S)_PROXY), a PATH with the bundled CLI directory appended, `RUST_LOG=warn`, and `CODEX_INTERNAL_ORIGINATOR_OVERRIDE`. `CODEX_HOME` is sometimes read from a login shell and passed in.
- The `cliExecutable` path also goes into the command (`stdio-to-uds <socket path>`) of the `codex-lsp-mcp` MCP server. The wrapper is run once more as a child of the CLI.
- The extension receives the ChatGPT token over stdio through an auth status query (`getAuthStatus`, `includeToken: true`). This is why log masking is needed.
- For the workspace root, only the folder `fsPath` values in absolute-path form are used (both `file` and `vscode-remote` count). On Windows, the remote folder fsPath has the form `\home\...`, so it appears to be filtered out. If no root remains and there is a remote folder, an empty directory `virtual-workspaces/<hash>` under the workspace storage is created and used as the root.
  - Therefore the results of experiments 3 and 4 may differ between macOS and Windows. Decisions are made from the Windows results.
- On Windows there is a mode that runs the CLI inside WSL. When it is on, execution takes a different path, so turn it off during experiments.

### Smoke test: macOS, 2026-10-23

- Without a settings file, it found `bin/macos-aarch64/codex` (codex-cli 0.162.0-alpha.17.2) by searching the extension folder.
- `--version` and the `initialize` round trip of `app-server` are relayed correctly, and the exit code is passed through.

### Experiment 1: local window (macOS, 2026-10-23, extension 26.1007.21434 / CLI 0.162.0-alpha.17.2)

- The wrapper runs once: `-c features.code_mode_host=true app-server --analytics-default-enabled`. The process cwd is `/`. There was no `stdio-to-uds` (codex-lsp-mcp) execution.
- The session cwd comes in the JSON-RPC request. The value is the path of the opened folder.
  - `thread/start`: `cwd`, `runtimeWorkspaceRoots`, `permissions: ":workspace"`, `approvalPolicy: "on-request"`, `config` (overrides such as `features.*`)
  - `turn/start`: `cwd: null`, `environments: [{environmentId: "local", cwd, runtimeWorkspaceRoots}]`, `permissions`, `approvalPolicy`
  - `cwd` of `config/read` and `permissionProfile/list`, `cwds` of `hooks/list` and `plugin/installed`
- The CLI runs commands locally (`item/started` type=commandExecution, `/bin/zsh -lc 'ls -la'`, cwd is the workspace). There was no approval request (CLI→extension request).
- The extension queries the CLI-side file system with `fs/readFile` and `fs/getMetadata` (`~/.codex/...`, `~/.codex-workspaces/...`).
- At startup it sets feature toggles globally with `experimentalFeature/enablement/set`. A separate ephemeral thread for title generation (`permissions: ":read-only"`, `approvalPolicy: "never"`) is started.
- Masking: all `authToken` values in `getAuthStatus` responses were masked, and no JWT or `sk-` was exposed. The `sortKey` value of `thread/list` is also masked (an accepted false positive whose last word is `key`).

### Finding: the official remote execution environment (exec-server)

- The CLI has a `codex exec-server` subcommand ([EXPERIMENTAL]). It supports `--listen ws://IP:PORT|stdio`, WebSocket authentication (capability-token, signed-bearer-token), registering a remote environment with `--remote <URL>`, and registering an existing WebSocket exec-server with `forward`.
- The binary has the modules `exec-server/src/remote_file_system` and `relay`. The extension has the execution host kinds `ssh` (`ssh_websocket_v0`), `wsl`, and `remote-control`.
- `environments[].environmentId` of `turn/start` selects the execution environment. If you run exec-server on the remote server and have the local app-server use that environment, command and file work might be sent to the remote host through the official path.

### exec-server investigation (open-source codex main of 2026-10-23 + loopback experiment, macOS)

The local app-server can attach directly to an exec-server without a registration service. Command execution and file work on the remote side are handled through the official path.

- Three ways to connect (`codex-rs/exec-server/src/environment_toml.rs`, `environment_provider.rs`)
  - `$CODEX_HOME/environments.toml`: `default`, `include_local` (default true), and in `[[environments]]` an `id` and either `url` (ws/wss) or `program`+`args` (+`env`, `cwd`). `program` is run without a shell and the exec-server protocol is exchanged over its stdio. It is run on first use (`pending` → connected).
  - Environment variable `CODEX_EXEC_SERVER_URL=ws://...`: creates a `remote` environment, removes `local`, and makes `remote` the default.
  - App-server request `environment/add {environmentId, execServerUrl, authBearerToken?}`: accepts only a ws URL (no `program`).
  - A token can be used only when the target is `wss://` or loopback.
- Environment selection (`app-server-protocol/src/protocol/v2/thread.rs`, `turn.rs`)
  - If `thread/start.environments` is omitted, the default environment is used; `turn/start.environments` overrides it for this turn and later turns. The first item in the list is the primary environment.
  - When two or more environments are attached, an `environment_id` argument appears in the shell and image tool schemas, so the model can pick another environment (for example `local`).
- Work that goes to the remote environment: command execution (`process/start`), `apply_patch`, reading `AGENTS.md`, and `view_image` all use the environment's file system (`get_filesystem()`, `RemoteFileSystem` if remote).
- Work that stays local: the app-server `fs/*` requests the extension sends directly use the `local` environment. Without `local`, the error "local filesystem is not configured" occurs. MCP servers in config.toml also run locally.
- Loopback experiment results
  - `CODEX_EXEC_SERVER_URL` method: a new thread got the `remote` environment, and the model turn's commands ran on the exec-server (exec-server log `process/start`, the command's environment variables were the exec-server side's values). If `turn/start.environments=[local]` is sent as the extension does, the error `unknown turn environment id 'local'` occurs.
  - `environments.toml` `program` method (`codex exec-server --listen stdio`): the app-server ran the exec-server as a child and connected. With `include_local = true`, `local` is also alive, so `fs/*` works. In this case the default thread environments are the two `[airlock, local]`.
- What the wrapper needs to do: fix `environments` of `thread/start` and `turn/start` to a single remote environment and change `cwd` to the remote path. Keep the `local` environment for the extension's `fs/*`.
- Unconfirmed: compatibility when the remote codex version differs from the local bundled CLI, path handling from a Windows app-server to a Linux exec-server, and Linux sandbox behavior on an NGFW appliance.

### Remote experiment: CM3588 WSL2 (macOS → Ubuntu 24.04 x86_64, 2026-10-23)

- Connection: `cm3588-local` (SSH key authentication, goes straight into WSL2). There was no codex on the remote host.
- Remote binary: from the Marketplace we downloaded the linux-x64 VSIX of the same extension version (26.1007.21434) and copied the whole `extension/bin/linux-x86_64/` (codex, rg, bwrap, etc., 438MB) to `~/.airlock-codex/26.1007.21434/`. The version is 0.162.0-alpha.17.2, the same as the local bundle.
- `codex exec-server --listen stdio` works over SSH stdio and exits when stdin closes. `--exit-on-stdin-close` is only for the remote registration mode, so using it together causes an argument error.
- B. `program = "ssh"` in `environments.toml` (temporary CODEX_HOME, no model calls): the app-server ran the remote exec-server over ssh and connected. A `thread/start` (environments=[remote]) whose cwd was a path that exists only on the remote host was accepted.
- C. `environment/add` + `ssh -L` tunnel (real CODEX_HOME, one model turn): the remote environment was added while keeping `local`. Commands (`uname`, `pwd`) ran on the remote host, `apply_patch` modified a remote file, and the remote `AGENTS.md` rules were applied. Commands also ran normally in the remote Linux sandbox (`permissions: ":workspace"`).

### Experiment 4: shadow-first folders (macOS → CM3588 WSL2, 2026-10-24)

- Workspace: first, the local shadow (`file://.../airlock-codex/shadow/airlock-test`); second, the remote folder (`vscode-remote://ssh-remote+cm3588-local/home/gwondori/airlock-test`); window settings `remote.extensionKind: {"openai.chatgpt": ["ui"]}` and `terminal.integrated.cwd`.
- `chatgpt.cliExecutable` has application scope, so the local user setting applied in the remote window too. The airlock problem of machine-scope settings disappearing does not apply.
- The official extension ran on the UI side and launched the CLI through the wrapper. The process cwd is `/`.
- The session cwd is the shadow: `thread/start.cwd`, `cwd` of `config/read` and `permissionProfile/list`, `cwds` of `hooks/list`.
- `runtimeWorkspaceRoots` (`thread/start`, `turn/start.environments`) and `plugin/installed.cwds` carry `[shadow, remote path]` together (macOS). On Windows the remote path is expected to be missing.
- `turn/start.environments` is `[{environmentId: "local", cwd: shadow, runtimeWorkspaceRoots: [shadow, remote path]}]`. The commands (`rg --files`, `ls -la`) ran in the local shadow and answered that "the folder is empty".
- The integrated terminal started in the remote path.
- Every time the window was reopened or connected to the remote host, the extension host restarted and the wrapper ran briefly several times (7 times in 2 minutes). No child processes were left over.
- Values the wrapper will change: `cwd` and `runtimeWorkspaceRoots` of `thread/start` and adding `environments`, and `turn/start.environments`. An airlock session is identified by whether the cwd in the request is the shadow.

### Real use with wrapper substitution (macOS VS Code → CM3588 WSL2, 2026-10-24)

- Setup: the experiment 4 workspace, manual session metadata, the remote `codex exec-server --listen ws://127.0.0.1:<port> --ws-auth capability-token --ws-token-file <file>` connected through an `ssh -L` tunnel, and the same token in the metadata `authBearerToken`.
  - Token check: `environment/add` with the token connected, and without the token it was rejected with an HTTP error.
- Result: "Show the file list of this folder" → it listed the remote `AGENTS.md` and `notes.md` and followed the remote `AGENTS.md` rule (`PINEAPPLE`). "Add a line at the end of notes.md" → the remote file was modified. Commands ran in the remote path with the remote `/bin/bash`.
- Log: `environment/add` sent and succeeded → the response is not passed to the extension → `thread/start` substitution.
- The extension takes the environment from the `thread/start` response and sends the remote environment id and remote path as they are in later `turn/start` requests. So the `turn/start` substitution did not actually happen (kept as a safeguard).
- The title generation thread already received the remote path as its working folder, so it was not changed and ran in the `local` environment. It does not use tools, so the title was generated without problems.
- Resume problem (before the fix): when an earlier conversation was opened after reopening the window, `thread/resume.cwd` came as the remote path, and the environment was not stored, so it went back to `local`. After the model failed with a command for the remote path, it **ran** `pwd` and `ls -la /home` in `/tmp` **locally** and answered from the earlier conversation content.
- Resume (after adding session learning): learn the session from `config/read`, which contains the shadow → `environment/add` → replace `thread/resume` and `turn/start` with the remote environment → commands ran with the remote `/bin/bash` and read all the remote files. There were no locally executed commands.
- Observation: the model tried to find the Codex memory file (`~/.codex/memories/MEMORY.md`, local) with a shell, but the command ran on the remote host and could not find it. Features that read local-only files with a shell do not work in an airlock window.

### Chat file links (airlock 0.1.0 real use, macOS → CM3588 WSL2, 2026-10-24, extension 26.1021.22027)

- Symptom: clicking a file link in a Codex answer did not open it. In the Codex log: `Failed to handle absolute path normalized=/home/gwondori/works/cm3588nas-bsp/Makefile`.
- Following the system prompt rule, the model writes in the form `[app.py](/abs/path/app.py:12)` (absolute path, line position inside the target). If there is a space, it is wrapped in `<...>`.
- The extension's open (`open({path, line, column, cwd})`): for an absolute path, it only tries `Uri.file(path)`. For a relative path, it tries relative to `cwd`, then for each workspace folder (also by appending only what follows the folder name if the path contains it), and finally finds it with `findFiles`.
- Link detection on screen: a link is a file link only when the target starts with `/` (excluding `//`) or a Windows drive or UNC. Otherwise it is interpreted as a URL, and if that fails it is handled as a web link. Experiment: when the target was changed to `cm3588nas-bsp/Makefile` and `cm3588nas-bsp/../../../../etc/hosts`, it opened in the browser. Relative path resolution is not used for markdown link clicks.
- For files of a remote execution environment (`hostId: durable`) there is a path where the screen reads them from the environment and opens a local copy, but it is not used for local app-server threads (`hostId: local`).
- `item/completed` (agentMessage) replaces the whole item with the same id that was collected through streaming. So changing only the completed text is reflected on screen.
- Countermeasure: for each remote absolute path link, the wrapper creates a local placeholder file and changes the link target to that absolute path. airlock opens the remote file using the remote path on the first line of the placeholder file. `~/.bashrc`, outside the remote project, opened as a remote file.
- Observation: in an airlock window, the extension tries to watch the thread's working folder (a remote path) locally and logs a `[git-init-watcher] ... ENOENT` warning every 5 seconds. It does not affect operation.

### Windows 10 laptop attempt (2026-10-24, VS Code 1.143.1, extension 26.1021.22027, home network)

- Installing airlock 0.1.0 (win32-x64) worked in a local window. Installing directly from `\\tsclient\...` (the remote desktop drive) is blocked by VS Code's UNC host access restriction, so copy it locally and install.
- Claude Code ran normally in both the local window and the airlock window (→ CM3588).
- Codex wrapper: it found `bin\windows-x86_64\codex.exe` (CLI 0.164.0-alpha.11.1) by searching the extension folder and ran it, and `initialize`, `config/read`, and `thread/list` were exchanged normally. On Windows the extension adds `-c features.windows_sandbox_service=true` to the arguments. The process cwd is the VS Code install folder.
- The Codex screen did not appear in either the local window or the airlock window: "Codex could not start its user interface", log `renderer_ready_timeout receivedWebviewMessage=false` (no webview message for 30 seconds). It is blocked at the webview loading stage, independent of the CLI. The symptom is the same as the reports that the Claude and Codex sidebar webviews do not appear on Windows since VS Code 1.140 (microsoft/vscode #339079, #341534; recovered by downgrading). On this laptop the Claude screen did appear.
- Codex was not logged in (`401 Unauthorized`). You can log in only when the screen appears.
- The remaining checks are done on the company Windows: the airlock window E2E in an environment where the Codex screen appears, Windows paths (shadow and placeholder file `C:/...` links), and NAC `airlock.storageRoot`.
  - Confirmed on 2026-10-26 on company Windows 11 (NAC, VS Code 1.142.0). The airlock window E2E (new conversation, resume after reopening, file edit, AGENTS.md) and `c:/...` placeholder file links all worked. The Windows path handling fixes are in "Codex support" in CLAUDE.md. NAC did not block the default location, so `airlock.storageRoot` was not needed.

## Experiment procedure (README of that time)

Before each experiment, it is easier to read if you empty or move `wrapper.log`. Check right after opening the panel and after starting a new conversation separately.

### Experiment 1: local window (baseline)

Open a local folder and ask a simple question in a new conversation in the Codex panel.

### Experiment 2: remote window, default state

See how `chatgpt.cliExecutable` is interpreted in a remote window. In this state Codex runs on the remote extension host, so the remote side that received a Windows path may fail. Record whether entries appear in the local `wrapper.log` and what errors appear in the Codex output panel.

### Experiment 3: remote folder + UI execution

Create the workspace file below locally and open it. Have only one remote folder, and make Codex run on the local (UI) extension host.

```json
{
    "folders": [
        { "name": "<remote folder name>", "uri": "vscode-remote://ssh-remote+<host>/<remote absolute path>" }
    ],
    "remoteAuthority": "ssh-remote+<host>",
    "settings": {
        "remote.extensionKind": { "openai.chatgpt": ["ui"] }
    }
}
```

### Experiment 4: shadow-first folders

Put a local empty folder (shadow) first and the remote folder second. This is the approach adopted in airlock for Claude Code.

```json
{
    "folders": [
        { "name": "<remote folder name> (Codex)", "uri": "file:///C:/Users/<user>/AppData/Local/Temp/Home/airlock-codex/shadow/<name>" },
        { "name": "<remote folder name>", "uri": "vscode-remote://ssh-remote+<host>/<remote absolute path>" }
    ],
    "remoteAuthority": "ssh-remote+<host>",
    "settings": {
        "remote.extensionKind": { "openai.chatgpt": ["ui"] },
        "terminal.integrated.cwd": "<remote absolute path>"
    }
}
```

Do not put `remote.extensionKind` in the user settings. If you do, Codex moves to the local side in every remote window.

### What to check

| Question | Where to look |
|---|---|
| With which arguments and how many times does the wrapper run (are there subcommands such as `stdio-to-uds` besides app-server) | the `==== invocation ====` block |
| What is the process cwd (does the spawn itself fail in experiment 3) | `cwd =`, the Codex output panel |
| Does the thread/conversation start request carry a cwd, and what value (remote path / shadow path / `virtual-workspaces` path) | `params.cwd` etc. on the `ext->cli` line |
| Does the extension override the sandbox, approval, or config in requests | the start and config requests in `ext->cli` |
| Does the second workspace folder appear in requests (the equivalent of `--add-dir`) | all of `ext->cli` |
| Does the CLI try to run shell or apply_patch locally | the execution and approval notifications in `cli->ext` |
| How are the MCP server list and status exchanged | `ext->cli`, `cli->ext` |
