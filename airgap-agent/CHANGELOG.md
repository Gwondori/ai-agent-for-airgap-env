# Changelog

## 0.1.10 (Preview)

First release on the Visual Studio Marketplace.

- Runs the official Claude Code and Codex extensions on the remote host of a Remote - SSH window.
- Setup page that opens when something needs doing, with **Airgap Agent: Open Setup** to open it again.
- Installs Claude Code and Codex on the remote host, with **Don't Use** for an agent you do not need.
- Internet relay: the remote host reaches the domains on the relay list through the local machine. Detects air-gapped hosts, adds domains with `airgapAgent.relay.additionalDomains`, and reports domains the remote host could not reach.
- Removes the relay's Remote-SSH proxy settings when the extension is uninstalled.
- Moving from Airlock: removes the old extension and its settings, moves its local conversations to the remote host after verifying them, and cleans up what it left on the remote host.
