# Changelog

## 0.1.2
- Webview CSP allows `unsafe-eval` (needed by occt-import-js); documented.
- Public-release preparation: MIT licence, third-party notices, icon, CI, docs.
- Webview nonce now comes from `crypto.randomBytes`.

## 0.1.1
- Fix "s.data.slice is not a function" in VS Code: the host now sends an `ArrayBuffer` instead of a Node `Buffer`.

## 0.1.0
- First test build: 3D viewer for STEP/STL, STEP text view, auto-reload on save, ruler.
