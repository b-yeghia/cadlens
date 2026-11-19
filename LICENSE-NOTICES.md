# Third-party notices

CadLens itself is MIT-licensed (see `LICENSE`). It bundles these libraries, unmodified:

| Library | Licence | Where |
|---|---|---|
| three-cad-viewer 5.1.3 | MIT | bundled in `dist/webview/main.js`; licence in `license.three-cad-viewer.txt` |
| three.js 0.184 | MIT | bundled in `main.js` (via three-cad-viewer) |
| n8ao 1.10.1 | ISC per its package.json (its LICENSE file is CC0 1.0) | bundled in `main.js` (via three-cad-viewer) |
| postprocessing 6.39.0 | Zlib | bundled in `main.js` (via three-cad-viewer) |
| occt-import-js 0.0.23 | LGPL-2.1 | `dist/webview/occt-import-js.js`, licence in `license.occt-import-js.txt` |
| Open CASCADE Technology | LGPL-2.1 with exception | compiled into `occt-import-js.wasm`, licence in `license.occt.txt` |

The LGPL libraries are shipped as separate, replaceable files (`occt-import-js.js`, `occt-import-js.wasm`)
and are loaded at run time. Their source code is available at
https://github.com/kovacsv/occt-import-js and https://github.com/Open-Cascade-SAS/OCCT.
To use a modified build, replace those two files in the installed extension's `dist/webview/` folder.
