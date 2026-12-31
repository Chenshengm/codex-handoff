'use strict';

const { randomBytes } = require('node:crypto');

function panelController(context, vscode, receive) {
  let panel;
  function show() {
    if (panel) return panel.reveal();
    const root = vscode.Uri.joinPath(context.extensionUri, 'extension');
    panel = vscode.window.createWebviewPanel('codexHandoff.dashboard', 'Codex 后台总控', vscode.ViewColumn.Active,
      { enableScripts: true, localResourceRoots: [root], retainContextWhenHidden: true });
    const { webview } = panel;
    const asset = name => webview.asWebviewUri(vscode.Uri.joinPath(root, name));
    const nonce = randomBytes(20).toString('hex');
    const sub = webview.onDidReceiveMessage(async msg => {
      try { await receive(msg); }
      catch (error) { vscode.window.showErrorMessage(error.message); }
    });
    panel.onDidDispose(() => { sub.dispose(); panel = undefined; });
    webview.html = `<!doctype html><html lang="zh-CN"><head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Codex 后台总控</title><link rel="stylesheet" href="${asset('dashboard.css')}">
</head><body><main id="app"></main><script nonce="${nonce}" src="${asset('dashboard.js')}"></script></body></html>`;
  }
  return {
    show, get visible() { return !!panel?.visible; },
    send(msg) { return panel?.webview.postMessage(msg); },
    dispose() { panel?.dispose(); }
  };
}

module.exports = { panelController };
