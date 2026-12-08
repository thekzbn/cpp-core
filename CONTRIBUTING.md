# Contributing

C++ Core is a personal project I built to teach myself C++. I open-sourced it in case it would be useful to others. Contributions are welcome, but please read this first.

---

## What the project is

C++ Core is a 58-lesson interactive C++ tutorial that runs as a static single-page web app. There is no framework, bundler, or package manager. The companion servers (`dev_server.js` and `dev_server.py`) use only built-in Node.js modules or Python's standard library.

The foundational curriculum follows the conceptual topic outline of Mike Dane's introductory C++ course published by freeCodeCamp, with original lesson explanations, interactive exercises, drills, and quizzes developed with assistance from Gemini 3.8 Flash and Claude Sonnet 4.6 (Thinking). The capstone projects are adapted from work by Luis Foster.

---

## What I would welcome

- **Lesson corrections.** If something in the curriculum is technically wrong, unclear, or misleading, this is the most useful thing you can flag or fix.
- **Compiler compatibility issues.** If a companion server fails to detect or invoke a compiler on a particular OS or toolchain, a fix or a clear bug report is welcome.
- **Accessibility improvements.** Keyboard navigation, focus states, and colour contrast. If something is difficult to use, please flag it.
- **Browser compatibility bugs.** The platform should work in current versions of Chrome, Firefox, and Edge. If it does not, that is a bug worth reporting.
- **Typos and copy errors.**

---

## What I am unlikely to accept

- **A UI framework.** The platform must remain usable by opening `index.html` directly in a browser. That is not changing.
- **CSS changes that break the design system.** Read `AGENTS.md` before editing `style.css`.
- **Lesson content that departs significantly from the source curriculum without a clear reason.**
- **Undiscussed features.** Open an issue first so we can discuss the idea before you implement it.

---

## How to contribute

1. Fork the repository.
2. Create a branch with a name that describes the change, such as `fix/clang-detection-windows` or `lesson/correct-module-9-example`.
3. Run the tests with `node tests/run.js`. CI runs the same command on Windows and Ubuntu for every pull request. For interface or lesson changes, also run `node dev_server.js` or `python dev_server.py`, open [http://localhost:8000](http://localhost:8000), and check the affected lessons.
4. Update the documentation your change affects (see below).
5. Format your commits using the convention below.
6. Open a pull request using the template. For bug fixes, include the OS and browser you tested on.

---

## Documentation

Every change updates the documentation it affects: the README, technical references, setup steps, the changelog and these agent instructions. If a change has no documentation impact, say so in the pull request and explain why. Do not make filler documentation edits to satisfy this rule.

User-facing changes also get an entry under `Unreleased` in [CHANGELOG.md](CHANGELOG.md). Write docs, commits and lesson copy following [WRITING.md](WRITING.md).

---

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

### Example

```text
feat(toolchain): add portable GCC setup assistant

Why this change was made:
Beginners on Windows had to install MSYS2 and edit PATH before they could compile anything, and many gave up before the first lesson. A portable compiler that installs from inside the app removes that step.

Changes made:
The companion server downloads and unpacks w64devkit, and the Workspace panel gets a button to start it.
- Add a streaming /api/setup/action endpoint for portable w64devkit downloads ([:] dev_server.js)
- Add the setup assistant dialog to the Workspace panel ([:] src/ui/dialogs.js)
- Check the portable toolchain first during compiler detection ([:] src/compiler/toolchain.js)
```

---

## Local setup

You can open `index.html` directly in a browser without installing anything. Native C++ compilation requires a compatible compiler. To run the companion server, you will also need Node.js or Python.

**Windows**

The easiest route is the **Install Portable GCC** button in the app's Workspace panel. To install a compiler yourself instead:

```powershell
winget install -e --id MSYS2.MSYS2
# In the MSYS2 UCRT64 terminal:
pacman -S --noconfirm mingw-w64-ucrt-x86_64-gcc
winget install -e --id OpenJS.NodeJS.LTS
```

**macOS**

```bash
xcode-select --install
```

**Linux (Ubuntu/Debian)**

```bash
sudo apt update && sudo apt install -y build-essential
```

Then, from the project folder, start either companion server:

```bash
node dev_server.js
# or
python dev_server.py
```

---

## Design rules

The UI follows Quing's `slate` design language. Before making visual changes, read `AGENTS.md`. The key constraints are:

- No cards, shadows, or glassmorphism.
- Use the colour tokens defined in `AGENTS.md` rather than introducing ad hoc colours.
- Use Inter Variable for UI text and JetBrains Mono for code.
- Animation and colour should serve a clear purpose, not be added decoratively.
- Follow the fixed spacing scale: `0.25`, `0.5`, `0.75`, `1`, `1.5`, and `3` rem.

---

## Issues

Open a GitHub Issue for bugs, questions, or suggestions. I am a student, so response times may vary. Report security problems privately as described in [SECURITY.md](SECURITY.md).

---

## Licence

C++ Core is licensed under the MIT Licence. See [LICENSE](LICENSE). The fonts in `fonts/` are licensed under the SIL Open Font Licence 1.1.