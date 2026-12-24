# AI Agent for Airgap Env

Use the official **Claude Code** and **Codex** extensions on a remote host that has no internet access, through VS Code **Remote - SSH**.

The official extensions and their CLIs run on the remote host, unchanged, exactly as they would on a connected server. When the remote host cannot reach the internet, this extension relays the connections they need through your local machine, limited to a list of allowed domains. Everything else stays on the remote host.

> **Preview.** This extension is new. Please report problems on the [issue tracker](https://github.com/Gwondori/ai-agent-for-airgap-env/issues).

## Features

- **One setup page.** When a remote window opens and something needs doing, the *Airgap Agent Setup* page opens and lists the steps. Open it again any time with **Airgap Agent: Open Setup**.
- **Installs Claude Code and Codex on the remote host.** Click **Install** and VS Code installs the official extension. If the remote host cannot download it, VS Code downloads it on your local machine and uploads it. Choose **Don't Use** for an agent you do not need.
- **Internet relay.** Click **Turn On** for a remote host, and the programs on that host reach the domains on the relay list through your local machine.
- **Conversations stay on the remote host.** Conversation history and sign-in data are stored by the official extensions on the remote host, as usual.

## Requirements

- VS Code 1.94 or later with the [Remote - SSH](https://marketplace.visualstudio.com/items?itemName=ms-vscode-remote.remote-ssh) extension.
- A local machine that can reach the internet directly. Proxy settings on the local machine (`http.proxy`, PAC) are not followed yet.
- A remote host that the official Claude Code and Codex CLIs support. Tested on Ubuntu 24.04 (x86_64).

## Getting started

1. Install this extension on your local machine.
2. Connect to the remote host with Remote - SSH and open a folder.
3. The setup page opens when there is something to do. Follow the steps:
   - **Install Claude Code and Codex on *host***
   - **Internet relay for *host*** (Remote - SSH windows only)
4. Open Claude Code or Codex as usual and sign in. The sign-in page opens in your local browser.

The extension works only in remote windows. In a local window, **Airgap Agent: Open Setup** only explains where to use it.

## Internet relay

### How it works

The remote VS Code Server is started with a proxy (`http_proxy`, `https_proxy`) that points to a port on the remote host. This extension's remote part listens on that port:

- Connections to a domain on the relay list go through the VS Code port-forwarding tunnel to your local machine, which checks the list again and connects to the destination.
- Connections to other domains are tried directly from the remote host.

Because the proxy is set for the whole remote server, it also applies to the official extensions, the CLIs they start, and new terminals.

### Turning it on

- If the remote host cannot reach the domains on the relay list directly, the relay step is marked as required, and the setup page opens each time VS Code starts until you turn the relay on or choose **Don't Use Relay**. If the remote host has internet access, the step is optional.
- **Turn On** asks once, then writes the proxy for that host only to your user settings (`remote.SSH.httpProxy` and `remote.SSH.httpsProxy`) and restarts the remote VS Code Server. **The restart disconnects terminals, running tasks and other windows connected to the same host.** The window reconnects by itself and the setup page shows the result.
- **Turn Off** removes only the values this extension wrote. Until the remote server restarts next time, the remote side connects everything directly.
- When you uninstall this extension, the proxy settings it wrote are removed the next time VS Code starts. Settings you changed yourself are kept.

### Relay list

The built-in list covers what Claude Code and Codex need:

`api.anthropic.com`, `claude.ai`, `platform.claude.com`, `console.anthropic.com`, `downloads.claude.ai`, `mcp-proxy.anthropic.com`, `chatgpt.com`, `ab.chatgpt.com`, `auth.openai.com`, `api.openai.com`, `chat.openai.com`, `*.oaiusercontent.com`

To relay more domains (for example an MCP server or a package registry your agent uses), add them to `airgapAgent.relay.additionalDomains`, or use **Edit Relay List** on the setup page.

When a program on the remote host fails to reach a domain that is not on the list, you get one notification for the batch. **Show in Setup** lists the domains, each with a **Relay** button that adds it to your list.

The built-in list does not include telemetry endpoints of the CLIs or of VS Code itself. They are not needed for the agents to work.

### Ports and other users

Each remote user gets a fixed port in the range 20000–29999. If another program uses it, the setup page offers **Use Another Port**. On Linux, the relay accepts connections only from your own user account on the remote host.

## Settings

| Setting | Default | Description |
|---|---|---|
| `airgapAgent.relay.additionalDomains` | `[]` | More domains to relay. A host name (`api.example.com`), `*.example.com` for every host under it, and `:port` for a port other than 443 and 80. |
| `airgapAgent.migration.backup.enabled` | `false` | Keep a local copy of conversations moved from the old Airlock (see below). |
| `airgapAgent.migration.backup.folder` | `""` | Folder for those copies. Left empty, you choose it the first time. |

## Moving from Airlock

This extension replaces the earlier Airlock extension, which ran the agents on the local machine. If Airlock is installed, the setup page first asks you to remove it, because Airlock switches Claude Code and Codex back to its own mode whenever a window opens. Then it:

- removes the Airlock wrapper from the `claudeCode.claudeProcessWrapper` and `chatgpt.cliExecutable` settings,
- offers to move the Claude Code and Codex conversations that Airlock kept on the local machine to the remote host. Each file is verified on the remote host before the local copy is deleted.
- offers to remove what Airlock left on the remote host (`~/.airlock/codex` and the `airlock-remote` extension).

Claude Code deletes conversations older than its `cleanupPeriodDays` setting (30 days by default) when it starts. If moved conversations are that old, the setup page warns you first.

## Privacy

This extension sends no telemetry. The relay carries only connections to domains on the relay list, and your local machine checks every destination against the list before connecting. Conversation history and sign-in data are not read or sent anywhere by this extension, except when you move old Airlock conversations from your local machine to your remote host.

## Known limitations

- The relay works with Remote - SSH windows only.
- Proxy settings on the local machine (`http.proxy`, PAC) are not followed.
- If the same remote account is used from two computers, one with the relay and one without, the remote server takes the environment of whichever computer started it.

## Trademarks

Claude and Claude Code are trademarks of Anthropic. Codex and ChatGPT are trademarks of OpenAI. This extension is not affiliated with or endorsed by Anthropic or OpenAI.

## License

MIT
