# Security policy

Please report vulnerabilities privately through GitHub's "Report a vulnerability" (Security tab of this
repository) instead of a public issue.

CadLens parses untrusted model files (STEP/STL) with a WebAssembly build of Open CASCADE inside a VS Code
webview. It has no network access and no telemetry. Malformed files may crash or hang the viewer tab; such
reports are welcome.
