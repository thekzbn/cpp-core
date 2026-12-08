# Security policy

## Supported versions

Security fixes go into the latest release and the `main` branch. Older releases are not patched; download the newest package from the [Releases page](https://github.com/thekzbn/cpp-core/releases).

## Reporting a vulnerability

Please do not report security problems in public issues.

Report them privately through [GitHub Security Advisories](https://github.com/thekzbn/cpp-core/security/advisories/new). If that does not work for you, email [thekzbn@proton.me](mailto:thekzbn@proton.me).

Include:

1. What the problem is and what an attacker could do with it.
2. Steps to reproduce, or a minimal proof of concept.
3. Your operating system, browser, and whether you used the Windows launcher, `dev_server.js` or `dev_server.py`.
4. A suggested fix, if you have one.

I aim to acknowledge reports within 48 hours and to send an assessment within 5 business days. Once a fix ships, I publish an advisory crediting you, unless you would rather stay anonymous.

## Threat model

C++ Core compiles and runs code on the learner's own machine, so the companion server is the part that matters most. It has to stay safe even when the learner has other browser tabs open on untrusted sites. The controls below are what the code does today; update this list whenever server, launcher or simulator behaviour changes.

### Companion servers (`dev_server.js` and `dev_server.py`)

- Bind to loopback only (`127.0.0.1`, `::1` or `localhost`) and verify the TCP peer address.
- Accept only exact-port `Host` and `Origin` values, which blocks DNS rebinding and requests from other sites.
- Require a per-launch random token in the `X-Quing-Token` header on API requests, compared in constant time. `/api/status` returns an HMAC-SHA256 proof so the launcher can tell it is talking to the server it started.
- Serve only an explicit allowlist of public app files. `.git`, dotfiles, directory listings and symlinks or junctions are refused.
- Send `X-Frame-Options: DENY` and a Content Security Policy with `frame-ancestors 'none'`.
- Allow only standard `<header>` includes. Quoted and path includes are rejected so compiler diagnostics cannot be used to read local files.
- Compile with `shell: false` in a temporary directory that is deleted afterwards, and redact temporary paths from diagnostics.
- Stream output with a 512 KB cap, allow at most 4 concurrent jobs (`429` beyond that), and kill the whole process tree after 8 seconds.
- The Python server uses `ThreadingHTTPServer` with socket timeouts and strict `Content-Length` validation.

### VS Code sync

- Writes only inside `~/cpp_projects`, or `QUING_WORKSPACE_ROOT` if set, and refuses symlinks and reparse points.
- Writes only `.cpp`, `.h` and `.hpp` files, and returns `409 Conflict` instead of overwriting an existing file.
- Starts VS Code with `shell: false`.

### Toolchain setup

- The portable GCC archive (`w64devkit-1.23.0.zip`) is checked against a pinned SHA-256 hash.
- Archive entries are path-checked, extracted to a staging folder first, and only one setup can run at a time.
- `winget` installs run with `shell: false`.

### Browser simulator

- Transpiled code runs in an opaque-origin `<iframe sandbox="allow-scripts">` with `connect-src 'none'`, so it cannot read the app's storage or call the companion server.
- The main page enforces `script-src 'self'` and validates the `apiPort` value as a number.

### Windows launcher (`Quing C++ Core.exe`)

- On every launch, checks extracted files for reparse-point tampering and verifies each one's SHA-256 against the copy embedded in the executable.
- Generates a per-launch `QUING_API_TOKEN`, waits for the server's `QUING_READY` signal, and verifies its HMAC proof before opening the browser.
- Release builds are unsigned. Each release ZIP has a `.sha256` file and a GitHub build provenance attestation; see [RELEASING.md](RELEASING.md).

### Known design decisions

- `dev_server.js` writes the token to `%LOCALAPPDATA%\Quing\C++ Core\runtime-<port>.json` in plain text so `stop_server.bat` can authenticate. Any process running as the same user can read it, but such a process could already do far more damage, so this is accepted for a local tool.
- The token is injected into the served `index.html` as a `<meta>` tag. Only same-origin pages can read it, and the exact-port `Host` and `Origin` checks keep other origins out.

## Out of scope

- Code a learner deliberately writes and runs on their own machine. Native execution runs it with the learner's own permissions by design.
- Attacks that need an existing foothold on the learner's account or machine.
