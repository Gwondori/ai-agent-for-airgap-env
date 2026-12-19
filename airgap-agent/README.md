# AI Agent for Airgap Env

Use the official **Claude Code** and **Codex** extensions on a remote host that has no internet access (VS Code Remote-SSH).

The official extensions run on the remote host as usual, so conversations and sign-in stay there. Their internet traffic goes through your local machine, limited to the services they need.

> Status: under development. The previous design (Airlock) ran the agents locally; this version replaces it.

## Moving from Airlock

If the old **Airlock for AI Agent** extension is installed, this extension pauses and asks you to remove it, because Airlock switches Claude Code and Codex back to the old mode every time a window opens. It also removes the Airlock wrapper from the `claudeCode.claudeProcessWrapper` and `chatgpt.cliExecutable` settings. Conversations kept on your PC by Airlock will be moved to the remote host.

## License

MIT
