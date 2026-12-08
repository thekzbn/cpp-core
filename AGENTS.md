# AGENTS.md

Instructions for AI agents and contributors working on C++ Core. `CLAUDE.md` imports this file, so edit this one only.

## What this project is

C++ Core is a 58-lesson interactive C++ tutorial that runs as a static single-page web app with no framework, bundler or package manager. Code runs through the learner's own `g++` or `clang++` via a zero-dependency companion server (`dev_server.js` or `dev_server.py`), or falls back to an in-browser simulator.

## Documentation rule

Every change updates the documentation it affects: the README, technical references, setup steps, the changelog and these agent instructions. If a change has no documentation impact, say so in the pull request and explain why. Do not make filler documentation edits to satisfy this rule.

## Commit and pull request format

Every commit and pull request uses this format:

```text
<type>(<scope>): <short outcome summary>

Why this change was made:
<One or two paragraphs: the problem, root cause or request, and what the change achieves for the user or the project.>

Changes made:
<One sentence on the approach.>
- <What changed and why> ([+] path/to/added-file)
- <What changed and why> ([:] path/to/changed-file)
- <What changed and why> ([-] path/to/removed-file)
```

`[+]` marks an added file, `[:]` a changed file and `[-]` a removed file. Each item says what changed and why, not just the path.

Types: `feat` (new capability), `fix` (bug fix), `docs` (documentation only), `style` (visual or formatting changes with no behaviour change), `refactor` (code changes with no behaviour change), `test` (tests only), `ci` (workflows and automation), `chore` (tooling and maintenance).

Pull requests use the same headings, plus a **Verification** section that lists exactly what was run and what was checked by hand.

## Writing rules

Follow [WRITING.md](WRITING.md) for all prose: docs, commit messages, pull requests and lesson copy. In particular, never use em dashes.

## Brand and interface rules (Quing `slate`)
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
- No label, badge, or eyebrow above headings (per `/think` skill precedence).
- Beginner-first explanations with clear transitional notes for learners coming from a C background.

## Execution architecture

- **Native execution (primary).** The companion servers keep code on the learner's machine and use a real compiler. They bind to loopback only and require a per-launch token. The full list of security controls lives in [SECURITY.md](SECURITY.md); keep it current whenever server, launcher or simulator behaviour changes.
- **Compilation.** Only standard `<header>` includes are allowed. Code compiles with `-std=c++17 -Wall -O2` using `shell: false` in an OS temp directory that is cleaned up afterwards. Output is capped at 512 KB, at most 4 jobs run at once (`429` beyond that), and an 8-second watchdog kills the whole process tree.
- **VS Code sync.** Server-side writes stay inside `~/cpp_projects` (or `QUING_WORKSPACE_ROOT`), only `.cpp`/`.h`/`.hpp` files are written, symlinks are refused, existing files return `409` instead of being overwritten, and VS Code is spawned with `shell: false`. In the browser, the File System Access API lets learners bind a local folder directly.
- **Windows launcher.** `Quing C++ Core.exe` is built with the .NET `csc.exe`. Local builds via `build_app.bat` are self-signed; GitHub releases are unsigned and verified with SLSA provenance attestations and `.sha256` checksums. The launcher verifies its extracted files, starts `dev_server.js` with a per-launch token and checks the server's HMAC proof before opening the browser.
- **Browser storage depends on the port.** Completed lessons, the workspace root and preferences are kept in `localStorage` (`src/core/storage.js`), which is scoped to the origin including the port. Any change to how the launcher or servers pick a port changes whether learners keep their progress. Check this before touching port handling.
- **Simulator fallback.** When the companion server is offline or no compiler is on `PATH`, transpiled code runs in an opaque-origin `<iframe sandbox="allow-scripts">`. The page CSP is `script-src 'self'`. `#compilerBadge` in the terminal header always shows which mode is active. Both modes support `std::cin`, `std::getline` and `cin.ignore()`.
- **Toolchain setup.** The Workspace modal offers one-click installs: portable GCC (`w64devkit` 1.23.0, SHA-256 pinned, staged extraction, one setup at a time) and `winget` installs for LLVM and VS Code. README lists the `winget`, `brew` and `apt` commands for manual setup.
- **Interface details.** Code blocks and the editor have line numbers with synchronized gutters. On mobile, the header moves preferences into a settings drawer.

## How to verify a change

```bash
node tests/run.js
```

CI runs the same command on Windows and Ubuntu for every pull request. For interface changes, also start `node dev_server.js`, open http://localhost:8000 and check the affected lessons in both native and simulator mode.

## Repository and release safety

- Work on a branch and deliver through a pull request. Do not commit directly to `main`.
- Do not force-push or rewrite history that has already been pushed.
- Do not change repository visibility or create duplicate repositories.
- Do not deploy, publish a release or announce a launch without the owner's explicit approval.
- Follow [RELEASING.md](RELEASING.md) for versions and tags. Never move or reuse a published tag.
