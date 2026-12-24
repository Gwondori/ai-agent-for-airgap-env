/**
 * Setup page webview. Does not depend on vscode.
 *
 * The page only renders the WizardView sent by the extension, and buttons send a WizardRequest.
 * It loads no external resources; the content security policy allows only scripts and styles carrying this page's nonce.
 * Data is inserted only through textContent so paths and host names are not interpreted as HTML. Colors and fonts use VS Code theme variables.
 */

const STYLE = `
body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 0 24px 32px; max-width: 820px; }
h1 { font-size: 1.5em; font-weight: 600; margin: 24px 0 8px; }
h2 { font-size: 1.1em; font-weight: 600; margin: 0; flex: 1; }
p { margin: 6px 0; line-height: 1.5; }
ul { margin: 4px 0 8px; padding-left: 20px; }
code, .path { font-family: var(--vscode-editor-font-family); font-size: 0.95em; word-break: break-all; }
.muted { color: var(--vscode-descriptionForeground); }
.intro { margin-bottom: 20px; }
.step { border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border)); border-radius: 6px; padding: 12px 16px; margin: 12px 0; }
.step.action { border-color: var(--vscode-focusBorder); }
.step.warning { border-color: var(--vscode-editorWarning-foreground); }
.step.waiting { opacity: 0.65; }
.step header { display: flex; align-items: center; gap: 10px; }
.badge { width: 22px; height: 22px; border-radius: 11px; display: inline-flex; align-items: center; justify-content: center; font-weight: 600; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); flex: none; }
.step.done .badge { background: var(--vscode-testing-iconPassed, var(--vscode-badge-background)); color: var(--vscode-editor-background); }
.step.warning .badge { background: var(--vscode-editorWarning-foreground); color: var(--vscode-editor-background); }
.state { font-size: 0.9em; color: var(--vscode-descriptionForeground); }
.step.action .state { color: var(--vscode-textLink-foreground); }
.step.warning .state, .warning-text { color: var(--vscode-editorWarning-foreground); }
.body { margin: 8px 0 0 32px; }
.actions { display: flex; gap: 8px; flex-wrap: wrap; margin: 10px 0 4px; }
button { font-family: inherit; font-size: inherit; border: none; border-radius: 2px; padding: 5px 14px; cursor: pointer; color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
button:hover { background: var(--vscode-button-hoverBackground); }
button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
button:disabled { opacity: 0.5; cursor: default; }
.item { border-top: 1px solid var(--vscode-widget-border, var(--vscode-panel-border)); padding: 10px 0; }
.item:first-of-type { border-top: none; }
.item-title { font-weight: 600; }
.source { margin: 8px 0 0; padding-left: 10px; border-left: 2px solid var(--vscode-widget-border, var(--vscode-panel-border)); }
.source-title { font-weight: 600; }
.progress { height: 4px; background: var(--vscode-editorWidget-background); border-radius: 2px; margin: 8px 0; overflow: hidden; }
.progress > div { height: 100%; background: var(--vscode-progressBar-background); }
.done-text { color: var(--vscode-testing-iconPassed, var(--vscode-foreground)); }
details { margin: 6px 0; }
summary { cursor: pointer; }
.blocked { margin: 4px 0 8px; }
.blocked-row { display: flex; align-items: center; gap: 12px; padding: 2px 0; }
.blocked-row .path { flex: 1; }
.blocked-row button { padding: 2px 10px; }
.official-row { display: flex; align-items: center; gap: 12px; padding: 4px 0; }
.official-name { font-weight: 600; min-width: 110px; }
.official-info { flex: 1; }
.official-row button { padding: 2px 10px; }
footer { margin-top: 24px; }
`;

const SCRIPT = `
(function () {
    'use strict';
    var vscode = acquireVsCodeApi();
    var root = document.getElementById('root');
    var STATE_LABELS = { done: 'Done', action: 'To do', waiting: 'Waiting', warning: 'Needs attention', optional: 'Optional' };

    function el(tag, className, text) {
        var node = document.createElement(tag);
        if (className) { node.className = className; }
        if (text !== undefined) { node.textContent = text; }
        return node;
    }
    function add(parent, tag, className, text) {
        var node = el(tag, className, text);
        parent.appendChild(node);
        return node;
    }
    function list(parent, items, className) {
        var ul = add(parent, 'ul', className);
        items.forEach(function (item) { add(ul, 'li', '', item); });
    }
    function actions(parent) {
        return add(parent, 'div', 'actions');
    }
    function button(parent, label, request, secondary) {
        var node = add(parent, 'button', secondary ? 'secondary' : '', label);
        node.addEventListener('click', function () {
            // Disable the clicked button so the same request is not sent twice. The view is redrawn when the extension sends the new state.
            if (request.type !== 'showLog') { node.disabled = true; }
            vscode.postMessage(request);
        });
        return node;
    }
    function step(number, title, state) {
        var section = add(root, 'section', 'step ' + state);
        var header = add(section, 'header');
        add(header, 'span', 'badge', state === 'done' ? '\\u2713' : (state === 'warning' ? '!' : String(number)));
        add(header, 'h2', '', title);
        add(header, 'span', 'state', STATE_LABELS[state] || state);
        return add(section, 'div', 'body');
    }

    function renderLegacy(view, number) {
        var body = step(number, 'Remove the old Airlock', view.state);
        if (view.state === 'action') {
            add(body, 'p', '', 'The old Airlock extension is installed. It switches Claude Code and Codex back to the old local mode whenever a window opens, so this extension stays paused until Airlock is removed. Its list of conversations is saved first, so no conversation is lost.');
            list(body, view.extensions, 'path');
            if (view.removeFailed.length > 0) {
                add(body, 'p', 'warning-text', 'Could not remove ' + view.removeFailed.join(', ') + '. Uninstall it from the Extensions view.');
            }
            button(actions(body), 'Remove Airlock', { type: 'removeLegacy' });
        } else if (view.otherWindows) {
            add(body, 'p', 'warning-text', 'The old Airlock is still running in another VS Code window or profile and keeps putting its settings back. Remove it there, then reload that window.');
        } else {
            add(body, 'p', 'muted', 'The old Airlock is not installed.');
        }
    }

    function renderSettings(view, number) {
        var body = step(number, 'Clean up settings (automatic)', view.state);
        if (view.state === 'waiting') {
            add(body, 'p', 'muted', 'Runs by itself after the window is reloaded.');
            return;
        }
        if (view.cleaned.length > 0) {
            add(body, 'p', '', 'Removed the Airlock wrapper from these settings:');
            list(body, view.cleaned, 'path');
        } else {
            add(body, 'p', 'muted', 'Nothing to clean up.');
        }
        if (view.previousCliPaths.length > 0) {
            add(body, 'p', 'muted', 'Your own CLI path was not put back, because a path on this computer in these settings also reaches remote windows, where it does not exist:');
            list(body, view.previousCliPaths, 'path muted');
        }
        if (view.failed.length > 0) {
            add(body, 'p', 'warning-text', 'Could not update these settings. Remove the Airlock entries in Settings (JSON):');
            list(body, view.failed, 'path');
        }
    }

    function renderReload(view, number) {
        var body = step(number, 'Reload the window', view.state);
        if (view.state === 'waiting') {
            add(body, 'p', 'muted', 'After step 1.');
        } else if (view.state === 'action' && view.reopenFolder) {
            add(body, 'p', '', 'This window was set up by the old Airlock. Open the remote folder directly instead:');
            add(body, 'p', 'path', view.reopenFolder);
            button(actions(body), 'Reopen Remote Folder', { type: 'reload' });
        } else if (view.state === 'action') {
            add(body, 'p', '', 'Reload so that the old Airlock stops and Claude Code and Codex start without it. Other open windows need a reload too.');
            button(actions(body), 'Reload Window', { type: 'reload' });
        } else {
            add(body, 'p', 'muted', 'Nothing to reload.');
        }
    }

    function renderOfficial(view, number) {
        var where = view.host || 'the remote host';
        var body = step(number, 'Install Claude Code and Codex on ' + where, view.state);
        add(body, 'p', '', 'Claude Code and Codex run on the remote host, so their extensions are installed there. If the remote host cannot reach the Marketplace, VS Code downloads them on this computer and uploads them. Updates arrive the same way.');
        if (view.blocked) {
            add(body, 'p', 'muted', 'Finish the steps above first.');
        }
        if (view.checking) {
            add(body, 'p', 'muted', 'Checking whether they are installed on ' + where + '\u2026');
        }
        if (view.message) {
            add(body, 'p', 'warning-text', view.message);
        }
        view.items.forEach(function (item) {
            var row = add(body, 'div', 'official-row');
            add(row, 'span', 'official-name', item.name);
            if (item.version !== undefined) {
                add(row, 'span', 'official-info done-text', '\u2713 Installed' + (item.version ? ' (' + item.version + ')' : ''));
            } else if (item.installing) {
                add(row, 'span', 'official-info muted', 'Installing\u2026');
            } else if (item.chatsWaiting) {
                add(row, 'span', 'official-info warning-text', 'Not installed. The chats below need it.');
            } else if (item.notUsed) {
                add(row, 'span', 'official-info muted', 'Not installed. You chose not to use it.');
            } else {
                add(row, 'span', 'official-info' + (item.needed ? ' warning-text' : ' muted'), 'Not installed.');
            }
            if (item.canInstall) {
                button(row, item.error ? 'Try Again' : 'Install', { type: 'installOfficial', agent: item.agent }, item.notUsed);
            }
            if (item.canDecline) {
                button(row, "Don't Use", { type: 'declineOfficial', agent: item.agent }, true);
            }
            if (item.error) {
                add(body, 'p', 'warning-text', item.error);
            }
        });
        if (view.items.some(function (item) { return item.installing; })) {
            add(body, 'p', 'muted', 'This can take a few minutes. Codex is large.');
        }
        if (view.items.some(function (item) { return item.canDecline; })) {
            add(body, 'p', 'muted', "If you do not use one of them, choose Don't Use and this page stops asking for it on every host.");
        }
    }

    var ACTION_LABELS = { moveHere: 'Move Now', moveOnThisHost: 'Move Now', openAndMove: 'Open Here and Move', keepLocal: 'Keep on This Computer' };
    var AGENT_LABELS = { claude: 'Claude Code', codex: 'Codex' };
    var MISSING_LABELS = {
        claude: 'Claude Code is not installed on this remote host. The chats can be moved now, but install it above to continue them there.',
        codex: 'Codex is not installed on this remote host. Install it above first; Codex lists the chats once they are moved.'
    };

    function renderSource(parent, source) {
        var node = add(parent, 'div', 'source');
        add(node, 'div', 'source-title', AGENT_LABELS[source.agent] || source.agent);
        var meta = source.chats + (source.chats === 1 ? ' chat' : ' chats') + ' \\u00b7 ' + source.size + (source.lastUsed ? ' \\u00b7 last used ' + source.lastUsed : '');
        add(node, 'div', 'muted', meta);
        if (source.status === 'moving') {
            var bar = add(node, 'div', 'progress');
            add(bar, 'div').style.width = (source.percent || 0) + '%';
            add(node, 'p', 'muted', 'Moving\\u2026 ' + (source.percent || 0) + '%');
        } else if (source.status === 'opening') {
            add(node, 'p', 'muted', 'Opening the remote folder in this window. The move continues once it is open.');
        } else if (source.status === 'moved') {
            add(node, 'p', 'done-text', '\\u2713 Moved to the remote host.');
        }
        if (source.message) {
            add(node, 'p', source.status === 'failed' || source.status === 'kept' ? 'warning-text' : 'muted', source.message);
        }
        if (source.missingExtension) {
            add(node, 'p', 'warning-text', MISSING_LABELS[source.agent] || '');
        }
    }

    function renderItem(parent, item) {
        var node = add(parent, 'div', 'item');
        var title = item.host ? item.host + ': ' + item.remotePath : 'Unknown remote folder';
        add(node, 'div', 'item-title path', title);
        item.sources.forEach(function (source) { renderSource(node, source); });
        if (item.message) {
            add(node, 'p', 'muted', item.message);
        }
        if (item.kept) {
            add(node, 'p', 'muted', 'Kept on this computer, so this page no longer asks about them. The button below still moves them.');
        } else if (item.missingOn) {
            add(node, 'p', 'warning-text', 'This folder is no longer on ' + item.missingOn + '. It may have been deleted, renamed or moved. You can still move the chats there: Claude Code and Codex show them again when a folder is created at this path. Or keep them on this computer.');
        }
        if (item.actions.length > 0) {
            var row = actions(node);
            item.actions.forEach(function (action, index) {
                var moveNow = action === 'moveHere' || action === 'moveOnThisHost';
                var label = action === 'moveToThisHost' ? 'Move to ' + item.thisHost : (moveNow && item.missingOn ? 'Move Anyway' : ACTION_LABELS[action]);
                button(row, label, { type: 'move', id: item.id, action: action }, index > 0);
            });
        }
    }

    function renderConversations(view, number) {
        var body = step(number, 'Move conversations to the remote host', view.state);
        add(body, 'p', '', 'The old Airlock kept Claude Code and Codex conversations on this computer. Moving them lets Claude Code and Codex on the remote host continue them. The button of a folder moves both from this window; for a folder on another remote host, this window opens that folder first and continues there. Each file is read back from the remote host and checked before the copy on this computer is deleted.');
        if (view.blocked) {
            add(body, 'p', 'muted', 'Finish the steps above first.');
        }
        if (view.items.length === 0) {
            add(body, 'p', 'muted', 'No conversations to move.');
            return;
        }
        view.items.forEach(function (item) { renderItem(body, item); });
    }

    function renderRemoteLegacy(view, number) {
        var body = step(number, 'Clean up the old Airlock on ' + view.host, view.state);
        var leftovers = view.extensions.length > 0 || !!view.dataPath;
        if (leftovers) {
            add(body, 'p', '', 'The old Airlock left these on the remote host. Nothing uses them any more:');
            var items = view.extensions.slice();
            if (view.dataPath) { items.push(view.dataPath + ' (' + view.dataSize + ')'); }
            list(body, items, 'path');
            if (view.orphaned > 0) {
                add(body, 'p', 'muted', view.orphaned === 1 ? 'An old Codex server it left running is stopped as well.' : view.orphaned + ' old Codex servers it left running are stopped as well.');
            }
            if (view.inUse) {
                add(body, 'p', 'warning-text', 'Another window or computer is still using the old Airlock with this host. Remove the old Airlock there first, then try again.');
            }
        } else if (view.state === 'done') {
            add(body, 'p', 'done-text', '\u2713 Removed from the remote host.');
        }
        if (view.message) {
            add(body, 'p', 'warning-text', view.message);
        }
        if (view.busy) {
            add(body, 'p', 'muted', 'Cleaning up\u2026');
        } else if (leftovers) {
            button(actions(body), view.state === 'warning' ? 'Try Again' : 'Clean Up', { type: 'cleanRemote' });
        }
    }

    var RELAY_LABELS = { turnOn: 'Turn On', turnOff: 'Turn Off', restart: 'Restart Remote Server', newPort: 'Use Another Port', editDomains: 'Edit Relay List', decline: "Don't Use Relay" };

    function renderRelayOff(body, view) {
        if (view.internet === 'blocked' && view.pending) {
            add(body, 'p', 'warning-text', view.host + ' cannot reach the internet directly. Turn on the relay so that Claude Code and Codex there can sign in and reach their services.');
        } else if (view.internet === 'blocked') {
            add(body, 'p', 'muted', 'Off. ' + view.host + ' cannot reach the internet directly.');
        } else if (view.internet === 'direct') {
            add(body, 'p', 'muted', 'Off. ' + view.host + ' reaches the internet directly, so the relay is not needed.');
        } else if (view.internet === 'proxy') {
            add(body, 'p', 'muted', 'Off. The remote VS Code Server on ' + view.host + ' already uses a proxy.');
        } else {
            add(body, 'p', 'muted', 'Off.');
        }
        add(body, 'p', 'muted', 'Turning it on sets the Remote-SSH proxy for ' + view.host + ' and restarts the remote VS Code Server once.');
    }

    function renderRelayList(body, view) {
        var details = add(body, 'details');
        var total = view.builtInDomains.length + view.addedDomains.length;
        add(details, 'summary', 'muted', 'Relay list (' + total + ' domains)');
        add(details, 'p', 'muted', 'Always relayed for Claude Code and Codex:');
        list(details, view.builtInDomains, 'path');
        if (view.addedDomains.length > 0) {
            add(details, 'p', 'muted', 'Added by you:');
            list(details, view.addedDomains, 'path');
        } else {
            add(details, 'p', 'muted', 'Add more domains with Edit Relay List.');
        }
    }

    function renderBlocked(body, view) {
        if (view.blocked.length === 0) { return; }
        add(body, 'p', 'warning-text', 'These domains are not on the relay list and could not be reached from ' + view.host + ':');
        var box = add(body, 'div', 'blocked');
        view.blocked.forEach(function (item) {
            var row = add(box, 'div', 'blocked-row');
            add(row, 'span', 'path', item.domain);
            if (item.relayable) { button(row, 'Relay', { type: 'relayDomain', domain: item.domain }, true); }
        });
        add(body, 'p', 'muted', 'VS Code and other programs also try services they work without, such as usage reports. Relay only the domains you need.');
    }

    function renderRelay(view, number) {
        var body = step(number, 'Internet relay for ' + view.host, view.state);
        add(body, 'p', '', 'When the remote host has no internet, Claude Code, Codex and other programs there can reach the domains on the relay list through this computer. Everything else is still tried directly from the remote host.');
        if (view.relay === 'off') {
            renderRelayOff(body, view);
        } else if (view.relay === 'restart') {
            add(body, 'p', 'warning-text', 'Restart the remote VS Code Server so that it starts with the relay. Terminals and programs started from VS Code on ' + view.host + ' stop.');
        } else if (view.relay === 'connecting') {
            add(body, 'p', 'muted', 'Connecting\u2026');
        } else if (view.relay === 'on') {
            add(body, 'p', 'done-text', '\u2713 On' + (view.port ? ' (remote port ' + view.port + ')' : '') + '.' + (view.standby ? ' Another window connected to this host is passing the requests.' : ''));
        } else if (view.relay === 'conflict') {
            add(body, 'p', 'warning-text', 'Another program or another user on ' + view.host + ' uses port ' + view.port + '. Use another port; the remote VS Code Server restarts once more.');
        }
        if (view.message) {
            add(body, 'p', view.relay === 'overridden' ? 'muted' : 'warning-text', view.message);
        }
        renderBlocked(body, view);
        renderRelayList(body, view);
        if (view.busy) {
            add(body, 'p', 'muted', 'Working\u2026');
        }
        if (view.actions.length > 0) {
            var row = actions(body);
            view.actions.forEach(function (action, index) {
                button(row, RELAY_LABELS[action], { type: 'relay', action: action }, index > 0);
            });
        }
    }

    function render(view) {
        root.replaceChildren();
        add(root, 'h1', '', 'AI Agent for Airgap Env: Setup');
        add(root, 'p', 'intro muted', view.complete ? 'Everything is set. Claude Code and Codex run on the remote host.' : 'Claude Code and Codex now run on the remote host. Finish the steps below.');
        // Hidden steps are skipped, so later step numbers shift forward.
        var number = 0;
        function next() { number += 1; return number; }
        renderLegacy(view.legacy, next());
        renderSettings(view.settings, next());
        renderReload(view.reload, next());
        renderOfficial(view.official, next());
        renderConversations(view.conversations, next());
        if (view.remoteLegacy) { renderRemoteLegacy(view.remoteLegacy, next()); }
        if (view.relay) { renderRelay(view.relay, next()); }
        var footer = add(root, 'footer');
        var row = actions(footer);
        button(row, 'Show Log', { type: 'showLog' }, true);
        button(row, 'Close', { type: 'close' }, true);
        add(footer, 'p', 'muted', 'Open this page again with the command "Airgap Agent: Open Setup".');
    }

    window.addEventListener('message', function (event) {
        var message = event.data;
        if (message && message.type === 'view') { render(message.view); }
    });
    vscode.postMessage({ type: 'ready' });
})();
`;

/** Setup page HTML. The nonce must be a fresh value for each page build. */
export function renderWizardPage(nonce: string): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>AI Agent for Airgap Env: Setup</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<main id="root"><p class="muted">Loading\u2026</p></main>
<script nonce="${nonce}">${SCRIPT}</script>
</body>
</html>
`;
}
