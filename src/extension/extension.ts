// CadLens VS Code extension host: custom 3D editor for STEP/STL, STEP text view, auto-reload on save.

import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';

const VIEW_TYPE = 'cadlens.viewer';
const TEXT_EXTS = new Set(['step', 'stp', 'igs', 'iges', 'brep']);

class CadDocument implements vscode.CustomDocument {
  constructor(readonly uri: vscode.Uri) {}
  dispose(): void { /* nothing held */ }
}

interface Panel { panel: vscode.WebviewPanel; uri: vscode.Uri }

class CadEditorProvider implements vscode.CustomReadonlyEditorProvider<CadDocument> {
  private panels = new Set<Panel>();
  private active: Panel | null = null;

  constructor(private readonly ctx: vscode.ExtensionContext) {}

  openCustomDocument(uri: vscode.Uri): CadDocument { return new CadDocument(uri); }

  resolveCustomEditor(doc: CadDocument, panel: vscode.WebviewPanel): void {
    const entry: Panel = { panel, uri: doc.uri };
    this.panels.add(entry);
    this.active = entry;
    const distUri = vscode.Uri.joinPath(this.ctx.extensionUri, 'dist', 'webview');
    panel.webview.options = { enableScripts: true, localResourceRoots: [distUri] };
    panel.webview.html = this.html(panel.webview, distUri);

    const disposables: vscode.Disposable[] = [];
    let ready = false;
    const send = async (keepCamera: boolean) => {
      if (!ready) return;
      try {
        const data = await vscode.workspace.fs.readFile(doc.uri);
        const { name, ext } = splitName(doc.uri);
        const cfg = vscode.workspace.getConfiguration('cadlens');
        // readFile may return a Node Buffer (often a view into a larger pool). Posting it directly
        // makes VS Code serialise it as JSON ({type:'Buffer', data:[…]}). A standalone ArrayBuffer
        // is sent as binary instead.
        const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
        void panel.webview.postMessage({
          type: 'load', name, ext, data: buffer, keepCamera,
          quality: cfg.get<string>('stepTessellation', 'normal'),
          textViewAvailable: TEXT_EXTS.has(ext) || isAsciiStl(data),
        });
      } catch (e) {
        void vscode.window.showErrorMessage(`CadLens: cannot read ${doc.uri.fsPath}: ${e instanceof Error ? e.message : e}`);
      }
    };

    // reload on change: file watcher (any program) + text document save (text view)
    let timer: NodeJS.Timeout | undefined;
    const changed = () => {
      if (!vscode.workspace.getConfiguration('cadlens').get<boolean>('autoReloadOnSave', true)) return;
      clearTimeout(timer);
      timer = setTimeout(() => void send(true), 300);
    };
    const dir = vscode.Uri.joinPath(doc.uri, '..');
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(dir, basename(doc.uri)));
    disposables.push(watcher, watcher.onDidChange(changed), watcher.onDidCreate(changed));
    disposables.push(vscode.workspace.onDidSaveTextDocument((d) => { if (d.uri.toString() === doc.uri.toString()) changed(); }));

    disposables.push(panel.webview.onDidReceiveMessage((m: { type: string; message?: string }) => {
      switch (m.type) {
        case 'ready': ready = true; void send(false); break;
        case 'reload': void send(true); break;
        case 'openText': void openTextView(doc.uri, panel); break;
        case 'error': void vscode.window.setStatusBarMessage(`CadLens: ${m.message}`, 8000); break;
      }
    }));
    disposables.push(panel.onDidChangeViewState(() => { if (panel.active) this.active = entry; }));
    disposables.push(vscode.window.onDidChangeActiveColorTheme(() => void panel.webview.postMessage({ type: 'theme', theme: themeKind() })));
    panel.onDidDispose(() => {
      clearTimeout(timer);
      disposables.forEach((d) => d.dispose());
      this.panels.delete(entry);
      if (this.active === entry) this.active = null;
    });
  }

  reloadActive(): void {
    const p = this.active ?? [...this.panels].find((x) => x.panel.active) ?? null;
    // the webview answers a reload request by asking for the file again
    if (p) void p.panel.webview.postMessage({ type: 'reloadRequest' });
  }

  activeUri(): vscode.Uri | undefined { return this.active?.uri; }

  private html(webview: vscode.Webview, dist: vscode.Uri): string {
    const nonce = randomBytes(16).toString('hex');
    const u = (f: string) => webview.asWebviewUri(vscode.Uri.joinPath(dist, f)).toString();
    const config = { occtJs: u('occt-import-js.js'), occtWasm: u('occt-import-js.wasm'), worker: u('worker.js'), theme: themeKind(), host: 'vscode' };
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} data: blob:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource} data:`,
      // 'unsafe-eval': occt-import-js (emscripten embind) builds its C++ call wrappers with new Function();
      // the worker is a blob and inherits this policy. Network stays closed (connect-src = local only).
      `script-src 'nonce-${nonce}' 'wasm-unsafe-eval' 'unsafe-eval'`,
      `connect-src ${webview.cspSource}`,
      'worker-src blob:',
    ].join('; ');
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${u('three-cad-viewer.css')}">
<link rel="stylesheet" href="${u('cadlens.css')}">
<title>CadLens</title></head>
<body>
<div id="top"><span id="title"></span><span id="stats"></span><span class="spacer"></span><span id="status"></span>
<button id="btnRuler" title="Point-to-point ruler: click two points (snaps to vertex, center, midpoint, edge, face). Esc cancels.">Ruler</button>
<button id="btnText" title="Open the STEP text view (below or beside, see setting cadlens.textViewPosition)">Text view</button>
<button id="btnReload" title="Reload the 3D view from the saved file">Reload</button></div>
<div id="cad"></div>
<div id="overlay"><div class="msg">Loading…</div></div>
<script type="application/json" id="cadlens-config">${JSON.stringify(config)}</script>
<script nonce="${nonce}" src="${u('main.js')}"></script>
</body></html>`;
  }
}

async function openTextView(uri: vscode.Uri, panel?: vscode.WebviewPanel) {
  const pos = vscode.workspace.getConfiguration('cadlens').get<string>('textViewPosition', 'below');
  if (pos === 'below') {
    if (panel) panel.reveal(panel.viewColumn, false);
    await vscode.commands.executeCommand('workbench.action.newGroupBelow');
    await vscode.commands.executeCommand('vscode.openWith', uri, 'default', { viewColumn: vscode.ViewColumn.Active, preview: false });
  } else {
    await vscode.commands.executeCommand('vscode.openWith', uri, 'default', { viewColumn: vscode.ViewColumn.Beside, preview: false });
  }
}

function themeKind(): 'light' | 'dark' {
  const k = vscode.window.activeColorTheme.kind;
  return k === vscode.ColorThemeKind.Light || k === vscode.ColorThemeKind.HighContrastLight ? 'light' : 'dark';
}

function basename(uri: vscode.Uri): string { return uri.path.split('/').pop() ?? ''; }
function splitName(uri: vscode.Uri): { name: string; ext: string } {
  const b = basename(uri);
  const i = b.lastIndexOf('.');
  return i > 0 ? { name: b.slice(0, i), ext: b.slice(i + 1).toLowerCase() } : { name: b, ext: '' };
}
function isAsciiStl(data: Uint8Array): boolean {
  const head = new TextDecoder().decode(data.subarray(0, 512)).trimStart().toLowerCase();
  return head.startsWith('solid') && head.includes('facet');
}

export function activate(ctx: vscode.ExtensionContext): void {
  const provider = new CadEditorProvider(ctx);
  ctx.subscriptions.push(
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, provider, { webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: true }),
    vscode.commands.registerCommand('cadlens.openWith', (uri?: vscode.Uri) => {
      const target = uri ?? vscode.window.activeTextEditor?.document.uri;
      if (target) void vscode.commands.executeCommand('vscode.openWith', target, VIEW_TYPE);
    }),
    vscode.commands.registerCommand('cadlens.openText', (uri?: vscode.Uri) => {
      const target = uri ?? provider.activeUri();
      if (target) void openTextView(target);
      else void vscode.window.showInformationMessage('CadLens: open a STEP file in the 3D viewer first.');
    }),
    vscode.commands.registerCommand('cadlens.reload', () => provider.reloadActive()),
  );
}

export function deactivate(): void { /* nothing */ }
