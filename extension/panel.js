'use strict';

const { randomBytes } = require('node:crypto');

function bind(webview, root, name, vscode, receive) {
  webview.options = { enableScripts: true, localResourceRoots: [root] };
  const asset = suffix => webview.asWebviewUri(vscode.Uri.joinPath(root, name + suffix));
  const nonce = randomBytes(20).toString('hex');
  const sub = webview.onDidReceiveMessage(async msg => {
    try { await receive(msg); }
    catch (error) { vscode.window.showErrorMessage(error.message); }
  });
  webview.html = `<!doctype html><html lang="zh-CN"><head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Codex Handoff</title><link rel="stylesheet" href="${asset('.css')}">
</head><body><main id="app"></main><script nonce="${nonce}" src="${asset('.js')}"></script></body></html>`;
  return sub;
}

function panelController(context, vscode, receive) {
  let panel;
  function show() {
    if (panel) return panel.reveal();
    const root = vscode.Uri.joinPath(context.extensionUri, 'extension');
    panel = vscode.window.createWebviewPanel('codexHandoff.dashboard', 'Codex 后台总控', vscode.ViewColumn.Active,
      { enableScripts: true, localResourceRoots: [root], retainContextWhenHidden: true });
    const sub = bind(panel.webview, root, 'dashboard', vscode, receive);
    panel.onDidDispose(() => { sub.dispose(); panel = undefined; });
  }
  return {
    show, get visible() { return !!panel?.visible; },
    send(msg) { return panel?.webview.postMessage(msg); },
    dispose() { panel?.dispose(); }
  };
}

function sidebarController(context, vscode, id, receive, refresh) {
  let current;
  const root = vscode.Uri.joinPath(context.extensionUri, 'extension');
  const provider = vscode.window.registerWebviewViewProvider(id, {
    resolveWebviewView(view) {
      current = view;
      const sub = bind(view.webview, root, 'sidebar', vscode, receive);
      const visibility = view.onDidChangeVisibility(refresh);
      view.onDidDispose(() => {
        sub.dispose();
        visibility.dispose();
        if (current === view) current = undefined;
      });
    }
  });
  return {
    get visible() { return !!current?.visible; },
    send(msg) { return current?.webview.postMessage(msg); },
    dispose() { provider.dispose(); }
  };
}

module.exports = { panelController, sidebarController };
