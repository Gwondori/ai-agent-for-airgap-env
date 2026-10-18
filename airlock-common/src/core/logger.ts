/**
 * Airlock 확장 공용 로거.
 *
 * VS Code LogOutputChannel 을 사용하며, 출력 패널의 로그 레벨 설정을 그대로 따른다.
 * 각 확장이 이 모듈을 번들하므로 채널은 확장마다 따로 생성된다.
 */

import * as vscode from 'vscode';

let channel: vscode.LogOutputChannel | undefined;

/** 로거를 초기화한다. 채널 이름은 확장의 displayName 을 사용한다. */
export function initLogger(context: vscode.ExtensionContext): vscode.LogOutputChannel {
    const name: string = context.extension.packageJSON.displayName ?? context.extension.id;
    channel = vscode.window.createOutputChannel(name, { log: true });
    context.subscriptions.push(channel);
    return channel;
}

/** 초기화된 로거를 반환한다. 초기화 전에 호출하면 예외를 던진다. */
export function logger(): vscode.LogOutputChannel {
    if (!channel) {
        throw new Error('logger is not initialized');
    }
    return channel;
}
