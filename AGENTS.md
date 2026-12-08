# AGENTS.md

This project adheres to the official **Quing** brand style guide (`slate` design language), intentional interface design principles, and local-first execution standards:

## Brand & Interface Principles (Quing `slate`)
- Company identity: **Quing** (title case). Design language: **slate** (all-lowercase). Product: **learn.quing** / **Quing learn**.
- Minimal, serious, and deliberate: nothing moves or is colored unless required. Ornament is absent.
- Avoid default UI tropes: no brutalism, no editorial styling, no dashboard metric grids, no glassmorphism, no card-wrapped layouts.
- Color system:
  - `--start`: `#FFFFFF` (light) / `#151B25` (dark)
  - `--end`: `#151B25` (light) / `#FFFFFF` (dark)
  - `--cornflower`: `#AEB8C4` (light) / `#3A4655` (dark)
  - `--charcoal`: `#214358` (light) / `#7DA1B8` (dark)
  - `--ocean`: `#9CA6B8` (light) / `#4B596E` (dark)
  - `--alert`: `#FF6347`
  - `--go`: `#3CB371`
  - Multi-accent themes maintained on slate foundation: `slate` (monochrome), `dodgerblue`, `tomato`, `mediumseagreen`, `emerald`, `violet`, `amber`, `cyan`.
- Typography & Font Loading:
  - Primary UI: `Inter Variable` linked via `rsms.me`, with offline `local()` fallbacks.
  - Code: `JetBrains Mono Variable` / `JetBrains Mono` for all monospace contexts with offline `local()` fallbacks.
  - Conditional Serif: `Merriweather` dynamically loaded only when the user explicitly enables serif reading mode for article body text.
  - OpenType features enabled globally: `liga`, `calt`, `zero`, and stylistic sets `cv01` through `cv14`.
  - Body text uses weight 400. Headings use weights 600 or 700. No weight between 501 and 599.
  - Heading titles maintain natural casing suitable for learning applications (not forced lowercase).
- Spacing & Geometry:
  - Strict rem scale: `0.25rem`, `0.5rem`, `0.75rem`, `1rem`, `1.5rem`, `3rem`.
  - Border radius restricted to `0.25rem`, `0.5rem`, or `1rem`.
  - Drop shadows are strictly forbidden (`box-shadow: none`).
  - Max readable content width: `42.5rem`.
  - Non-essential motion uses `cubic-bezier(0.57, -0.01, 0.21, 0.89)` with duration `0.5s`, removed under `prefers-reduced-motion`.
- Links are colored `--end` and never underlined.
- Custom theme-based scrollbars matching active contrast tokens.
- Native File System Access API and companion server for direct local project folder synchronization without downloads folder redirection; server-side VS Code writes are canonically confined inside the authorized `~/cpp_projects` root (`QUING_WORKSPACE_ROOT`), block symlink traversal and silent overwrites, and invoke VS Code with `shell: false`.
- No label, badge, or eyebrow above headings (per `/think` skill precedence).
- Beginner-first explanations with clear transitional notes for learners coming from a C background.

## Execution Architecture & Tradeoffs
- **Primary Execution Engine (Local Native Companion Server & Desktop App):**
  - Prioritizes user privacy, zero telemetry, and true parity with production compilers (`g++` / `clang++`).
  - Native Windows desktop launcher (`Quing C++ Core.exe`) compiled with built-in .NET `csc.exe` (and locally self-signed with Authenticode via `build_app.bat`; GitHub releases are currently unsigned and verified via SLSA build provenance attestations and `.sha256` checksums), verifying extracted payload SHA-256 hashes and rejecting reparse points on every launch, spawning `dev_server.js` on ephemeral port `0` (`QUING_READY`) with a per-launch `QUING_API_TOKEN`, and authenticating the server via `/api/status` HMAC-SHA256 proof before opening the browser.
  - Zero-dependency companion servers (`dev_server.js` and `dev_server.py`) bound strictly to loopback (`127.0.0.1`, `::1`, or `localhost`), enforcing exact-port `Host` and `Origin` allowlists, TCP peer verification, per-launch `X-Quing-Token` authentication, minimal sanitized status responses, an explicit public-asset static allowlist (blocking `.git`, dotfiles, and symlinks), and `X-Frame-Options: DENY` / CSP framing protection.
  - Safe execution: validates `#include` directives to permit only standard `<header>` includes (blocking local file disclosure via compiler diagnostics), compiles with `-std=c++17 -Wall -O2` using `shell: false`, isolates temporary artifacts in OS temp directories with automatic cleanup and diagnostic path redaction, enforces streaming 512 KB output caps and a 4-job execution concurrency limit (`429`) in both servers (with `ThreadingHTTPServer`, socket timeouts, and strict `Content-Length` validation in Python), and terminates the full process tree on an 8-second execution watchdog timer.
- **Offline / Standalone Fallback:**
  - If the companion server is offline or no native compiler is on PATH, the client gracefully falls back to the in-browser simulator, which executes transpiled code inside an opaque-origin sandboxed `<iframe>` (`sandbox="allow-scripts"`, `connect-src 'none'`) while the main page enforces `script-src 'self'` CSP and numeric `apiPort` validation.
  - The UI explicitly communicates execution mode via the `#compilerBadge` in the terminal header.
  - Both native execution and simulator support full `std::cin` / `std::getline` streams with buffer clearing (`cin.ignore()`).
- **Toolchain Onboarding:**
  - First-time setup friction is minimized through an interactive 1-click in-app setup assistant (supporting zero-install portable GCC `w64devkit` v1.23.0 with pinned SHA-256 verification, archive entry validation, staged extraction, and a server-side setup concurrency lock, plus `winget` installs for LLVM and VS Code with `shell: false`), backed by package manager commands (`winget`, `brew`, `apt`) surfaced directly inside the Workspace modal and README.
  - Code blocks and editor include line numbers with synchronized gutters.
  - Mobile header automatically collapses navigation preferences into a dedicated Slate settings drawer.

## Commit Message Convention
All commits must follow this structure:
```text
<tag>(<scope>): <commit title>

Message:
- <what the changes were for: motivation / purpose>
- <what the changes were for: benefits / context>

Changes:
- <what changes there were: specific file or logic modifications>
- <what changes there were: additions or removals>
```
Tags: `feat`, `fix`, `docs`, `style`, `refactor`, `chore`.
