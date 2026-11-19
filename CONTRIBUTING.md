# Contributing

## Setup
Needs Node.js 20 or newer.
```
npm install
npm run build        # or: npm run watch
npm run typecheck
npm test             # core converter tests (STL + STEP fixtures)
```
`three` must stay at the version `three-cad-viewer` pins (currently 0.184).

Run the extension: open this folder in VS Code and press F5 (Extension Development Host), then open a `.step` or `.stl` file.

## Package a `.vsix`
```
npm run package      # production build + dist-vsix/cadlens-<version>.vsix
code --install-extension dist-vsix/cadlens-<version>.vsix --force
```

## Browser check of the real webview (optional)
Needs Edge or Chrome. From the repository root:
```
python -m http.server 8765 --bind 127.0.0.1
node test/browser-check.mjs test/fixtures/rounded-cube.step out.png
node test/ruler-check.mjs
```
Stop the server afterwards. `test/harness.html` mirrors the webview's CSP; keep it in sync with `src/extension/extension.ts`.

## Code layout
- `src/core/`: mesh → three-cad-viewer conversion, STL reader (no DOM, no VS Code).
- `src/webview/`: viewer UI and background worker; talks to the host only by `postMessage`.
- `src/extension/`: VS Code host (custom editor, text view, file watcher, commands).

## Rules
- Everything works offline: no CDN, no `fetch()` to the web, keep the CSP strict.
- Cross-platform: forward slashes, no OS-specific shell in build scripts.
- Do not copy code from GPL projects; CadLens is MIT.
- Add a line to `CHANGELOG.md` for user-visible changes.
